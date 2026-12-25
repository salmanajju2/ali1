import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMultiDbManager, parseDatabaseUrls, isUnavailableDbError } = require('./multiDb.js');
const { archiveTransactionsToAiven, getClosedMonthCutoffIso, getMonthRangeIso } = require('./archiveService.js');

test('parseDatabaseUrls deduplicates identical hosts and preserves unique backups', () => {
  const parsed = parseDatabaseUrls(
    'postgresql://u:p@primary.neon.tech/neondb?sslmode=require',
    'postgresql://u:p@primary.neon.tech:5432/neondb, postgresql://u:p@backup1.supabase.co/postgres , postgresql://u:p@backup2.aivencloud.com/defaultdb'
  );
  assert.equal(parsed.primary, 'postgresql://u:p@primary.neon.tech/neondb?sslmode=require');
  assert.equal(parsed.backups.length, 2);
  assert.ok(parsed.backups[0].includes('backup1.supabase.co'));
  assert.ok(parsed.backups[1].includes('backup2.aivencloud.com'));
});

test('isUnavailableDbError detects network, quota, and connection failures', () => {
  assert.equal(isUnavailableDbError({ code: 'ECONNREFUSED' }), true);
  assert.equal(isUnavailableDbError({ code: 'ENOTFOUND' }), true);
  assert.equal(isUnavailableDbError(new Error('Your project has exceeded the compute time quota')), true);
  assert.equal(isUnavailableDbError({ code: '23505', message: 'duplicate key' }), false);
});

test('queryRead fails over to healthy backup database when primary is unreachable', async () => {
  const primaryPool = {
    async query() {
      const err = new Error('Connection terminated unexpectedly');
      err.code = 'ECONNRESET';
      throw err;
    },
  };
  const backup1Pool = {
    async query(sql, params) {
      return { rowCount: 1, rows: [{ sql, params, source: 'backup-1' }] };
    },
  };

  const manager = createMultiDbManager({
    primaryUrl: 'postgresql://u:p@primary.example.com/db',
    primaryPoolOverride: primaryPool,
    backupPoolsOverride: [{ label: 'backup-1', host: 'backup1.example.com', pool: backup1Pool }],
    schemaEnsurer: async () => {},
    readOnlyChecker: async () => false,
  });

  const res = await manager.queryRead('SELECT 1', ['ok']);
  assert.equal(res.rows[0].source, 'backup-1');
  assert.deepEqual(res.rows[0].params, ['ok']);
});

test('mirrorTransactionUpsert and mirrorTransactionDelete replicate to healthy backups even if one backup fails', async () => {
  const calls = [];
  const primaryPool = { async query() { return { rowCount: 1, rows: [] }; } };
  const failingBackup = {
    async query() {
      throw new Error('backup-1 offline');
    },
  };
  const healthyBackup = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rowCount: 1, rows: [] };
    },
  };

  const manager = createMultiDbManager({
    primaryUrl: 'postgresql://u:p@primary.example.com/db',
    primaryPoolOverride: primaryPool,
    backupPoolsOverride: [
      { label: 'backup-1', host: 'b1.example.com', pool: failingBackup },
      { label: 'backup-2', host: 'b2.example.com', pool: healthyBackup },
    ],
    schemaEnsurer: async () => {},
    readOnlyChecker: async () => false,
  });

  await manager.mirrorTransactionUpsert({
    id: '42',
    date: '2026-12-06T10:00:00Z',
    amount: 5000,
    type: 'credit',
    company: 'FINOVA',
    paymentMethod: 'cash',
    breakdown: { '500': 10 },
  });

  assert.equal(calls.length, 2);
  assert.ok(calls[0].sql.includes('INSERT INTO transactions'));
  assert.equal(calls[0].params[0], 42);
  assert.equal(calls[0].params[3], 5000);
  assert.ok(calls[1].sql.includes('setval'));

  await manager.mirrorTransactionDelete(42);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].sql.includes('DELETE FROM transactions'));
  assert.deepEqual(calls[2].params, [42]);
});

test('getHealthReport reports failover when primary is down but backup is healthy', async () => {
  const primaryPool = {
    async query() {
      throw new Error('primary down');
    },
  };
  const backupPool = {
    async query() {
      return { rows: [{ ok: 1 }] };
    },
  };

  const manager = createMultiDbManager({
    primaryUrl: 'postgresql://u:p@primary.example.com/db',
    primaryPoolOverride: primaryPool,
    backupPoolsOverride: [{ label: 'backup-1', host: 'backup1.example.com', pool: backupPool }],
    schemaEnsurer: async () => {},
    readOnlyChecker: async () => false,
  });

  const report = await manager.getHealthReport();
  assert.equal(report.ok, true);
  assert.equal(report.database, 'failover');
  assert.equal(report.primary.status, 'unavailable');
  assert.equal(report.backups[0].status, 'connected');
});

