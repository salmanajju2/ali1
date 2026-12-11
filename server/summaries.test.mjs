import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  buildAuthOwnerKeys,
  combineOverviewSlices,
  isAuthUserAdmin,
} = require('./overviewSummary.js');

test('isAuthUserAdmin and buildAuthOwnerKeys handle snake_case DB user rows safely', () => {
  assert.equal(isAuthUserAdmin({ email: 'staff@gmail.com', is_admin: false }), false);
  assert.equal(isAuthUserAdmin({ email: 'staff@gmail.com', is_admin: true }), true);
  assert.equal(isAuthUserAdmin({ email: 'alienterprese@gmail.com', is_admin: false }), true);
  assert.equal(
    isAuthUserAdmin({ email: 'boss@example.com', is_admin: false }, new Set(['boss@example.com'])),
    true
  );

  assert.deepEqual(
    buildAuthOwnerKeys({ email: 'Ansaris1401@gmail.com', display_name: 'ansaris1401' }),
    ['ansaris1401', 'ansaris1401@gmail.com']
  );
  assert.deepEqual(
    buildAuthOwnerKeys({ email: 'User.One@gmail.com', display_name: 'User One' }),
    ['user.one', 'user.one@gmail.com', 'userone']
  );
});

test('combineOverviewSlices merges Neon hot and Aiven archive summaries identically', () => {
  const hotSlice = {
    companyRows: [
      {
        location: 'BXU',
        companyName: 'MEESHO',
        totalCredit: 5000,
        totalDebit: 2000,
        cashIn: 3000,
        cashOut: 2000,
        upiIn: 2000,
        upiOut: 0,
        txCount: 4,
        lastTxDate: '2026-12-10T10:00:00.000Z',
      },
      {
        location: 'BXU',
        companyName: 'COMMISSION',
        totalCredit: 750,
        totalDebit: 50,
        cashIn: 0,
        cashOut: 0,
        upiIn: 750,
        upiOut: 50,
        txCount: 2,
        lastTxDate: '2026-12-10T09:00:00.000Z',
      },
      {
        location: 'BXU',
        companyName: 'NA',
        totalCredit: 10000,
        totalDebit: 9000,
        cashIn: 10000,
        cashOut: 9000,
        upiIn: 0,
        upiOut: 0,
        txCount: 5,
        lastTxDate: '2026-12-10T08:00:00.000Z',
      },
      {
        location: 'BXU',
        companyName: 'DELETED_CO',
        totalCredit: 0,
        totalDebit: 0,
        cashIn: 0,
        cashOut: 0,
        upiIn: 0,
        upiOut: 0,
        txCount: 0,
        lastTxDate: '2026-12-09T08:00:00.000Z',
      },
    ],
    bankRows: [
      {
        bankKey: 'ALI ENTERPRISES',
        isApbChild: false,
        totalIn: 10000,
        totalOut: 4000,
        netBalance: 6000,
        txCount: 5,
        lastTxDate: '2026-12-10T11:00:00.000Z',
      },
      {
        bankKey: 'AXIS',
        isApbChild: true,
        totalIn: 2500,
        totalOut: 500,
        netBalance: 2000,
        txCount: 2,
        lastTxDate: '2026-12-10T12:00:00.000Z',
      },
      {
        bankKey: 'AXIS',
        isApbChild: false,
        totalIn: 1000,
        totalOut: 0,
        netBalance: 1000,
        txCount: 1,
        lastTxDate: '2026-12-10T07:00:00.000Z',
      },
      {
        bankKey: 'BOB FINO',
        isApbChild: false,
        totalIn: 4000,
        totalOut: 1000,
        netBalance: 3000,
        txCount: 3,
        lastTxDate: '2026-12-10T06:00:00.000Z',
      },
    ],
    cashHistoryRows: [
      { location: 'BXU', totalCredit: 13000, totalDebit: 11000, txCount: 7 },
    ],
  };

  const archiveSlice = {
    companyRows: [
      {
        location: 'BXU',
        companyName: 'XPREES BEES',
        totalCredit: 3000,
        totalDebit: 1000,
        cashIn: 3000,
        cashOut: 1000,
        upiIn: 0,
        upiOut: 0,
        txCount: 3,
        lastTxDate: '2026-10-15T10:00:00.000Z',
      },
    ],
    bankRows: [
      {
        bankKey: 'FINO',
        isApbChild: false,
        totalIn: 1500,
        totalOut: 500,
        netBalance: 1000,
        txCount: 2,
        lastTxDate: '2026-10-15T10:00:00.000Z',
      },
    ],
    cashHistoryRows: [
      { location: 'KXU', totalCredit: 4000, totalDebit: 3500, txCount: 2 },
    ],
  };

  const combined = combineOverviewSlices([hotSlice, archiveSlice]);

  // DELETED_CO (txCount 0) and NA should not appear in companySummaries cards
  assert.deepEqual(
    combined.companySummaries.map((c) => c.companyName),
    ['MEESHO', 'COMMISSION']
  );

  // XPREES BEES merges cleanly into MEESHO
  const meesho = combined.companySummaries.find((c) => c.companyName === 'MEESHO');
  assert.equal(meesho.totalCredit, 8000);
  assert.equal(meesho.totalDebit, 3000);
  assert.equal(meesho.netBalance, 5000);
  assert.equal(meesho.transactionCount, 7);
  assert.equal(meesho.lastTransactionDate, '2026-12-10T10:00:00.000Z');

  // Location totals exclude COMMISSION and NA
  assert.deepEqual(combined.allTimeLocationTotals.BXU, {
    credit: 8000,
    debit: 3000,
    net: 5000,
    cashIn: 6000,
    cashOut: 3000,
    upiIn: 2000,
    upiOut: 0,
    txCount: 7,
  });

  // Grand totals include EVERYTHING (MEESHO + XPREES BEES + COMMISSION + NA)
  assert.equal(combined.allTimeGrandTotals.credit, 18750);
  assert.equal(combined.allTimeGrandTotals.debit, 12050);
  assert.equal(combined.allTimeGrandTotals.net, 6700);
  assert.equal(combined.commissionTotalAllTime, 700);

  // Bank balances & ALI ENTERPRISES APB master rule & FINO rollup
  assert.equal(combined.bankBalances['AXIS'], 3000);
  assert.equal(combined.bankBalances['ALI ENTERPRISES'], 6000);
  assert.equal(combined.aliMasterStats.netBalance, 8000); // 6000 + 2000 APB child
  assert.equal(combined.finoMasterStats.netBalance, 4000); // BOB FINO 3000 + FINO 1000

  // Cash history totals
  assert.equal(combined.historyCashTotals.total.totalCredit, 17000);
  assert.equal(combined.historyCashTotals.total.totalDebit, 14500);
  assert.equal(combined.historyCashTotals.total.netBalance, 2500);
});
