import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createCacheStore, normalizeRedisUrl, sanitizeErrorMessage } = require('./cache.js');

test('memory fallback cache stores, returns, and deletes entries', async () => {
  const store = createCacheStore({ redisUrl: '' });
  try {
    assert.equal(await store.get('missing'), null);
    await store.set('ali:test:1', { ok: true, count: 42 }, 30);
    assert.deepEqual(await store.get('ali:test:1'), { ok: true, count: 42 });
    assert.equal(store.getStatus().mode, 'memory-fallback');

    await store.del('ali:test:1');
    assert.equal(await store.get('ali:test:1'), null);
  } finally {
    await store.close();
  }
});

test('getOrSet deduplicates concurrent cache misses and serves cached hits', async () => {
  const store = createCacheStore({ redisUrl: '' });
  try {
    let dbCalls = 0;
    const loader = async () => {
      dbCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 15));
      return { rows: [1, 2, 3] };
    };

    const [a, b, c] = await Promise.all([
      store.getOrSet('ali:recent', 30, loader),
      store.getOrSet('ali:recent', 30, loader),
      store.getOrSet('ali:recent', 30, loader),
    ]);

    assert.equal(dbCalls, 1);
    assert.deepEqual(a, { rows: [1, 2, 3] });
    assert.deepEqual(b, { rows: [1, 2, 3] });
    assert.deepEqual(c, { rows: [1, 2, 3] });

    const cached = await store.getOrSet('ali:recent', 30, loader);
    assert.equal(dbCalls, 1);
    assert.deepEqual(cached, { rows: [1, 2, 3] });
  } finally {
    await store.close();
  }
});

test('epoch bump invalidates transaction read keys in O(1)', async () => {
  const store = createCacheStore({ redisUrl: '' });
  try {
    const epoch1 = await store.getTxEpoch();
    await store.set(`ali:tx:recent:e${epoch1}:l500`, [{ id: '1' }], 60);
    assert.deepEqual(await store.get(`ali:tx:recent:e${epoch1}:l500`), [{ id: '1' }]);

    const epoch2 = await store.bumpTxEpoch();
    assert.ok(epoch2 > epoch1);
    assert.equal(await store.get(`ali:tx:recent:e${epoch2}:l500`), null);
  } finally {
    await store.close();
  }
});

test('redis client mode reads, writes, bumps epoch, and falls back gracefully on error', async () => {
  const backing = new Map();
  let failCommands = false;

  class MockRedisClient {
    constructor() {
      this.status = 'ready';
      this.handlers = new Map();
    }
    on(event, fn) {
      this.handlers.set(event, fn);
      if (event === 'ready') fn();
    }
    async get(key) {
      if (failCommands) throw new Error('redis temporary timeout');
      return backing.has(key) ? backing.get(key) : null;
    }
    async set(key, value, modeOrFlag) {
      if (failCommands) throw new Error('redis temporary timeout');
      if (modeOrFlag === 'NX' && backing.has(key)) return null;
      backing.set(key, value);
      return 'OK';
    }
    async del(key) {
      if (failCommands) throw new Error('redis temporary timeout');
      backing.delete(key);
      return 1;
    }
    async incr(key) {
      if (failCommands) throw new Error('redis temporary timeout');
      const next = (Number.parseInt(backing.get(key) || '1', 10) || 1) + 1;
      backing.set(key, String(next));
      return next;
    }
    async quit() {
      this.status = 'end';
    }
  }

  const store = createCacheStore({
    redisUrl: 'rediss://default:secret@example.upstash.io:6379',
    RedisClient: MockRedisClient,
  });

  try {
    assert.equal(store.getStatus().mode, 'redis');
    assert.equal(store.getStatus().redisConnected, true);

    await store.set('ali:settings:snapshot', { companies: ['ASHIRVAD'] }, 300);
    assert.deepEqual(await store.get('ali:settings:snapshot'), { companies: ['ASHIRVAD'] });

    const e1 = await store.getTxEpoch();
    const e2 = await store.bumpTxEpoch();
    assert.equal(e2, e1 + 1);

    // Simulate Redis transient error — must fall back to memory cache without throwing
    failCommands = true;
    const fallbackRead = await store.get('ali:settings:snapshot');
    assert.deepEqual(fallbackRead, { companies: ['ASHIRVAD'] });
  } finally {
    await store.close();
  }
});

