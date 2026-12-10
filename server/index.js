const fs = require('fs');
const path = require('path');

// Load local .env if present (never overrides existing deployment environment variables).
const localEnvPath = path.resolve(__dirname, '..', '.env');
if (fs.existsSync(localEnvPath)) {
  for (const rawLine of fs.readFileSync(localEnvPath, 'utf8').split(/\r?\n/)) {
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

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { cert, getApps, initializeApp } = require('firebase-admin/app');
const { getAuth: getFirebaseAdminAuth } = require('firebase-admin/auth');
const cors = require('cors');
const { Pool } = require('pg');
const { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } = require('crypto');
const { cacheStore } = require('./cache');
const { createFirebaseAuthService, getAuthErrorStatus, isReadOnlyDbError } = require('./firebaseAuth');
const { createMultiDbManager } = require('./multiDb');
const { uploadDataUriToCloudinary } = require('./cloudinaryUpload');
const { archiveTransactionsToAiven } = require('./archiveService');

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
  throw new Error('DATABASE_URL is required. Add the primary PostgreSQL URL in environment variables.');
}

const aivenCa = process.env.AIVEN_CA_PEM?.replace(/\\n/g, '\n');
const poolMax = Math.max(1, parseInt(process.env.DB_POOL_MAX || '10', 10));
const backupDbUrls = [process.env.BACKUP_DATABASE_URLS, process.env.SECONDARY_DATABASE_URL]
  .filter(Boolean)
  .join(',');
const overflowDbUrls = [process.env.OVERFLOW_DATABASE_URLS, process.env.SHARD_DATABASE_URLS]
  .filter(Boolean)
  .join(',');
const archiveDbUrls = [process.env.ARCHIVE_DATABASE_URLS, process.env.AIVEN_ARCHIVE_URLS]
  .filter(Boolean)
  .join(',');
const maxShardSizeMb = Math.max(0, Number.parseFloat(process.env.DB_MAX_SIZE_MB || '420') || 420);

const dbManager = createMultiDbManager({
  primaryUrl: process.env.DATABASE_URL,
  backupUrls: backupDbUrls,
  overflowUrls: overflowDbUrls,
  archiveUrls: archiveDbUrls,
  maxShardSizeMb,
  poolMax,
  aivenCa,
  PoolClass: Pool,
});

const pool = dbManager.primaryPool;
const queryRead = dbManager.queryRead;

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

const {
  verifyFirebaseRequestToken,
} = createFirebaseAuthService({
  pool,
  queryRead,
  onUserSynced: (userRow) => dbManager.scheduleMetadataMirror('sync-user', () => dbManager.mirrorUser(userRow)),
  cacheStore,
  adminEmails,
  firebaseProjectId: FIREBASE_PROJECT_ID,
  getVerifiedFirebaseAuth,
  hashPassword,
  normaliseEmail,
  generateId: randomUUID,
});

async function requireAuth(req, res, next) {
  try {
    await dbManager.ensureAnySchemaReady();
    const user = await verifyFirebaseRequestToken(getBearerToken(req));
    if (!user) return res.status(401).json({ error: 'Sign-in required.' });
    req.authUser = user;
    return next();
  } catch (error) {
    console.error('Firebase authentication lookup failed:', error?.code || '', error?.message || error);
    const status = getAuthErrorStatus(error);
    let message = status === 401
      ? 'Firebase session expired. Please sign in again.'
      : 'Authentication service temporarily unavailable.';
    if (status === 503 && isReadOnlyDbError(error)) {
      message = 'Database storage is full (read-only mode). Free up PostgreSQL storage or upgrade plan.';
    }
    return res.status(status).json({ error: message });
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

async function withDatabase(res, action) {
  try {
    await dbManager.ensureAnySchemaReady();
    await action();
  } catch (error) {
    console.error('PostgreSQL request failed:', error);
    const isTransient = dbManager.isUnavailableDbError(error) || dbManager.isCapacityOrReadOnlyError(error);
    const status = isTransient ? 503 : 500;
    const message = dbManager.isCapacityOrReadOnlyError(error)
      ? 'Database storage is full (read-only mode). Free up PostgreSQL storage or check archive.'
      : isTransient
        ? 'Database service temporarily unavailable. Please retry shortly.'
        : 'Database request failed. Check DATABASE_URL and TLS configuration.';
    res.status(status).json({ error: message });
  }
}

// 3. API Health check endpoint
app.get('/api/health', async (_req, res) => {
  try {
    await dbManager.ensureAnySchemaReady();
    const report = await dbManager.getHealthReport();
    return res.status(report.ok ? 200 : 503).json({
      ...report,
      cache: cacheStore.getStatus(),
    });
  } catch (error) {
    console.error('Health check database failure:', error);
    return res.status(503).json({ ok: false, database: 'unavailable', cache: cacheStore.getStatus() });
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
app.use('/api/summaries', requireAuth);
app.use('/api/settings', requireAuth);
app.use('/telegram', requireAuth);
app.use('/cloudinary', requireAuth);

function normalizeBankName(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (upper === '7902099709') return 'LAXMAN';
  if (upper === 'PHONEPE QR') return 'REALPAY';
  if (upper === 'SPICEMONEY QR') return 'SPICE';
  return trimmed;
}

const SETTINGS_CACHE_KEY = 'ali:settings:snapshot';

async function getAppSettingsSnapshot(client = null, options = {}) {
  const useCache = !client && !options.bypassCache;
  const loadFromDb = async () => {
    const queryRunner = client ? (sql, params) => client.query(sql, params) : queryRead;
    const result = await queryRunner(`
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
  return dbManager.executeShardWrite(`setting-${key}`, async (writePool, shard) => {
    const client = await writePool.connect();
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
      dbManager.scheduleMetadataMirror(`setting-${key}`, (p) =>
        p.query(
          `INSERT INTO app_settings (key, value, updated_at)
           VALUES ($1, $2::jsonb, CURRENT_TIMESTAMP)
           ON CONFLICT (key) DO UPDATE
           SET value = EXCLUDED.value, updated_at = CURRENT_TIMESTAMP`,
          [key, JSON.stringify(nextValue)]
        ), shard
      );
      await cacheStore.del(SETTINGS_CACHE_KEY);
      const snapshot = await getAppSettingsSnapshot(writePool, { bypassCache: true });
      await cacheStore.set(SETTINGS_CACHE_KEY, snapshot, 300);
      publishSettingsEvent(snapshot);
      return snapshot;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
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
  'A K', 'S A', 'M A', 'ALI ENTERPRISES',
  'LAXMAN', 'SACHIN', 'SPICE', 'FINO',
  'AXIS', 'BOB', 'REALPAY',
]);

app.post('/api/settings/banks', async (req, res) => {
  const rawName = String(req.body?.name || '').trim().toUpperCase();
  const name =
    rawName === '7902099709' ? 'LAXMAN' :
    rawName === 'PHONEPE QR' ? 'REALPAY' :
    rawName === 'SPICEMONEY QR' ? 'SPICE' :
    rawName;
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
    if (oldName !== newName) {
      dbManager.scheduleMetadataMirror(`bank-rename-${oldName}`, (p) =>
        p.query(`UPDATE transactions SET bank = $2 WHERE upper(trim(bank)) = $1`, [oldName, newName])
      );
      markArchiveMutated();
      if (renamedTransactions) {
        await cacheStore.bumpTxEpoch();
        publishTransactionEvent('sync', { reason: 'bank-renamed' });
      }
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

function sumInventorySnapshots(shardResults) {
  const counts = {};
  let totalValue = 0;
  let updatedAt = null;
  for (const { result } of shardResults) {
    for (const row of result.rows) {
      const denomination = Number(row.denomination);
      const count = Number(row.count) || 0;
      counts[denomination] = (counts[denomination] || 0) + count;
      totalValue += denomination * count;
      if (row.updatedAt && (!updatedAt || new Date(row.updatedAt).getTime() > new Date(updatedAt).getTime())) {
        updatedAt = row.updatedAt;
      }
    }
  }
  return { counts, totalValue, updatedAt };
}

function mergeRowsByIdDesc(shardResults, limit = 0) {
  const byId = new Map();
  for (const { result } of shardResults) {
    for (const row of result.rows) {
      byId.set(String(row.id), row);
    }
  }
  const sorted = Array.from(byId.values()).sort((a, b) => Number(b.id) - Number(a.id));
  return limit > 0 ? sorted.slice(0, limit) : sorted;
}

function combineInventorySnapshots(snapshots) {
  const counts = {};
  let totalValue = 0;
  let updatedAt = null;
  for (const snap of snapshots) {
    if (!snap || typeof snap !== 'object') continue;
    for (const [denomStr, rawCount] of Object.entries(snap.counts || {})) {
      const denomination = Number(denomStr);
      const count = Number(rawCount) || 0;
      counts[denomination] = (counts[denomination] || 0) + count;
      totalValue += denomination * count;
    }
    if (snap.updatedAt && (!updatedAt || new Date(snap.updatedAt).getTime() > new Date(updatedAt).getTime())) {
      updatedAt = snap.updatedAt;
    }
  }
  return { counts, totalValue, updatedAt };
}

let archiveEpoch = 1;
let archiveChangedAt = 0;
let lastKnownArchiveGlobalInv = null;
const lastKnownArchiveUserInv = new Map();
function markArchiveMutated() {
  archiveEpoch += 1;
  archiveChangedAt = Date.now();
}

// 5. REST API for Transactions (PostgreSQL + Multi-Shard Capacity Rollover)
async function getCashNoteInventorySnapshot() {
  const epoch = await cacheStore.getTxEpoch();
  const hotSql = `
    SELECT denomination, note_count::float8 AS count, updated_at AS "updatedAt"
    FROM cash_note_inventory
    ORDER BY denomination DESC
  `;
  const hotSnapPromise = cacheStore.getOrSet(`ali:inv:hot:global:e${epoch}`, 120, async () => {
    const res = await dbManager.queryHotShards(hotSql);
    return sumInventorySnapshots(res);
  });

  const archiveSnapPromise = dbManager.archiveEntries.length > 0
    ? cacheStore.getOrSet(`ali:inv:arch:global:ae${archiveEpoch}`, 3600, async () => {
        const res = await dbManager.queryArchiveShards(hotSql);
        const snap = sumInventorySnapshots(res);
        lastKnownArchiveGlobalInv = snap;
        return snap;
      }, { memoryOnly: true }).catch((err) => {
        if (lastKnownArchiveGlobalInv) {
          console.warn('⚠️ Archive global vault unavailable; using cached archive snapshot:', err?.message || err);
          return lastKnownArchiveGlobalInv;
        }
        throw err;
      })
    : Promise.resolve(null);

  const [hotSnap, archiveSnap] = await Promise.all([hotSnapPromise, archiveSnapPromise]);
  return combineInventorySnapshots([hotSnap, archiveSnap]);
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
  const userInvSql = `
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
  `;
  const hotSnapPromise = cacheStore.getOrSet(`ali:inv:hot:user:e${epoch}:${keysHash}`, 120, async () => {
    const res = await dbManager.queryHotShards(userInvSql, [ownerKeys]);
    return sumInventorySnapshots(res);
  });

  const archiveSnapPromise = dbManager.archiveEntries.length > 0
    ? cacheStore.getOrSet(`ali:inv:arch:user:ae${archiveEpoch}:${keysHash}`, 3600, async () => {
        const res = await dbManager.queryArchiveShards(userInvSql, [ownerKeys]);
        const snap = sumInventorySnapshots(res);
        lastKnownArchiveUserInv.set(keysHash, snap);
        return snap;
      }, { memoryOnly: true }).catch((err) => {
        const fallback = lastKnownArchiveUserInv.get(keysHash);
        if (fallback) {
          console.warn('⚠️ Archive user vault unavailable; using cached archive snapshot:', err?.message || err);
          return fallback;
        }
        throw err;
      })
    : Promise.resolve(null);

  const [hotSnap, archiveSnap] = await Promise.all([hotSnapPromise, archiveSnapPromise]);
  return combineInventorySnapshots([hotSnap, archiveSnap]);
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

function isAuthUserAdmin(authUser) {
  if (!authUser) return false;
  const email = String(authUser.email || '').trim().toLowerCase();
  return Boolean(authUser.is_admin || authUser.isAdmin || adminEmails.has(email) || email === 'alienterprese@gmail.com');
}

function buildAuthOwnerKeys(authUser) {
  const email = String(authUser?.email || '').trim().toLowerCase();
  const emailPrefix = email ? email.split('@')[0] : '';
  const displayName = String(authUser?.display_name || authUser?.displayName || '').trim();
  return [...new Set(
    [displayName, email, emailPrefix]
      .map(normalizeCashInventoryOwnerKey)
      .filter(Boolean)
  )].sort();
}

async function queryOverviewSliceFromShards(queryShardsFn, isAdmin, ownerKeys) {
  const ownerWhere = isAdmin ? '' : 'WHERE owner_key = ANY($1::text[])';
  const params = isAdmin ? [] : [ownerKeys];

  const companySql = `
    SELECT
      location_key AS "location",
      company_key AS "companyName",
      COALESCE(SUM(total_credit), 0)::float8 AS "totalCredit",
      COALESCE(SUM(total_debit), 0)::float8 AS "totalDebit",
      COALESCE(SUM(cash_in), 0)::float8 AS "cashIn",
      COALESCE(SUM(cash_out), 0)::float8 AS "cashOut",
      COALESCE(SUM(upi_in), 0)::float8 AS "upiIn",
      COALESCE(SUM(upi_out), 0)::float8 AS "upiOut",
      COALESCE(SUM(tx_count), 0)::bigint AS "txCount",
      MAX(last_tx_date) AS "lastTxDate"
    FROM company_balance_summary
    ${ownerWhere}
    GROUP BY location_key, company_key
  `;

  const bankSql = `
    SELECT
      bank_key AS "bankKey",
      is_apb_child AS "isApbChild",
      COALESCE(SUM(total_in), 0)::float8 AS "totalIn",
      COALESCE(SUM(total_out), 0)::float8 AS "totalOut",
      COALESCE(SUM(net_balance), 0)::float8 AS "netBalance",
      COALESCE(SUM(tx_count), 0)::bigint AS "txCount",
      MAX(last_tx_date) AS "lastTxDate"
    FROM bank_balance_summary
    ${ownerWhere}
    GROUP BY bank_key, is_apb_child
  `;

  const cashHistorySql = `
    SELECT
      location_key AS "location",
      COALESCE(SUM(total_credit), 0)::float8 AS "totalCredit",
      COALESCE(SUM(total_debit), 0)::float8 AS "totalDebit",
      COALESCE(SUM(tx_count), 0)::bigint AS "txCount"
    FROM cash_history_summary
    ${ownerWhere}
    GROUP BY location_key
  `;

  const [companyResults, bankResults, cashHistoryResults] = await Promise.all([
    queryShardsFn(companySql, params),
    queryShardsFn(bankSql, params),
    queryShardsFn(cashHistorySql, params),
  ]);

  const pickRows = (shardResults) => shardResults.flatMap(({ result }) => result?.rows || []);
  return {
    companyRows: pickRows(companyResults),
    bankRows: pickRows(bankResults),
    cashHistoryRows: pickRows(cashHistoryResults),
  };
}

function mergeLatestIsoDate(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  const ta = new Date(a).getTime();
  const tb = new Date(b).getTime();
  if (Number.isFinite(ta) && Number.isFinite(tb)) return tb > ta ? b : a;
  return b > a ? b : a;
}

function combineOverviewSlices(slices) {
  const companyMap = new Map();
  const allTimeLocationTotals = {};
  const allTimeGrandTotals = {
    credit: 0,
    debit: 0,
    net: 0,
    cashIn: 0,
    cashOut: 0,
    upiIn: 0,
    upiOut: 0,
    txCount: 0,
  };
  let commissionTotalAllTime = 0;

  const bankStats = {};
  const bankBalances = {};
  const aliMasterStats = { totalIn: 0, totalOut: 0, netBalance: 0, txCount: 0, lastTxDate: '' };
  const finoSubBanks = new Set(['FINO', 'BOB FINO', 'PNB FINO', 'SBI FINO', 'SB FINO']);
  const finoMasterStats = { totalIn: 0, totalOut: 0, netBalance: 0, txCount: 0, lastTxDate: '' };

  const historyByLocation = {};
  const historyTotal = { totalCredit: 0, totalDebit: 0, netBalance: 0, txCount: 0 };

  for (const slice of slices) {
    if (!slice || typeof slice !== 'object') continue;

    for (const row of slice.companyRows || []) {
      const location = String(row.location || 'NA').trim().toUpperCase() || 'NA';
      const rawCompany = String(row.companyName || 'NA').trim().toUpperCase() || 'NA';
      const totalCredit = Number(row.totalCredit) || 0;
      const totalDebit = Number(row.totalDebit) || 0;
      const cashIn = Number(row.cashIn) || 0;
      const cashOut = Number(row.cashOut) || 0;
      const upiIn = Number(row.upiIn) || 0;
      const upiOut = Number(row.upiOut) || 0;
      const txCount = Number(row.txCount) || 0;
      const lastTxDate = String(row.lastTxDate || '');

      allTimeGrandTotals.credit += totalCredit;
      allTimeGrandTotals.debit += totalDebit;
      allTimeGrandTotals.cashIn += cashIn;
      allTimeGrandTotals.cashOut += cashOut;
      allTimeGrandTotals.upiIn += upiIn;
      allTimeGrandTotals.upiOut += upiOut;
      allTimeGrandTotals.txCount += txCount;

      if (rawCompany === 'COMMISSION') {
        commissionTotalAllTime += totalCredit - totalDebit;
      }

      if (rawCompany === 'NA') continue;

      const mappedCompany = rawCompany === 'XPREES BEES' ? 'MEESHO' : rawCompany;
      const key = `${mappedCompany}::${location}`;
      const current = companyMap.get(key) || {
        displayName: `${mappedCompany} ${location}`,
        location,
        companyName: mappedCompany,
        totalCredit: 0,
        totalDebit: 0,
        cashIn: 0,
        cashOut: 0,
        upiIn: 0,
        upiOut: 0,
        netBalance: 0,
        transactionCount: 0,
        lastTransactionDate: '',
      };
      current.totalCredit += totalCredit;
      current.totalDebit += totalDebit;
      current.cashIn += cashIn;
      current.cashOut += cashOut;
      current.upiIn += upiIn;
      current.upiOut += upiOut;
      current.netBalance = current.totalCredit - current.totalDebit;
      current.transactionCount += txCount;
      current.lastTransactionDate = mergeLatestIsoDate(current.lastTransactionDate, lastTxDate);
      companyMap.set(key, current);

      if (!mappedCompany.includes('INTERNAL TRANSFER') && !mappedCompany.includes('COMMISSION')) {
        if (!allTimeLocationTotals[location]) {
          allTimeLocationTotals[location] = {
            credit: 0, debit: 0, net: 0, cashIn: 0, cashOut: 0, upiIn: 0, upiOut: 0, txCount: 0,
          };
        }
        const loc = allTimeLocationTotals[location];
        loc.credit += totalCredit;
        loc.debit += totalDebit;
        loc.net = loc.credit - loc.debit;
        loc.cashIn += cashIn;
        loc.cashOut += cashOut;
        loc.upiIn += upiIn;
        loc.upiOut += upiOut;
        loc.txCount += txCount;
      }
    }

    for (const row of slice.bankRows || []) {
      const bankKey = String(row.bankKey || '').trim().toUpperCase();
      if (!bankKey) continue;
      const isApbChild = Boolean(row.isApbChild);
      const totalIn = Number(row.totalIn) || 0;
      const totalOut = Number(row.totalOut) || 0;
      const netBalance = Number(row.netBalance) || 0;
      const txCount = Number(row.txCount) || 0;
      const lastTxDate = String(row.lastTxDate || '');

      if (!bankStats[bankKey]) {
        bankStats[bankKey] = { totalIn: 0, totalOut: 0, netBalance: 0, txCount: 0, lastTxDate: '' };
      }
      bankStats[bankKey].totalIn += totalIn;
      bankStats[bankKey].totalOut += totalOut;
      bankStats[bankKey].netBalance += netBalance;
      bankStats[bankKey].txCount += txCount;
      bankStats[bankKey].lastTxDate = mergeLatestIsoDate(bankStats[bankKey].lastTxDate, lastTxDate);
      bankBalances[bankKey] = bankStats[bankKey].netBalance;

      if (bankKey === 'ALI ENTERPRISES' || isApbChild) {
        aliMasterStats.totalIn += totalIn;
        aliMasterStats.totalOut += totalOut;
        aliMasterStats.netBalance += netBalance;
        aliMasterStats.txCount += txCount;
        aliMasterStats.lastTxDate = mergeLatestIsoDate(aliMasterStats.lastTxDate, lastTxDate);
      }

      if (finoSubBanks.has(bankKey)) {
        finoMasterStats.totalIn += totalIn;
        finoMasterStats.totalOut += totalOut;
        finoMasterStats.netBalance += netBalance;
        finoMasterStats.txCount += txCount;
        finoMasterStats.lastTxDate = mergeLatestIsoDate(finoMasterStats.lastTxDate, lastTxDate);
      }
    }

    for (const row of slice.cashHistoryRows || []) {
      const location = String(row.location || 'NA').trim().toUpperCase() || 'NA';
      const totalCredit = Number(row.totalCredit) || 0;
      const totalDebit = Number(row.totalDebit) || 0;
      const txCount = Number(row.txCount) || 0;

      if (!historyByLocation[location]) {
        historyByLocation[location] = { totalCredit: 0, totalDebit: 0, netBalance: 0, txCount: 0 };
      }
      historyByLocation[location].totalCredit += totalCredit;
      historyByLocation[location].totalDebit += totalDebit;
      historyByLocation[location].netBalance =
        historyByLocation[location].totalCredit - historyByLocation[location].totalDebit;
      historyByLocation[location].txCount += txCount;

      historyTotal.totalCredit += totalCredit;
      historyTotal.totalDebit += totalDebit;
      historyTotal.netBalance = historyTotal.totalCredit - historyTotal.totalDebit;
      historyTotal.txCount += txCount;
    }
  }

  allTimeGrandTotals.net = allTimeGrandTotals.credit - allTimeGrandTotals.debit;

  const companySummaries = Array.from(companyMap.values()).sort((a, b) => {
    const ta = a.lastTransactionDate ? new Date(a.lastTransactionDate).getTime() : 0;
    const tb = b.lastTransactionDate ? new Date(b.lastTransactionDate).getTime() : 0;
    return tb - ta;
  });

  return {
    companySummaries,
    allTimeLocationTotals,
    allTimeGrandTotals,
    commissionTotalAllTime,
    bankBalances,
    bankStats,
    aliMasterStats,
    finoMasterStats,
    historyCashTotals: {
      byLocation: historyByLocation,
      total: historyTotal,
    },
    updatedAt: new Date().toISOString(),
  };
}

const lastKnownArchiveOverview = new Map();

async function getOverviewSummarySnapshot(authUser) {
  const isAdmin = isAuthUserAdmin(authUser);
  const ownerKeys = isAdmin ? [] : buildAuthOwnerKeys(authUser);
  if (!isAdmin && ownerKeys.length === 0) {
    return combineOverviewSlices([]);
  }

  const scopeHash = isAdmin
    ? 'all'
    : createHash('sha1').update(ownerKeys.join('|')).digest('hex').slice(0, 16);
  const epoch = await cacheStore.getTxEpoch();

  const hotPromise = cacheStore.getOrSet(`ali:sum:hot:e${epoch}:${scopeHash}`, 120, async () => (
    queryOverviewSliceFromShards(dbManager.queryHotShards, isAdmin, ownerKeys)
  ));

  const archivePromise = dbManager.archiveEntries.length > 0
    ? cacheStore.getOrSet(`ali:sum:arch:ae${archiveEpoch}:${scopeHash}`, 3600, async () => {
        const slice = await queryOverviewSliceFromShards(dbManager.queryArchiveShards, isAdmin, ownerKeys);
        lastKnownArchiveOverview.set(scopeHash, slice);
        return slice;
      }, { memoryOnly: true }).catch((err) => {
        const fallback = lastKnownArchiveOverview.get(scopeHash);
        if (fallback) {
          console.warn('⚠️ Archive summary unavailable; using cached archive summary:', err?.message || err);
          return fallback;
        }
        throw err;
      })
    : Promise.resolve(null);

  const [hotSlice, archiveSlice] = await Promise.all([hotPromise, archivePromise]);
  return {
    isAdmin,
    ...combineOverviewSlices([hotSlice, archiveSlice]),
  };
}

app.get('/api/summaries/overview', async (req, res) => {
  await withDatabase(res, async () => {
    res.json(await getOverviewSummarySnapshot(req.authUser));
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
  const limit = parseTransactionLimit(req.query.limit, 500);
  await withDatabase(res, async () => {
    const epoch = await cacheStore.getTxEpoch();
    const rows = await cacheStore.getOrSet(`ali:tx:recent:e${epoch}:l${limit}`, 60, async () => {
      const shardResults = await dbManager.queryRecentSmart(`
        SELECT ${transactionSummaryFields}
        FROM transactions
        ORDER BY transactions.id DESC
        LIMIT $1
      `, limit);
      return mergeRowsByIdDesc(shardResults, limit);
    }, { memoryOnly: true });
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
      const shardResults = await dbManager.queryShardsForDateRange(
        req.query.dateFrom,
        req.query.dateTo,
        query.text,
        query.values
      );
      const rows = mergeRowsByIdDesc(shardResults, query.limit + 1);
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
    }, { memoryOnly: true });
    res.json(payload);
  });
});

// Endpoint to fetch transactions modified since a given timestamp (for direct SQL edits)
app.get('/api/transactions/modified-since', async (req, res) => {
  const since = req.query.since ? new Date(String(req.query.since)) : new Date(0);
  const safeSince = isNaN(since.getTime()) ? new Date(0) : since;
  const limit = Math.min(parseTransactionLimit(req.query.limit, 200), 1000);
  await withDatabase(res, async () => {
    // Only query cold archive DB if an archive edit/delete happened after `since`
    const includeArchive = archiveChangedAt > 0 && archiveChangedAt > safeSince.getTime();
    const runner = includeArchive ? dbManager.queryAllShards : dbManager.queryHotShards;
    const shardResults = await runner(`
      SELECT ${transactionSummaryFields}, updated_at AS "updatedAt"
      FROM transactions
      WHERE updated_at > $1
      ORDER BY updated_at ASC
      LIMIT $2
    `, [safeSince, limit]);
    const combined = shardResults
      .flatMap(({ result }) => result.rows)
      .sort((a, b) => new Date(a.updatedAt).getTime() - new Date(b.updatedAt).getTime())
      .slice(0, limit);
    res.json(combined);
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
      // Only active Neon shards participate in live change-cursor polling; archive edits broadcast via Socket.IO & archiveChangedAt.
      const shardResults = await dbManager.queryHotShards(`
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

      const mergedRows = shardResults
        .flatMap(({ result }) => result.rows)
        .sort((a, b) => Number(a.cursor) - Number(b.cursor))
        .slice(0, limit);

      const changes = mergedRows.map(row => ({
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
    }, { memoryOnly: true });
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
    const epoch = await cacheStore.getTxEpoch();
    const safeBefore = Number.isInteger(beforeId) && beforeId > 0 ? beforeId : 0;
    const rows = await cacheStore.getOrSet(
      `ali:tx:all:e${epoch}:ae${archiveEpoch}:l${limit}:b${safeBefore}`,
      90,
      async () => {
        const shardResults = await dbManager.queryAllShards(query, values);
        return mergeRowsByIdDesc(shardResults, limit);
      },
      { memoryOnly: true }
    );
    res.json(rows);
  });
});

async function resolveIncomingSlip(rawSlip, label) {
  if (typeof rawSlip !== 'string' || !rawSlip.startsWith('data:')) {
    return rawSlip || null;
  }
  // Prevent large base64 slips from ever bloating PostgreSQL storage again.
  const uploadedUrl = await uploadDataUriToCloudinary(rawSlip, { label });
  return uploadedUrl || rawSlip;
}

function serializeBreakdown(rawBreakdown) {
  if (!rawBreakdown) return '{}';
  if (typeof rawBreakdown === 'string') {
    try {
      const parsed = JSON.parse(rawBreakdown);
      return JSON.stringify(parsed && typeof parsed === 'object' ? parsed : {});
    } catch {
      return '{}';
    }
  }
  if (typeof rawBreakdown === 'object' && !Array.isArray(rawBreakdown)) {
    return JSON.stringify(rawBreakdown);
  }
  return '{}';
}

function normalizeIsoDate(rawDate) {
  if (!rawDate) return new Date().toISOString();
  const parsed = new Date(rawDate);
  if (Number.isNaN(parsed.getTime())) return null;
  return typeof rawDate === 'string' && rawDate.includes('T') && rawDate.endsWith('Z')
    ? rawDate
    : parsed.toISOString();
}

app.post('/api/transactions', async (req, res) => {
  const tx = req.body || {};
  const numericAmount = Number(tx.amount);
  if (!Number.isFinite(numericAmount) || numericAmount < 0) {
    return res.status(400).json({ error: 'A valid non-negative amount is required.' });
  }
  const txType = tx.type === 'debit' ? 'debit' : (tx.type === 'credit' || !tx.type ? 'credit' : null);
  if (!txType) {
    return res.status(400).json({ error: 'Invalid transaction type.' });
  }
  const isoDate = normalizeIsoDate(tx.date);
  if (!isoDate) {
    return res.status(400).json({ error: 'Invalid transaction date.' });
  }
  const clientId = typeof tx.clientId === 'string' && tx.clientId.trim() ? tx.clientId.trim() : null;

  await withDatabase(res, async () => {
    if (clientId) {
      const existingByClientId = await dbManager.queryHotShards(
        `SELECT ${transactionSelectFields} FROM transactions WHERE client_id = $1 LIMIT 1`,
        [clientId]
      ).catch(() => []);
      const existingRow = existingByClientId.flatMap(({ result }) => result.rows)[0];
      if (existingRow) {
        const noteInventory = await getCashNoteInventorySnapshot();
        return res.status(200).json({ id: existingRow.id, noteInventory, ok: true, duplicate: true });
      }
    }

    const resolvedSlip = await resolveIncomingSlip(tx.slip, `tx-${clientId || Date.now()}`);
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
      isoDate, tx.manualDate || null, numericAmount,
      txType, tx.company || null, tx.person || null, tx.notes || '',
      tx.paymentMethod || 'cash', tx.location || '', tx.recordedBy || null,
      normalizeBankName(tx.bank), resolvedSlip, serializeBreakdown(tx.breakdown),
      Boolean(tx.isSettlement), clientId
    ];
    const { transaction } = await dbManager.executeShardWrite('insert-tx', async (writePool, shard) => {
      const result = await writePool.query(query, values);
      return { transaction: result.rows[0], writtenShard: shard };
    });
    dbManager.scheduleMirror(`upsert-tx-${transaction.id}`, () => dbManager.mirrorTransactionUpsert(transaction));
    const nextEpoch = await cacheStore.bumpTxEpoch();
    await cacheStore.set(`ali:tx:item:e${nextEpoch}:${transaction.id}`, transaction, 120);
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
    const epoch = await cacheStore.getTxEpoch();
    const cacheKey = `ali:tx:item:e${epoch}:ae${archiveEpoch}:${id}`;
    const cached = await cacheStore.get(cacheKey);
    if (cached) return res.json(cached);

    // Check hot Neon shards first so recent receipt lookups never touch Aiven
    const hotResults = await dbManager.queryHotShards(`
      SELECT ${transactionSelectFields}
      FROM transactions
      WHERE id = $1
    `, [id]);
    let foundRow = hotResults.flatMap(({ result }) => result.rows)[0];
    if (!foundRow && dbManager.archiveEntries.length > 0) {
      const archiveResults = await dbManager.queryArchiveShards(`
        SELECT ${transactionSelectFields}
        FROM transactions
        WHERE id = $1
      `, [id]);
      foundRow = archiveResults.flatMap(({ result }) => result.rows)[0];
    }
    if (!foundRow) return res.status(404).json({ error: 'Transaction not found.' });
    await cacheStore.set(cacheKey, foundRow, 120);
    res.json(foundRow);
  });
});

app.put('/api/transactions/:id', async (req, res) => {
  const id = Number(req.params.id);
  const tx = req.body || {};
  if (!Number.isInteger(id) || id < 1) {
    return res.status(400).json({ error: 'A valid transaction id is required.' });
  }
  const numericAmount = Number(tx.amount);
  if (!Number.isFinite(numericAmount) || numericAmount < 0) {
    return res.status(400).json({ error: 'A valid non-negative amount is required.' });
  }
  const txType = tx.type === 'debit' ? 'debit' : (tx.type === 'credit' || !tx.type ? 'credit' : null);
  if (!txType) {
    return res.status(400).json({ error: 'Invalid transaction type.' });
  }
  const isoDate = normalizeIsoDate(tx.date);
  if (!isoDate) {
    return res.status(400).json({ error: 'Invalid transaction date.' });
  }

  await withDatabase(res, async () => {
    const resolvedSlip = await resolveIncomingSlip(tx.slip, `tx-${id}`);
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
      isoDate, tx.manualDate || null, numericAmount,
      txType, tx.company || null, tx.person || null, tx.notes || '',
      tx.paymentMethod || 'cash', tx.location || '', tx.recordedBy || null,
      normalizeBankName(tx.bank), resolvedSlip, serializeBreakdown(tx.breakdown),
      Boolean(tx.isSettlement), tx.clientId || null, id
    ];
    const result = await dbManager.updateTransactionAcrossShards(id, query, values);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Transaction not found.' });
    const transaction = result.rows[0];
    if (result.touchedArchive) markArchiveMutated();
    const nextEpoch = await cacheStore.bumpTxEpoch();
    await cacheStore.set(`ali:tx:item:e${nextEpoch}:ae${archiveEpoch}:${transaction.id}`, transaction, 120);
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
    const result = await dbManager.deleteTransactionAcrossShards(id);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Transaction not found.' });

    const prevArchiveEpoch = archiveEpoch;
    if (result.touchedArchive) markArchiveMutated();
    const epoch = await cacheStore.getTxEpoch();
    await cacheStore.bumpTxEpoch();
    await cacheStore.del(`ali:tx:item:e${epoch}:ae${prevArchiveEpoch}:${id}`);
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
      const response = await fetch(
        `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
        { signal: AbortSignal.timeout(15_000) }
      );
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
        const fileResponse = await fetch(
          `https://api.telegram.org/bot${botToken}/getFile?file_id=${encodeURIComponent(fileId)}`,
          { signal: AbortSignal.timeout(15_000) }
        );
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
      let parsed;
      try {
        parsed = new URL(decodeURIComponent(requestedUrl));
      } catch {
        return res.status(400).json({ error: 'Malformed upstream URL.' });
      }
      const allowedHosts = new Set(['api.telegram.org', 'cdn.discordapp.com', 'media.discordapp.net']);
      if (parsed.protocol !== 'https:' || !allowedHosts.has(parsed.hostname)) {
        return res.status(400).json({ error: 'Upstream file host is not allowed.' });
      }
      upstreamUrl = parsed.toString();
    }

    if (!upstreamUrl) return res.status(404).json({ error: 'File was not found.' });
    const telegramRes = await fetch(upstreamUrl, { signal: AbortSignal.timeout(20_000) });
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
    });
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('Error in fetchFile proxy:', error);
    res.status(502).json({ error: 'Unable to fetch upstream file.' });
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
      signal: AbortSignal.timeout(15_000),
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
  if (!publicId || !/^[A-Za-z0-9_./-]{1,256}$/.test(publicId) || publicId.includes('..')) {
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
      signal: AbortSignal.timeout(15_000),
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
    origin: (origin, callback) => callback(null, isOriginAllowed(origin)),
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
    await dbManager.ensureAnySchemaReady();
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '');
    if (!token) {
      return next(new Error('Sign-in required.'));
    }
    const user = await verifyFirebaseRequestToken(token);
    if (!user) {
      return next(new Error('Sign-in required.'));
    }
    socket.data.user = user;
    return next();
  } catch (error) {
    console.warn('Socket authentication rejected:', error?.message || error);
    return next(new Error('Authentication failed.'));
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

let archiveInProgress = false;
async function runSafeArchive(options = {}) {
  if (archiveInProgress) {
    throw new Error('Archive job is already running.');
  }
  archiveInProgress = true;
  try {
    const maxArchiveSizeMb = Math.max(0, Number.parseFloat(process.env.ARCHIVE_MAX_SIZE_MB || '850') || 850);
    const keepMonths = Math.max(1, Number.parseInt(process.env.ARCHIVE_KEEP_MONTHS || '2', 10) || 2);
    const res = await archiveTransactionsToAiven({
      dbManager,
      keepMonths,
      maxArchiveSizeMb,
      cacheStore,
      ...options,
    });
    if (res?.archivedCount > 0 && !res?.dryRun) {
      markArchiveMutated();
    }
    return res;
  } finally {
    archiveInProgress = false;
  }
}

app.post('/api/admin/archive-month', requireAuth, async (req, res) => {
  if (!isAuthUserAdmin(req.authUser)) {
    return res.status(403).json({ error: 'Admin permission required.' });
  }
  if (dbManager.archiveEntries.length === 0) {
    return res.status(400).json({ error: 'ARCHIVE_DATABASE_URLS is not configured.' });
  }
  const rawBeforeDateIso = req.body?.beforeDateIso ? String(req.body.beforeDateIso).trim() : null;
  if (rawBeforeDateIso && (!/^\d{4}-\d{2}-\d{2}/.test(rawBeforeDateIso) || Number.isNaN(new Date(rawBeforeDateIso).getTime()))) {
    return res.status(400).json({ error: 'beforeDateIso must be a valid ISO date string (YYYY-MM-DD...).' });
  }
  try {
    const result = await runSafeArchive({
      month: req.body?.month || null,
      beforeDateIso: rawBeforeDateIso,
      dryRun: Boolean(req.body?.dryRun),
    });
    return res.json(result);
  } catch (error) {
    console.error('Month-wise archive failed:', error);
    return res.status(500).json({ error: error?.message || 'Archive failed.' });
  }
});

// 7. Static Frontend & SPA Catch-all
app.use(express.static(path.join(__dirname, '../dist'), {
  maxAge: '1h',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    }
  },
}));

app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../dist/index.html'));
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  if (res.headersSent) {
    return next(err);
  }
  res.status(500).json({ error: 'Internal Server Error' });
});

let archiveStartupTimer = null;
let archiveIntervalTimer = null;

const PORT = process.env.PORT || 3001;
server.listen(PORT, () => {
  console.log(`🚀 Server is running on port ${PORT}`);
  if (process.env.AUTO_ARCHIVE_ENABLED === 'true' && dbManager.archiveEntries.length > 0) {
    const triggerAutoArchive = () => {
      void runSafeArchive()
        .then((res) => {
          if (res?.archivedCount > 0) {
            console.log(`📦 Auto-archived ${res.archivedCount} closed-month transactions from Neon to ${res.targetArchive}.`);
          }
        })
        .catch((err) => console.warn('⚠️ Auto-archive warning:', err?.message || err));
    };
    archiveStartupTimer = setTimeout(triggerAutoArchive, 15_000);
    archiveIntervalTimer = setInterval(triggerAutoArchive, 12 * 3600 * 1000);
  }
});

function shutdownGracefully(signal) {
  console.log(`🛑 Received ${signal}; closing server cleanly...`);
  if (archiveStartupTimer) clearTimeout(archiveStartupTimer);
  if (archiveIntervalTimer) clearInterval(archiveIntervalTimer);
  server.close(async () => {
    await Promise.allSettled([
      dbManager.close(),
      cacheStore.close(),
    ]);
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 10_000).unref();
}

process.on('SIGTERM', () => shutdownGracefully('SIGTERM'));
process.on('SIGINT', () => shutdownGracefully('SIGINT'));