test('executeShardWrite automatically rolls over to shard-2 when shard-1 reaches DB_MAX_SIZE_MB', async () => {
  const shard1Calls = [];
  const shard2Calls = [];
  const shard1Pool = {
    async query(sql, params) {
      shard1Calls.push({ sql, params });
      if (sql.includes('MAX(id)')) return { rows: [{ max_tx_id: 7429, max_change_id: 9260 }] };
      if (sql.includes('FROM app_users')) return { rows: [] };
      if (sql.includes('FROM app_settings')) return { rows: [] };
      return { rowCount: 1, rows: [{ id: '1' }] };
    },
  };
  const shard2Pool = {
    async query(sql, params) {
      shard2Calls.push({ sql, params });
      if (sql.includes('MAX(id)')) return { rows: [{ max_tx_id: 0, max_change_id: 0 }] };
      return { rowCount: 1, rows: [{ id: '7430', shard: 'shard-2' }] };
    },
  };

  let shard1Size = 425;
  const manager = createMultiDbManager({
    primaryUrl: 'postgresql://u:p@shard1.example.com/db',
    maxShardSizeMb: 420,
    primaryPoolOverride: shard1Pool,
    overflowPoolsOverride: [{ label: 'shard-2', host: 'shard2.example.com', pool: shard2Pool }],
    schemaEnsurer: async () => {},
    readOnlyChecker: async () => false,
    sizeChecker: async (pool) => (pool === shard1Pool ? shard1Size : 12),
  });

  const result = await manager.executeShardWrite('insert-tx', async (writePool, shard) => {
    const res = await writePool.query('INSERT INTO transactions ...', []);
    return { row: res.rows[0], shard: shard.label };
  });

  assert.equal(result.shard, 'shard-2');
  assert.equal(result.row.id, '7430');
  assert.ok(shard2Calls.some((c) => c.sql.includes("setval(pg_get_serial_sequence('transactions'") && c.params[0] === 7429));
  assert.ok(shard2Calls.some((c) => c.sql.includes("setval(pg_get_serial_sequence('transaction_change_log'") && c.params[0] === 9260));
  assert.equal(shard1Calls.some((c) => c.sql.includes('INSERT INTO transactions')), false);
});

test('executeShardWrite rolls over mid-write on 25006 read-only error and queryAllShards merges across shards', async () => {
  const shard1Pool = {
    async query(sql) {
      if (sql.includes('INSERT INTO transactions')) {
        const roErr = new Error('cannot execute INSERT in a read-only transaction');
        roErr.code = '25006';
        throw roErr;
      }
      if (sql.includes('MAX(id)')) return { rows: [{ max_tx_id: 100, max_change_id: 200 }] };
      if (sql.includes('FROM app_users') || sql.includes('FROM app_settings')) return { rows: [] };
      if (sql.includes('SELECT')) return { rowCount: 1, rows: [{ id: '100', amount: 500 }] };
      return { rowCount: 1, rows: [] };
    },
  };
  const shard2Pool = {
    async query(sql) {
      if (sql.includes('INSERT INTO transactions')) {
        return { rowCount: 1, rows: [{ id: '101', amount: 250 }] };
      }
      if (sql.includes('MAX(id)')) return { rows: [{ max_tx_id: 0, max_change_id: 0 }] };
      if (sql.includes('SELECT')) return { rowCount: 1, rows: [{ id: '101', amount: 250 }] };
      return { rowCount: 1, rows: [] };
    },
  };

  let shard1ReadOnly = false;
  const manager = createMultiDbManager({
    primaryUrl: 'postgresql://u:p@shard1.example.com/db',
    maxShardSizeMb: 420,
    primaryPoolOverride: shard1Pool,
    overflowPoolsOverride: [{ label: 'shard-2', host: 'shard2.example.com', pool: shard2Pool }],
    schemaEnsurer: async () => {},
    readOnlyChecker: async (pool) => (pool === shard1Pool ? shard1ReadOnly : false),
    sizeChecker: async () => 100,
  });

  const writeRes = await manager.executeShardWrite('insert-tx', async (writePool, shard) => {
    shard1ReadOnly = true;
    const r = await writePool.query('INSERT INTO transactions ...');
    return { id: r.rows[0].id, shard: shard.label };
  });

  assert.equal(writeRes.shard, 'shard-2');
  assert.equal(writeRes.id, '101');

  const all = await manager.queryAllShards('SELECT id, amount FROM transactions');
  assert.equal(all.length, 2);
  const combined = all.flatMap(({ result }) => result.rows);
  assert.equal(combined.length, 2);
});

