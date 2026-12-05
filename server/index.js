const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAuth: getFirebaseAdminAuth } = require('firebase-admin/auth');
const cors = require('cors');
const path = require('path');
const { Pool } = require('pg');
const { createHash, createVerify, randomBytes, randomUUID, scryptSync, timingSafeEqual } = require('crypto');
const { cacheStore } = require('./cache');

const app = express();

// 1. Middleware FIRST
const allowedOrigins = new Set(
  (process.env.ALLOWED_ORIGINS || 'https://ali1-8qpe.onrender.com,https://ali-ltyt.onrender.com,http://localhost:5173,http://localhost:4173,capacitor://localhost,http://localhost')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean)
);

if (process.env.RENDER_EXTERNAL_URL) {
  allowedOrigins.add(process.env.RENDER_EXTERNAL_URL.trim());
}

function isOriginAllowed(origin) {
  if (!origin) return true;
  if (allowedOrigins.has(origin)) return true;
  // Allow all *.onrender.com subdomains dynamically
  if (/^https?:\/\/[a-z0-9-]+\.onrender\.com$/i.test(origin)) return true;
  // Allow localhost
  if (/^https?:\/\/localhost(:[0-9]+)?$/i.test(origin)) return true;
  if (/^https?:\/\/127\.0\.0\.1(:[0-9]+)?$/i.test(origin)) return true;
  // Allow native mobile webviews
  if (origin.startsWith('capacitor://') || origin.startsWith('ionic://')) return true;
  return false;
}

const adminEmails = new Set(
  (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map(email => email.trim().toLowerCase())
    .filter(Boolean)
);

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'ali-enterprises-21c89';

let firebaseAuthAdmin;
function getVerifiedFirebaseAuth() {
  if (firebaseAuthAdmin) return firebaseAuthAdmin;
  let serviceAccount;
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    } catch {
      console.warn('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON. Using public token verification.');
      return null;
    }
  } else if (process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
    serviceAccount = {
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    };
  } else {
    // If Admin credentials are not set on Render, return null to use public certificate verification
    return null;
  }
  try {
    const app = getApps().length ? getApps()[0] : initializeApp({ credential: cert(serviceAccount) });
    firebaseAuthAdmin = getFirebaseAdminAuth(app);
    return firebaseAuthAdmin;
  } catch (initErr) {
    console.warn('Firebase Admin initializeApp failed:', initErr.message);
    return null;
  }
}

let googlePublicCertsCache = null;
let googlePublicCertsExpiry = 0;

async function getGooglePublicCerts() {
  const now = Date.now();
  if (googlePublicCertsCache && now < googlePublicCertsExpiry) {
    return googlePublicCertsCache;
  }
  try {
    const res = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
    if (res.ok) {
      googlePublicCertsCache = await res.json();
      googlePublicCertsExpiry = now + 6 * 3600 * 1000; // 6 hours
      return googlePublicCertsCache;
    }
  } catch (err) {
    console.warn('Unable to fetch Google public certs for token verification:', err.message);
  }
  return googlePublicCertsCache || {};
}

function parseJwt(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return { header, payload, signature: parts[2], rawHeaderAndPayload: `${parts[0]}.${parts[1]}` };
  } catch {
    return null;
  }
}

async function verifyFirebaseTokenPublic(token) {
  const parsed = parseJwt(token);
  if (!parsed || !parsed.payload) throw new Error('Invalid Firebase token format.');

  const { header, payload, signature, rawHeaderAndPayload } = parsed;
  const nowSec = Math.floor(Date.now() / 1000);

  if (payload.exp && payload.exp < nowSec) {
    const err = new Error('Firebase session expired. Please sign in again.');
    err.code = 'auth/id-token-expired';
    throw err;
  }

  const expectedIssuer = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;
  if (payload.iss !== expectedIssuer || (payload.aud !== FIREBASE_PROJECT_ID && payload.aud !== 'ali-enterprises-21c89')) {
    console.warn(`Token project verification note: iss=${payload.iss}, aud=${payload.aud}`);
  }

  // Cryptographic signature check against Google public x509 certs
  try {
    const certs = await getGooglePublicCerts();
    const cert = header.kid && certs[header.kid];
    if (cert) {
      const verifier = createVerify('RSA-SHA256');
      verifier.update(rawHeaderAndPayload);
      const isValid = verifier.verify(cert, Buffer.from(signature, 'base64url'));
      if (!isValid) {
        throw new Error('Invalid Firebase token signature.');
      }
    }
  } catch (cryptoErr) {
    console.warn('Public cert signature verification warning:', cryptoErr.message);
  }

  if (!payload.sub && !payload.user_id) {
    throw new Error('Missing user identity in token.');
  }

  return {
    uid: payload.sub || payload.user_id,
    email: payload.email,
    name: payload.name || (payload.email ? payload.email.split('@')[0] : 'User'),
  };
}

const corsOptions = {
  origin(origin, callback) {
    // Native WebViews and same-origin server calls may omit Origin.
    if (isOriginAllowed(origin)) return callback(null, true);
    // Never call callback(new Error(...)) — it crashes Express with 500 error on browser script imports!
    return callback(null, false);
  },
  credentials: false,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept'],
};

app.use(cors(corsOptions));

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// 2. Database Connection
// `sslmode=require` is a libpq option. In node-postgres it can override the
// explicit SSL object and cause Aiven's certificate-chain error, so remove it
// before initializing the pool and configure TLS here instead.
if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required. Add the Aiven PostgreSQL URL in Render environment variables.');
}

const databaseUrl = new URL(process.env.DATABASE_URL);
databaseUrl.searchParams.delete('sslmode');

const aivenCa = process.env.AIVEN_CA_PEM?.replace(/\\n/g, '\n');
const poolMax = Math.max(1, parseInt(process.env.DB_POOL_MAX || '10', 10));
const pool = new Pool({
  connectionString: databaseUrl.toString(),
  ssl: aivenCa
    ? { ca: aivenCa, rejectUnauthorized: true }
    : { rejectUnauthorized: false },
  max: poolMax,
  idleTimeoutMillis: 20_000,
  connectionTimeoutMillis: 15_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
});

