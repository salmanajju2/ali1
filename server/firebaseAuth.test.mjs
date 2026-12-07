import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { generateKeyPairSync, createSign } from 'node:crypto';

const require = createRequire(import.meta.url);
const { createFirebaseAuthService, getAuthErrorStatus, isReadOnlyDbError } = require('./firebaseAuth.js');
const { createCacheStore } = require('./cache.js');

function signJwt(header, payload, privateKeyPem) {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const body = `${encodedHeader}.${encodedPayload}`;
  const signer = createSign('RSA-SHA256');
  signer.update(body);
  const signature = signer.sign(privateKeyPem).toString('base64url');
  return `${body}.${signature}`;
}

test('getAuthErrorStatus classifies token errors as 401 and DB outages as 503', () => {
  assert.equal(getAuthErrorStatus({ code: 'auth/id-token-expired' }), 401);
  assert.equal(getAuthErrorStatus({ code: 'auth/argument-error' }), 401);
  assert.equal(getAuthErrorStatus({ code: 'auth/invalid-id-token' }), 401);
  assert.equal(getAuthErrorStatus({ code: 'ECONNREFUSED' }), 503);
  assert.equal(getAuthErrorStatus(new Error('Connection terminated unexpectedly')), 503);
});

test('verifyFirebaseTokenPublic rejects malformed, expired, and tampered tokens with 401 codes', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const cacheStore = createCacheStore({ redisUrl: '' });
  const auth = createFirebaseAuthService({
    pool: { query: async () => ({ rowCount: 0, rows: [] }) },
    cacheStore,
    hashPassword: (v) => `hash:${v}`,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ 'kid-1': publicKey }),
    }),
  });

  try {
    await assert.rejects(
      () => auth.verifyFirebaseTokenPublic('not-a-jwt'),
      (err) => err.code === 'auth/argument-error' && getAuthErrorStatus(err) === 401
    );

    const expiredToken = signJwt(
      { alg: 'RS256', kid: 'kid-1' },
      { sub: 'u1', email: 'user@example.com', exp: 10 },
      privateKey
    );
    await assert.rejects(
      () => auth.verifyFirebaseTokenPublic(expiredToken),
      (err) => err.code === 'auth/id-token-expired' && getAuthErrorStatus(err) === 401
    );

    const validToken = signJwt(
      { alg: 'RS256', kid: 'kid-1' },
      {
        sub: 'uid-123',
        email: 'user@example.com',
        iss: 'https://securetoken.google.com/ali-enterprises-21c89',
        aud: 'ali-enterprises-21c89',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      privateKey
    );
    const verified = await auth.verifyFirebaseTokenPublic(validToken);
    assert.equal(verified.uid, 'uid-123');
    assert.equal(verified.email, 'user@example.com');

    const parts = validToken.split('.');
    const tamperedPayload = Buffer.from(JSON.stringify({
      sub: 'uid-999',
      email: 'attacker@example.com',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })).toString('base64url');
    await assert.rejects(
      () => auth.verifyFirebaseTokenPublic(`${parts[0]}.${tamperedPayload}.${parts[2]}`),
      (err) => err.code === 'auth/argument-error' && getAuthErrorStatus(err) === 401
    );

    const forgedNoKid = `${Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url')}.${Buffer.from(JSON.stringify({
      sub: 'admin-1',
      email: 'ansaris1401@gmail.com',
      iss: 'https://securetoken.google.com/ali-enterprises-21c89',
      aud: 'ali-enterprises-21c89',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })).toString('base64url')}.sig`;
    await assert.rejects(
      () => auth.verifyFirebaseTokenPublic(forgedNoKid),
      (err) => err.code === 'auth/argument-error' && getAuthErrorStatus(err) === 401
    );

    const wrongIssuerToken = signJwt(
      { alg: 'RS256', kid: 'kid-1' },
      {
        sub: 'uid-123',
        email: 'user@example.com',
        iss: 'https://securetoken.google.com/other-project',
        aud: 'other-project',
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
      privateKey
    );
    await assert.rejects(
      () => auth.verifyFirebaseTokenPublic(wrongIssuerToken),
      (err) => err.code === 'auth/argument-error' && getAuthErrorStatus(err) === 401
    );
  } finally {
    await cacheStore.close();
  }
});

