import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Pool } = require('./node_modules/pg');
const { ensureDatabaseSchema } = require('./dbSchema');
const { parseDatabaseUrls } = require('./multiDb');

function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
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

function createPool(connectionString) {
  const url = new URL(connectionString);
  url.searchParams.delete('sslmode');
  return new Pool({
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: false },
    max: 4,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 20_000,
    keepAlive: true,
  });
}

async function syncTargetDatabase(sourcePool, targetPool, label) {
  console.log(`\n🔄 Syncing primary -> ${label}...`);
  await ensureDatabaseSchema(targetPool, { label });

  // Disable transaction triggers on target during full bulk reconciliation
  // so copied vault counts and timestamps remain identical.
  await targetPool.query('DROP TRIGGER IF EXISTS log_transactions_change ON transactions');
  await targetPool.query('DROP TRIGGER IF EXISTS cash_note_inventory_transaction_sync ON transactions');
  await targetPool.query('DROP TRIGGER IF EXISTS cash_note_inventory_user_transaction_sync ON transactions');
  await targetPool.query('DROP TRIGGER IF EXISTS touch_transactions_updated_at ON transactions');

  const users = await sourcePool.query(
    `SELECT id, email, password_hash, firebase_uid, display_name, is_admin, created_at FROM app_users`
  );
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

  const settings = await sourcePool.query(`SELECT key, value, updated_at FROM app_settings`);
  for (const s of settings.rows) {
    await targetPool.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
      [s.key, JSON.stringify(s.value), s.updated_at]
    );
  }

  let lastId = 0;
  let totalTx = 0;
  const sourceIds = [];
  while (true) {
    const batch = await sourcePool.query(
      `SELECT id, date, manual_date, amount, type, company, person, notes, payment_method,
              location, recorded_by, bank, slip, breakdown, is_synced, is_settlement,
              client_id, created_at, updated_at
       FROM transactions
       WHERE id > $1
       ORDER BY id ASC
       LIMIT 250`,
      [lastId]
    );
    if (batch.rowCount === 0) break;

    const values = [];
    const placeholders = [];
    for (const tx of batch.rows) {
      sourceIds.push(Number(tx.id));
      const base = values.length;
      const breakdownJson = typeof tx.breakdown === 'string'
        ? tx.breakdown
        : JSON.stringify(tx.breakdown || {});
      values.push(
        tx.id, tx.date, tx.manual_date, tx.amount, tx.type, tx.company, tx.person, tx.notes,
        tx.payment_method, tx.location, tx.recorded_by, tx.bank, tx.slip, breakdownJson,
        tx.is_synced ?? true, tx.is_settlement ?? false, tx.client_id,
        tx.created_at || tx.updated_at || new Date(), tx.updated_at || new Date()
      );
      placeholders.push(
        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13}, $${base + 14}::jsonb, $${base + 15}, $${base + 16}, $${base + 17}, $${base + 18}, $${base + 19})`
      );
      totalTx += 1;
      lastId = Number(tx.id);
    }

    await targetPool.query(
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
         slip = EXCLUDED.slip,
         breakdown = EXCLUDED.breakdown,
         is_settlement = EXCLUDED.is_settlement,
         client_id = EXCLUDED.client_id,
         updated_at = EXCLUDED.updated_at`,
      values
    );
  }

  // Remove any transactions deleted on primary.
  if (sourceIds.length > 0) {
    await targetPool.query(`DELETE FROM transactions WHERE NOT (id = ANY($1::int[]))`, [sourceIds]);
  }

  // Copy authoritative vault snapshots.
  const vaultRows = await sourcePool.query(`SELECT denomination, note_count, updated_at FROM cash_note_inventory`);
  for (const v of vaultRows.rows) {
    await targetPool.query(
      `INSERT INTO cash_note_inventory (denomination, note_count, updated_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (denomination) DO UPDATE SET note_count = EXCLUDED.note_count, updated_at = EXCLUDED.updated_at`,
      [v.denomination, v.note_count, v.updated_at]
    );
  }

  await targetPool.query(`DELETE FROM cash_note_inventory_by_user`);
  const userVaultRows = await sourcePool.query(`SELECT owner_key, denomination, note_count, updated_at FROM cash_note_inventory_by_user`);
  for (const uv of userVaultRows.rows) {
    await targetPool.query(
      `INSERT INTO cash_note_inventory_by_user (owner_key, denomination, note_count, updated_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (owner_key, denomination) DO UPDATE SET note_count = EXCLUDED.note_count, updated_at = EXCLUDED.updated_at`,
      [uv.owner_key, uv.denomination, uv.note_count, uv.updated_at]
    );
  }

  await targetPool.query(`SELECT setval(pg_get_serial_sequence('transactions', 'id'), COALESCE((SELECT MAX(id) FROM transactions), 1), true)`);
  // Re-attach triggers via shared schema setup.
  await ensureDatabaseSchema(targetPool, { label });

  const [srcSum, dstSum] = await Promise.all([
    sourcePool.query(`SELECT count(*)::TEXT AS cnt, round(COALESCE(sum(amount), 0)::numeric, 2)::TEXT AS total FROM transactions`),
    targetPool.query(`SELECT count(*)::TEXT AS cnt, round(COALESCE(sum(amount), 0)::numeric, 2)::TEXT AS total FROM transactions`),
  ]);

  console.log(`✅ [${label}] Synced ${totalTx} transactions. Source=${JSON.stringify(srcSum.rows[0])}, Target=${JSON.stringify(dstSum.rows[0])}`);
  if (srcSum.rows[0].cnt !== dstSum.rows[0].cnt || srcSum.rows[0].total !== dstSum.rows[0].total) {
    throw new Error(`[${label}] Hisab mismatch after sync!`);
  }
}

async function main() {
  loadDotEnv();
  const backupRaw = [process.env.BACKUP_DATABASE_URLS, process.env.SECONDARY_DATABASE_URL].filter(Boolean).join(',');
  const { primary, backups } = parseDatabaseUrls(process.env.DATABASE_URL, backupRaw);
  if (!primary) throw new Error('DATABASE_URL is required.');
  if (backups.length === 0) {
    console.log('ℹ️ No BACKUP_DATABASE_URLS configured. Add comma-separated backup PostgreSQL URLs to sync.');
    return;
  }

  const sourcePool = createPool(primary);
  try {
    await sourcePool.query('SELECT 1');
    for (let i = 0; i < backups.length; i += 1) {
      const targetPool = createPool(backups[i]);
      try {
        await syncTargetDatabase(sourcePool, targetPool, `backup-${i + 1}`);
      } finally {
        await targetPool.end();
      }
    }
    console.log('\n🎉 All backup databases are 100% synced and verified!');
  } finally {
    await sourcePool.end();
  }
}

main().catch((err) => {
  console.error('❌ Database sync failed:', err);
  process.exit(1);
});