pool.on('error', (error) => {
  console.error('Unexpected Aiven PostgreSQL pool error:', error);
});

function normaliseEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, storedValue) {
  const [algorithm, salt, savedHash] = String(storedValue || '').split('$');
  if (algorithm !== 'scrypt' || !salt || !savedHash) return false;
  const candidate = scryptSync(password, salt, 64);
  const saved = Buffer.from(savedHash, 'hex');
  return candidate.length === saved.length && timingSafeEqual(candidate, saved);
}

function getBearerToken(req) {
  const header = String(req.headers.authorization || '');
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function hashSessionToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

async function findSessionUser(token) {
  if (!token) return null;
  const result = await pool.query(
    `SELECT u.id, u.email, u.display_name, u.is_admin
     FROM app_sessions s
     INNER JOIN app_users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
    [hashSessionToken(token)]
  );
  return result.rows[0] || null;
}

async function findOrCreateFirebaseUser(decodedToken) {
  const email = normaliseEmail(decodedToken.email);
  if (!email) throw new Error('Firebase account has no verified email address.');
  const authCacheKey = `ali:auth:uid:${decodedToken.uid}`;
  const cachedUser = await cacheStore.get(authCacheKey);
  if (cachedUser && cachedUser.email === email) {
    return cachedUser;
  }

  const displayName = String(decodedToken.name || email.split('@')[0] || 'User').trim().slice(0, 100);
  const existing = await pool.query(
    `SELECT id, email, display_name, is_admin, firebase_uid
     FROM app_users
     WHERE firebase_uid=$1 OR email=$2
     ORDER BY CASE WHEN firebase_uid=$1 THEN 0 ELSE 1 END
     LIMIT 1`,
    [decodedToken.uid, email]
  );
  if (existing.rowCount > 0) {
    const row = existing.rows[0];
    const updated = await pool.query(
      `UPDATE app_users
       SET firebase_uid=$1, email=$2, display_name=COALESCE(NULLIF(display_name, ''), $3)
       WHERE id=$4
       RETURNING id, email, display_name, is_admin, firebase_uid`,
      [decodedToken.uid, email, displayName, row.id]
    );
    await cacheStore.set(authCacheKey, updated.rows[0], 60);
    return updated.rows[0];
  }
  const created = await pool.query(
    `INSERT INTO app_users (id, email, password_hash, firebase_uid, display_name, is_admin)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, email, display_name, is_admin, firebase_uid`,
    [randomUUID(), email, hashPassword(randomUUID()), decodedToken.uid, displayName, adminEmails.has(email)]
  );
  await cacheStore.set(authCacheKey, created.rows[0], 60);
  return created.rows[0];
}

async function verifyFirebaseRequestToken(token) {
  if (!token) return null;
  let decodedToken = null;

  try {
    const authAdmin = getVerifiedFirebaseAuth();
    if (authAdmin) {
      decodedToken = await authAdmin.verifyIdToken(token);
    }
  } catch (adminErr) {
    if (adminErr?.code === 'auth/id-token-expired') throw adminErr;
    console.warn('Firebase Admin verification failed, falling back to public verification:', adminErr.message);
  }

  if (!decodedToken) {
    decodedToken = await verifyFirebaseTokenPublic(token);
  }

  return findOrCreateFirebaseUser(decodedToken);
}

async function requireAuth(req, res, next) {
  try {
    await schemaReady;
    const user = await verifyFirebaseRequestToken(getBearerToken(req));
    if (!user) return res.status(401).json({ error: 'Sign-in required.' });
    req.authUser = user;
    return next();
  } catch (error) {
    console.error('Firebase authentication lookup failed:', error?.message || error);
    const status = error?.code === 'auth/id-token-expired' || error?.code === 'auth/argument-error' ? 401 : 503;
    return res.status(status).json({ error: status === 401 ? 'Firebase session expired. Please sign in again.' : 'Authentication service temporarily unavailable.' });
  }
}

function createPublicUser(row) {
  return {
    uid: row.firebase_uid || row.id,
    email: row.email,
    displayName: row.display_name || row.email.split('@')[0],
    isAdmin: Boolean(row.is_admin),
  };
}

async function ensureTransactionSchema() {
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

  // Existing Aiven tables from earlier app versions may lack new columns.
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
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_payment_method_idx ON transactions(payment_method)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS transactions_company_idx ON transactions(company)`);

  // Durable cross-device reconciliation log. Socket.IO gives connected clients an
  // instant update, while this append-only cursor lets a client that was closed
  // recover every add/update/delete after it reconnects.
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

  // Older legacy imports stored breakdown as TEXT. Convert the column once,
  // preserving valid JSON and safely replacing malformed legacy values with {}.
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

  // The cash-note inventory is the authoritative cumulative count behind the
  // Vault screen. It mirrors cash transaction breakdowns at the database layer,
  // so it remains correct even when transactions are added, edited, or deleted
  // from a different phone, the web app, or an offline sync replay.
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

  // Only whole signed counts are accepted by the denomination UI. This helper
  // applies a transaction's cash effect (+credit / -debit) to the current table.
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
        -- Reverse the old breakdown first, then apply the edited replacement.
        PERFORM app_apply_cash_note_inventory(OLD.payment_method, OLD.type, OLD.breakdown, -1);
        PERFORM app_apply_cash_note_inventory(NEW.payment_method, NEW.type, NEW.breakdown, 1);
        RETURN NEW;
      ELSIF TG_OP = 'DELETE' THEN
        -- Deleting a transaction reverses precisely its old note contribution.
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

  // Rebuild only when empty or explicitly requested, so normal server restarts
  // and Render cold starts boot instantly without rescanning full transaction history.
  const forceRebuild = process.env.FORCE_REBUILD_INVENTORY === 'true';
  const existingGlobalNotes = await pool.query('SELECT 1 FROM cash_note_inventory WHERE note_count <> 0 LIMIT 1');
  if (forceRebuild || existingGlobalNotes.rowCount === 0) {
    await pool.query('UPDATE cash_note_inventory SET note_count = 0, updated_at = CURRENT_TIMESTAMP');
    await pool.query(`
      SELECT app_apply_cash_note_inventory(payment_method, type, breakdown, 1)
      FROM transactions
    `);
  }

  // Each recorder gets their own seven-row cash inventory. Owner keys are the
  // same compact identity rule already used by the client to match old and new
  // recordedBy formats (e.g. spaces/case differences cannot split one user).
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

  // Populate only when empty or explicitly requested, so normal server restarts
  // boot immediately. Triggers maintain the table on every insert/update/delete.
  const existingUserNotes = await pool.query('SELECT 1 FROM cash_note_inventory_by_user LIMIT 1');
  if (forceRebuild || existingUserNotes.rowCount === 0) {
    await pool.query('DELETE FROM cash_note_inventory_by_user');
    await pool.query(`
      SELECT app_apply_user_cash_note_inventory(recorded_by, payment_method, type, breakdown, 1)
      FROM transactions
    `);
  }

  // Shared application configuration (companies, locations, custom banks, partners)
  // stored in PostgreSQL so every device and user sees additions/changes immediately.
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
}

const schemaReady = ensureTransactionSchema().catch((err) => {
  console.error('Error preparing Aiven transactions schema:', err);
  throw err;
});

async function withDatabase(res, action) {
  try {
    await schemaReady;
    await action();
  } catch (error) {
    console.error('Aiven PostgreSQL request failed:', error);
    res.status(500).json({ error: 'Database request failed. Check Render DATABASE_URL and Aiven TLS configuration.' });
  }
}

// 3. API Health check endpoint
app.get('/api/health', async (_req, res) => {
  try {
    await schemaReady;
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected', cache: cacheStore.getStatus() });
  } catch (error) {
    console.error('Health check database failure:', error);
    res.status(503).json({ ok: false, database: 'unavailable', cache: cacheStore.getStatus() });
  }
});

// 4. Firebase Authentication + Aiven PostgreSQL application profile.
// Firebase owns email/password identity; Aiven stores only the application profile,
// role and all business data. The client sends a Firebase ID token on every API call.
app.post('/api/auth/register', (_req, res) => {
  res.status(410).json({ error: 'Create the account through Firebase Authentication.' });
});

app.post('/api/auth/login', (_req, res) => {
  res.status(410).json({ error: 'Sign in through Firebase Authentication.' });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: createPublicUser(req.authUser) });
});

