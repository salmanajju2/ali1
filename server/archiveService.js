const { uploadDataUriToCloudinary } = require('./cloudinaryUpload');
const { isDatabaseReadOnly } = require('./dbSchema');

function getClosedMonthCutoffIso(now = new Date(), keepMonths = 2) {
  const safeKeep = Math.max(1, Math.floor(Number(keepMonths) || 2));
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === 'year')?.value || now.getUTCFullYear());
  const month1Based = Number(parts.find((p) => p.type === 'month')?.value || (now.getUTCMonth() + 1));

  const totalMonths = year * 12 + (month1Based - 1) - (safeKeep - 1);
  const cutoffYear = Math.floor(totalMonths / 12);
  const cutoffMonth = (totalMonths % 12) + 1;
  return `${cutoffYear}-${String(cutoffMonth).padStart(2, '0')}-01T00:00:00.000Z`;
}

function getMonthRangeIso(monthYm) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(monthYm || '').trim());
  if (!match) throw new Error('Invalid month format. Expected YYYY-MM (e.g. 2026-11).');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const start = `${match[1]}-${match[2]}-01T00:00:00.000Z`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const end = `${nextYear}-${String(nextMonth).padStart(2, '0')}-01T00:00:00.000Z`;
  return { start, end };
}

async function getDbSizeMb(pool) {
  try {
    const res = await pool.query(`SELECT (pg_database_size(current_database())::float8 / (1024 * 1024)) AS size_mb`);
    return Number(res.rows[0]?.size_mb) || 0;
  } catch {
    return 0;
  }
}

async function selectWritableArchiveEntry(archiveEntries, maxArchiveSizeMb = 850) {
  for (const entry of archiveEntries) {
    try {
      await entry.pool.query('SELECT 1');
      if (await isDatabaseReadOnly(entry.pool)) continue;
      const sizeMb = await getDbSizeMb(entry.pool);
      if (maxArchiveSizeMb > 0 && sizeMb >= maxArchiveSizeMb) continue;
      return { entry, sizeMb };
    } catch {
      // Try next archive DB
    }
  }
  return null;
}

async function syncUsersAndSettings(sourcePool, targetPool) {
  const users = await sourcePool.query(
    `SELECT id, email, password_hash, firebase_uid, display_name, is_admin, created_at FROM app_users`
  );
  for (const u of users.rows) {
    await targetPool.query(
      `INSERT INTO app_users (id, email, password_hash, firebase_uid, display_name, is_admin, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (email) DO UPDATE SET
         firebase_uid = EXCLUDED.firebase_uid,
         display_name = COALESCE(NULLIF(app_users.display_name, ''), EXCLUDED.display_name),
         is_admin = EXCLUDED.is_admin`,
      [u.id, u.email, u.password_hash, u.firebase_uid, u.display_name, u.is_admin, u.created_at]
    );
  }

  const settings = await sourcePool.query(`SELECT key, value, updated_at FROM app_settings`);
  for (const s of settings.rows) {
    await targetPool.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [s.key, JSON.stringify(s.value), s.updated_at]
    );
  }
}

