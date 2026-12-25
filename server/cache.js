const Redis = require('ioredis');

const TX_EPOCH_KEY = 'ali:meta:tx_epoch';
const DEFAULT_MAX_MEMORY_ENTRIES = 500;

function normalizeRedisUrl(raw) {
  let value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return '';
  if (/^REDIS_URL\s*=/i.test(value)) {
    value = value.replace(/^REDIS_URL\s*=\s*/i, '').trim();
  }
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1).trim();
  }
  return value;
}

function sanitizeErrorMessage(err) {
  const msg = String(err?.message || err || 'Redis error');
  return msg.replace(/rediss?:\/\/[^\s]+/gi, '[redacted-redis-url]').replace(/\/\/[^@\s]+@/g, '//[redacted]@');
}

function buildRedisOptions(redisUrl) {
  const lower = typeof redisUrl === 'string' ? redisUrl.toLowerCase() : '';
  const isTls = lower.startsWith('rediss://') || lower.includes('.upstash.io');
  return {
    connectTimeout: 2500,
    commandTimeout: 1500,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: false,
    retryStrategy(times) {
      return Math.min(times * 1000, 15000);
    },
    ...(isTls ? { tls: { rejectUnauthorized: false } } : {}),
  };
}

function createCacheStore(options = {}) {
  const redisUrl = normalizeRedisUrl(options.redisUrl);
  const maxMemoryEntries = Math.max(50, Number(options.maxMemoryEntries) || DEFAULT_MAX_MEMORY_ENTRIES);
  const epochCacheMs = Math.max(0, Number(options.epochCacheMs ?? 300_000) || 0);

  // Local L1/fallback store: key -> { valueJson, expiresAt }
  const memoryMap = new Map();
  const inFlight = new Map();
  let localTxEpoch = 1;
  let lastEpochFetchedAt = 0;
  let redis = null;
  let redisConnected = false;
  let lastRedisError = null;

  if (redisUrl) {
    try {
      const ClientCtor = options.RedisClient || Redis;
      redis = new ClientCtor(redisUrl, buildRedisOptions(redisUrl));
      redis.on('ready', () => {
        redisConnected = true;
        lastRedisError = null;
        console.log('⚡ Redis cache connected and ready.');
      });
      redis.on('close', () => {
        redisConnected = false;
      });
      redis.on('end', () => {
        redisConnected = false;
      });
      redis.on('error', (err) => {
        redisConnected = false;
        lastRedisError = sanitizeErrorMessage(err);
      });
    } catch (err) {
      redis = null;
      lastRedisError = sanitizeErrorMessage(err);
      console.warn('⚠️ Redis init failed, using in-memory fallback cache:', lastRedisError);
    }
  }

  function isRedisReady() {
    return Boolean(redis && (redis.status === 'ready' || redisConnected));
  }

  function setMemory(key, jsonString, ttlSeconds) {
    const ttlMs = Math.max(1, Number(ttlSeconds) || 30) * 1000;
    if (memoryMap.has(key)) {
      memoryMap.delete(key);
    } else if (memoryMap.size >= maxMemoryEntries) {
      const oldestKey = memoryMap.keys().next().value;
      if (oldestKey !== undefined) memoryMap.delete(oldestKey);
    }
    memoryMap.set(key, {
      valueJson: jsonString,
      expiresAt: Date.now() + ttlMs,
    });
  }

  function getMemory(key) {
    const entry = memoryMap.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      memoryMap.delete(key);
      return null;
    }
    // Refresh insertion order for true LRU eviction
    memoryMap.delete(key);
    memoryMap.set(key, entry);
    return entry.valueJson;
  }

  async function get(key, options = {}) {
    // Check L1 Node RAM first so repeated reads cost 0 Redis commands & 0 network bandwidth.
    const localRaw = getMemory(key);
    if (localRaw !== null) {
      try {
        return JSON.parse(localRaw);
      } catch {
        memoryMap.delete(key);
      }
    }

    if (!options.memoryOnly && isRedisReady()) {
      try {
        const raw = await redis.get(key);
        if (raw !== null && raw !== undefined) {
          const parsed = JSON.parse(raw);
          // Cache Redis hits in L1 Node RAM longer to avoid repeated Redis GET commands and bandwidth.
          const l1Ttl = Math.max(1, Math.min(Number(options.l1TtlSeconds) || 900, 1800));
          setMemory(key, raw, l1Ttl);
          return parsed;
        }
        return null;
      } catch (err) {
        lastRedisError = sanitizeErrorMessage(err);
      }
    }

    return null;
  }

  async function set(key, value, ttlSeconds = 60, options = {}) {
    const jsonString = JSON.stringify(value);
    const safeTtl = Math.max(1, Math.floor(Number(ttlSeconds) || 60));
    setMemory(key, jsonString, safeTtl);

    if (!options.memoryOnly && isRedisReady()) {
      try {
        await redis.set(key, jsonString, 'EX', safeTtl);
      } catch (err) {
        lastRedisError = sanitizeErrorMessage(err);
      }
    }
  }

  async function del(key, options = {}) {
    memoryMap.delete(key);
    if (!options.memoryOnly && isRedisReady()) {
      try {
        await redis.del(key);
      } catch (err) {
        lastRedisError = sanitizeErrorMessage(err);
      }
    }
  }

  async function getTxEpoch() {
    if (lastEpochFetchedAt > 0 && Date.now() - lastEpochFetchedAt < epochCacheMs) {
      return localTxEpoch;
    }

    if (isRedisReady()) {
      try {
        const raw = await redis.get(TX_EPOCH_KEY);
        if (raw !== null && raw !== undefined) {
          const parsed = Number.parseInt(raw, 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            // Never regress localTxEpoch backward if Redis restarted or missed an offline bump.
            if (parsed > localTxEpoch) {
              localTxEpoch = parsed;
            }
            lastEpochFetchedAt = Date.now();
            return localTxEpoch;
          }
        }
        await redis.set(TX_EPOCH_KEY, String(localTxEpoch), 'NX');
        lastEpochFetchedAt = Date.now();
        return localTxEpoch;
      } catch (err) {
        lastRedisError = sanitizeErrorMessage(err);
      }
    }
    return localTxEpoch;
  }

  async function bumpTxEpoch() {
    localTxEpoch += 1;
    lastEpochFetchedAt = Date.now();
    if (isRedisReady()) {
      try {
        const next = await redis.incr(TX_EPOCH_KEY);
        if (Number.isFinite(next) && next > localTxEpoch) {
          localTxEpoch = next;
        }
        lastEpochFetchedAt = Date.now();
      } catch (err) {
        lastRedisError = sanitizeErrorMessage(err);
      }
    }
    return localTxEpoch;
  }

  async function getOrSet(key, ttlSeconds, loaderFn, options = {}) {
    const cached = await get(key, options);
    if (cached !== null) {
      return cached;
    }

    if (inFlight.has(key)) {
      return inFlight.get(key);
    }

    const promise = (async () => {
      try {
        const freshValue = await loaderFn();
        if (freshValue !== undefined && freshValue !== null) {
          await set(key, freshValue, ttlSeconds, options);
        }
        return freshValue;
      } finally {
        inFlight.delete(key);
      }
    })();

    inFlight.set(key, promise);
    return promise;
  }

  function getStatus() {
    return {
      configured: Boolean(redisUrl),
      mode: isRedisReady() ? 'redis' : 'memory-fallback',
      redisConnected: isRedisReady(),
      memoryEntries: memoryMap.size,
      txEpoch: localTxEpoch,
      ...(lastRedisError ? { lastError: lastRedisError } : {}),
    };
  }

  async function close() {
    memoryMap.clear();
    inFlight.clear();
    if (redis && typeof redis.quit === 'function') {
      try {
        await redis.quit();
      } catch {
        redis.disconnect?.();
      }
    }
  }

  return {
    get,
    set,
    del,
    getTxEpoch,
    bumpTxEpoch,
    getOrSet,
    getStatus,
    close,
  };
}

const cacheStore = createCacheStore({
  redisUrl: process.env.REDIS_URL || '',
});

module.exports = {
  createCacheStore,
  cacheStore,
  normalizeRedisUrl,
  sanitizeErrorMessage,
};
