import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Pool } = require('./node_modules/pg');

const CLOUDINARY_CLOUD_NAME = process.env.CLOUDINARY_CLOUD_NAME || 'jbxm7dax';
const CLOUDINARY_UPLOAD_PRESET = process.env.CLOUDINARY_UPLOAD_PRESET || 'ali_slip';

function loadDotEnvIfPresent() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

function createPgPool(connectionString) {
  const url = new URL(connectionString);
  url.searchParams.delete('sslmode');
  const pool = new Pool({
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: false },
    max: 4,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 30_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 5_000,
  });
  pool.on('error', (err) => {
    console.warn('⚠️ PG pool idle client warning:', err?.message || err);
  });
  return pool;
}

async function queryWithRetry(pool, sql, params = [], attempts = 3) {
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await pool.query(sql, params);
    } catch (err) {
      const msg = String(err?.message || '');
      const transient = /timeout|terminated|ECONNRESET|ETIMEDOUT|57P01/i.test(msg);
      if (!transient || i === attempts) throw err;
      console.warn(`⚠️ Transient DB error (attempt ${i}/${attempts}), retrying: ${msg}`);
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}

function dataUriToUploadPart(dataUri, txId) {
  const match = /^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.+)$/i.exec(dataUri);
  if (!match) {
    return { payload: dataUri, filename: `slip-${txId}`, sizeMb: (Buffer.byteLength(dataUri) / (1024 * 1024)).toFixed(2) };
  }
  const mime = match[1] || 'application/octet-stream';
  const buffer = Buffer.from(match[2], 'base64');
  const ext = mime.includes('pdf') ? 'pdf' : (mime.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
  return {
    payload: new Blob([buffer], { type: mime }),
    filename: `slip-${txId}.${ext}`,
    sizeMb: (buffer.length / (1024 * 1024)).toFixed(2),
  };
}

async function uploadDataSlipToCloudinary(dataUri, txId) {
  const { payload, filename, sizeMb } = dataUriToUploadPart(dataUri, txId);
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const formData = new FormData();
      if (typeof payload === 'string') formData.append('file', payload);
      else formData.append('file', payload, filename);
      formData.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 120_000);
      try {
        const res = await fetch(`https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD_NAME}/auto/upload`, {
          method: 'POST',
          body: formData,
          signal: controller.signal,
        });
        if (res.ok) {
          const body = await res.json();
          if (body?.secure_url) return body.secure_url;
        } else {
          const errText = await res.text().catch(() => '');
          console.warn(`⚠️ Cloudinary upload failed for tx #${txId} (${sizeMb} MB, attempt ${attempt}, status ${res.status}): ${errText.slice(0, 200)}`);
          if (res.status === 400 && /file size too large/i.test(errText)) {
            return null;
          }
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      console.warn(`⚠️ Cloudinary network error for tx #${txId} (${sizeMb} MB, attempt ${attempt}): ${err?.message || err}`);
    }
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    }
  }
  return null;
}