async function archiveTransactionsToAiven({
  dbManager,
  beforeDateIso = null,
  month = null,
  keepMonths = 2,
  dryRun = false,
  maxArchiveSizeMb = 850,
  cacheStore = null,
} = {}) {
  if (!dbManager || dbManager.archiveEntries.length === 0) {
    throw new Error('No ARCHIVE_DATABASE_URLS configured.');
  }

  let rangeStart = null;
  let rangeEnd = beforeDateIso || getClosedMonthCutoffIso(new Date(), keepMonths);
  if (month) {
    const range = getMonthRangeIso(month);
    rangeStart = range.start;
    rangeEnd = range.end;
  }

  const primaryPool = dbManager.primaryPool;
  const whereSql = rangeStart
    ? `date >= $1 AND date < $2`
    : `date IS NOT NULL AND date <> '' AND date < $1`;
  const whereParams = rangeStart ? [rangeStart, rangeEnd] : [rangeEnd];

  const candidateSummary = await primaryPool.query(
    `SELECT
       COUNT(*)::BIGINT AS total_rows,
       ROUND(COALESCE(SUM(amount), 0)::numeric, 2)::TEXT AS total_amount,
       MIN(date) AS min_date,
       MAX(date) AS max_date
     FROM transactions
     WHERE ${whereSql}`,
    whereParams
  );
  const summary = candidateSummary.rows[0];
  const totalCandidates = Number(summary?.total_rows) || 0;

  if (totalCandidates === 0) {
    return {
      ok: true,
      archivedCount: 0,
      dryRun,
      rangeStart,
      rangeEnd,
      message: 'No closed-month transactions found on Neon to archive.',
    };
  }

  const selectedArchive = await selectWritableArchiveEntry(dbManager.archiveEntries, maxArchiveSizeMb);
  if (!selectedArchive) {
    throw new Error('No writable archive database with free capacity found in ARCHIVE_DATABASE_URLS.');
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      archivedCount: totalCandidates,
      totalAmount: summary.total_amount,
      minDate: summary.min_date,
      maxDate: summary.max_date,
      rangeStart,
      rangeEnd,
      targetArchive: selectedArchive.entry.label,
      targetArchiveSizeMb: Number(selectedArchive.sizeMb.toFixed(2)),
    };
  }

  const targetEntry = selectedArchive.entry;
  const targetPool = targetEntry.pool;
  await dbManager.ensureEntrySchema(targetEntry);

  const lockClient = await primaryPool.connect();
  let lockHeld = false;
  let uploadedSlips = 0;
  let archivedIds = [];
  let dstVerify = null;

  try {
    const lockRes = await lockClient.query(`SELECT pg_try_advisory_lock(91827364) AS locked`).catch(() => ({ rows: [] }));
    if (lockRes.rows?.[0]?.locked === false) {
      throw new Error('Another archive job holds the database lock. Skipping concurrent run.');
    }
    lockHeld = lockRes.rows?.[0]?.locked === true;

    await syncUsersAndSettings(primaryPool, targetPool);

    // Fetch all matching IDs upfront so the batch is frozen and deterministic.
    const idRes = await primaryPool.query(
      `SELECT id FROM transactions WHERE ${whereSql} ORDER BY id ASC`,
      whereParams
    );
    archivedIds = idRes.rows.map((r) => Number(r.id));
    if (archivedIds.length === 0) {
      return {
        ok: true,
        archivedCount: 0,
        dryRun: false,
        rangeStart,
        rangeEnd,
        message: 'No closed-month transactions found on Neon to archive.',
      };
    }

    const preparedBatches = [];
    for (let offset = 0; offset < archivedIds.length; offset += 100) {
      const sliceIds = archivedIds.slice(offset, offset + 100);
      const batchRes = await primaryPool.query(
        `SELECT id, date, manual_date, amount, type, company, person, notes, payment_method,
                location, recorded_by, bank, slip, breakdown, is_synced, is_settlement,
                client_id, created_at, updated_at
         FROM transactions
         WHERE id = ANY($1::int[])
         ORDER BY id ASC`,
        [sliceIds]
      );
      if (batchRes.rows.length === 0) continue;

      const values = [];
      const placeholders = [];
      for (const tx of batchRes.rows) {
        let finalSlip = tx.slip;
        if (typeof finalSlip === 'string' && finalSlip.startsWith('data:')) {
          const approxBytes = Math.floor(finalSlip.length * 0.75);
          if (approxBytes <= 10_000_000) {
            const uploadedUrl = await uploadDataUriToCloudinary(finalSlip, { label: `archive-tx-${tx.id}` });
            if (uploadedUrl) {
              finalSlip = uploadedUrl;
              uploadedSlips += 1;
            }
          }
        }
        const breakdownJson = typeof tx.breakdown === 'string'
          ? tx.breakdown
          : JSON.stringify(tx.breakdown || {});

        const base = values.length;
        values.push(
          tx.id, tx.date, tx.manual_date, tx.amount, tx.type, tx.company, tx.person, tx.notes,
          tx.payment_method, tx.location, tx.recorded_by, tx.bank, finalSlip, breakdownJson,
          tx.is_synced ?? true, tx.is_settlement ?? false, tx.client_id,
          tx.created_at || tx.updated_at || new Date(), tx.updated_at || new Date()
        );
        placeholders.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}::jsonb, $${base + 15}, $${base + 16}, $${base + 17}, $${base + 18}, $${base + 19})`
        );
      }
      preparedBatches.push({ values, placeholders });
    }

    // Write prepared batches inside a single transaction with session-local GUC flags
    // so change_log & updated_at preservation never require ACCESS EXCLUSIVE table locks.
    const targetClient = typeof targetPool.connect === 'function' ? await targetPool.connect() : null;
    const runTargetQuery = (sql, params) => (targetClient ? targetClient.query(sql, params) : targetPool.query(sql, params));
    try {
      if (targetClient) {
        await runTargetQuery('BEGIN');
      }
      await runTargetQuery(`SET LOCAL app.skip_change_log = 'on'`).catch(() => {});
      await runTargetQuery(`SET LOCAL app.preserve_updated_at = 'on'`).catch(() => {});

      for (const { values, placeholders } of preparedBatches) {
        await runTargetQuery(
          `INSERT INTO transactions (
             id, date, manual_date, amount, type, company, person, notes, payment_method,
             location, recorded_by, bank, slip, breakdown, is_synced, is_settlement,
             client_id, created_at, updated_at
           ) VALUES ${placeholders.join(', ')}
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
             slip = COALESCE(EXCLUDED.slip, transactions.slip),
             breakdown = EXCLUDED.breakdown,
             is_settlement = EXCLUDED.is_settlement,
             client_id = EXCLUDED.client_id,
             updated_at = EXCLUDED.updated_at`,
          values
        );
      }

      await runTargetQuery(
        `SELECT setval(pg_get_serial_sequence('transactions', 'id'), COALESCE((SELECT MAX(id) FROM transactions), 1), true)`
      );
      const maxChangeRes = await primaryPool.query(
        `SELECT COALESCE(MAX(change_id), 0)::BIGINT AS max_change_id FROM transaction_change_log`
      ).catch(() => ({ rows: [{ max_change_id: 0 }] }));
      const maxChangeId = Number(maxChangeRes.rows?.[0]?.max_change_id) || 0;
      if (maxChangeId > 0) {
        await runTargetQuery(
          `SELECT setval(pg_get_serial_sequence('transaction_change_log', 'change_id'), GREATEST(COALESCE((SELECT MAX(change_id) FROM transaction_change_log), 0), $1), true)`,
          [maxChangeId]
        ).catch(() => {});
      }

      if (targetClient) {
        await runTargetQuery('COMMIT');
      }
    } catch (err) {
      if (targetClient) {
        await runTargetQuery('ROLLBACK').catch(() => {});
      }
      throw err;
    } finally {
      if (targetClient) targetClient.release();
    }

    // Verify exact row count & monetary sum on Archive DB before deleting from Neon.
    const [srcVerify, dstVerifyRes] = await Promise.all([
      primaryPool.query(
        `SELECT COUNT(*)::BIGINT AS cnt, ROUND(COALESCE(SUM(amount), 0)::numeric, 2)::TEXT AS total
         FROM transactions WHERE id = ANY($1::int[])`,
        [archivedIds]
      ),
      targetPool.query(
        `SELECT COUNT(*)::BIGINT AS cnt, ROUND(COALESCE(SUM(amount), 0)::numeric, 2)::TEXT AS total
         FROM transactions WHERE id = ANY($1::int[])`,
        [archivedIds]
      ),
    ]);
    dstVerify = dstVerifyRes;

    if (
      srcVerify.rows[0].cnt !== dstVerify.rows[0].cnt ||
      srcVerify.rows[0].total !== dstVerify.rows[0].total
    ) {
      throw new Error(
        `Archive verification mismatch before Neon cleanup: source=${JSON.stringify(srcVerify.rows[0])}, archive=${JSON.stringify(dstVerify.rows[0])}`
      );
    }

    // Delete archived rows from Neon inside a single transaction while setting session-local
    // app.skip_change_log = 'on' (so connected APKs do NOT treat archived rows as deleted),
    // leaving cash_note_inventory triggers ON so Neon Vault decrements by the exact amount moved to Aiven.
    await lockClient.query('BEGIN');
    await lockClient.query(`SET LOCAL app.skip_change_log = 'on'`);
    await lockClient.query('DELETE FROM transactions WHERE id = ANY($1::int[])', [archivedIds]);
    await lockClient.query('COMMIT');
  } catch (err) {
    await lockClient.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (lockHeld) {
      await lockClient.query(`SELECT pg_advisory_unlock(91827364)`).catch(() => {});
    }
    lockClient.release();
  }

  // Reclaim dead tuple visibility/stats without an ACCESS EXCLUSIVE table lock.
  await primaryPool.query('VACUUM ANALYZE transactions').catch(() => {});

  dbManager.invalidateDateBoundsCache();
  if (cacheStore) {
    await cacheStore.bumpTxEpoch().catch(() => {});
  }

  return {
    ok: true,
    dryRun: false,
    archivedCount: archivedIds.length,
    totalAmount: dstVerify.rows[0].total,
    uploadedSlips,
    rangeStart,
    rangeEnd,
    targetArchive: targetEntry.label,
    neonSizeMbAfter: Number((await getDbSizeMb(primaryPool)).toFixed(2)),
    archiveSizeMbAfter: Number((await getDbSizeMb(targetPool)).toFixed(2)),
  };
}

module.exports = {
  archiveTransactionsToAiven,
  getClosedMonthCutoffIso,
  getMonthRangeIso,
};