test('queryShardsForDateRange routes old dates to Aiven archive and current dates to Neon', async () => {
  let neonQueries = 0;
  let aivenQueries = 0;

  const neonPool = {
    async query(sql) {
      if (sql.includes('MIN(date)')) {
        return { rows: [{ min_date: '2026-12-01T00:00:00.000Z', max_date: '2026-12-06T12:00:00.000Z', cnt: '500' }] };
      }
      neonQueries += 1;
      return { rowCount: 1, rows: [{ id: '8000', date: '2026-12-05T10:00:00.000Z' }] };
    },
  };

  const aivenArchivePool = {
    async query(sql) {
      if (sql.includes('MIN(date)')) {
        return { rows: [{ min_date: '2026-08-01T00:00:00.000Z', max_date: '2026-11-30T23:59:59.000Z', cnt: '6929' }] };
      }
      aivenQueries += 1;
      return { rowCount: 1, rows: [{ id: '1200', date: '2026-10-15T10:00:00.000Z' }] };
    },
  };

  const manager = createMultiDbManager({
    primaryUrl: 'postgresql://u:p@neon.example.com/neondb',
    primaryPoolOverride: neonPool,
    archivePoolsOverride: [{ label: 'archive-1', host: 'aiven.example.com', pool: aivenArchivePool }],
    schemaEnsurer: async () => {},
    readOnlyChecker: async () => false,
    sizeChecker: async () => 10,
  });

  // Old month query -> ONLY Aiven archive is queried, Neon is untouched.
  const oldRes = await manager.queryShardsForDateRange('2026-10-01', '2026-10-31', 'SELECT id FROM transactions');
  assert.equal(oldRes.length, 1);
  assert.equal(oldRes[0].shard.label, 'archive-1');
  assert.equal(neonQueries, 0);
  assert.equal(aivenQueries, 1);

  // Current month query -> ONLY Neon is queried, Aiven is untouched.
  const newRes = await manager.queryShardsForDateRange('2026-12-01', '2026-12-06', 'SELECT id FROM transactions');
  assert.equal(newRes.length, 1);
  assert.equal(newRes[0].shard.label, 'shard-1');
  assert.equal(neonQueries, 1);
  assert.equal(aivenQueries, 1);

  // Cross-month query -> BOTH Neon and Aiven are queried and combined.
  const spanRes = await manager.queryShardsForDateRange('2026-11-15', '2026-12-05', 'SELECT id FROM transactions');
  assert.equal(spanRes.length, 2);
  assert.equal(neonQueries, 2);
  assert.equal(aivenQueries, 2);

  // queryHotShards -> ONLY Neon is queried, Aiven stays completely untouched.
  const hotRes = await manager.queryHotShards('SELECT id FROM transactions');
  assert.equal(hotRes.length, 1);
  assert.equal(neonQueries, 3);
  assert.equal(aivenQueries, 2);

  // queryArchiveShards -> ONLY Aiven is queried, Neon stays untouched.
  const archRes = await manager.queryArchiveShards('SELECT id FROM transactions');
  assert.equal(archRes.length, 1);
  assert.equal(neonQueries, 3);
  assert.equal(aivenQueries, 3);
});

