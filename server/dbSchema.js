async function isDatabaseReadOnly(pool) {
  try {
    const res = await pool.query(`SELECT current_setting('transaction_read_only', true) AS ro`);
    return String(res.rows[0]?.ro || '').toLowerCase() === 'on';
  } catch {
    return false;
  }
}

const CURRENT_SCHEMA_VERSION = 'v3';

async function ensureDatabaseSchema(pool, options = {}) {
  const label = options.label || 'primary';
  const existingTables = await pool.query(`
    SELECT
      to_regclass('public.transactions') AS transactions_table,
      to_regclass('public.app_users') AS app_users_table,
      to_regclass('public.app_settings') AS app_settings_table
  `);
  const hasCoreTables = Boolean(existingTables.rows[0]?.transactions_table && existingTables.rows[0]?.app_users_table);
  if (hasCoreTables && (await isDatabaseReadOnly(pool))) {
    console.warn(`[${label}] PostgreSQL is in read-only mode; skipping startup DDL/seed writes so read endpoints remain available.`);
    return;
  }

  const forceSchema = process.env.FORCE_SCHEMA_SYNC === 'true' || process.env.FORCE_REBUILD_INVENTORY === 'true';
  if (hasCoreTables && existingTables.rows[0]?.app_settings_table && !forceSchema) {
    try {
      const verRes = await pool.query(`SELECT value FROM app_settings WHERE key = 'schema_version' LIMIT 1`);
      if (verRes.rows[0]?.value === CURRENT_SCHEMA_VERSION) {
        return;
      }
    } catch {
      // Proceed with schema ensure below
    }
  }

  await pool.query(`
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
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    ALTER TABLE transactions
      ADD COLUMN IF NOT EXISTS manual_date TEXT,
      ADD COLUMN IF NOT EXISTS bank TEXT,
      ADD COLUMN IF NOT EXISTS breakdown JSONB DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS is_synced BOOLEAN DEFAULT TRUE,
      ADD COLUMN IF NOT EXISTS is_settlement BOOLEAN DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS client_id TEXT,
      ADD COLUMN IF NOT EXISTS recorded_by TEXT,
      ADD COLUMN IF NOT EXISTS payment_method TEXT,
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
  `);
  await pool.query(`UPDATE transactions SET updated_at = CURRENT_TIMESTAMP WHERE updated_at IS NULL`);
  await pool.query(`UPDATE transactions SET bank = 'LAXMAN' WHERE bank = '7902099709'`);
  await pool.query(`
    CREATE OR REPLACE FUNCTION app_touch_transaction_updated_at()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF current_setting('app.preserve_updated_at', true) = 'on' THEN
        RETURN NEW;
      END IF;
      NEW.updated_at = CURRENT_TIMESTAMP;
      RETURN NEW;
    END;
    $$
  `);
  await pool.query(`DROP TRIGGER IF EXISTS touch_transactions_updated_at ON transactions`);
  await pool.query(`
    CREATE TRIGGER touch_transactions_updated_at
    BEFORE INSERT OR UPDATE ON transactions
    FOR EACH ROW EXECUTE FUNCTION app_touch_transaction_updated_at()
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_updated_at_idx ON transactions(updated_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_recorded_by_idx ON transactions(recorded_by)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_date_idx ON transactions(date DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_date_id_idx ON transactions(date DESC, id DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_payment_method_idx ON transactions(payment_method)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_company_idx ON transactions(company)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_person_idx ON transactions(person)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_type_idx ON transactions(type)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_bank_upper_idx ON transactions((upper(trim(bank))))`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_client_id_idx ON transactions(client_id) WHERE client_id IS NOT NULL`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS transaction_change_log (
      change_id BIGSERIAL PRIMARY KEY,
      transaction_id BIGINT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('add', 'update', 'delete')),
      changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS transaction_change_log_cursor_idx ON transaction_change_log(change_id ASC)`);
  await pool.query(`
    CREATE OR REPLACE FUNCTION app_log_transaction_change()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
    BEGIN
      IF current_setting('app.skip_change_log', true) = 'on' THEN
        RETURN COALESCE(NEW, OLD);
      END IF;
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
  await pool.query(`DROP TRIGGER IF EXISTS log_transactions_change ON transactions`);
  await pool.query(`
    CREATE TRIGGER log_transactions_change
    AFTER INSERT OR UPDATE OR DELETE ON transactions
    FOR EACH ROW EXECUTE FUNCTION app_log_transaction_change()
  `);

  const breakdownColumn = await pool.query(`
    SELECT data_type
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'transactions' AND column_name = 'breakdown'
  `);
  if (breakdownColumn.rows[0]?.data_type !== 'jsonb') {
    await pool.query(`
      CREATE OR REPLACE FUNCTION app_safe_breakdown_json(value TEXT)
      RETURNS JSONB
      LANGUAGE plpgsql
      AS $$
      BEGIN
        IF value IS NULL OR btrim(value) = '' THEN
          RETURN '{}'::jsonb;
        END IF;
        BEGIN
          RETURN value::jsonb;
        EXCEPTION WHEN OTHERS THEN
          RETURN '{}'::jsonb;
        END;
      END;
      $$
    `);
    await pool.query(`
      ALTER TABLE transactions
      ALTER COLUMN breakdown TYPE JSONB
      USING app_safe_breakdown_json(breakdown::text)
    `);
    await pool.query(`DROP FUNCTION app_safe_breakdown_json(TEXT)`);
  }
  await pool.query(`ALTER TABLE transactions ALTER COLUMN breakdown SET DEFAULT '{}'::jsonb`);
  await pool.query(`UPDATE transactions SET is_synced = TRUE WHERE is_synced IS NULL`);

  await pool.query(`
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

  await pool.query(`ALTER TABLE app_users ADD COLUMN IF NOT EXISTS firebase_uid TEXT UNIQUE`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS app_sessions_user_id_idx ON app_sessions(user_id)');

  await pool.query(`
    CREATE TABLE IF NOT EXISTS cash_note_inventory (
      denomination INTEGER PRIMARY KEY CHECK (denomination IN (500, 200, 100, 50, 20, 10, 1)),
      note_count BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await pool.query(`
    INSERT INTO cash_note_inventory (denomination, note_count)
    VALUES (500, 0), (200, 0), (100, 0), (50, 0), (20, 0), (10, 0), (1, 0)
    ON CONFLICT (denomination) DO NOTHING
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION app_apply_cash_note_inventory(
      p_payment_method TEXT,
      p_type TEXT,
      p_breakdown JSONB,
      p_multiplier INTEGER DEFAULT 1
    )
    RETURNS VOID
    LANGUAGE plpgsql
    AS $$
    DECLARE
      direction INTEGER;
    BEGIN
      IF COALESCE(lower(p_payment_method), '') <> 'cash' THEN
        RETURN;
      END IF;

      direction := CASE lower(COALESCE(p_type, ''))
        WHEN 'credit' THEN 1
        WHEN 'debit' THEN -1
        ELSE 0
      END;
      IF direction = 0 OR p_breakdown IS NULL OR jsonb_typeof(p_breakdown) <> 'object' THEN
        RETURN;
      END IF;

      INSERT INTO cash_note_inventory (denomination, note_count, updated_at)
      SELECT
        entry.key::INTEGER,
        entry.value::BIGINT * direction * p_multiplier,
        CURRENT_TIMESTAMP
      FROM jsonb_each_text(COALESCE(p_breakdown, '{}'::jsonb)) AS entry(key, value)
      WHERE entry.key ~ '^(500|200|100|50|20|10|1)$'
        AND entry.value ~ '^[+-]?[0-9]+$'
      ON CONFLICT (denomination) DO UPDATE
      SET note_count = cash_note_inventory.note_count + EXCLUDED.note_count,
          updated_at = CURRENT_TIMESTAMP;
    END;
    $$
  `);

  await pool.query(`
    CREATE OR REPLACE FUNCTION app_sync_cash_note_inventory_trigger()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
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
  await pool.query('DROP TRIGGER IF EXISTS cash_note_inventory_transaction_sync ON transactions');
  await pool.query(`
    CREATE TRIGGER cash_note_inventory_transaction_sync
    AFTER INSERT OR UPDATE OR DELETE ON transactions
    FOR EACH ROW EXECUTE FUNCTION app_sync_cash_note_inventory_trigger()
  `);

  const forceRebuild = process.env.FORCE_REBUILD_INVENTORY === 'true';
  const existingGlobalNotes = await pool.query('SELECT 1 FROM cash_note_inventory WHERE note_count <> 0 LIMIT 1');
  if (forceRebuild || existingGlobalNotes.rowCount === 0) {
    await pool.query('UPDATE cash_note_inventory SET note_count = 0, updated_at = CURRENT_TIMESTAMP');
    await pool.query(`
      SELECT app_apply_cash_note_inventory(payment_method, type, breakdown, 1)
      FROM transactions
    `);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS cash_note_inventory_by_user (
      owner_key TEXT NOT NULL CHECK (owner_key <> ''),
      denomination INTEGER NOT NULL CHECK (denomination IN (500, 200, 100, 50, 20, 10, 1)),
      note_count BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (owner_key, denomination)
    )
  `);
  await pool.query('CREATE INDEX IF NOT EXISTS cash_note_inventory_by_user_updated_at_idx ON cash_note_inventory_by_user(updated_at DESC)');

  await pool.query(`
    CREATE OR REPLACE FUNCTION app_cash_inventory_owner_key(p_recorded_by TEXT)
    RETURNS TEXT
    LANGUAGE SQL
    IMMUTABLE
    AS $$
      SELECT regexp_replace(lower(trim(COALESCE(p_recorded_by, ''))), '[^a-z0-9@.]', '', 'g')
    $$
  `);
  await pool.query(`
    CREATE OR REPLACE FUNCTION app_apply_user_cash_note_inventory(
      p_recorded_by TEXT,
      p_payment_method TEXT,
      p_type TEXT,
      p_breakdown JSONB,
      p_multiplier INTEGER DEFAULT 1
    )
    RETURNS VOID
    LANGUAGE plpgsql
    AS $$
    DECLARE
      v_owner_key TEXT := app_cash_inventory_owner_key(p_recorded_by);
      direction INTEGER;
    BEGIN
      IF v_owner_key = '' OR COALESCE(lower(p_payment_method), '') <> 'cash' THEN
        RETURN;
      END IF;

      direction := CASE lower(COALESCE(p_type, ''))
        WHEN 'credit' THEN 1
        WHEN 'debit' THEN -1
        ELSE 0
      END;
      IF direction = 0 OR p_breakdown IS NULL OR jsonb_typeof(p_breakdown) <> 'object' THEN
        RETURN;
      END IF;

      INSERT INTO cash_note_inventory_by_user (owner_key, denomination, note_count, updated_at)
      SELECT
        v_owner_key,
        entry.key::INTEGER,
        entry.value::BIGINT * direction * p_multiplier,
        CURRENT_TIMESTAMP
      FROM jsonb_each_text(COALESCE(p_breakdown, '{}'::jsonb)) AS entry(key, value)
      WHERE entry.key ~ '^(500|200|100|50|20|10|1)$'
        AND entry.value ~ '^[+-]?[0-9]+$'
      ON CONFLICT (owner_key, denomination) DO UPDATE
      SET note_count = cash_note_inventory_by_user.note_count + EXCLUDED.note_count,
          updated_at = CURRENT_TIMESTAMP;
    END;
    $$
  `);
  await pool.query(`
    CREATE OR REPLACE FUNCTION app_sync_user_cash_note_inventory_trigger()
    RETURNS TRIGGER
    LANGUAGE plpgsql
    AS $$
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
  await pool.query('DROP TRIGGER IF EXISTS cash_note_inventory_user_transaction_sync ON transactions');
  await pool.query(`
    CREATE TRIGGER cash_note_inventory_user_transaction_sync
    AFTER INSERT OR UPDATE OR DELETE ON transactions
    FOR EACH ROW EXECUTE FUNCTION app_sync_user_cash_note_inventory_trigger()
  `);

  const existingUserNotes = await pool.query('SELECT 1 FROM cash_note_inventory_by_user LIMIT 1');
  if (forceRebuild || existingUserNotes.rowCount === 0) {
    await pool.query('DELETE FROM cash_note_inventory_by_user');
    await pool.query(`
      SELECT app_apply_user_cash_note_inventory(recorded_by, payment_method, type, breakdown, 1)
      FROM transactions
    `);
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const defaultCompanies = [
    'ASHIRVAD', 'CHARGE', 'BXU2', 'CHOLA', 'CMS', 'COMMISSION', 'DELIVERY', 'DIGAMBER',
    'FINOVA', 'FLIPKART', 'FUSION', 'IMPS', 'KOTAK', 'LNT', 'M-CASH', 'MEESHO',
    'NA', 'NEFT', 'ODH', 'RETURN M-CASH', 'SATIN', 'SATYA', 'SWABHIMAN', 'TOP UP', 'TVS',
    'UJJIVAN', 'UNITY SMALL', 'XPREES BEES'
  ];
  const defaultLocations = ['KXU', 'BXU', 'RMU', 'RDP'];
  const defaultCustomBanks = [];
  const defaultUdharPeople = [
    { name: 'LAXMAN', color: 'blue' },
    { name: 'BM', color: 'orange' },
  ];

  const seedSetting = async (key, value) => {
    await pool.query(
      `INSERT INTO app_settings (key, value) VALUES ($1, $2::jsonb) ON CONFLICT (key) DO NOTHING`,
      [key, JSON.stringify(value)]
    );
  };
  await seedSetting('companies', defaultCompanies);
  await seedSetting('locations', defaultLocations);
  await seedSetting('custom_banks', defaultCustomBanks);
  await seedSetting('udhar_people', defaultUdharPeople);
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_at)
     VALUES ('schema_version', $1::jsonb, CURRENT_TIMESTAMP)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
    [JSON.stringify(CURRENT_SCHEMA_VERSION)]
  );
}

module.exports = {
  ensureDatabaseSchema,
  isDatabaseReadOnly,
};