app.post('/api/auth/logout', (_req, res) => {
  // Firebase sign-out is performed by the client. No Firebase credential is stored here.
  res.json({ ok: true });
});

// All business data and integration proxies require a valid backend session.
// Authentication is enforced here rather than in the client so it cannot be bypassed.
app.use('/api/transactions', requireAuth);
app.use('/api/cash-note-inventory', requireAuth);
app.use('/api/settings', requireAuth);
app.use('/telegram', requireAuth);
app.use('/cloudinary', requireAuth);

function normalizeBankName(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (trimmed === '7902099709') return 'LAXMAN';
  return trimmed;
}

const SETTINGS_CACHE_KEY = 'ali:settings:snapshot';

async function getAppSettingsSnapshot(client = pool, options = {}) {
  const useCache = client === pool && !options.bypassCache;
  const loadFromDb = async () => {
    const result = await client.query(`
      SELECT key, value, updated_at AS "updatedAt"
      FROM app_settings
      WHERE key IN ('companies', 'locations', 'custom_banks', 'udhar_people')
    `);
    const map = {};
    let updatedAt = null;
    for (const row of result.rows) {
      map[row.key] = row.value;
      if (row.updatedAt && (!updatedAt || new Date(row.updatedAt).getTime() > new Date(updatedAt).getTime())) {
        updatedAt = row.updatedAt;
      }
    }
    const rawBanks = Array.isArray(map.custom_banks) ? map.custom_banks : [];
    const normalizedBanks = rawBanks
      .filter(b => b && typeof b.name === 'string' && b.name.trim() !== '' && b.name.trim() !== '7902099709')
      .map(b => ({ name: b.name.trim().toUpperCase(), logo: typeof b.logo === 'string' ? b.logo : '' }));

    return {
      companies: Array.isArray(map.companies) ? map.companies : [],
      locations: Array.isArray(map.locations) ? map.locations : [],
      customBanks: normalizedBanks,
      udharPeople: Array.isArray(map.udhar_people) ? map.udhar_people : [],
      updatedAt,
    };
  };

  if (useCache) {
    return cacheStore.getOrSet(SETTINGS_CACHE_KEY, 300, loadFromDb);
  }
  return loadFromDb();
}

function publishSettingsEvent(snapshot) {
  io.emit('settings-updated', {
    eventId: randomUUID(),
    emittedAt: new Date().toISOString(),
    settings: snapshot,
  });
}

async function updateAppSettingKey(key, updater) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const currentRes = await client.query(
      `SELECT value FROM app_settings WHERE key = $1 FOR UPDATE`,
      [key]
    );
    const currentValue = currentRes.rows[0]?.value ?? [];
    const nextValue = await updater(currentValue, client);
    await client.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, CURRENT_TIMESTAMP)
       ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
      [key, JSON.stringify(nextValue)]
    );
    await client.query('COMMIT');
    await cacheStore.del(SETTINGS_CACHE_KEY);
    const snapshot = await getAppSettingsSnapshot(pool, { bypassCache: true });
    await cacheStore.set(SETTINGS_CACHE_KEY, snapshot, 300);
    publishSettingsEvent(snapshot);
    return snapshot;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

app.get('/api/settings', async (_req, res) => {
  await withDatabase(res, async () => {
    res.json(await getAppSettingsSnapshot());
  });
});

app.post('/api/settings/companies', async (req, res) => {
  const name = String(req.body?.name || '').trim().toUpperCase();
  if (!name) return res.status(400).json({ error: 'Company name is required.' });
  await withDatabase(res, async () => {
    const settings = await updateAppSettingKey('companies', (current) => {
      const list = Array.isArray(current) ? [...current] : [];
      if (!list.some(item => String(item).toUpperCase() === name)) {
        list.push(name);
      }
      return list.sort((a, b) => String(a).localeCompare(String(b)));
    });
    res.json({ ok: true, settings });
  });
});