test('normalizeRedisUrl strips accidental quotes and prefix, and sanitizeErrorMessage redacts secrets', () => {
  assert.equal(
    normalizeRedisUrl('REDIS_URL="rediss://default:secret@host.upstash.io:6379"'),
    'rediss://default:secret@host.upstash.io:6379'
  );
  assert.equal(
    normalizeRedisUrl('"rediss://default:secret@host.upstash.io:6379"'),
    'rediss://default:secret@host.upstash.io:6379'
  );
  const sanitized = sanitizeErrorMessage(new Error('connect ENOENT //default:secret123@host.upstash.io:6379'));
  assert.ok(!sanitized.includes('secret123'));
});

test('L1 memory cache avoids repeated Redis commands and memoryOnly skips Redis network writes', async () => {
  const backing = new Map();
  let getCalls = 0;
  let setCalls = 0;
  let incrCalls = 0;

  class CountingRedisClient {
    constructor() {
      this.status = 'ready';
    }
    on(event, fn) {
      if (event === 'ready') fn();
    }
    async get(key) {
      getCalls += 1;
      return backing.has(key) ? backing.get(key) : null;
    }
    async set(key, value, modeOrFlag) {
      setCalls += 1;
      if (modeOrFlag === 'NX' && backing.has(key)) return null;
      backing.set(key, value);
      return 'OK';
    }
    async del(key) {
      backing.delete(key);
      return 1;
    }
    async incr(key) {
      incrCalls += 1;
      const next = (Number.parseInt(backing.get(key) || '1', 10) || 1) + 1;
      backing.set(key, String(next));
      return next;
    }
    async quit() {
      this.status = 'end';
    }
  }

  const store = createCacheStore({
    redisUrl: 'rediss://default:secret@example.upstash.io:6379',
    RedisClient: CountingRedisClient,
    epochCacheMs: 5000,
  });

  try {
    // Small key writes once to L1 + L2, then repeated reads hit L1 RAM with 0 extra Redis gets
    await store.set('ali:settings:snapshot', { companies: ['ASHIRVAD'] }, 300);
    assert.equal(setCalls, 1);
    for (let i = 0; i < 10; i += 1) {
      assert.deepEqual(await store.get('ali:settings:snapshot'), { companies: ['ASHIRVAD'] });
    }
    assert.equal(getCalls, 0);

    // memoryOnly skips Redis completely (0 sets, 0 gets)
    const setBefore = setCalls;
    const getBefore = getCalls;
    const largePayload = await store.getOrSet('ali:tx:recent:e1:l500', 60, async () => [{ id: '1' }], {
      memoryOnly: true,
    });
    assert.deepEqual(largePayload, [{ id: '1' }]);
    assert.deepEqual(await store.get('ali:tx:recent:e1:l500', { memoryOnly: true }), [{ id: '1' }]);
    assert.equal(setCalls, setBefore);
    assert.equal(getCalls, getBefore);

    // Burst getTxEpoch hits Redis at most once within epochCacheMs, and bumpTxEpoch updates L1 immediately
    const e1 = await store.getTxEpoch();
    const getsAfterFirstEpoch = getCalls;
    assert.equal(await store.getTxEpoch(), e1);
    assert.equal(await store.getTxEpoch(), e1);
    assert.equal(getCalls, getsAfterFirstEpoch);

    const e2 = await store.bumpTxEpoch();
    assert.equal(incrCalls, 1);
    assert.equal(e2, e1 + 1);
    assert.equal(await store.getTxEpoch(), e2);
    assert.equal(getCalls, getsAfterFirstEpoch);

    // Reading a key present only in Redis populates L1 RAM so subsequent reads cost 0 Redis commands
    backing.set('ali:remote:key', JSON.stringify({ hello: 'world' }));
    const remoteGetsBefore = getCalls;
    assert.deepEqual(await store.get('ali:remote:key'), { hello: 'world' });
    assert.equal(getCalls, remoteGetsBefore + 1);
    assert.deepEqual(await store.get('ali:remote:key'), { hello: 'world' });
    assert.equal(getCalls, remoteGetsBefore + 1);
  } finally {
    await store.close();
  }
});