test('archiveTransactionsToAiven verifies counts & sums before deleting from Neon with change_log trigger disabled', async () => {
  const neonSqlLog = [];
  const aivenRows = new Map();
  const neonRows = new Map([
    [10, { id: 10, date: '2026-11-05T10:00:00.000Z', amount: 500, type: 'credit', breakdown: {} }],
    [11, { id: 11, date: '2026-11-20T10:00:00.000Z', amount: 300, type: 'debit', breakdown: {} }],
    [12, { id: 12, date: '2026-12-02T10:00:00.000Z', amount: 1000, type: 'credit', breakdown: {} }],
  ]);

  const neonQuery = async (sql, params = []) => {
    neonSqlLog.push(sql.trim());
    if (sql.includes('SELECT\n       COUNT(*)::BIGINT AS total_rows')) {
      const cutoff = params[0];
      const matches = [...neonRows.values()].filter((r) => r.date < cutoff);
      const sum = matches.reduce((s, r) => s + r.amount, 0);
      return { rows: [{ total_rows: String(matches.length), total_amount: sum.toFixed(2), min_date: '2026-11-05T10:00:00.000Z', max_date: '2026-11-20T10:00:00.000Z' }] };
    }
    if (sql.includes('FROM app_users') || sql.includes('FROM app_settings')) return { rows: [] };
    if (sql.includes('SELECT id FROM transactions')) {
      const cutoff = params[0];
      return { rows: [...neonRows.values()].filter((r) => r.date < cutoff).map((r) => ({ id: r.id })) };
    }
    if (sql.includes('WHERE id = ANY') && sql.includes('SELECT id, date')) {
      return { rows: params[0].map((id) => neonRows.get(id)).filter(Boolean) };
    }
    if (sql.includes('SELECT COUNT(*)::BIGINT AS cnt')) {
      const subset = params[0].map((id) => neonRows.get(id)).filter(Boolean);
      const sum = subset.reduce((s, r) => s + r.amount, 0);
      return { rows: [{ cnt: String(subset.length), total: sum.toFixed(2) }] };
    }
    if (sql.includes('DELETE FROM transactions WHERE id = ANY')) {
      for (const id of params[0]) neonRows.delete(id);
      return { rowCount: params[0].length };
    }
    if (sql.includes('pg_database_size')) return { rows: [{ size_mb: 5 }] };
    return { rows: [], rowCount: 0 };
  };

  const neonPool = {
    query: neonQuery,
    async connect() {
      return { query: neonQuery, release() {} };
    },
  };

  const aivenPool = {
    async query(sql, params = []) {
      if (sql.includes('INSERT INTO transactions')) {
        for (let i = 0; i < params.length; i += 19) {
          const id = params[i];
          const date = params[i + 1];
          const amount = params[i + 3];
          const type = params[i + 4];
          aivenRows.set(id, { id, date, amount, type });
        }
        return { rowCount: Math.floor(params.length / 19) };
      }
      if (sql.includes('SELECT COUNT(*)::BIGINT AS cnt')) {
        const subset = params[0].map((id) => aivenRows.get(id)).filter(Boolean);
        const sum = subset.reduce((s, r) => s + r.amount, 0);
        return { rows: [{ cnt: String(subset.length), total: sum.toFixed(2) }] };
      }
      if (sql.includes('pg_database_size')) return { rows: [{ size_mb: 12 }] };
      return { rows: [], rowCount: 0 };
    },
  };

  const manager = createMultiDbManager({
    primaryUrl: 'postgresql://u:p@neon.example.com/neondb',
    primaryPoolOverride: neonPool,
    archivePoolsOverride: [{ label: 'archive-1', host: 'aiven.example.com', pool: aivenPool }],
    schemaEnsurer: async () => {},
    readOnlyChecker: async () => false,
    sizeChecker: async () => 12,
  });

  assert.equal(getClosedMonthCutoffIso(new Date('2026-12-06T12:00:00.000Z'), 2), '2026-11-01T00:00:00.000Z');
  assert.equal(getClosedMonthCutoffIso(new Date('2027-01-01T01:00:00.000Z'), 2), '2026-12-01T00:00:00.000Z');
  assert.equal(getClosedMonthCutoffIso(new Date('2026-12-06T12:00:00.000Z'), 1), '2026-12-01T00:00:00.000Z');
  assert.deepEqual(getMonthRangeIso('2026-11'), {
    start: '2026-11-01T00:00:00.000Z',
    end: '2026-12-01T00:00:00.000Z',
  });

  const result = await archiveTransactionsToAiven({
    dbManager: manager,
    beforeDateIso: '2026-12-01T00:00:00.000Z',
  });

  assert.equal(result.archivedCount, 2);
  assert.equal(result.totalAmount, '800.00');
  assert.equal(aivenRows.size, 2);
  assert.equal(neonRows.size, 1);
  assert.equal(neonRows.has(12), true);
  assert.ok(neonSqlLog.some((s) => s.includes("SET LOCAL app.skip_change_log = 'on'")));
});

test('queryAllShards and queryShardsForDateRange keep serving live shards when archive shard is offline', async () => {
  const hotPool = {
    async query(sql) {
      if (sql.includes('MIN(date)')) {
        return { rows: [{ min_date: '2026-12-01T00:00:00.000Z', max_date: '2026-12-25T12:00:00.000Z', cnt: '10' }] };
      }
      return { rowCount: 1, rows: [{ id: '9001', date: '2026-12-25T10:00:00.000Z' }] };
    },
  };
  const deadArchivePool = {
    async query() {
      const err = new Error('getaddrinfo ENOTFOUND archive.example.com');
      err.code = 'ENOTFOUND';
      throw err;
    },
  };

  const manager = createMultiDbManager({
    primaryUrl: 'postgresql://u:p@neon.example.com/neondb',
    primaryPoolOverride: hotPool,
    archivePoolsOverride: [{ label: 'archive-1', host: 'archive.example.com', pool: deadArchivePool }],
    schemaEnsurer: async () => {},
    readOnlyChecker: async () => false,
    sizeChecker: async () => 12,
  });

  const allRes = await manager.queryAllShards('SELECT id, date FROM transactions');
  assert.equal(allRes.length, 1);
  assert.equal(allRes[0].result.rows[0].id, '9001');

  const rangeRes = await manager.queryShardsForDateRange('2026-11-01', '2026-12-25', 'SELECT id, date FROM transactions');
  assert.equal(rangeRes.length, 1);
  assert.equal(rangeRes[0].result.rows[0].id, '9001');
});