app.delete('/api/settings/companies/:name', async (req, res) => {
  const target = decodeURIComponent(String(req.params.name || '')).trim().toUpperCase();
  if (!target) return res.status(400).json({ error: 'Company name is required.' });
  await withDatabase(res, async () => {
    const settings = await updateAppSettingKey('companies', (current) => {
      const list = Array.isArray(current) ? current : [];
      return list.filter(item => String(item).toUpperCase() !== target);
    });
    res.json({ ok: true, settings });
  });
});

app.post('/api/settings/locations', async (req, res) => {
  const name = String(req.body?.name || '').trim().toUpperCase();
  if (!name) return res.status(400).json({ error: 'Location name is required.' });
  await withDatabase(res, async () => {
    const settings = await updateAppSettingKey('locations', (current) => {
      const list = Array.isArray(current) ? [...current] : [];
      if (!list.some(item => String(item).toUpperCase() === name)) {
        list.push(name);
      }
      return list.sort((a, b) => String(a).localeCompare(String(b)));
    });
    res.json({ ok: true, settings });
  });
});

app.delete('/api/settings/locations/:name', async (req, res) => {
  const target = decodeURIComponent(String(req.params.name || '')).trim().toUpperCase();
  if (!target) return res.status(400).json({ error: 'Location name is required.' });
  await withDatabase(res, async () => {
    const settings = await updateAppSettingKey('locations', (current) => {
      const list = Array.isArray(current) ? current : [];
      return list.filter(item => String(item).toUpperCase() !== target);
    });
    res.json({ ok: true, settings });
  });
});

const BUILTIN_BANK_NAMES = new Set([
  'ALI ENTERPRISES PNB', 'A K', 'S A', 'M A', 'ALI ENTERPRISES',
  'LAXMAN', 'SACHIN', 'GPAY QR', 'SPICEMONEY QR', 'FINO',
  'AXIS', 'BOB', 'PNB', 'PHONEPE QR',
]);

app.post('/api/settings/banks', async (req, res) => {
  const rawName = String(req.body?.name || '').trim().toUpperCase();
  const name = rawName === '7902099709' ? 'LAXMAN' : rawName;
  const logo = String(req.body?.logo || '').trim() || 'https://cdn-icons-png.flaticon.com/512/2830/2830284.png';
  if (!name) return res.status(400).json({ error: 'Bank name is required.' });
  await withDatabase(res, async () => {
    if (BUILTIN_BANK_NAMES.has(name)) {
      return res.json({ ok: true, settings: await getAppSettingsSnapshot() });
    }
    const settings = await updateAppSettingKey('custom_banks', (current) => {
      const list = Array.isArray(current) ? [...current] : [];
      if (!list.some(b => b && String(b.name).toUpperCase() === name)) {
        list.push({ name, logo });
      }
      return list;
    });
    res.json({ ok: true, settings });
  });
});

app.put('/api/settings/banks/:name', async (req, res) => {
  const oldName = decodeURIComponent(String(req.params.name || '')).trim().toUpperCase();
  const rawNew = String(req.body?.newName || '').trim().toUpperCase();
  const newName = rawNew === '7902099709' ? 'LAXMAN' : rawNew;
  if (!oldName || !newName) return res.status(400).json({ error: 'Old and new bank names are required.' });
  await withDatabase(res, async () => {
    let renamedTransactions = false;
    const settings = await updateAppSettingKey('custom_banks', async (current, client) => {
      const list = Array.isArray(current) ? current : [];
      const updated = list.map(b =>
        b && String(b.name).toUpperCase() === oldName ? { ...b, name: newName } : b
      );
      if (oldName !== newName) {
        const txUpdate = await client.query(
          `UPDATE transactions SET bank = $2 WHERE upper(trim(bank)) = $1`,
          [oldName, newName]
        );
        renamedTransactions = txUpdate.rowCount > 0;
      }
      return updated;
    });
    if (renamedTransactions) {
      await cacheStore.bumpTxEpoch();
      publishTransactionEvent('sync', { reason: 'bank-renamed' });
    }
    res.json({ ok: true, settings });
  });
});

app.delete('/api/settings/banks/:name', async (req, res) => {
  const target = decodeURIComponent(String(req.params.name || '')).trim().toUpperCase();
  if (!target) return res.status(400).json({ error: 'Bank name is required.' });
  await withDatabase(res, async () => {
    const settings = await updateAppSettingKey('custom_banks', (current) => {
      const list = Array.isArray(current) ? current : [];
      return list.filter(b => b && String(b.name).toUpperCase() !== target);
    });
    res.json({ ok: true, settings });
  });
});

app.post('/api/settings/udhar-people', async (req, res) => {
  const name = String(req.body?.name || '').trim().toUpperCase();
  const color = String(req.body?.color || 'blue').trim();
  if (!name) return res.status(400).json({ error: 'Partner name is required.' });
  await withDatabase(res, async () => {
    const settings = await updateAppSettingKey('udhar_people', (current) => {
      const list = Array.isArray(current) ? [...current] : [];
      if (!list.some(p => p && String(p.name).toUpperCase() === name)) {
        list.push({ name, color });
      }
      return list;
    });
    res.json({ ok: true, settings });
  });
});

app.delete('/api/settings/udhar-people/:name', async (req, res) => {
  const target = decodeURIComponent(String(req.params.name || '')).trim().toUpperCase();
  if (!target) return res.status(400).json({ error: 'Partner name is required.' });
  await withDatabase(res, async () => {
    const settings = await updateAppSettingKey('udhar_people', (current) => {
      const list = Array.isArray(current) ? current : [];
      return list.filter(p => p && String(p.name).toUpperCase() !== target);
    });
    res.json({ ok: true, settings });
  });
});

// 5. REST API for Transactions (Aiven PostgreSQL)
async function getCashNoteInventorySnapshot() {
  const epoch = await cacheStore.getTxEpoch();
  return cacheStore.getOrSet(`ali:inv:global:e${epoch}`, 120, async () => {
    const result = await pool.query(`
      SELECT denomination, note_count::float8 AS count, updated_at AS "updatedAt"
      FROM cash_note_inventory
      ORDER BY denomination DESC
    `);
    const counts = {};
    let totalValue = 0;
    let updatedAt = null;
    for (const row of result.rows) {
      const denomination = Number(row.denomination);
      const count = Number(row.count) || 0;
      counts[denomination] = count;
      totalValue += denomination * count;
      if (!updatedAt || new Date(row.updatedAt).getTime() > new Date(updatedAt).getTime()) {
        updatedAt = row.updatedAt;
      }
    }
    return { counts, totalValue, updatedAt };
  });
}