test('findOrCreateFirebaseUser deduplicates concurrent first logins without 23505 failure', async () => {
  const cacheStore = createCacheStore({ redisUrl: '' });
  let insertCount = 0;
  const rows = [];

  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM app_users')) {
        const [uid, email] = params;
        const matched = rows.filter((r) => r.firebase_uid === uid || r.email.toLowerCase() === email);
        return { rowCount: matched.length, rows: matched };
      }
      if (sql.includes('INSERT INTO app_users')) {
        insertCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 15));
        const [id, email, , firebaseUid, displayName, isAdmin] = params;
        const existingByEmail = rows.find((r) => r.email === email);
        if (existingByEmail) {
          existingByEmail.firebase_uid = firebaseUid;
          return { rowCount: 1, rows: [existingByEmail] };
        }
        const created = { id, email, firebase_uid: firebaseUid, display_name: displayName, is_admin: isAdmin };
        rows.push(created);
        return { rowCount: 1, rows: [created] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const auth = createFirebaseAuthService({
    pool,
    cacheStore,
    adminEmails: new Set(['ansaris1401@gmail.com']),
    hashPassword: (v) => `hash:${v}`,
  });

  try {
    const [u1, u2] = await Promise.all([
      auth.findOrCreateFirebaseUser({ uid: 'fb-1', email: 'ansaris1401@gmail.com', name: 'Ansari' }),
      auth.findOrCreateFirebaseUser({ uid: 'fb-1', email: 'ansaris1401@gmail.com', name: 'Ansari' }),
    ]);
    assert.equal(insertCount, 1);
    assert.equal(u1.id, u2.id);
    assert.equal(u1.is_admin, true);
  } finally {
    await cacheStore.close();
  }
});

