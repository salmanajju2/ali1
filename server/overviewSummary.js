function isAuthUserAdmin(authUser, adminEmails = new Set()) {
  if (!authUser) return false;
  const email = String(authUser.email || '').trim().toLowerCase();
  return Boolean(
    authUser.is_admin ||
    authUser.isAdmin ||
    adminEmails.has(email) ||
    email === 'alienterprese@gmail.com'
  );
}

function normalizeCashInventoryOwnerKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9@.]/g, '');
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
      if (txCount > 0 && lastTxDate) {
        current.lastTransactionDate = mergeLatestIsoDate(current.lastTransactionDate, lastTxDate);
      }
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
      if (txCount > 0 && lastTxDate) {
        bankStats[bankKey].lastTxDate = mergeLatestIsoDate(bankStats[bankKey].lastTxDate, lastTxDate);
      }
      bankBalances[bankKey] = bankStats[bankKey].netBalance;

      if (bankKey === 'ALI ENTERPRISES' || isApbChild) {
        aliMasterStats.totalIn += totalIn;
        aliMasterStats.totalOut += totalOut;
        aliMasterStats.netBalance += netBalance;
        aliMasterStats.txCount += txCount;
        if (txCount > 0 && lastTxDate) {
          aliMasterStats.lastTxDate = mergeLatestIsoDate(aliMasterStats.lastTxDate, lastTxDate);
        }
      }

      if (finoSubBanks.has(bankKey)) {
        finoMasterStats.totalIn += totalIn;
        finoMasterStats.totalOut += totalOut;
        finoMasterStats.netBalance += netBalance;
        finoMasterStats.txCount += txCount;
        if (txCount > 0 && lastTxDate) {
          finoMasterStats.lastTxDate = mergeLatestIsoDate(finoMasterStats.lastTxDate, lastTxDate);
        }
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

  for (const stat of Object.values(bankStats)) {
    if (stat.txCount <= 0) {
      stat.lastTxDate = '';
    }
  }
  if (aliMasterStats.txCount <= 0) aliMasterStats.lastTxDate = '';
  if (finoMasterStats.txCount <= 0) finoMasterStats.lastTxDate = '';

  allTimeGrandTotals.net = allTimeGrandTotals.credit - allTimeGrandTotals.debit;

  const companySummaries = Array.from(companyMap.values())
    .filter((c) => c.transactionCount > 0)
    .sort((a, b) => {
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

module.exports = {
  buildAuthOwnerKeys,
  combineOverviewSlices,
  isAuthUserAdmin,
  mergeLatestIsoDate,
  normalizeCashInventoryOwnerKey,
};