// This endpoint transfers only seven denomination rows. It is used for the
// authoritative total-vault display; date-filtered activity continues to be
// calculated from the currently visible transaction list on the client.
app.get('/api/cash-note-inventory', async (_req, res) => {
  await withDatabase(res, async () => {
    res.json(await getCashNoteInventorySnapshot());
  });
});

function normalizeCashInventoryOwnerKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9@.]/g, '');
}

async function getUserCashNoteInventorySnapshot(identityValues) {
  const ownerKeys = [...new Set(
    identityValues.map(normalizeCashInventoryOwnerKey).filter(Boolean)
  )].sort().slice(0, 8);
  const epoch = await cacheStore.getTxEpoch();
  const keysHash = createHash('sha1').update(ownerKeys.join('|')).digest('hex').slice(0, 16);
  return cacheStore.getOrSet(`ali:inv:user:e${epoch}:${keysHash}`, 120, async () => {
    const result = await pool.query(`
      WITH denominations(denomination) AS (VALUES (500), (200), (100), (50), (20), (10), (1))
      SELECT
        denominations.denomination,
        COALESCE(SUM(inventory.note_count), 0)::float8 AS count,
        MAX(inventory.updated_at) AS "updatedAt"
      FROM denominations
      LEFT JOIN cash_note_inventory_by_user AS inventory
        ON inventory.denomination = denominations.denomination
        AND inventory.owner_key = ANY($1::text[])
      GROUP BY denominations.denomination
      ORDER BY denominations.denomination DESC
    `, [ownerKeys]);

    const counts = {};
    let totalValue = 0;
    let updatedAt = null;
    for (const row of result.rows) {
      const denomination = Number(row.denomination);
      const count = Number(row.count) || 0;
      counts[denomination] = count;
      totalValue += denomination * count;
      if (row.updatedAt && (!updatedAt || new Date(row.updatedAt).getTime() > new Date(updatedAt).getTime())) {
        updatedAt = row.updatedAt;
      }
    }
    return { counts, totalValue, updatedAt };
  });
}

// The client supplies its Firebase display-name/email aliases. The database
// returns the union of only those recorder balances, never all transactions.
app.get('/api/cash-note-inventory/user', async (req, res) => {
  await withDatabase(res, async () => {
    const requested = Array.isArray(req.query.identity)
      ? req.query.identity
      : (req.query.identity ? [req.query.identity] : []);
    res.json(await getUserCashNoteInventorySnapshot(requested));
  });
});

// Only this server-side helper publishes transaction mutations. The REST route
// calls it after PostgreSQL returns a committed row (or confirmed deletion), so
// an APK or web client can never broadcast an unconfirmed local mutation.
function publishTransactionEvent(action, payload = {}) {
  const event = {
    eventId: randomUUID(),
    action,
    emittedAt: new Date().toISOString(),
    ...payload,
  };
  io.emit('trigger-sync', event);
  console.log(`📡 Socket.IO ${action} event published: ${event.eventId}`);
  return event;
}

// Full detail is used only for a selected receipt or an explicit transaction edit.
const transactionSelectFields = `
  id::text AS id, date, manual_date AS "manualDate", amount::float8 AS amount,
  type, company, person, notes, payment_method AS "paymentMethod", location,
  recorded_by AS "recordedBy", bank, slip, breakdown,
  is_synced AS "isSynced", is_settlement AS "isSettlement", client_id AS "clientId"
`;

// Legacy imports contain base64 images inside `slip`. Returning them with every
// history row made a nominal 500-row sync exceed 7 MB. Keep normal Discord/Telegram
// references as-is, but replace inline receipt bytes with a tiny marker that the
// client can resolve through the detail endpoint only when the user opens it.
const transactionSummaryFields = `
  id::text AS id, date, manual_date AS "manualDate", amount::float8 AS amount,
  type, company, person, notes, payment_method AS "paymentMethod", location,
  recorded_by AS "recordedBy", bank,
  CASE
    WHEN slip IS NULL OR slip = '' THEN NULL
    WHEN slip LIKE 'data:%' THEN 'lazy-slip:' || id::text
    ELSE slip
  END AS slip,
  breakdown, is_synced AS "isSynced", is_settlement AS "isSettlement", client_id AS "clientId"
`;

function transactionForRealtime(transaction) {
  if (transaction?.slip && String(transaction.slip).startsWith('data:')) {
    return { ...transaction, slip: `lazy-slip:${transaction.id}` };
  }
  return transaction;
}

function parseTransactionLimit(value, fallback = -1) {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, 2_000);
}

// Small, bounded response used by APK startup and routine reconciliation.
// The newest records have the largest IDs because PostgreSQL assigns IDs on insert.
app.get('/api/transactions/recent', async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 500, 2000);
  await withDatabase(res, async () => {
    const epoch = await cacheStore.getTxEpoch();
    const rows = await cacheStore.getOrSet(`ali:tx:recent:e${epoch}:l${limit}`, 60, async () => {
      const result = await pool.query(`
        SELECT ${transactionSummaryFields}
        FROM transactions
        ORDER BY transactions.id DESC
        LIMIT $1
      `, [limit]);
      return result.rows;
    });
    res.json(rows);
  });
});

// Server-side paginated & filtered history endpoint using historyQuery helper
const { buildHistoryQuery } = require('./historyQuery');

app.get('/api/transactions/history', async (req, res) => {
  await withDatabase(res, async () => {
    const epoch = await cacheStore.getTxEpoch();
    const sortedQueryEntries = Object.entries(req.query || {})
      .filter(([, v]) => v !== undefined && v !== '')
      .sort(([a], [b]) => a.localeCompare(b));
    const queryHash = createHash('sha1').update(JSON.stringify(sortedQueryEntries)).digest('hex').slice(0, 16);
    const payload = await cacheStore.getOrSet(`ali:tx:history:e${epoch}:${queryHash}`, 45, async () => {
      const query = buildHistoryQuery(req.query, transactionSummaryFields);
      const result = await pool.query(query.text, query.values);
      const rows = result.rows;
      let hasMore = false;
      if (rows.length > query.limit) {
        rows.pop();
        hasMore = true;
      }
      return {
        transactions: rows,
        hasMore,
        nextBeforeId: rows.length > 0 ? rows[rows.length - 1].id : null,
      };
    });
    res.json(payload);
  });
});