async function createTargetTablesWithoutTriggers(targetPool) {
  await targetPool.query(`
    CREATE TABLE IF NOT EXISTS transactions (
      id SERIAL PRIMARY KEY,
      date TEXT,
      manual_date TEXT,
      amount NUMERIC,
      type TEXT,
      company TEXT,
      person TEXT,
      notes TEXT,
      payment_method TEXT,
      location TEXT,
      recorded_by TEXT,
      bank TEXT,
      slip TEXT,
      breakdown JSONB DEFAULT '{}'::jsonb,
      is_synced BOOLEAN DEFAULT TRUE,
      is_settlement BOOLEAN DEFAULT FALSE,
      client_id TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await targetPool.query(`
    CREATE TABLE IF NOT EXISTS transaction_change_log (
      change_id BIGSERIAL PRIMARY KEY,
      transaction_id BIGINT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('add', 'update', 'delete')),
      changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await targetPool.query(`
    CREATE TABLE IF NOT EXISTS app_users (
      id UUID PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      firebase_uid TEXT UNIQUE,
      display_name TEXT,
      is_admin BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await targetPool.query(`
    CREATE TABLE IF NOT EXISTS app_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await targetPool.query(`
    CREATE TABLE IF NOT EXISTS cash_note_inventory (
      denomination INTEGER PRIMARY KEY CHECK (denomination IN (500, 200, 100, 50, 20, 10, 1)),
      note_count BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await targetPool.query(`
    CREATE TABLE IF NOT EXISTS cash_note_inventory_by_user (
      owner_key TEXT NOT NULL CHECK (owner_key <> ''),
      denomination INTEGER NOT NULL CHECK (denomination IN (500, 200, 100, 50, 20, 10, 1)),
      note_count BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (owner_key, denomination)
    )
  `);

  await targetPool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

async function installTargetIndexesAndTriggers(targetPool) {
  await targetPool.query(`CREATE INDEX IF NOT EXISTS transactions_updated_at_idx ON transactions(updated_at DESC)`);
  await targetPool.query(`CREATE INDEX IF NOT EXISTS transactions_recorded_by_idx ON transactions(recorded_by)`);
  await targetPool.query(`CREATE INDEX IF NOT EXISTS transactions_date_idx ON transactions(date DESC)`);
  await targetPool.query(`CREATE INDEX IF NOT EXISTS transactions_payment_method_idx ON transactions(payment_method)`);
  await targetPool.query(`CREATE INDEX IF NOT EXISTS transactions_company_idx ON transactions(company)`);
  await targetPool.query(`CREATE INDEX IF NOT EXISTS transaction_change_log_cursor_idx ON transaction_change_log(change_id ASC)`);
  await targetPool.query(`CREATE INDEX IF NOT EXISTS app_sessions_user_id_idx ON app_sessions(user_id)`);
  await targetPool.query(`CREATE INDEX IF NOT EXISTS cash_note_inventory_by_user_updated_at_idx ON cash_note_inventory_by_user(updated_at DESC)`);

  await targetPool.query(`
    CREATE OR REPLACE FUNCTION app_touch_transaction_updated_at()
    RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      NEW.updated_at = CURRENT_TIMESTAMP;
      RETURN NEW;
    END;
    $$
  `);
  await targetPool.query(`DROP TRIGGER IF EXISTS touch_transactions_updated_at ON transactions`);
  await targetPool.query(`
    CREATE TRIGGER touch_transactions_updated_at
    BEFORE INSERT OR UPDATE ON transactions
    FOR EACH ROW EXECUTE FUNCTION app_touch_transaction_updated_at()
  `);

  await targetPool.query(`
    CREATE OR REPLACE FUNCTION app_log_transaction_change()
    RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        INSERT INTO transaction_change_log (transaction_id, action) VALUES (NEW.id, 'add');
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        INSERT INTO transaction_change_log (transaction_id, action) VALUES (NEW.id, 'update');
        RETURN NEW;
      ELSE
        INSERT INTO transaction_change_log (transaction_id, action) VALUES (OLD.id, 'delete');
        RETURN OLD;
      END IF;
    END;
    $$
  `);
  await targetPool.query(`DROP TRIGGER IF EXISTS log_transactions_change ON transactions`);
  await targetPool.query(`
    CREATE TRIGGER log_transactions_change
    AFTER INSERT OR UPDATE OR DELETE ON transactions
    FOR EACH ROW EXECUTE FUNCTION app_log_transaction_change()
  `);

  await targetPool.query(`
    CREATE OR REPLACE FUNCTION app_apply_cash_note_inventory(
      p_payment_method TEXT, p_type TEXT, p_breakdown JSONB, p_multiplier INTEGER DEFAULT 1
    ) RETURNS VOID LANGUAGE plpgsql AS $$
    DECLARE direction INTEGER;
    BEGIN
      IF COALESCE(lower(p_payment_method), '') <> 'cash' THEN RETURN; END IF;
      direction := CASE lower(COALESCE(p_type, '')) WHEN 'credit' THEN 1 WHEN 'debit' THEN -1 ELSE 0 END;
      IF direction = 0 OR p_breakdown IS NULL OR jsonb_typeof(p_breakdown) <> 'object' THEN RETURN; END IF;
      INSERT INTO cash_note_inventory (denomination, note_count, updated_at)
      SELECT entry.key::INTEGER, entry.value::BIGINT * direction * p_multiplier, CURRENT_TIMESTAMP
      FROM jsonb_each_text(COALESCE(p_breakdown, '{}'::jsonb)) AS entry(key, value)
      WHERE entry.key ~ '^(500|200|100|50|20|10|1)$' AND entry.value ~ '^[+-]?[0-9]+$'
      ON CONFLICT (denomination) DO UPDATE
      SET note_count = cash_note_inventory.note_count + EXCLUDED.note_count, updated_at = CURRENT_TIMESTAMP;
    END;
    $$
  `);

  await targetPool.query(`
    CREATE OR REPLACE FUNCTION app_sync_cash_note_inventory_trigger()
    RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        PERFORM app_apply_cash_note_inventory(NEW.payment_method, NEW.type, NEW.breakdown, 1);
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        PERFORM app_apply_cash_note_inventory(OLD.payment_method, OLD.type, OLD.breakdown, -1);
        PERFORM app_apply_cash_note_inventory(NEW.payment_method, NEW.type, NEW.breakdown, 1);
        RETURN NEW;
      ELSIF TG_OP = 'DELETE' THEN
        PERFORM app_apply_cash_note_inventory(OLD.payment_method, OLD.type, OLD.breakdown, -1);
        RETURN OLD;
      END IF;
      RETURN NULL;
    END;
    $$
  `);
  await targetPool.query(`DROP TRIGGER IF EXISTS cash_note_inventory_transaction_sync ON transactions`);
  await targetPool.query(`
    CREATE TRIGGER cash_note_inventory_transaction_sync
    AFTER INSERT OR UPDATE OR DELETE ON transactions
    FOR EACH ROW EXECUTE FUNCTION app_sync_cash_note_inventory_trigger()
  `);

  await targetPool.query(`
    CREATE OR REPLACE FUNCTION app_cash_inventory_owner_key(p_recorded_by TEXT)
    RETURNS TEXT LANGUAGE SQL IMMUTABLE AS $$
      SELECT regexp_replace(lower(trim(COALESCE(p_recorded_by, ''))), '[^a-z0-9@.]', '', 'g')
    $$
  `);

  await targetPool.query(`
    CREATE OR REPLACE FUNCTION app_apply_user_cash_note_inventory(
      p_recorded_by TEXT, p_payment_method TEXT, p_type TEXT, p_breakdown JSONB, p_multiplier INTEGER DEFAULT 1
    ) RETURNS VOID LANGUAGE plpgsql AS $$
    DECLARE
      v_owner_key TEXT := app_cash_inventory_owner_key(p_recorded_by);
      direction INTEGER;
    BEGIN
      IF v_owner_key = '' OR COALESCE(lower(p_payment_method), '') <> 'cash' THEN RETURN; END IF;
      direction := CASE lower(COALESCE(p_type, '')) WHEN 'credit' THEN 1 WHEN 'debit' THEN -1 ELSE 0 END;
      IF direction = 0 OR p_breakdown IS NULL OR jsonb_typeof(p_breakdown) <> 'object' THEN RETURN; END IF;
      INSERT INTO cash_note_inventory_by_user (owner_key, denomination, note_count, updated_at)
      SELECT v_owner_key, entry.key::INTEGER, entry.value::BIGINT * direction * p_multiplier, CURRENT_TIMESTAMP
      FROM jsonb_each_text(COALESCE(p_breakdown, '{}'::jsonb)) AS entry(key, value)
      WHERE entry.key ~ '^(500|200|100|50|20|10|1)$' AND entry.value ~ '^[+-]?[0-9]+$'
      ON CONFLICT (owner_key, denomination) DO UPDATE
      SET note_count = cash_note_inventory_by_user.note_count + EXCLUDED.note_count, updated_at = CURRENT_TIMESTAMP;
    END;
    $$
  `);

  await targetPool.query(`
    CREATE OR REPLACE FUNCTION app_sync_user_cash_note_inventory_trigger()
    RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        PERFORM app_apply_user_cash_note_inventory(NEW.recorded_by, NEW.payment_method, NEW.type, NEW.breakdown, 1);
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        PERFORM app_apply_user_cash_note_inventory(OLD.recorded_by, OLD.payment_method, OLD.type, OLD.breakdown, -1);
        PERFORM app_apply_user_cash_note_inventory(NEW.recorded_by, NEW.payment_method, NEW.type, NEW.breakdown, 1);
        RETURN NEW;
      ELSIF TG_OP = 'DELETE' THEN
        PERFORM app_apply_user_cash_note_inventory(OLD.recorded_by, OLD.payment_method, OLD.type, OLD.breakdown, -1);
        RETURN OLD;
      END IF;
      RETURN NULL;
    END;
    $$
  `);
  await targetPool.query(`DROP TRIGGER IF EXISTS cash_note_inventory_user_transaction_sync ON transactions`);
  await targetPool.query(`
    CREATE TRIGGER cash_note_inventory_user_transaction_sync
    AFTER INSERT OR UPDATE OR DELETE ON transactions
    FOR EACH ROW EXECUTE FUNCTION app_sync_user_cash_note_inventory_trigger()
  `);
}

async function getAuditSnapshot(pool) {
  const txSummary = await pool.query(`
    SELECT
      count(*)::BIGINT AS total_rows,
      round(COALESCE(sum(amount) FILTER (WHERE lower(type) = 'credit'), 0)::numeric, 2)::TEXT AS total_credit,
      round(COALESCE(sum(amount) FILTER (WHERE lower(type) = 'debit'), 0)::numeric, 2)::TEXT AS total_debit,
      count(*) FILTER (WHERE slip LIKE 'data:%')::BIGINT AS base64_slips
    FROM transactions
  `);
  const vault = await pool.query(`
    SELECT denomination, note_count::TEXT AS note_count
    FROM cash_note_inventory
    ORDER BY denomination DESC
  `);
  const userVault = await pool.query(`
    SELECT count(*)::BIGINT AS rows, COALESCE(sum(note_count), 0)::TEXT AS total_notes
    FROM cash_note_inventory_by_user
  `);
  const users = await pool.query(`SELECT count(*)::BIGINT AS cnt FROM app_users`);
  const settings = await pool.query(`SELECT count(*)::BIGINT AS cnt FROM app_settings`);
  const dbSize = await pool.query(`SELECT pg_size_pretty(pg_database_size(current_database())) AS size`);
  return {
    transactions: txSummary.rows[0],
    vault: vault.rows,
    userVault: userVault.rows[0],
    users: users.rows[0].cnt,
    settings: settings.rows[0].cnt,
    dbSize: dbSize.rows[0].size,
  };
}

async function main() {
  loadDotEnvIfPresent();
  const sourceUrl = process.env.SOURCE_DATABASE_URL || '';
  const targetUrl = process.env.TARGET_DATABASE_URL || '';
  if (!sourceUrl || !targetUrl) {
    console.error('Set SOURCE_DATABASE_URL (Aiven) and TARGET_DATABASE_URL (Neon) in .env or environment.');
    process.exit(1);
  }
  if (sourceUrl === targetUrl) {
    console.error('SOURCE_DATABASE_URL and TARGET_DATABASE_URL must be different.');
    process.exit(1);
  }

  const sourcePool = createPgPool(sourceUrl);
  const targetPool = createPgPool(targetUrl);

  try {
    await sourcePool.query('SELECT 1');
    await targetPool.query('SELECT 1');
    console.log('✅ Connected to both Source (Aiven) and Target (Neon).');

    await createTargetTablesWithoutTriggers(targetPool);

    // 1. Migrate app_users
    const users = await sourcePool.query(`SELECT id, email, password_hash, firebase_uid, display_name, is_admin, created_at FROM app_users`);
    for (const u of users.rows) {
      await targetPool.query(
        `INSERT INTO app_users (id, email, password_hash, firebase_uid, display_name, is_admin, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
           email = EXCLUDED.email,
           firebase_uid = EXCLUDED.firebase_uid,
           display_name = EXCLUDED.display_name,
           is_admin = EXCLUDED.is_admin`,
        [u.id, u.email, u.password_hash, u.firebase_uid, u.display_name, u.is_admin, u.created_at]
      );
    }
    console.log(`✅ Migrated ${users.rowCount} app_users.`);

    // 2. Migrate app_settings
    const settings = await sourcePool.query(`SELECT key, value, updated_at FROM app_settings`);
    for (const s of settings.rows) {
      await targetPool.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
        [s.key, JSON.stringify(s.value), s.updated_at]
      );
    }
    console.log(`✅ Migrated ${settings.rowCount} app_settings.`);

    // 3. Migrate cash_note_inventory & cash_note_inventory_by_user
    const vaultRows = await sourcePool.query(`SELECT denomination, note_count, updated_at FROM cash_note_inventory`);
    for (const v of vaultRows.rows) {
      await targetPool.query(
        `INSERT INTO cash_note_inventory (denomination, note_count, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (denomination) DO UPDATE SET note_count = EXCLUDED.note_count, updated_at = EXCLUDED.updated_at`,
        [v.denomination, v.note_count, v.updated_at]
      );
    }
    const userVaultRows = await sourcePool.query(`SELECT owner_key, denomination, note_count, updated_at FROM cash_note_inventory_by_user`);
    for (const uv of userVaultRows.rows) {
      await targetPool.query(
        `INSERT INTO cash_note_inventory_by_user (owner_key, denomination, note_count, updated_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (owner_key, denomination) DO UPDATE SET note_count = EXCLUDED.note_count, updated_at = EXCLUDED.updated_at`,
        [uv.owner_key, uv.denomination, uv.note_count, uv.updated_at]
      );
    }
    console.log(`✅ Migrated vault (${vaultRows.rowCount} global, ${userVaultRows.rowCount} user rows).`);

    // 4a. Fast-migrate all non-base64 transactions in 250-row batches
    const srcColsRes = await sourcePool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'transactions'`
    );
    const srcCols = new Set(srcColsRes.rows.map((r) => r.column_name));
    const desiredCols = [
      'id', 'date', 'manual_date', 'amount', 'type', 'company', 'person', 'notes', 'payment_method',
      'location', 'recorded_by', 'bank', 'slip', 'breakdown', 'is_synced', 'is_settlement',
      'client_id', 'created_at', 'updated_at',
    ];
    const selectCols = desiredCols.filter((c) => srcCols.has(c));

    let lastId = 0;
    let migratedTx = 0;

    while (true) {
      const batch = await sourcePool.query(
        `SELECT ${selectCols.join(', ')}
         FROM transactions
         WHERE id > $1 AND (slip IS NULL OR slip NOT LIKE 'data:%')
         ORDER BY id ASC
         LIMIT 250`,
        [lastId]
      );
      if (batch.rowCount === 0) break;

      const values = [];
      const placeholders = [];
      for (const tx of batch.rows) {
        const breakdownJson = typeof tx.breakdown === 'string'
          ? tx.breakdown
          : JSON.stringify(tx.breakdown || {});
        const createdAt = tx.created_at || tx.updated_at || new Date();
        const updatedAt = tx.updated_at || createdAt;

        const base = values.length;
        values.push(
          tx.id, tx.date ?? null, tx.manual_date ?? null, tx.amount ?? null, tx.type ?? null,
          tx.company ?? null, tx.person ?? null, tx.notes ?? null, tx.payment_method ?? null,
          tx.location ?? null, tx.recorded_by ?? null, tx.bank ?? null, tx.slip ?? null,
          breakdownJson, tx.is_synced ?? true, tx.is_settlement ?? false,
          tx.client_id ?? null, createdAt, updatedAt
        );
        placeholders.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}::jsonb, $${base + 15}, $${base + 16}, $${base + 17}, $${base + 18}, $${base + 19})`
        );
        migratedTx += 1;
        lastId = Number(tx.id);
      }

      await targetPool.query(
        `INSERT INTO transactions (
           id, date, manual_date, amount, type, company, person, notes, payment_method,
           location, recorded_by, bank, slip, breakdown, is_synced, is_settlement,
           client_id, created_at, updated_at
         ) VALUES ${placeholders.join(', ')}
         ON CONFLICT (id) DO NOTHING`,
        values
      );
      console.log(`📦 Migrated ${migratedTx} standard transactions (lastId=${lastId})...`);
    }

    // 4b. Migrate legacy base64-slip transactions one-by-one (upload to Cloudinary first)
    const dataIdsRes = await sourcePool.query(
      `SELECT id FROM transactions WHERE slip LIKE 'data:%' ORDER BY id ASC`
    );
    const dataIds = dataIdsRes.rows.map((r) => Number(r.id));
    let uploadedSlips = 0;
    const failedSlips = [];
    console.log(`☁️  Processing ${dataIds.length} legacy base64 slip transactions...`);

    for (let i = 0; i < dataIds.length; i += 1) {
      const txId = dataIds[i];
      const existingDst = await queryWithRetry(
        targetPool,
        `SELECT slip FROM transactions WHERE id = $1`,
        [txId]
      );
      if (existingDst.rowCount > 0 && typeof existingDst.rows[0].slip === 'string' && !existingDst.rows[0].slip.startsWith('data:')) {
        console.log(`⏭️  [${i + 1}/${dataIds.length}] tx #${txId} already migrated with hosted slip.`);
        continue;
      }

      const rowRes = await queryWithRetry(
        sourcePool,
        `SELECT ${selectCols.join(', ')} FROM transactions WHERE id = $1`,
        [txId]
      );
      if (rowRes.rowCount === 0) continue;
      const tx = rowRes.rows[0];

      let finalSlip = tx.slip;
      if (typeof finalSlip === 'string' && finalSlip.startsWith('data:')) {
        const uploadedUrl = await uploadDataSlipToCloudinary(finalSlip, tx.id);
        if (uploadedUrl) {
          finalSlip = uploadedUrl;
          uploadedSlips += 1;
          console.log(`☁️  [${i + 1}/${dataIds.length}] tx #${tx.id} uploaded -> ${uploadedUrl}`);
        } else {
          failedSlips.push(tx.id);
          console.warn(`⚠️  [${i + 1}/${dataIds.length}] tx #${tx.id} kept original slip (upload failed).`);
        }
      }

      const breakdownJson = typeof tx.breakdown === 'string'
        ? tx.breakdown
        : JSON.stringify(tx.breakdown || {});
      const createdAt = tx.created_at || tx.updated_at || new Date();
      const updatedAt = tx.updated_at || createdAt;

      await queryWithRetry(
        targetPool,
        `INSERT INTO transactions (
           id, date, manual_date, amount, type, company, person, notes, payment_method,
           location, recorded_by, bank, slip, breakdown, is_synced, is_settlement,
           client_id, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17, $18, $19)
         ON CONFLICT (id) DO UPDATE SET slip = EXCLUDED.slip`,
        [
          tx.id, tx.date ?? null, tx.manual_date ?? null, tx.amount ?? null, tx.type ?? null,
          tx.company ?? null, tx.person ?? null, tx.notes ?? null, tx.payment_method ?? null,
          tx.location ?? null, tx.recorded_by ?? null, tx.bank ?? null, finalSlip ?? null,
          breakdownJson, tx.is_synced ?? true, tx.is_settlement ?? false,
          tx.client_id ?? null, createdAt, updatedAt,
        ]
      );
    }

    // 5. Migrate transaction_change_log
    let lastChangeId = 0;
    let migratedLogs = 0;
    while (true) {
      const logBatch = await sourcePool.query(
        `SELECT change_id, transaction_id, action, changed_at
         FROM transaction_change_log
         WHERE change_id > $1
         ORDER BY change_id ASC
         LIMIT 500`,
        [lastChangeId]
      );
      if (logBatch.rowCount === 0) break;
      const logValues = [];
      const logPlaceholders = [];
      for (const l of logBatch.rows) {
        const base = logValues.length;
        logValues.push(l.change_id, l.transaction_id, l.action, l.changed_at);
        logPlaceholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`);
        migratedLogs += 1;
        lastChangeId = Number(l.change_id);
      }
      await targetPool.query(
        `INSERT INTO transaction_change_log (change_id, transaction_id, action, changed_at)
         VALUES ${logPlaceholders.join(', ')}
         ON CONFLICT (change_id) DO NOTHING`,
        logValues
      );
    }
    console.log(`✅ Migrated ${migratedLogs} transaction_change_log entries.`);

    // 6. Sync sequences & install indexes/triggers
    await targetPool.query(`SELECT setval(pg_get_serial_sequence('transactions', 'id'), COALESCE((SELECT MAX(id) FROM transactions), 1), true)`);
    await targetPool.query(`SELECT setval(pg_get_serial_sequence('transaction_change_log', 'change_id'), COALESCE((SELECT MAX(change_id) FROM transaction_change_log), 1), true)`);
    await installTargetIndexesAndTriggers(targetPool);

    // 7. Full Hisab Verification Audit
    const srcAudit = await getAuditSnapshot(sourcePool);
    const dstAudit = await getAuditSnapshot(targetPool);

    console.log('\n📊 HISAB VERIFICATION AUDIT:');
    console.log('Source (Aiven):', JSON.stringify(srcAudit, null, 2));
    console.log('Target (Neon): ', JSON.stringify(dstAudit, null, 2));
    console.log(`☁️  Cloudinary slips uploaded: ${uploadedSlips}, failed: ${failedSlips.length}`);
    if (failedSlips.length > 0) {
      console.warn('⚠️  Slips kept as base64 because Cloudinary upload failed for tx IDs:', failedSlips.join(', '));
    }

    const match =
      srcAudit.transactions.total_rows === dstAudit.transactions.total_rows &&
      srcAudit.transactions.total_credit === dstAudit.transactions.total_credit &&
      srcAudit.transactions.total_debit === dstAudit.transactions.total_debit &&
      JSON.stringify(srcAudit.vault) === JSON.stringify(dstAudit.vault) &&
      JSON.stringify(srcAudit.userVault) === JSON.stringify(dstAudit.userVault) &&
      srcAudit.users === dstAudit.users &&
      srcAudit.settings === dstAudit.settings;

    if (!match) {
      console.error('❌ MISMATCH DETECTED between Source and Target! Do NOT switch DATABASE_URL until checked.');
      process.exitCode = 1;
    } else {
      console.log('✅ 100% HISAB MATCH VERIFIED! Target DB size:', dstAudit.dbSize);
    }
  } finally {
    await sourcePool.end();
    await targetPool.end();
  }
}

main().catch((err) => {
  console.error('❌ Migration failed:', err);
  process.exit(1);
});