test('findOrCreateFirebaseUser retries on 23505 unique race and reconciles split uid/email rows', async () => {
  const cacheStore = createCacheStore({ redisUrl: '' });
  const dbRows = [
    { id: 'row-old-uid', email: 'old@example.com', display_name: 'Old', is_admin: false, firebase_uid: 'fb-uid-1' },
    { id: 'row-email', email: 'ansaris1401@gmail.com', display_name: 'Ansari', is_admin: true, firebase_uid: null },
  ];

  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM app_users')) {
        const [uid, email] = params;
        const matched = dbRows.filter((r) => r.firebase_uid === uid || r.email.toLowerCase() === email);
        return { rowCount: matched.length, rows: matched };
      }
      if (sql.includes('SET firebase_uid = NULL')) {
        const [id] = params;
        const row = dbRows.find((r) => r.id === id);
        if (row) row.firebase_uid = null;
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('UPDATE app_users') && sql.includes('is_admin = $4')) {
        const [uid, email, displayName, isAdmin, id] = params;
        const row = dbRows.find((r) => r.id === id);
        if (dbRows.some((r) => r.id !== id && (r.email === email || (uid && r.firebase_uid === uid)))) {
          const dupErr = new Error('duplicate key value violates unique constraint');
          dupErr.code = '23505';
          throw dupErr;
        }
        row.firebase_uid = uid;
        row.email = email;
        row.display_name = row.display_name || displayName;
        row.is_admin = isAdmin;
        return { rowCount: 1, rows: [row] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const auth = createFirebaseAuthService({
    pool,
    cacheStore,
    hashPassword: (v) => `hash:${v}`,
  });

  try {
    const resolved = await auth.findOrCreateFirebaseUser({
      uid: 'fb-uid-1',
      email: 'Ansaris1401@gmail.com',
      name: 'Ansari',
    });
    assert.equal(resolved.id, 'row-email');
    assert.equal(resolved.firebase_uid, 'fb-uid-1');
    assert.equal(resolved.is_admin, true);
    assert.equal(dbRows[0].firebase_uid, null);
  } finally {
    await cacheStore.close();
  }
});

test('findOrCreateFirebaseUser recovers from transient 23505 insert collision', async () => {
  const cacheStore = createCacheStore({ redisUrl: '' });
  let selectCalls = 0;
  const existingRow = {
    id: 'row-1',
    email: 'ansaris1401@gmail.com',
    display_name: 'Ansari',
    is_admin: false,
    firebase_uid: 'fb-race',
  };

  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM app_users')) {
        selectCalls += 1;
        if (selectCalls === 1) return { rowCount: 0, rows: [] };
        return { rowCount: 1, rows: [existingRow] };
      }
      if (sql.includes('INSERT INTO app_users')) {
        const dupErr = new Error('duplicate key value violates unique constraint "app_users_firebase_uid_key"');
        dupErr.code = '23505';
        throw dupErr;
      }
      if (sql.includes('UPDATE app_users')) {
        const [uid, email] = params;
        existingRow.firebase_uid = uid;
        existingRow.email = email;
        return { rowCount: 1, rows: [existingRow] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const auth = createFirebaseAuthService({
    pool,
    cacheStore,
    hashPassword: (v) => `hash:${v}`,
  });

  try {
    const user = await auth.findOrCreateFirebaseUser({
      uid: 'fb-race',
      email: 'ansaris1401@gmail.com',
      name: 'Ansari',
    });
    assert.equal(selectCalls, 2);
    assert.equal(user.id, 'row-1');
  } finally {
    await cacheStore.close();
  }
});

test('findOrCreateFirebaseUser avoids writes for synced users and survives read-only DB updates', async () => {
  const cacheStore = createCacheStore({ redisUrl: '' });
  let updateCalls = 0;

  const syncedUser = {
    id: 'row-synced',
    email: 'abdulkadir706065@gmail.com',
    display_name: 'Abdul Kadir',
    is_admin: false,
    firebase_uid: 'fb-synced',
  };

  const unlinkedUser = {
    id: 'row-unlinked',
    email: 'ansaris1401@gmail.com',
    display_name: 'Ansari',
    is_admin: true,
    firebase_uid: null,
  };

  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM app_users')) {
        const [, email] = params;
        if (email === syncedUser.email) return { rowCount: 1, rows: [syncedUser] };
        if (email === unlinkedUser.email) return { rowCount: 1, rows: [unlinkedUser] };
        return { rowCount: 0, rows: [] };
      }
      if (sql.includes('UPDATE app_users')) {
        updateCalls += 1;
        const roErr = new Error('cannot execute UPDATE in a read-only transaction');
        roErr.code = '25006';
        throw roErr;
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const auth = createFirebaseAuthService({
    pool,
    cacheStore,
    hashPassword: (v) => `hash:${v}`,
  });

  try {
    assert.equal(isReadOnlyDbError({ code: '25006' }), true);

    const existing = await auth.findOrCreateFirebaseUser({
      uid: 'fb-synced',
      email: 'abdulkadir706065@gmail.com',
      name: 'Abdul Kadir',
    });
    assert.equal(existing.id, 'row-synced');
    assert.equal(updateCalls, 0);

    const fallbackUser = await auth.findOrCreateFirebaseUser({
      uid: 'fb-new-uid',
      email: 'ansaris1401@gmail.com',
      name: 'Ansari',
    });
    assert.equal(updateCalls, 1);
    assert.equal(fallbackUser.id, 'row-unlinked');
    assert.equal(fallbackUser.firebase_uid, 'fb-new-uid');
    assert.equal(fallbackUser.is_admin, true);
  } finally {
    await cacheStore.close();
  }
});