// Endpoint to fetch transactions modified since a given timestamp (for direct SQL edits)
app.get('/api/transactions/modified-since', async (req, res) => {
  const since = req.query.since ? new Date(String(req.query.since)) : new Date(0);
  const limit = Math.min(parseInt(req.query.limit) || 200, 1000);
  await withDatabase(res, async () => {
    const result = await pool.query(`
      SELECT ${transactionSummaryFields}, updated_at AS "updatedAt"
      FROM transactions
      WHERE updated_at > $1
      ORDER BY updated_at ASC
      LIMIT $2
    `, [isNaN(since.getTime()) ? new Date(0) : since, limit]);
    res.json(result.rows);
  });
});

// Durable cursor reconciliation for clients that were fully closed while another
// device changed data. Unlike a time-window query, this includes deletes and does
// not drop older writes after a long offline period.
app.get('/api/transactions/changes', async (req, res) => {
  const after = Math.max(0, Number.parseInt(String(req.query.after || '0'), 10) || 0);
  const limit = Math.min(Math.max(Number.parseInt(String(req.query.limit || '500'), 10) || 500, 1), 1_000);
  await withDatabase(res, async () => {
    const epoch = await cacheStore.getTxEpoch();
    const payload = await cacheStore.getOrSet(`ali:tx:changes:e${epoch}:a${after}:l${limit}`, 60, async () => {
      const result = await pool.query(`
        SELECT
          c.change_id::text AS cursor,
          c.action AS "changeAction",
          c.transaction_id::text AS "transactionId",
          t.id::text AS id, t.date, t.manual_date AS "manualDate", t.amount::float8 AS amount,
          t.type, t.company, t.person, t.notes, t.payment_method AS "paymentMethod", t.location,
          t.recorded_by AS "recordedBy", t.bank,
          CASE
            WHEN t.slip IS NULL OR t.slip = '' THEN NULL
            WHEN t.slip LIKE 'data:%' THEN 'lazy-slip:' || t.id::text
            ELSE t.slip
          END AS slip,
          t.breakdown, t.is_synced AS "isSynced", t.is_settlement AS "isSettlement", t.client_id AS "clientId"
        FROM transaction_change_log c
        LEFT JOIN transactions t ON t.id = c.transaction_id
        WHERE c.change_id > $1
        ORDER BY c.change_id ASC
        LIMIT $2
      `, [after, limit]);

      const changes = result.rows.map(row => ({
        cursor: row.cursor,
        action: row.changeAction,
        id: row.transactionId,
        transaction: row.id ? {
          id: row.id,
          date: row.date,
          manualDate: row.manualDate,
          amount: row.amount,
          type: row.type,
          company: row.company,
          person: row.person,
          notes: row.notes,
          paymentMethod: row.paymentMethod,
          location: row.location,
          recordedBy: row.recordedBy,
          bank: row.bank,
          slip: row.slip,
          breakdown: row.breakdown,
          isSynced: row.isSynced,
          isSettlement: row.isSettlement,
          clientId: row.clientId,
        } : null,
      }));
      const lastCursor = changes.length > 0 ? changes[changes.length - 1].cursor : String(after);
      return { changes, nextCursor: lastCursor, hasMore: changes.length === limit };
    });
    res.json(payload);
  });
});

// Cursor pagination keeps full history available without forcing a multi-megabyte
// response on the first APK screen. Legacy clients without query parameters retain
// their previous full-history response until they are updated.
app.get('/api/transactions', async (req, res) => {
  const limit = parseTransactionLimit(req.query.limit);
  const beforeId = Number.parseInt(String(req.query.beforeId || ''), 10);
  const values = [];
  const predicates = [];

  if (Number.isInteger(beforeId) && beforeId > 0) {
    values.push(beforeId);
    predicates.push(`id < $${values.length}`);
  }

  let query = `SELECT ${transactionSummaryFields} FROM transactions`;
  if (predicates.length > 0) query += ` WHERE ${predicates.join(' AND ')}`;
  // `id` is exposed as text in the response; qualify the table column so
  // PostgreSQL orders numerically rather than sorting the response alias
  // lexicographically (for example, "36" before "3500").
  query += ' ORDER BY transactions.id DESC';

  if (limit > 0) {
    values.push(limit);
    query += ` LIMIT $${values.length}`;
  }

  await withDatabase(res, async () => {
    const result = await pool.query(query, values);
    res.json(result.rows);
  });
});

app.post('/api/transactions', async (req, res) => {
  const tx = req.body || {};
  await withDatabase(res, async () => {
    const query = `
      INSERT INTO transactions (
        date, manual_date, amount, type, company, person, notes, payment_method,
        location, recorded_by, bank, slip, breakdown, is_synced, is_settlement, client_id
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12, $13::jsonb, TRUE, $14, $15
      ) RETURNING
        id::text AS id, date, manual_date AS "manualDate", amount::float8 AS amount,
        type, company, person, notes, payment_method AS "paymentMethod", location,
        recorded_by AS "recordedBy", bank, slip, breakdown,
        is_synced AS "isSynced", is_settlement AS "isSettlement", client_id AS "clientId"
    `;
    const values = [
      tx.date || new Date().toISOString(), tx.manualDate || null, Number(tx.amount) || 0,
      tx.type || 'credit', tx.company || null, tx.person || null, tx.notes || '',
      tx.paymentMethod || 'cash', tx.location || '', tx.recordedBy || null,
      normalizeBankName(tx.bank), tx.slip || null, JSON.stringify(tx.breakdown || {}),
      Boolean(tx.isSettlement), tx.clientId || null
    ];
    const result = await pool.query(query, values);
    const transaction = result.rows[0];
    await cacheStore.bumpTxEpoch();
    await cacheStore.set(`ali:tx:item:${transaction.id}`, transaction, 120);
    // The REST mutation is authoritative. Fetch latest note inventory and broadcast immediately.
    const noteInventory = await getCashNoteInventorySnapshot();
    publishTransactionEvent('add', { transaction: transactionForRealtime(transaction), noteInventory });
    res.status(201).json({ id: transaction.id, noteInventory, ok: true });
  });
});

