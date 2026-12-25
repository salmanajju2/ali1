const tls = require('tls');
const { Pool: DefaultPool } = require('pg');
const { ensureDatabaseSchema, isDatabaseReadOnly } = require('./dbSchema');
const { isReadOnlyDbError } = require('./firebaseAuth');
const { parseHistoryDate, nextHistoryDate } = require('./historyQuery');

function normalizeDbKey(raw) {
  try {
    const u = new URL(raw);
    return `${u.hostname.toLowerCase()}:${u.port || '5432'}/${u.pathname}`;
  } catch {
    return String(raw || '').trim();
  }
}

function parseDatabaseUrls(primaryUrl, rawBackupUrls = '', rawOverflowUrls = '', rawArchiveUrls = '') {
  const seen = new Set();
  const primary = String(primaryUrl || '').trim();
  if (primary) seen.add(normalizeDbKey(primary));

  const parseList = (raw) => {
    const out = [];
    for (const part of String(raw || '').split(',')) {
      const candidate = part.trim();
      if (!candidate) continue;
      const key = normalizeDbKey(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(candidate);
    }
    return out;
  };

  const backups = parseList(rawBackupUrls);
  const overflows = parseList(rawOverflowUrls);
  const archives = parseList(rawArchiveUrls);
  return { primary, backups, overflows, archives };
}

function buildPgPool(connectionString, { poolMax = 10, idleTimeoutMillis = 20_000, aivenCa = '', PoolClass = DefaultPool } = {}) {
  const parsed = new URL(connectionString);
  parsed.searchParams.delete('sslmode');
  return new PoolClass({
    connectionString: parsed.toString(),
    ssl: aivenCa
      ? { ca: [...tls.rootCertificates, aivenCa], rejectUnauthorized: true }
      : { rejectUnauthorized: false },
    max: poolMax,
    idleTimeoutMillis,
    connectionTimeoutMillis: 15_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
}

function isUnavailableDbError(error) {
  const code = String(error?.code || '');
  const msg = String(error?.message || '');
  if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', '57P01', '57P02', '57P03', '08001', '08006', '53300'].includes(code)) {
    return true;
  }
  return /timeout|terminated|connection|refused|ENOTFOUND|ETIMEDOUT|ECONNRESET|quota|compute time|endpoint is disabled/i.test(msg);
}

function isCapacityOrReadOnlyError(error) {
  if (isReadOnlyDbError(error)) return true;
  const code = String(error?.code || '');
  const msg = String(error?.message || '');
  if (['53100', '53200', '53400'].includes(code)) return true;
  return /disk full|out of storage|no space left|storage limit|read-only/i.test(msg);
}

function sanitizeDbHost(connectionString) {
  try {
    return new URL(connectionString).hostname;
  } catch {
    return 'unknown-host';
  }
}

async function defaultGetDbSizeMb(pool) {
  try {
    const res = await pool.query(`SELECT (pg_database_size(current_database())::float8 / (1024 * 1024)) AS size_mb`);
    const size = Number(res.rows[0]?.size_mb);
    return Number.isFinite(size) ? Number(size.toFixed(2)) : 0;
  } catch {
    return 0;
  }
}

function createMultiDbManager({
  primaryUrl,
  backupUrls = '',
  overflowUrls = '',
  archiveUrls = '',
  maxShardSizeMb = 420,
  sizeCheckIntervalMs = 60_000,
  healthCacheTtlMs = 600_000,
  poolMax = 10,
  aivenCa = '',
  PoolClass = DefaultPool,
  schemaEnsurer = ensureDatabaseSchema,
  readOnlyChecker = isDatabaseReadOnly,
  sizeChecker = defaultGetDbSizeMb,
  primaryPoolOverride = null,
  backupPoolsOverride = null,
  overflowPoolsOverride = null,
  archivePoolsOverride = null,
} = {}) {
  const { primary, backups, overflows, archives } = parseDatabaseUrls(primaryUrl, backupUrls, overflowUrls, archiveUrls);
  if (!primary && !primaryPoolOverride) {
    throw new Error('DATABASE_URL is required.');
  }

  const primaryPool = primaryPoolOverride || buildPgPool(primary, { poolMax, aivenCa, PoolClass });
  primaryPool.on?.('error', (error) => {
    console.error('Unexpected primary PostgreSQL pool error:', error);
  });

  const makeEntry = (label, host, pool) => ({
    label,
    host,
    pool,
    schemaReadyPromise: null,
    lastSyncedAt: null,
    lastError: null,
    lastSizeMb: 0,
    lastCheckedAt: 0,
    markedFull: false,
    minDate: null,
    maxDate: null,
    txCount: null,
    boundsCheckedAt: 0,
  });

  const shardEntries = [
    makeEntry('shard-1', sanitizeDbHost(primary || 'primary'), primaryPool),
    ...(overflowPoolsOverride || overflows.map((url, idx) => {
      const p = buildPgPool(url, { poolMax: Math.max(2, Math.min(poolMax, 6)), aivenCa, PoolClass });
      p.on?.('error', (err) => console.warn(`[shard-${idx + 2}] PostgreSQL pool warning:`, err?.message || err));
      return { label: `shard-${idx + 2}`, host: sanitizeDbHost(url), pool: p };
    })).map((entry, idx) => makeEntry(entry.label || `shard-${idx + 2}`, entry.host || `shard-${idx + 2}`, entry.pool)),
  ];

  const archiveEntries = (archivePoolsOverride || archives.map((url, idx) => {
    // Keep archive pool very small and short-lived to save RAM on 1 GB hobby instances (e.g. Aiven)
    const p = buildPgPool(url, { poolMax: 2, idleTimeoutMillis: 10_000, aivenCa, PoolClass });
    p.on?.('error', (err) => console.warn(`[archive-${idx + 1}] PostgreSQL pool warning:`, err?.message || err));
    return { label: `archive-${idx + 1}`, host: sanitizeDbHost(url), pool: p };
  })).map((entry, idx) => makeEntry(entry.label || `archive-${idx + 1}`, entry.host || `archive-${idx + 1}`, entry.pool));

  const backupEntries = (backupPoolsOverride || backups.map((url, idx) => {
    const backupPool = buildPgPool(url, {
      poolMax: Math.max(2, Math.min(poolMax, 4)),
      aivenCa,
      PoolClass,
    });
    backupPool.on?.('error', (error) => {
      console.warn(`[backup-${idx + 1}] PostgreSQL pool warning:`, error?.message || error);
    });
    return {
      label: `backup-${idx + 1}`,
      host: sanitizeDbHost(url),
      pool: backupPool,
    };
  })).map((entry, idx) => makeEntry(entry.label || `backup-${idx + 1}`, entry.host || `backup-${idx + 1}`, entry.pool));

  let activeWriteShardIndex = 0;

  function getAllReadableEntries() {
    return [...shardEntries, ...archiveEntries];
  }

  function invalidateDateBoundsCache() {
    for (const entry of [...shardEntries, ...archiveEntries]) {
      entry.boundsCheckedAt = 0;
    }
  }

  function ensureEntrySchema(entry) {
    if (!entry.schemaReadyPromise) {
      entry.schemaReadyPromise = schemaEnsurer(entry.pool, { label: entry.label }).catch((err) => {
        entry.lastError = err?.message || String(err);
        entry.schemaReadyPromise = null;
        throw err;
      });
    }
    return entry.schemaReadyPromise;
  }

  function ensurePrimarySchema() {
    return ensureEntrySchema(shardEntries[0]);
  }

  // Warm up shards, archives, and backups without crashing startup if a secondary DB is temporarily down.
  ensureEntrySchema(shardEntries[0]).catch(() => {});
  for (const entry of [...shardEntries.slice(1), ...archiveEntries, ...backupEntries]) {
    ensureEntrySchema(entry).catch((err) => {
      console.warn(`[${entry.label}] Initial schema sync deferred:`, err?.message || err);
    });
  }

  async function ensureAnySchemaReady() {
    try {
      await ensureEntrySchema(shardEntries[0]);
    } catch (primaryErr) {
      const fallbacks = [...shardEntries.slice(1), ...archiveEntries, ...backupEntries];
      if (fallbacks.length === 0) throw primaryErr;
      for (const entry of fallbacks) {
        try {
          await ensureEntrySchema(entry);
          return;
        } catch {
          // Try next database
        }
      }
      throw primaryErr;
    }
  }

  async function getGlobalMaxIds() {
    let maxTxId = 0;
    let maxChangeId = 0;
    await Promise.allSettled([...shardEntries, ...archiveEntries].map(async (entry) => {
      try {
        const res = await entry.pool.query(
          `SELECT
             COALESCE((SELECT MAX(id) FROM transactions), 0)::BIGINT AS max_tx_id,
             COALESCE((SELECT MAX(change_id) FROM transaction_change_log), 0)::BIGINT AS max_change_id`
        );
        maxTxId = Math.max(maxTxId, Number(res.rows[0]?.max_tx_id) || 0);
        maxChangeId = Math.max(maxChangeId, Number(res.rows[0]?.max_change_id) || 0);
      } catch {
        // Ignore unreachable shard when scanning max IDs.
      }
    }));
    return { maxTxId, maxChangeId };
  }

  async function syncSequenceAndMetadataToShard(targetEntry) {
    await ensureEntrySchema(targetEntry);
    const { maxTxId, maxChangeId } = await getGlobalMaxIds();
    if (maxTxId > 0) {
      await targetEntry.pool.query(
        `SELECT setval(pg_get_serial_sequence('transactions', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM transactions), 0), $1), true)`,
        [maxTxId]
      );
    }
    if (maxChangeId > 0) {
      await targetEntry.pool.query(
        `SELECT setval(pg_get_serial_sequence('transaction_change_log', 'change_id'), GREATEST(COALESCE((SELECT MAX(change_id) FROM transaction_change_log), 0), $1), true)`,
        [maxChangeId]
      );
    }

    for (const sourceEntry of shardEntries) {
      if (sourceEntry === targetEntry) continue;
      try {
        const users = await sourceEntry.pool.query(
          `SELECT id, email, password_hash, firebase_uid, display_name, is_admin, created_at FROM app_users`
        );
        for (const u of users.rows) {
          await targetEntry.pool.query(
            `INSERT INTO app_users (id, email, password_hash, firebase_uid, display_name, is_admin, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (email) DO UPDATE SET
               firebase_uid = EXCLUDED.firebase_uid,
               display_name = COALESCE(NULLIF(app_users.display_name, ''), EXCLUDED.display_name),
               is_admin = EXCLUDED.is_admin`,
            [u.id, u.email, u.password_hash, u.firebase_uid, u.display_name, u.is_admin, u.created_at]
          );
        }

        const settings = await sourceEntry.pool.query(`SELECT key, value, updated_at FROM app_settings`);
        for (const s of settings.rows) {
          await targetEntry.pool.query(
            `INSERT INTO app_settings (key, value, updated_at)
             VALUES ($1, $2::jsonb, $3)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
            [s.key, JSON.stringify(s.value), s.updated_at]
          );
        }
        break;
      } catch {
        // Try next source shard
      }
    }
  }

  async function isShardWritableAndHasSpace(entry, forceCheck = false) {
    const now = Date.now();
    if (!forceCheck && !entry.markedFull && (now - entry.lastCheckedAt < sizeCheckIntervalMs)) {
      return entry.lastSizeMb < maxShardSizeMb;
    }
    try {
      await entry.pool.query('SELECT 1');
      const readOnly = await readOnlyChecker(entry.pool);
      const sizeMb = await sizeChecker(entry.pool);
      entry.lastSizeMb = sizeMb;
      entry.lastCheckedAt = now;
      entry.markedFull = readOnly || (maxShardSizeMb > 0 && sizeMb >= maxShardSizeMb);
      entry.lastError = readOnly ? 'database is in read-only mode' : null;
      return !entry.markedFull;
    } catch (err) {
      entry.lastError = err?.message || String(err);
      return false;
    }
  }

  async function getWritableShard({ forceCheck = false } = {}) {
    if (shardEntries.length === 1) {
      return shardEntries[0];
    }

    const current = shardEntries[activeWriteShardIndex];
    if (await isShardWritableAndHasSpace(current, forceCheck)) {
      return current;
    }

    for (let i = 0; i < shardEntries.length; i += 1) {
      const candidate = shardEntries[i];
      if (i === activeWriteShardIndex) continue;
      if (await isShardWritableAndHasSpace(candidate, true)) {
        const previousLabel = current.label;
        const previousSize = current.lastSizeMb;
        await syncSequenceAndMetadataToShard(candidate);
        activeWriteShardIndex = i;
        console.warn(
          `🔀 [${previousLabel}] near/at capacity (${previousSize} MB / limit ${maxShardSizeMb} MB). ` +
          `Automatically switched new writes to [${candidate.label}] (${candidate.host}).`
        );
        return candidate;
      }
    }

    return current;
  }

  async function executeShardWrite(actionName, writeFn) {
    const tried = new Set();
    let forceCheck = false;
    let lastErr = null;

    while (tried.size < shardEntries.length) {
      const shard = await getWritableShard({ forceCheck });
      if (tried.has(shard.label)) break;
      tried.add(shard.label);

      try {
        await ensureEntrySchema(shard);
        const res = await writeFn(shard.pool, shard);
        invalidateDateBoundsCache();
        return res;
      } catch (err) {
        lastErr = err;
        if ((isCapacityOrReadOnlyError(err) || isUnavailableDbError(err)) && shardEntries.length > 1) {
          shard.markedFull = true;
          shard.lastError = `${actionName}: ${err?.message || err}`;
          forceCheck = true;
          console.warn(`⚠️ [${shard.label}] write "${actionName}" failed (${err?.message || err}); rolling over to next shard...`);
          continue;
        }
        throw err;
      }
    }

    if (lastErr) {
      throw lastErr;
    }

    const active = shardEntries[activeWriteShardIndex];
    await ensureEntrySchema(active);
    const res = await writeFn(active.pool, active);
    invalidateDateBoundsCache();
    return res;
  }

  async function queryRead(sql, params = []) {
    try {
      return await primaryPool.query(sql, params);
    } catch (primaryErr) {
      if (!isUnavailableDbError(primaryErr)) {
        throw primaryErr;
      }
      const fallbacks = [...shardEntries.slice(1), ...backupEntries, ...archiveEntries];
      if (fallbacks.length === 0) throw primaryErr;
      console.warn(`⚠️ Primary DB read failed (${primaryErr?.message || primaryErr}); failing over...`);
      let lastErr = primaryErr;
      for (const entry of fallbacks) {
        try {
          await ensureEntrySchema(entry).catch(() => {});
          return await entry.pool.query(sql, params);
        } catch (backupErr) {
          lastErr = backupErr;
          entry.lastError = backupErr?.message || String(backupErr);
        }
      }
      throw lastErr;
    }
  }

  async function refreshEntryDateBounds(entry) {
    const now = Date.now();
    const isArchive = archiveEntries.includes(entry);
    const boundsTtlMs = isArchive ? Math.max(sizeCheckIntervalMs, 15 * 60_000) : sizeCheckIntervalMs;
    if (now - entry.boundsCheckedAt < boundsTtlMs && entry.txCount !== null) {
      return entry;
    }
    try {
      const res = await entry.pool.query(
        `SELECT MIN(date) AS min_date, MAX(date) AS max_date, COUNT(*)::BIGINT AS cnt FROM transactions`
      );
      entry.minDate = res.rows[0]?.min_date || null;
      entry.maxDate = res.rows[0]?.max_date || null;
      entry.txCount = Number(res.rows[0]?.cnt) || 0;
      entry.boundsCheckedAt = now;
    } catch {
      // Leave bounds unknown so this entry stays included as a safe fallback.
      entry.minDate = null;
      entry.maxDate = null;
      entry.txCount = null;
    }
    return entry;
  }

  async function queryEntries(entries, sql, params = [], { strict = false } = {}) {
    const settled = await Promise.allSettled(entries.map(async (entry) => {
      if (entry === shardEntries[0]) {
        const result = await queryRead(sql, params);
        return { shard: entry, result };
      }
      await ensureEntrySchema(entry).catch(() => {});
      const result = await entry.pool.query(sql, params);
      return { shard: entry, result };
    }));

    const successes = [];
    let firstError = null;
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        successes.push(outcome.value);
      } else if (!firstError) {
        firstError = outcome.reason;
      }
    }
    if (strict && firstError) throw firstError;
    if (successes.length === 0 && firstError) throw firstError;
    return successes;
  }

  async function queryWithOptionalArchives(hotList, archiveList, sql, params = []) {
    const hotPromise = hotList.length > 0
      ? queryEntries(hotList, sql, params, { strict: true })
      : Promise.resolve([]);
    const archivePromise = archiveList.length > 0
      ? queryEntries(archiveList, sql, params, { strict: false }).catch((err) => {
          console.warn('⚠️ Archive shard read failed; continuing with live shards:', err?.message || err);
          return [];
        })
      : Promise.resolve([]);
    const [hotRes, archiveRes] = await Promise.all([hotPromise, archivePromise]);
    return [...hotRes, ...archiveRes];
  }

  async function queryHotShards(sql, params = []) {
    if (shardEntries.length === 1) {
      const result = await queryRead(sql, params);
      return [{ shard: shardEntries[0], result }];
    }
    return queryEntries(shardEntries, sql, params, { strict: true });
  }

  async function queryArchiveShards(sql, params = []) {
    if (archiveEntries.length === 0) return [];
    return queryEntries(archiveEntries, sql, params, { strict: true });
  }

  async function queryAllShards(sql, params = []) {
    if (archiveEntries.length === 0 && shardEntries.length === 1) {
      const result = await queryRead(sql, params);
      return [{ shard: shardEntries[0], result }];
    }
    return queryWithOptionalArchives(shardEntries, archiveEntries, sql, params);
  }

  async function queryShardsForDateRange(rawDateFrom, rawDateTo, sql, params = []) {
    const all = getAllReadableEntries();
    if (all.length === 1) {
      const result = await queryRead(sql, params);
      return [{ shard: all[0], result }];
    }

    const parsedFrom = parseHistoryDate(rawDateFrom);
    const parsedTo = parseHistoryDate(rawDateTo);
    const fromIso = parsedFrom ? `${parsedFrom}T00:00:00.000Z` : null;
    const toExclusiveIso = parsedTo ? nextHistoryDate(parsedTo) : null;

    if (!fromIso && !toExclusiveIso) {
      return queryWithOptionalArchives(shardEntries, archiveEntries, sql, params);
    }

    await Promise.allSettled(all.map((entry) => refreshEntryDateBounds(entry)));

    const matching = all.filter((entry) => {
      if (entry.txCount === 0) return false;
      if (fromIso && entry.maxDate && entry.maxDate < fromIso) return false;
      if (toExclusiveIso && entry.minDate && entry.minDate >= toExclusiveIso) return false;
      return true;
    });

    const selected = matching.length > 0 ? matching : all;
    const selectedHot = selected.filter((entry) => shardEntries.includes(entry));
    const selectedArchive = selected.filter((entry) => archiveEntries.includes(entry));
    return queryWithOptionalArchives(selectedHot, selectedArchive, sql, params);
  }

  async function queryRecentSmart(sql, limit) {
    if (archiveEntries.length === 0 && shardEntries.length === 1) {
      const result = await queryRead(sql, [limit]);
      return [{ shard: shardEntries[0], result }];
    }

    // Query hot shard(s) first (Neon); only query cold archive DBs if hot shards have fewer than `limit` rows.
    const hotResults = await queryEntries(shardEntries, sql, [limit], { strict: true });
    const hotCount = hotResults.reduce((sum, { result }) => sum + result.rows.length, 0);
    if (hotCount >= limit || archiveEntries.length === 0) {
      return hotResults;
    }

    const remaining = Math.max(1, limit - hotCount);
    const coldResults = await queryEntries(archiveEntries, sql, [remaining]).catch(() => []);
    return [...hotResults, ...coldResults];
  }

  async function updateTransactionAcrossShards(txId, sql, values) {
    const candidates = [...shardEntries.slice().reverse(), ...archiveEntries];
    let matchedRes = null;
    let unavailableErr = null;
    let touchedArchive = false;
    for (const entry of candidates) {
      try {
        const res = await entry.pool.query(sql, values);
        if (res.rowCount > 0) {
          invalidateDateBoundsCache();
          if (archiveEntries.includes(entry)) touchedArchive = true;
          if (!matchedRes) {
            matchedRes = res;
            scheduleMirror(`upsert-tx-${txId}`, () => mirrorTransactionUpsert(res.rows[0]));
          }
        }
      } catch (err) {
        if (!isUnavailableDbError(err)) throw err;
        unavailableErr = unavailableErr || err;
      }
    }
    if (matchedRes) return { ...matchedRes, touchedArchive };
    if (unavailableErr) throw unavailableErr;
    return { rowCount: 0, rows: [], touchedArchive: false };
  }

  async function deleteTransactionAcrossShards(txId) {
    const id = Number(txId);
    let totalDeleted = 0;
    let unavailableErr = null;
    let touchedArchive = false;
    const candidates = [...shardEntries.slice().reverse(), ...archiveEntries];
    for (const entry of candidates) {
      try {
        const res = await entry.pool.query('DELETE FROM transactions WHERE id = $1', [id]);
        if (res.rowCount > 0) {
          totalDeleted += res.rowCount;
          invalidateDateBoundsCache();
          if (archiveEntries.includes(entry)) touchedArchive = true;
          scheduleMirror(`delete-tx-${id}`, () => mirrorTransactionDelete(id));
        }
      } catch (err) {
        if (!isUnavailableDbError(err)) throw err;
        unavailableErr = unavailableErr || err;
      }
    }
    if (totalDeleted === 0 && unavailableErr) throw unavailableErr;
    return { rowCount: totalDeleted, touchedArchive };
  }

  async function mirrorToEntries(entries, taskName, runner) {
    if (entries.length === 0) return;
    await Promise.allSettled(entries.map(async (entry) => {
      try {
        await ensureEntrySchema(entry);
        await runner(entry.pool);
        entry.lastSyncedAt = new Date().toISOString();
        entry.lastError = null;
      } catch (err) {
        entry.lastError = `${taskName}: ${err?.message || err}`;
        console.warn(`⚠️ [${entry.label}] Mirror "${taskName}" failed:`, err?.message || err);
      }
    }));
  }

  function scheduleMirror(taskName, runner) {
    if (backupEntries.length === 0) return;
    setImmediate(() => {
      void mirrorToEntries(backupEntries, taskName, runner);
    });
  }

  function scheduleMetadataMirror(taskName, runner, skipEntry = null) {
    const targets = [...shardEntries, ...archiveEntries, ...backupEntries].filter((e) => e !== skipEntry);
    if (targets.length === 0) return;
    setImmediate(() => {
      void mirrorToEntries(targets, taskName, runner);
    });
  }

  async function mirrorTransactionUpsert(txRow) {
    if (!txRow || backupEntries.length === 0) return;
    const txId = Number(txRow.id);
    if (!Number.isInteger(txId) || txId < 1) return;
    const breakdownJson = typeof txRow.breakdown === 'string'
      ? txRow.breakdown
      : JSON.stringify(txRow.breakdown || {});

    await mirrorToEntries(backupEntries, `upsert-tx-${txId}`, async (backupPool) => {
      await backupPool.query(
        `INSERT INTO transactions (
           id, date, manual_date, amount, type, company, person, notes, payment_method,
           location, recorded_by, bank, slip, breakdown, is_synced, is_settlement, client_id
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9,
           $10, $11, $12, $13, $14::jsonb, TRUE, $15, $16
         )
         ON CONFLICT (id) DO UPDATE SET
           date = EXCLUDED.date,
           manual_date = EXCLUDED.manual_date,
           amount = EXCLUDED.amount,
           type = EXCLUDED.type,
           company = EXCLUDED.company,
           person = EXCLUDED.person,
           notes = EXCLUDED.notes,
           payment_method = EXCLUDED.payment_method,
           location = EXCLUDED.location,
           recorded_by = EXCLUDED.recorded_by,
           bank = EXCLUDED.bank,
           slip = CASE WHEN EXCLUDED.slip LIKE 'lazy-slip:%' THEN transactions.slip ELSE EXCLUDED.slip END,
           breakdown = EXCLUDED.breakdown,
           is_settlement = EXCLUDED.is_settlement,
           client_id = EXCLUDED.client_id`,
        [
          txId,
          txRow.date || new Date().toISOString(),
          txRow.manualDate ?? txRow.manual_date ?? null,
          Number(txRow.amount) || 0,
          txRow.type || 'credit',
          txRow.company ?? null,
          txRow.person ?? null,
          txRow.notes ?? '',
          txRow.paymentMethod ?? txRow.payment_method ?? 'cash',
          txRow.location ?? '',
          txRow.recordedBy ?? txRow.recorded_by ?? null,
          txRow.bank ?? null,
          txRow.slip ?? null,
          breakdownJson,
          Boolean(txRow.isSettlement ?? txRow.is_settlement),
          txRow.clientId ?? txRow.client_id ?? null,
        ]
      );
      await backupPool.query(
        `SELECT setval(pg_get_serial_sequence('transactions', 'id'), GREATEST(COALESCE((SELECT MAX(id) FROM transactions), 1), $1), true)`,
        [txId]
      );
    });
  }

  async function mirrorTransactionDelete(id) {
    const txId = Number(id);
    if (!Number.isInteger(txId) || txId < 1) return;
    await mirrorToEntries(backupEntries, `delete-tx-${txId}`, async (backupPool) => {
      await backupPool.query('DELETE FROM transactions WHERE id = $1', [txId]);
    });
  }

  async function mirrorSetting(key, value, skipEntry = null) {
    const targets = [...shardEntries, ...archiveEntries, ...backupEntries].filter((e) => e !== skipEntry);
    await mirrorToEntries(targets, `setting-${key}`, async (targetPool) => {
      await targetPool.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ($1, $2::jsonb, CURRENT_TIMESTAMP)
         ON CONFLICT (key) DO UPDATE
         SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
        [key, JSON.stringify(value)]
      );
    });
  }

  async function mirrorBankRename(oldName, newName) {
    const targets = [...shardEntries.slice(1), ...archiveEntries, ...backupEntries];
    await mirrorToEntries(targets, `bank-rename-${oldName}`, async (targetPool) => {
      await targetPool.query(
        `UPDATE transactions SET bank = $2 WHERE upper(trim(bank)) = $1`,
        [oldName, newName]
      );
    });
  }

  async function mirrorUser(userRow) {
    if (!userRow?.id) return;
    const targets = [...shardEntries.slice(1), ...archiveEntries, ...backupEntries];
    await mirrorToEntries(targets, `user-${userRow.email || userRow.id}`, async (targetPool) => {
      await targetPool.query(
        `INSERT INTO app_users (id, email, password_hash, firebase_uid, display_name, is_admin)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO UPDATE SET
           firebase_uid = EXCLUDED.firebase_uid,
           display_name = COALESCE(NULLIF(app_users.display_name, ''), EXCLUDED.display_name),
           is_admin = EXCLUDED.is_admin`,
        [
          userRow.id,
          userRow.email,
          userRow.password_hash || 'mirrored-firebase-user',
          userRow.firebase_uid || null,
          userRow.display_name || null,
          Boolean(userRow.is_admin),
        ]
      );
    });
  }

  async function inspectPoolHealth(entry, isActiveWrite = false, includeBounds = false) {
    try {
      await entry.pool.query('SELECT 1');
      const readOnly = await readOnlyChecker(entry.pool);
      const sizeMb = await sizeChecker(entry.pool);
      entry.lastSizeMb = sizeMb;
      entry.lastCheckedAt = Date.now();
      if (includeBounds) {
        await refreshEntryDateBounds(entry);
      }
      return {
        label: entry.label,
        host: entry.host,
        status: readOnly ? 'read-only' : 'connected',
        readOnly,
        sizeMb,
        ...(maxShardSizeMb > 0 && !entry.label.startsWith('archive-') ? { limitMb: maxShardSizeMb } : {}),
        ...(isActiveWrite ? { activeWrite: true } : {}),
        ...(includeBounds ? { minDate: entry.minDate, maxDate: entry.maxDate, txCount: entry.txCount } : {}),
      };
    } catch (err) {
      return {
        label: entry.label,
        host: entry.host,
        status: 'unavailable',
        readOnly: false,
        error: err?.message || String(err),
        ...(isActiveWrite ? { activeWrite: true } : {}),
      };
    }
  }

  let cachedHealthReport = null;
  let cachedHealthExpiresAt = 0;
  let inFlightHealthReport = null;

  async function computeHealthReport() {
    const shardStatuses = await Promise.all(
      shardEntries.map((entry, idx) => inspectPoolHealth(entry, idx === activeWriteShardIndex, true))
    );
    const archiveStatuses = await Promise.all(
      archiveEntries.map((entry) => inspectPoolHealth(entry, false, true))
    );
    const primaryStatus = shardStatuses[0];
    const backupStatuses = await Promise.all(
      backupEntries.map(async (entry) => ({
        ...(await inspectPoolHealth(entry, false, false)),
        lastSyncedAt: entry.lastSyncedAt,
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
      }))
    );

    const anyHealthy = shardStatuses.some((s) => s.status !== 'unavailable') ||
      archiveStatuses.some((a) => a.status !== 'unavailable') ||
      backupStatuses.some((b) => b.status !== 'unavailable');
    const primaryHealthy = primaryStatus.status !== 'unavailable';
    const database = primaryHealthy
      ? primaryStatus.status
      : (anyHealthy ? 'failover' : 'unavailable');

    return {
      ok: anyHealthy,
      database,
      readOnly: primaryStatus.readOnly,
      activeWriteShard: shardEntries[activeWriteShardIndex]?.label || 'shard-1',
      maxShardSizeMb,
      backupsConfigured: backupEntries.length,
      shardsConfigured: shardEntries.length,
      archivesConfigured: archiveEntries.length,
      primary: primaryStatus,
      shards: shardStatuses,
      archives: archiveStatuses,
      backups: backupStatuses,
    };
  }

  async function getHealthReport({ force = false } = {}) {
    const now = Date.now();
    if (!force && cachedHealthReport && cachedHealthReport.ok && now < cachedHealthExpiresAt) {
      return cachedHealthReport;
    }
    if (!force && inFlightHealthReport) {
      return inFlightHealthReport;
    }

    const promise = computeHealthReport()
      .then((report) => {
        if (report.ok && healthCacheTtlMs > 0) {
          cachedHealthReport = report;
          cachedHealthExpiresAt = Date.now() + healthCacheTtlMs;
        }
        return report;
      })
      .finally(() => {
        if (inFlightHealthReport === promise) {
          inFlightHealthReport = null;
        }
      });

    inFlightHealthReport = promise;
    return promise;
  }

  async function close() {
    await Promise.allSettled([
      ...shardEntries.map((s) => s.pool.end?.()),
      ...archiveEntries.map((a) => a.pool.end?.()),
      ...backupEntries.map((b) => b.pool.end?.()),
    ]);
  }

  return {
    primaryPool,
    shardEntries,
    archiveEntries,
    backupEntries,
    ensurePrimarySchema,
    ensureAnySchemaReady,
    ensureEntrySchema,
    getWritableShard,
    executeShardWrite,
    queryRead,
    queryHotShards,
    queryArchiveShards,
    queryAllShards,
    queryShardsForDateRange,
    queryRecentSmart,
    invalidateDateBoundsCache,
    updateTransactionAcrossShards,
    deleteTransactionAcrossShards,
    scheduleMirror,
    scheduleMetadataMirror,
    mirrorTransactionUpsert,
    mirrorTransactionDelete,
    mirrorSetting,
    mirrorBankRename,
    mirrorUser,
    getHealthReport,
    isUnavailableDbError,
    isCapacityOrReadOnlyError,
    close,
  };
}

module.exports = {
  createMultiDbManager,
  parseDatabaseUrls,
  buildPgPool,
  isUnavailableDbError,
  isCapacityOrReadOnlyError,
};
