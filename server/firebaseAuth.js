const { createVerify, randomUUID } = require('crypto');

const TRANSIENT_OR_CLIENT_401_CODES = new Set([
  'auth/id-token-expired',
  'auth/argument-error',
  'auth/invalid-id-token',
  'auth/id-token-revoked',
  'auth/user-disabled',
  'auth/user-not-found',
]);

function defaultNormaliseEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function createAuthError(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

function parseJwt(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return { header, payload, signature: parts[2], rawHeaderAndPayload: `${parts[0]}.${parts[1]}` };
  } catch {
    return null;
  }
}

function getAuthErrorStatus(error) {
  const code = String(error?.code || '');
  return TRANSIENT_OR_CLIENT_401_CODES.has(code) ? 401 : 503;
}

function isReadOnlyDbError(error) {
  return error?.code === '25006' || /read-only/i.test(String(error?.message || ''));
}

function createFirebaseAuthService({
  pool,
  queryRead = (sql, params) => pool.query(sql, params),
  onUserSynced = null,
  cacheStore,
  adminEmails = new Set(),
  firebaseProjectId = 'ali-enterprises-21c89',
  getVerifiedFirebaseAuth = () => null,
  hashPassword,
  normaliseEmail = defaultNormaliseEmail,
  generateId = randomUUID,
  fetchImpl = globalThis.fetch,
}) {
  let googlePublicCertsCache = null;
  let googlePublicCertsExpiry = 0;
  const inFlightUserSync = new Map();

  async function getGooglePublicCerts(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && googlePublicCertsCache && now < googlePublicCertsExpiry) {
      return googlePublicCertsCache;
    }
    try {
      const res = await fetchImpl('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
      if (res.ok) {
        googlePublicCertsCache = await res.json();
        googlePublicCertsExpiry = now + 6 * 3600 * 1000;
        return googlePublicCertsCache;
      }
    } catch (err) {
      console.warn('Unable to fetch Google public certs for token verification:', err.message);
    }
    return googlePublicCertsCache || {};
  }

  async function verifyFirebaseTokenPublic(token) {
    const parsed = parseJwt(token);
    if (!parsed || !parsed.payload || !parsed.header) {
      throw createAuthError('Invalid Firebase token format.', 'auth/argument-error');
    }

    const { header, payload, signature, rawHeaderAndPayload } = parsed;
    const nowSec = Math.floor(Date.now() / 1000);

    if (header.alg !== 'RS256' || !header.kid || !signature) {
      throw createAuthError('Invalid Firebase token algorithm or key identifier.', 'auth/argument-error');
    }

    if (payload.exp && payload.exp < nowSec) {
      throw createAuthError('Firebase session expired. Please sign in again.', 'auth/id-token-expired');
    }

    const expectedIssuer = `https://securetoken.google.com/${firebaseProjectId}`;
    const allowedAudiences = new Set([firebaseProjectId, 'ali-enterprises-21c89'].filter(Boolean));
    if (payload.iss !== expectedIssuer || !allowedAudiences.has(payload.aud)) {
      throw createAuthError('Invalid Firebase token issuer or audience.', 'auth/argument-error');
    }

    let cert = null;
    let certs = {};
    try {
      certs = await getGooglePublicCerts(false);
      cert = certs[header.kid] || null;
      if (!cert) {
        certs = await getGooglePublicCerts(true);
        cert = certs[header.kid] || null;
      }
    } catch (certErr) {
      console.warn('Public cert lookup warning:', certErr.message);
    }

    if (!cert) {
      const hasAnyCerts = certs && Object.keys(certs).length > 0;
      if (hasAnyCerts) {
        throw createAuthError('Unknown Firebase signing key.', 'auth/argument-error');
      }
      throw createAuthError('Authentication signing certificates unavailable.', 'auth/service-unavailable');
    }

    let isValid = false;
    try {
      const verifier = createVerify('RSA-SHA256');
      verifier.update(rawHeaderAndPayload);
      isValid = verifier.verify(cert, Buffer.from(signature, 'base64url'));
    } catch (verifyErr) {
      throw createAuthError(`Invalid Firebase token signature: ${verifyErr.message}`, 'auth/argument-error');
    }
    if (!isValid) {
      throw createAuthError('Invalid Firebase token signature.', 'auth/argument-error');
    }

    if (!payload.sub && !payload.user_id) {
      throw createAuthError('Missing user identity in token.', 'auth/argument-error');
    }

    return {
      uid: payload.sub || payload.user_id,
      email: payload.email,
      name: payload.name || (payload.email ? payload.email.split('@')[0] : 'User'),
    };
  }

  async function syncFirebaseUserInDb(uid, email, displayName) {
    const runOnce = async () => {
      const existing = await queryRead(
        `SELECT id, email, password_hash, display_name, is_admin, firebase_uid
         FROM app_users
         WHERE firebase_uid = $1 OR LOWER(email) = $2
         ORDER BY CASE WHEN firebase_uid = $1 THEN 0 ELSE 1 END, created_at ASC`,
        [uid, email]
      );

      if (existing.rowCount > 0) {
        const rows = existing.rows;
        const byUid = rows.find((r) => r.firebase_uid === uid) || null;
        const byEmail = rows.find((r) => normaliseEmail(r.email) === email) || null;

        // Reconcile two separate rows (one matched by firebase_uid, another by email)
        // without triggering a unique constraint violation on email or firebase_uid.
        if (byUid && byEmail && byUid.id !== byEmail.id) {
          await pool.query(
            `UPDATE app_users SET firebase_uid = NULL WHERE id = $1`,
            [byUid.id]
          );
          const mergedAdmin = Boolean(byEmail.is_admin || byUid.is_admin);
          const mergedName = byEmail.display_name || byUid.display_name || displayName;
          const reconciled = await pool.query(
            `UPDATE app_users
             SET firebase_uid = $1,
                 email = $2,
                 display_name = COALESCE(NULLIF(display_name, ''), $3),
                 is_admin = $4
             WHERE id = $5
             RETURNING id, email, password_hash, display_name, is_admin, firebase_uid`,
            [uid, email, mergedName, mergedAdmin, byEmail.id]
          );
          onUserSynced?.(reconciled.rows[0]);
          return reconciled.rows[0];
        }

        const target = byEmail || byUid || rows[0];
        const needsUpdate =
          target.firebase_uid !== uid ||
          normaliseEmail(target.email) !== email ||
          (!target.display_name && Boolean(displayName));

        if (!needsUpdate) {
          return target;
        }

        try {
          const updated = await pool.query(
            `UPDATE app_users
             SET firebase_uid = $1,
                 email = $2,
                 display_name = COALESCE(NULLIF(display_name, ''), $3)
             WHERE id = $4
             RETURNING id, email, password_hash, display_name, is_admin, firebase_uid`,
            [uid, email, displayName, target.id]
          );
          onUserSynced?.(updated.rows[0]);
          return updated.rows[0];
        } catch (updateErr) {
          if (isReadOnlyDbError(updateErr)) {
            return {
              ...target,
              firebase_uid: uid,
              email,
              display_name: target.display_name || displayName,
            };
          }
          throw updateErr;
        }
      }

      const created = await pool.query(
        `INSERT INTO app_users (id, email, password_hash, firebase_uid, display_name, is_admin)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO UPDATE
         SET firebase_uid = EXCLUDED.firebase_uid,
             display_name = COALESCE(NULLIF(app_users.display_name, ''), EXCLUDED.display_name)
         RETURNING id, email, password_hash, display_name, is_admin, firebase_uid`,
        [generateId(), email, hashPassword(generateId()), uid, displayName, adminEmails.has(email)]
      );
      onUserSynced?.(created.rows[0]);
      return created.rows[0];
    };

    try {
      return await runOnce();
    } catch (err) {
      // Retry once if a concurrent login raced on a unique constraint (e.g. firebase_uid).
      if (err?.code === '23505') {
        return await runOnce();
      }
      throw err;
    }
  }

  async function findOrCreateFirebaseUser(decodedToken) {
    const email = normaliseEmail(decodedToken?.email);
    if (!email) {
      throw createAuthError('Firebase account has no verified email address.', 'auth/argument-error');
    }
    const uid = String(decodedToken?.uid || '').trim();
    if (!uid) {
      throw createAuthError('Missing user identity in token.', 'auth/argument-error');
    }

    const authCacheKey = `ali:auth:uid:${uid}`;
    const cachedUser = await cacheStore.get(authCacheKey);
    if (cachedUser && normaliseEmail(cachedUser.email) === email) {
      return cachedUser;
    }

    const inFlightKey = `${uid}:${email}`;
    if (inFlightUserSync.has(inFlightKey)) {
      return inFlightUserSync.get(inFlightKey);
    }

    const displayName = String(decodedToken.name || email.split('@')[0] || 'User').trim().slice(0, 100);
    const syncPromise = (async () => {
      try {
        const userRow = await syncFirebaseUserInDb(uid, email, displayName);
        await cacheStore.set(authCacheKey, userRow, 900);
        return userRow;
      } finally {
        inFlightUserSync.delete(inFlightKey);
      }
    })();

    inFlightUserSync.set(inFlightKey, syncPromise);
    return syncPromise;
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
      if (TRANSIENT_OR_CLIENT_401_CODES.has(String(adminErr?.code || ''))) {
        throw adminErr;
      }
      console.warn('Firebase Admin verification failed, falling back to public verification:', adminErr.message);
    }

    if (!decodedToken) {
      decodedToken = await verifyFirebaseTokenPublic(token);
    }

    return findOrCreateFirebaseUser(decodedToken);
  }

  return {
    verifyFirebaseTokenPublic,
    findOrCreateFirebaseUser,
    verifyFirebaseRequestToken,
    getAuthErrorStatus,
  };
}

module.exports = {
  createFirebaseAuthService,
  getAuthErrorStatus,
  isReadOnlyDbError,
  parseJwt,
};