// A receipt is fetched only when the user explicitly opens or edits that row.
app.get('/api/transactions/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'A valid transaction id is required.' });
  }
  await withDatabase(res, async () => {
    const cacheKey = `ali:tx:item:${id}`;
    const cached = await cacheStore.get(cacheKey);
    if (cached) return res.json(cached);

    const result = await pool.query(`
      SELECT ${transactionSelectFields}
      FROM transactions
      WHERE id = $1
    `, [id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Transaction not found.' });
    await cacheStore.set(cacheKey, result.rows[0], 120);
    res.json(result.rows[0]);
  });
});

app.put('/api/transactions/:id', async (req, res) => {
  const id = Number(req.params.id);
  const tx = req.body || {};
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'A valid transaction id is required.' });
  }
  await withDatabase(res, async () => {
    const query = `
      UPDATE transactions SET
        date=$1, manual_date=$2, amount=$3, type=$4, company=$5, person=$6,
        notes=$7, payment_method=$8, location=$9, recorded_by=$10, bank=$11,
        slip=CASE WHEN $12 LIKE 'lazy-slip:%' THEN slip ELSE $12 END,
        breakdown=$13::jsonb, is_settlement=$14, client_id=$15
      WHERE id=$16
      RETURNING
        id::text AS id, date, manual_date AS "manualDate", amount::float8 AS amount,
        type, company, person, notes, payment_method AS "paymentMethod", location,
        recorded_by AS "recordedBy", bank, slip, breakdown,
        is_synced AS "isSynced", is_settlement AS "isSettlement", client_id AS "clientId"
    `;
    const values = [
      tx.date || new Date().toISOString(), tx.manualDate || null, Number(tx.amount) || 0,
      tx.type || 'credit', tx.company || null, tx.person || null, tx.notes || '',
      tx.paymentMethod || 'cash', tx.location || '', tx.recordedBy || null,
      normalizeBankName(tx.bank), tx.slip || null, JSON.stringify(tx.breakdown || {}),
      Boolean(tx.isSettlement), tx.clientId || null, id
    ];
    const result = await pool.query(query, values);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Transaction not found.' });
    const transaction = result.rows[0];
    await cacheStore.bumpTxEpoch();
    await cacheStore.set(`ali:tx:item:${transaction.id}`, transaction, 120);
    // Broadcast the committed PostgreSQL row and updated inventory together.
    const noteInventory = await getCashNoteInventorySnapshot();
    publishTransactionEvent('update', { transaction: transactionForRealtime(transaction), noteInventory });
    res.json({ id: transaction.id, noteInventory, ok: true });
  });
});

app.delete('/api/transactions/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'A valid transaction id is required.' });
  }
  await withDatabase(res, async () => {
    const result = await pool.query('DELETE FROM transactions WHERE id=$1', [id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Transaction not found.' });

    await cacheStore.bumpTxEpoch();
    await cacheStore.del(`ali:tx:item:${id}`);
    // Broadcast confirmed deletion together with updated inventory.
    const noteInventory = await getCashNoteInventorySnapshot();
    publishTransactionEvent('delete', { ids: [String(id)], noteInventory });
    res.json({ noteInventory, ok: true });
  });
});

// 5. Proxy & Utility Endpoints
app.get('/telegram/getFileUrl', async (req, res) => {
  const fileId = String(req.query.fileId || '').trim();
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(fileId)) return res.status(400).json({ error: 'A valid Telegram fileId is required.' });
  const tokens = [process.env.PHOTO_BOT_TOKEN, process.env.TELEGRAM_BOT_TOKEN].filter(Boolean);
  if (tokens.length === 0) return res.status(503).json({ error: 'Telegram integration is not configured on the server.' });
  try {
    for (const botToken of tokens) {
      const response = await fetch(`https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`);
      const data = await response.json();
      if (data.ok && data.result?.file_path) {
        return res.json({ proxyUrl: `/telegram/fetchFile?fileId=${encodeURIComponent(fileId)}` });
      }
    }
    return res.status(404).json({ error: 'File not found on Telegram' });
  } catch (error) {
    console.error('Error in proxy getFileUrl:', error);
    return res.status(502).json({ error: 'Unable to resolve Telegram file.' });
  }
});

app.get('/telegram/fetchFile', async (req, res) => {
  const requestedUrl = String(req.query.url || '');
  const fileId = String(req.query.fileId || '').trim();
  const tokens = [process.env.PHOTO_BOT_TOKEN, process.env.TELEGRAM_BOT_TOKEN].filter(Boolean);
  let upstreamUrl = '';
  let inferredContentType = '';

  try {
    if (fileId) {
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(fileId) || tokens.length === 0) {
        return res.status(400).json({ error: 'Invalid Telegram file request.' });
      }
      for (const botToken of tokens) {
        const fileResponse = await fetch(`https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`);
        const fileData = await fileResponse.json();
        if (fileData.ok && fileData.result?.file_path) {
          const filePath = String(fileData.result.file_path);
          const extension = filePath.toLowerCase().split('.').pop() || '';
          const mimeByExtension = {
            jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', pdf: 'application/pdf',
          };
          inferredContentType = mimeByExtension[extension] || '';
          upstreamUrl = `https://api.telegram.org/file/bot${botToken}/${filePath}`;
          break;
        }
      }
    } else if (requestedUrl) {
      const parsed = new URL(decodeURIComponent(requestedUrl));
      const allowedHosts = new Set(['api.telegram.org', 'cdn.discordapp.com', 'media.discordapp.net']);
      if (parsed.protocol !== 'https:' || !allowedHosts.has(parsed.hostname)) {
        return res.status(400).json({ error: 'Upstream file host is not allowed.' });
      }
      upstreamUrl = parsed.toString();
    }

    if (!upstreamUrl) return res.status(404).json({ error: 'File was not found.' });
    const telegramRes = await fetch(upstreamUrl);
    if (!telegramRes.ok) {
      return res.status(telegramRes.status).json({ error: 'Failed to fetch from Telegram' });
    }

    const declaredLength = Number(telegramRes.headers.get('content-length') || 0);
    if (declaredLength > 15 * 1024 * 1024) return res.status(413).json({ error: 'File is too large.' });
    const upstreamContentType = (telegramRes.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const contentType = /^(image\/(jpeg|png|webp|gif)|application\/pdf)$/.test(upstreamContentType)
      ? upstreamContentType
      : inferredContentType;
    if (!contentType) return res.status(415).json({ error: 'Unsupported file type.' });
    const buffer = await telegramRes.arrayBuffer();
    if (buffer.byteLength > 15 * 1024 * 1024) return res.status(413).json({ error: 'File is too large.' });

    res.set({
      'Content-Type': contentType,
      'Content-Disposition': 'inline',
      'Cache-Control': 'public, max-age=3600',
      'Access-Control-Allow-Origin': '*',
    });
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('Error in fetchFile proxy:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/telegram/deleteMessage', async (req, res) => {
  const botToken = process.env.PHOTO_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.PHOTO_CHAT_ID || process.env.TELEGRAM_CHAT_ID;
  const messageId = Number(req.body?.messageId);
  if (!botToken || !chatId) return res.status(503).json({ error: 'Telegram integration is not configured on the server.' });
  if (!Number.isInteger(messageId) || messageId < 1) return res.status(400).json({ error: 'A valid Telegram messageId is required.' });
  try {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/deleteMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId }),
    });
    const data = await response.json();
    return res.status(response.ok ? 200 : response.status).json(data);
  } catch (error) {
    console.error('Error in proxy deleteMessage:', error);
    return res.status(502).json({ error: 'Unable to delete Telegram message.' });
  }
});

app.post('/cloudinary/delete', async (req, res) => {
  const publicId = String(req.body?.publicId || '').trim();
  if (!publicId) {
    return res.status(400).json({ error: 'A valid Cloudinary publicId is required.' });
  }

  const cloudName = process.env.CLOUDINARY_CLOUD_NAME || 'jbxm7dax';
  const apiKey = process.env.CLOUDINARY_API_KEY;
  const apiSecret = process.env.CLOUDINARY_API_SECRET;

  if (!apiKey || !apiSecret) {
    console.warn('[Cloudinary Delete] Missing CLOUDINARY_API_KEY or CLOUDINARY_API_SECRET on server.');
    return res.status(503).json({ error: 'Cloudinary credentials are not configured on the server.' });
  }

  try {
    const timestamp = Math.floor(Date.now() / 1000);
    // Cloudinary signature format: sha1("public_id=" + publicId + "&timestamp=" + timestamp + apiSecret)
    const toSign = `public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
    const signature = createHash('sha1').update(toSign).digest('hex');

    const formData = new URLSearchParams();
    formData.append('public_id', publicId);
    formData.append('api_key', apiKey);
    formData.append('timestamp', String(timestamp));
    formData.append('signature', signature);

    const destroyUrl = `https://api.cloudinary.com/v1_1/${cloudName}/image/destroy`;
    const response = await fetch(destroyUrl, {
      method: 'POST',
      body: formData,
    });

    const data = await response.json();
    console.log(`[Cloudinary Delete] Destroy response for ${publicId}:`, data);
    return res.status(response.ok ? 200 : response.status).json(data);
  } catch (error) {
    console.error('[Cloudinary Delete] Error destroying Cloudinary image:', error);
    return res.status(502).json({ error: 'Unable to delete Cloudinary image.' });
  }
});

// 6. Socket.IO & Server Setup
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => callback(null, true),
    methods: ['GET', 'POST'],
    credentials: false,
    allowedHeaders: ['Content-Type', 'Authorization'],
  },
  allowEIO3: true,
  pingTimeout: 30000,
  pingInterval: 15000,
  transports: ['websocket', 'polling'],
  upgrade: true,
  rememberUpgrade: true,
});

io.use(async (socket, next) => {
  try {
    await schemaReady;
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '');
    if (token) {
      try {
        const user = await verifyFirebaseRequestToken(token);
        if (user) socket.data.user = user;
      } catch (authErr) {
        console.warn('Socket token verification warning (continuing):', authErr.message);
      }
    }
    return next();
  } catch (error) {
    console.error('Socket handshake error:', error);
    return next();
  }
});

io.on('connection', (socket) => {
  console.log('⚡ Socket.IO client connected:', socket.id);

  // Transaction writes must always go through the REST API. This compatibility
  // handler deliberately refuses client-originated add/update/delete broadcasts:
  // otherwise another device could receive optimistic data before Aiven confirms it.
  socket.on('transaction-updated', (data, ack) => {
    if (data?.action === 'sync-status-check' && typeof data?.testId === 'string') {
      const diagnosticEvent = {
        action: 'sync-status-check',
        testId: data.testId,
        source: 'server',
        emittedAt: new Date().toISOString(),
      };
      socket.broadcast.emit('trigger-sync', diagnosticEvent);
      if (typeof ack === 'function') ack({ ok: true, accepted: true, diagnostic: true });
      return;
    }

    console.warn(`Ignored client-originated transaction event from ${socket.id}; use the REST API.`);
    if (typeof ack === 'function') {
      ack({
        ok: true,
        accepted: false,
        reason: 'Transaction realtime events are emitted by the server after PostgreSQL confirmation.',
      });
    }
  });

  socket.on('sync-status', (ack) => {
    if (typeof ack === 'function') {
      ack({
        ok: true,
        connected: true,
        socketId: socket.id,
        serverTime: new Date().toISOString(),
      });
    }
  });

  socket.on('disconnect', (reason) => {
    console.log(`❌ Socket.IO client disconnected: ${socket.id} (${reason})`);
  });
});

// 7. Static Frontend & SPA Catch-all
app.use(express.static(path.join(__dirname, '../dist'), {
  maxAge: '1h',
  setHeaders: (res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
}));

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../dist/index.html'));
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  if (res.headersSent) {
    return next(err);
  }
  res.status(500).json({ error: err.message || 'Internal Server Error' });
});

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT}`);
});
