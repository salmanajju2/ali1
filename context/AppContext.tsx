import React, { createContext, useContext, useState, useEffect, useCallback, ReactNode, useMemo, useRef } from 'react';
import { Transaction, NoteCounts, OverviewSummary } from '../types';
import { COMPANY_NAMES as defaultCompanyNames, LOCATIONS, DENOMINATIONS, BANK_NAMES, BANK_LOGOS } from '../constants';
import { aivenDatabase } from '../services/AivenDatabaseService';
import { useAuth, User } from './AuthContext';
import { localDB } from '../services/LocalDBService';
import { uploadSlip, deleteSlip } from '../services/storageService';
import { realtimeSync } from '../services/RealtimeSyncService';
import { reconcileAuthoritativeFullSync } from '../services/manualSyncReconciliation';

export interface UdharPerson {
  name: string;
  color: string;
}

interface AppContextType {
  user: User | null;
  transactions: Transaction[];
  vault: NoteCounts;
  companyNames: string[];
  locations: string[];
  udharPeople: UdharPerson[];
  personNames: string[];
  addTransaction: (newTransaction: Omit<Transaction, 'id'> & { manualDate?: string }) => Promise<void>;
  addForwardEntry: (debitTransaction: Omit<Transaction, 'id'>, creditTransaction: Omit<Transaction, 'id'>) => Promise<void>;
  settleBankBalance: (sourceBank: string, targetBank: string, amount: number, recordedBy: string, location: string, service?: string) => Promise<void>;
  updateTransaction: (updatedTransaction: Transaction & { manualDate?: string }) => Promise<void>;
  deleteTransactionsByIds: (ids: string[]) => Promise<void>;
  addCompany: (companyName: string) => Promise<void>;
  deleteCompany: (companyName: string) => Promise<void>;
  addLocation: (location: string) => Promise<void>;
  deleteLocation: (location: string) => Promise<void>;
  addUdharPerson: (name: string) => Promise<void>;
  deleteUdharPerson: (name: string) => Promise<void>;
  databaseConnected: boolean;
  socketConnected: boolean;
  syncStatus: 'idle' | 'syncing' | 'success' | 'error';
  manualSync: (forceFull?: boolean) => Promise<void>;
  clearLocalDB: () => Promise<void>;
  bankBalances: Record<string, number>;
  serverOverview: OverviewSummary | null;
  hasFullHistoryLoaded: boolean;
  totalSystemCount: number;
  reconnectSocket: () => void;
  addBank: (name: string, logo?: string) => Promise<void>;
  deleteBank: (name: string) => Promise<void>;
  allBankNames: string[];
  allBankLogos: Record<string, string>;
  updateBank: (oldName: string, newName: string) => Promise<void>;
  userIdentityKeys: Set<string>;
}


const AppContext = createContext<AppContextType | undefined>(undefined);

export const useAppContext = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return context;
};

interface AppProviderProps {
  children: ReactNode;
}

const initializeVault = (): NoteCounts => {
  const freshVault: NoteCounts = {};
  DENOMINATIONS.forEach(d => freshVault[d] = 0);
  return freshVault;
};

const generateNextTransactionId = (): string => {
  // Use timestamp for temporary client-side IDs to avoid collisions
  return `temp_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
}

const normalizeBankName = (bank?: string | null): string | undefined => {
  if (!bank) return undefined;
  const trimmed = String(bank).trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  if (upper === '7902099709') return 'LAXMAN';
  if (upper === 'PHONEPE QR') return 'REALPAY';
  if (upper === 'SPICEMONEY QR') return 'SPICE';
  return trimmed;
};

const normalizeTransactionBank = (tx: Transaction): Transaction => {
  const normalizedBank = normalizeBankName(tx.bank);
  if (normalizedBank === tx.bank) return tx;
  return { ...tx, bank: normalizedBank };
};

const DEFAULT_UDHAR_PEOPLE: UdharPerson[] = [
  { name: 'LAXMAN', color: 'blue' },
  { name: 'BM', color: 'orange' },
];

const sanitizeCustomBanks = (list: { name: string; logo: string }[]): { name: string; logo: string }[] => {
  const seen = new Set<string>(BANK_NAMES.map(b => b.toUpperCase()));
  const result: { name: string; logo: string }[] = [];
  for (const item of list) {
    if (!item || typeof item.name !== 'string') continue;
    const upper = item.name.trim().toUpperCase();
    if (upper === 'GPAY QR' || upper === 'PNB' || upper === 'ALI ENTERPRISES PNB') continue;
    const mapped =
      upper === '7902099709' ? 'LAXMAN' :
      upper === 'PHONEPE QR' ? 'REALPAY' :
      upper === 'SPICEMONEY QR' ? 'SPICE' :
      upper;
    if (!mapped || seen.has(mapped)) continue;
    seen.add(mapped);
    result.push({
      name: mapped,
      logo: item.logo || 'https://cdn-icons-png.flaticon.com/512/2830/2830284.png',
    });
  }
  return result;
};

const normalizeIdentity = (value?: string | null): string => {
  return (value || '').trim().toLowerCase().replace(/\s+/g, ' ');
};

const compactIdentity = (value?: string | null): string => {
  return normalizeIdentity(value).replace(/[^a-z0-9@.]/g, '');
};

const getUserIdentityKeys = (user: User | null): Set<string> => {
  const rawKeys = [
    user?.displayName,
    user?.email,
    user?.email?.split('@')[0],
  ];
  const keys = new Set<string>();

  rawKeys.forEach(key => {
    const normalized = normalizeIdentity(key);
    const compact = compactIdentity(key);
    if (normalized) keys.add(normalized);
    if (compact) keys.add(compact);
  });

  return keys;
};

const isAdminUser = (user: User | null): boolean => {
  if (!user) return false;
  return Boolean(user.isAdmin) || user.email?.toLowerCase() === 'alienterprese@gmail.com';
};

const isTransactionVisibleToUser = (tx: Transaction, user: User | null, identityKeys: Set<string>): boolean => {
  if (!user) return false;
  if (isAdminUser(user)) return true;

  // Bank/UPI transactions sabhi users ko dikhao — Accounts page ek shared view hai
  // Personal stats (SummaryPage, UserProfilePage) apne andar recordedBy filter karte hain
  if (tx.bank || tx.paymentMethod === 'upi') return true;

  // Cash transactions sirf recorder ko dikhao
  const recordedBy = normalizeIdentity(tx.recordedBy);
  const compactRecordedBy = compactIdentity(tx.recordedBy);

  return identityKeys.has(recordedBy) || identityKeys.has(compactRecordedBy);
};

// Strict check: har user (admin samet) ka vault inventory sirf unke APNE cash transactions
// se calculate hona chahiye. Dusre users ke notes ya system debits kabhi mix nahi hone chahiye.
const isUserOwnTransaction = (tx: Transaction, user: User | null, identityKeys: Set<string>): boolean => {
  if (!user) return false;

  // Local optimistic / newly created transactions in current session belong to current user
  if (String(tx.id).startsWith('temp_') || String(tx.id).startsWith('recovered_')) {
    return true;
  }

  const rb = normalizeIdentity(tx.recordedBy);
  const crb = compactIdentity(tx.recordedBy);

  // Exact or compact match against identity keys
  if (identityKeys.has(rb) || identityKeys.has(crb)) return true;

  const userEmail = (user.email || '').toLowerCase().trim();
  const userName = (user.displayName || '').toLowerCase().trim();
  const userPrefix = userEmail.split('@')[0];
  const recorder = (tx.recordedBy || '').toLowerCase().trim();

  if (!recorder) return false;

  if (userEmail && (recorder === userEmail || recorder.includes(userEmail) || userEmail.includes(recorder))) return true;
  if (userName && (recorder === userName || recorder.includes(userName) || userName.includes(recorder))) return true;
  if (userPrefix && userPrefix.length >= 3 && (recorder.includes(userPrefix) || userPrefix.includes(recorder))) return true;

  // Match Ali Enterprises variations (alienterprese / alienterprise / ali enterprises)
  const isAliUser = userEmail.includes('alienterpr') || userName.includes('ali enterpr');
  const isAliRecorder = recorder.includes('alienterpr') || recorder.includes('ali enterpr');
  if (isAliUser && isAliRecorder) return true;

  return false;
};

const sortTransactionsByDate = (transactionList: Transaction[]): Transaction[] => {
  return [...transactionList].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
};

const isDuplicateTransaction = (tx1: Transaction, tx2: Transaction): boolean => {
  // 1. If IDs match exactly (string or number), it's a duplicate
  if (String(tx1.id) === String(tx2.id)) return true;
  
  // 2. Identify if IDs are temporary or server-assigned
  const isTx1Temp = String(tx1.id).startsWith('temp_') || String(tx1.id).startsWith('recovered_');
  const isTx2Temp = String(tx2.id).startsWith('temp_') || String(tx2.id).startsWith('recovered_');
  
  // CRITICAL: If both are temporary (offline or pending), they are different user inputs.
  // They are NOT duplicates, even if they have the same amount/person/date.
  if (isTx1Temp && isTx2Temp) return false;
  
  // CRITICAL: If both are real server IDs but different, they are NOT duplicates
  if (!isTx1Temp && !isTx2Temp && String(tx1.id) !== String(tx2.id)) return false;

  // Now, one is a server ID and one is a temp ID.
  const tempTx = isTx1Temp ? tx1 : tx2;
  const serverTx = isTx1Temp ? tx2 : tx1;

  // 3. Precise match: If server transaction has a clientId, check if it matches the temp ID.
  if (serverTx.clientId && serverTx.clientId !== 'null' && serverTx.clientId !== '') {
    return String(serverTx.clientId) === String(tempTx.id);
  }

  // 4. Fallback (only if serverTx has no clientId, e.g., legacy or repaired data):
  // Compare content and check if they are very close in time.
  const date1 = new Date(tx1.date).getTime();
  const date2 = new Date(tx2.date).getTime();
  const timeDiff = Math.abs(date1 - date2);
  const isTimeClose = timeDiff < 300000; // 5 minute window

  // For safety, require additional fields (bank, recordedBy, paymentMethod, notes, location)
  // to match when falling back to content matching. This prevents false positive duplicates.
  const isBankMatch = normalizeIdentity(tx1.bank) === normalizeIdentity(tx2.bank);
  const isRecordedByMatch = normalizeIdentity(tx1.recordedBy) === normalizeIdentity(tx2.recordedBy);
  const isPaymentMethodMatch = tx1.paymentMethod === tx2.paymentMethod;
  const isNotesMatch = normalizeIdentity(tx1.notes) === normalizeIdentity(tx2.notes);
  const isLocationMatch = normalizeIdentity(tx1.location) === normalizeIdentity(tx2.location);

  return (
    tx1.amount === tx2.amount &&
    tx1.type === tx2.type &&
    normalizeIdentity(tx1.person) === normalizeIdentity(tx2.person) &&
    normalizeIdentity(tx1.company) === normalizeIdentity(tx2.company) &&
    isBankMatch &&
    isRecordedByMatch &&
    isPaymentMethodMatch &&
    isNotesMatch &&
    isLocationMatch &&
    isTimeClose
  );
};

const deduplicateTransactions = (list: Transaction[]): Transaction[] => {
  const result: Transaction[] = [];
  const seenIds = new Set<string>();
  
  const realTxs: Transaction[] = [];
  const tempTxs: Transaction[] = [];
  
  for (const tx of list) {
    const idKey = String(tx.id);
    if (seenIds.has(idKey)) continue;
    seenIds.add(idKey);
    
    const isTemp = idKey.startsWith('temp_') || idKey.startsWith('recovered_');
    if (isTemp) {
      tempTxs.push(tx);
    } else {
      realTxs.push(tx);
    }
  }

  // Real server IDs are pushed first (prioritized)
  result.push(...realTxs);
  
  // Temp IDs are only checked against accepted transactions
  for (const tempTx of tempTxs) {
    let isDuplicate = false;
    for (const existing of result) {
      if (isDuplicateTransaction(tempTx, existing)) {
        isDuplicate = true;
        break;
      }
    }
    if (!isDuplicate) {
      result.push(tempTx);
    }
  }
  
  return result;
};

export const AppProvider: React.FC<AppProviderProps> = ({ children }) => {
  const { currentUser } = useAuth();
  const [allTransactions, setAllTransactions] = useState<Transaction[]>([]);
  // The PostgreSQL inventory is the authoritative all-history vault for the
  // administrator. Other users retain their privacy-scoped local calculation.
  const [databaseVault, setDatabaseVault] = useState<NoteCounts | null>(null);
  const [serverOverview, setServerOverview] = useState<OverviewSummary | null>(null);
  const [hasFullHistoryLoaded, setHasFullHistoryLoaded] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const isSubmittingRef = useRef(false);

  // ✅ FIX: "Delete ke baad wapas aa jaana" — pending deletes track karo
  // Jab bhi sync hoti hai, yeh IDs filter out ho jaati hain
  // useRef direct value leta hai (useState ki tarah lazy function nahi)
  const pendingDeleteIdsRef = useRef<Set<string>>((() => {
    try {
      const saved = localStorage.getItem('pendingDeleteIds');
      return saved ? new Set<string>(JSON.parse(saved)) : new Set<string>();
    } catch { return new Set<string>(); }
  })());

  const addPendingDeletes = (ids: string[]) => {
    ids.forEach(id => pendingDeleteIdsRef.current.add(String(id)));
    try {
      localStorage.setItem('pendingDeleteIds', JSON.stringify([...pendingDeleteIdsRef.current]));
    } catch {}
  };

  const removePendingDeletes = (ids: string[]) => {
    ids.forEach(id => pendingDeleteIdsRef.current.delete(String(id)));
    try {
      localStorage.setItem('pendingDeleteIds', JSON.stringify([...pendingDeleteIdsRef.current]));
    } catch {}
  };

  // Filter helper — har sync mein use karo
  const filterDeletedIds = (list: Transaction[]): Transaction[] => {
    if (pendingDeleteIdsRef.current.size === 0) return list;
    return list.filter(tx => !pendingDeleteIdsRef.current.has(String(tx.id)));
  };

  // A pending ID is a durable delete intent, not just a UI filter. It remains in
  // localStorage after the APK is closed and is replayed once a connection returns.
  const pendingDeleteFlushInProgressRef = useRef(false);
  const flushPendingDeletes = useCallback(async () => {
    const queuedIds = [...pendingDeleteIdsRef.current];
    if (queuedIds.length === 0) {
      return { confirmedIds: [] as string[], pendingIds: [] as string[] };
    }

    // A temporary/recovered transaction never reached PostgreSQL, so deleting its
    // local copy completes the operation without a remote request.
    const localOnlyIds = queuedIds.filter(id => id.startsWith('temp_') || id.startsWith('recovered_'));
    if (localOnlyIds.length > 0) {
      removePendingDeletes(localOnlyIds);
    }

    const realIds = queuedIds.filter(id => !id.startsWith('temp_') && !id.startsWith('recovered_'));
    if (realIds.length === 0) {
      return { confirmedIds: localOnlyIds, pendingIds: [] as string[] };
    }

    // Never make an offline delete wait on long network timeouts. The durable queue
    // is retained and the online/reconnect handlers invoke this helper again.
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      console.log(`📴 ${realIds.length} delete(s) safely queued until the device is back online.`);
      return { confirmedIds: localOnlyIds, pendingIds: realIds };
    }

    if (pendingDeleteFlushInProgressRef.current) {
      return { confirmedIds: [] as string[], pendingIds: realIds };
    }

    pendingDeleteFlushInProgressRef.current = true;
    const confirmedIds: string[] = [];
    try {
      console.log(`📤 Replaying ${realIds.length} queued deletion(s) to PostgreSQL...`);
      for (const id of realIds) {
        const deleted = await aivenDatabase.deleteTransaction(id);
        if (deleted) {
          confirmedIds.push(id);
          console.log(`✅ Queued PostgreSQL delete confirmed: ${id}`);
        } else {
          console.warn(`⚠️ Queued PostgreSQL delete still pending: ${id}`);
        }
      }

      if (confirmedIds.length > 0) {
        removePendingDeletes(confirmedIds);
      }

      const pendingIds = realIds.filter(id => !confirmedIds.includes(id));
      return { confirmedIds: [...localOnlyIds, ...confirmedIds], pendingIds };
    } finally {
      pendingDeleteFlushInProgressRef.current = false;
    }
  }, []);
  const [companyNames, setCompanyNames] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('companyNames');
      return saved ? JSON.parse(saved) : defaultCompanyNames;
    } catch {
      return defaultCompanyNames;
    }
  });
  const [locations, setLocations] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('locations');
      return saved ? JSON.parse(saved) : LOCATIONS;
    } catch {
      return LOCATIONS;
    }
  });
  const [udharPeople, setUdharPeople] = useState<UdharPerson[]>(() => {
    try {
      const saved = localStorage.getItem('personal_udhar_people');
      return saved ? JSON.parse(saved) : DEFAULT_UDHAR_PEOPLE;
    } catch {
      return DEFAULT_UDHAR_PEOPLE;
    }
  });
  const [databaseConnected, setDatabaseConnected] = useState(false);
  // RealtimeSyncService may connect before React registers its status callback.
  // Read the current singleton state on first render to avoid a stale Offline label.
  const [socketConnected, setSocketConnected] = useState(() => realtimeSync.isSocketConnected());
  const [syncStatus, setSyncStatus] = useState<'idle' | 'syncing' | 'success' | 'error'>('idle');

  // Sync feedback is temporary. A past, transient network failure must not keep
  // showing a red banner after later polling has restored connectivity.
  useEffect(() => {
    if (syncStatus !== 'success' && syncStatus !== 'error') return;
    const timer = window.setTimeout(() => setSyncStatus('idle'), 5000);
    return () => window.clearTimeout(timer);
  }, [syncStatus]);

  // Track current user UID to detect account switch
  const currentUserUidRef = useRef<string | null>(null);
  const syncInProgressRef = useRef(false);
  // A Web Socket event can arrive while a full Aiven request is already running.
  // Remember that event so the latest database state is fetched immediately after
  // the in-flight request completes instead of silently dropping the refresh.
  const queuedRealtimeRefreshRef = useRef(false);
  const lastFetchTimeRef = useRef<number>(0);
  const allTransactionsRef = useRef<Transaction[]>([]);
  // Track in-flight edits separately from new offline transactions. A real ID with
  // isSynced:false must be PUT, never POSTed as a duplicate during background sync.
  const pendingUpdateIdsRef = useRef<Set<string>>(new Set<string>());
  // Track recently confirmed edits until one authoritative full refresh completes.
  const recentlyUpdatedIdsRef = useRef<Set<string>>(new Set<string>());
  // Track transactions actively being processed/uploaded to prevent duplicate concurrent uploads
  const activeProcessingTransactionIdsRef = useRef<Set<string>>(new Set<string>());
  // Socket.IO is instant only while a client is alive. This persisted cursor is
  // the durable recovery point for a web tab or APK that was completely closed.
  const transactionChangeCursorRef = useRef<number>((() => {
    try {
      return Math.max(0, Number.parseInt(localStorage.getItem('ali_transaction_change_cursor') || '0', 10) || 0);
    } catch {
      return 0;
    }
  })());
  const durableChangeSyncInProgressRef = useRef(false);

  const reconcileDurableTransactionChanges = useCallback(async (): Promise<number> => {
    if (!currentUser || durableChangeSyncInProgressRef.current) return 0;
    durableChangeSyncInProgressRef.current = true;
    let appliedChanges = 0;

    try {
      let hasMore = true;
      while (hasMore) {
        const page = await aivenDatabase.getTransactionChanges(transactionChangeCursorRef.current, 500);
        if (page.changes.length === 0) break;

        const deletedIds = new Set(page.changes
          .filter(change => change.action === 'delete')
          .map(change => String(change.id)));
        const incomingById = new Map<string, Transaction>();
        page.changes.forEach(change => {
          if ((change.action === 'add' || change.action === 'update') && change.transaction) {
            incomingById.set(String(change.id), normalizeTransactionBank({ ...change.transaction, isSynced: true }));
          }
        });
        const protectedIds = new Set([
          ...pendingUpdateIdsRef.current,
          ...pendingDeleteIdsRef.current,
        ]);

        setAllTransactions(prev => {
          const nextById = new Map<string, Transaction>(prev.map(tx => [String(tx.id), tx] as const));
          deletedIds.forEach(id => {
            // A local, durable delete intent already has the desired UI state.
            if (!pendingDeleteIdsRef.current.has(id)) nextById.delete(id);
          });
          incomingById.forEach((tx, id) => {
            if (!protectedIds.has(id) && !pendingDeleteIdsRef.current.has(id)) nextById.set(id, tx);
          });
          return sortTransactionsByDate(filterDeletedIds(deduplicateTransactions([...nextById.values()])));
        });

        // Persist the same mutations before advancing the cursor. A device that
        // closes immediately after reconciliation therefore opens with the right cache.
        for (const id of deletedIds) {
          if (!pendingDeleteIdsRef.current.has(id)) await localDB.deleteTransaction(id);
        }
        const cacheable = [...incomingById.entries()]
          .filter(([id]) => !protectedIds.has(id) && !pendingDeleteIdsRef.current.has(id))
          .map(([, tx]) => tx);
        if (cacheable.length > 0) await localDB.saveTransactions(cacheable);

        const nextCursor = Math.max(transactionChangeCursorRef.current, Number.parseInt(page.nextCursor, 10) || 0);
        transactionChangeCursorRef.current = nextCursor;
        try { localStorage.setItem('ali_transaction_change_cursor', String(nextCursor)); } catch {}
        appliedChanges += page.changes.length;
        hasMore = page.hasMore;
      }
      return appliedChanges;
    } catch (error) {
      console.warn('Durable transaction change reconciliation paused:', error);
      return appliedChanges;
    } finally {
      durableChangeSyncInProgressRef.current = false;
    }
  }, [currentUser]);

  useEffect(() => {
    allTransactionsRef.current = allTransactions;
  }, [allTransactions]);

  const [customBanks, setCustomBanks] = useState<{name: string, logo: string}[]>(() => {
    try {
      const saved = localStorage.getItem('customBanks');
      const parsed = saved ? JSON.parse(saved) : [];
      const sanitized = Array.isArray(parsed) ? sanitizeCustomBanks(parsed) : [];
      try { localStorage.setItem('customBanks', JSON.stringify(sanitized)); } catch {}
      return sanitized;
    } catch {
      return [];
    }
  });

  const pendingSettingsMutationsRef = useRef(0);
  const settingsSyncInProgressRef = useRef(false);

  type PendingSettingOp =
    | { kind: 'addCompany' | 'deleteCompany' | 'addLocation' | 'deleteLocation' | 'deleteBank' | 'deleteUdharPerson'; name: string }
    | { kind: 'addBank'; name: string; logo: string }
    | { kind: 'updateBank'; oldName: string; newName: string }
    | { kind: 'addUdharPerson'; name: string; color: string };

  const PENDING_SETTINGS_OPS_KEY = 'ali_pending_settings_ops_v1';

  const readPendingSettingOps = (): PendingSettingOp[] => {
    try {
      const raw = localStorage.getItem(PENDING_SETTINGS_OPS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  const writePendingSettingOps = (ops: PendingSettingOp[]) => {
    try {
      if (ops.length === 0) localStorage.removeItem(PENDING_SETTINGS_OPS_KEY);
      else localStorage.setItem(PENDING_SETTINGS_OPS_KEY, JSON.stringify(ops));
    } catch {}
  };

  const enqueuePendingSettingOp = (op: PendingSettingOp) => {
    const existing = readPendingSettingOps();
    existing.push(op);
    writePendingSettingOps(existing);
  };

  const executePendingSettingOp = async (op: PendingSettingOp) => {
    switch (op.kind) {
      case 'addCompany': return aivenDatabase.addCompanySetting(op.name);
      case 'deleteCompany': return aivenDatabase.deleteCompanySetting(op.name);
      case 'addLocation': return aivenDatabase.addLocationSetting(op.name);
      case 'deleteLocation': return aivenDatabase.deleteLocationSetting(op.name);
      case 'addBank': return aivenDatabase.addBankSetting(op.name, op.logo);
      case 'updateBank': return aivenDatabase.updateBankSetting(op.oldName, op.newName);
      case 'deleteBank': return aivenDatabase.deleteBankSetting(op.name);
      case 'addUdharPerson': return aivenDatabase.addUdharPersonSetting(op.name, op.color);
      case 'deleteUdharPerson': return aivenDatabase.deleteUdharPersonSetting(op.name);
      default: return null;
    }
  };

  const applyServerSettings = useCallback((settings: {
    companies?: string[];
    locations?: string[];
    customBanks?: { name: string; logo: string }[];
    udharPeople?: UdharPerson[];
  } | null) => {
    if (!settings) return;
    if (pendingSettingsMutationsRef.current > 0 || readPendingSettingOps().length > 0) {
      return;
    }
    if (Array.isArray(settings.companies) && settings.companies.length > 0) {
      setCompanyNames(settings.companies);
      try { localStorage.setItem('companyNames', JSON.stringify(settings.companies)); } catch {}
    }
    if (Array.isArray(settings.locations) && settings.locations.length > 0) {
      setLocations(settings.locations);
      try { localStorage.setItem('locations', JSON.stringify(settings.locations)); } catch {}
    }
    if (Array.isArray(settings.customBanks)) {
      const sanitized = sanitizeCustomBanks(settings.customBanks);
      setCustomBanks(sanitized);
      try { localStorage.setItem('customBanks', JSON.stringify(sanitized)); } catch {}
    }
    if (Array.isArray(settings.udharPeople)) {
      setUdharPeople(settings.udharPeople);
      try { localStorage.setItem('personal_udhar_people', JSON.stringify(settings.udharPeople)); } catch {}
    }
  }, []);

  const syncSharedSettings = useCallback(async () => {
    if (!currentUser || pendingSettingsMutationsRef.current > 0 || settingsSyncInProgressRef.current) return;
    settingsSyncInProgressRef.current = true;
    try {

    // First replay any settings additions/edits/deletes queued while offline
    const pendingOps = readPendingSettingOps();
    let latestSettingsFromOps: any = null;
    if (pendingOps.length > 0) {
      const remaining: PendingSettingOp[] = [];
      for (let i = 0; i < pendingOps.length; i += 1) {
        const res = await executePendingSettingOp(pendingOps[i]);
        if (res) {
          latestSettingsFromOps = res;
        } else {
          remaining.push(...pendingOps.slice(i));
          break;
        }
      }
      writePendingSettingOps(remaining);
      if (remaining.length > 0) {
        // Still offline/failing — keep local state intact until flushed
        return;
      }
    }

    let settings = latestSettingsFromOps || (await aivenDatabase.getAppSettings());
    if (!settings) return;

    // One-time migration: push any previously added localStorage-only items
    // to PostgreSQL so every user and device receives them.
    try {
      if (!localStorage.getItem('ali_settings_migrated_v2')) {
        const localCompanies: string[] = JSON.parse(localStorage.getItem('companyNames') || '[]');
        const defaultCompanySet = new Set(defaultCompanyNames.map(c => c.toUpperCase()));
        for (const comp of localCompanies) {
          const upper = String(comp || '').trim().toUpperCase();
          if (upper && !defaultCompanySet.has(upper) && !settings.companies.some((c: string) => c.toUpperCase() === upper)) {
            const updated = await aivenDatabase.addCompanySetting(upper);
            if (updated) settings = updated;
          }
        }

        const localLocs: string[] = JSON.parse(localStorage.getItem('locations') || '[]');
        const defaultLocSet = new Set(LOCATIONS.map(l => l.toUpperCase()));
        for (const loc of localLocs) {
          const upper = String(loc || '').trim().toUpperCase();
          if (upper && !defaultLocSet.has(upper) && !settings.locations.some((l: string) => l.toUpperCase() === upper)) {
            const updated = await aivenDatabase.addLocationSetting(upper);
            if (updated) settings = updated;
          }
        }

        const localBanks: { name: string; logo: string }[] = sanitizeCustomBanks(
          JSON.parse(localStorage.getItem('customBanks') || '[]')
        );
        for (const bank of localBanks) {
          if (!settings.customBanks.some((b: { name: string }) => b.name.toUpperCase() === bank.name.toUpperCase())) {
            const updated = await aivenDatabase.addBankSetting(bank.name, bank.logo);
            if (updated) settings = updated;
          }
        }

        const localPeople: UdharPerson[] = JSON.parse(localStorage.getItem('personal_udhar_people') || '[]');
        const defaultPeopleSet = new Set(DEFAULT_UDHAR_PEOPLE.map(p => p.name.toUpperCase()));
        for (const person of localPeople) {
          const upper = String(person?.name || '').trim().toUpperCase();
          if (upper && !defaultPeopleSet.has(upper) && !settings.udharPeople.some((p: UdharPerson) => p.name.toUpperCase() === upper)) {
            const updated = await aivenDatabase.addUdharPersonSetting(upper, person.color);
            if (updated) settings = updated;
          }
        }

        localStorage.setItem('ali_settings_migrated_v2', '1');
      }
    } catch (migrationErr) {
      console.warn('Settings migration note:', migrationErr);
    }

    applyServerSettings(settings);
    } finally {
      settingsSyncInProgressRef.current = false;
    }
  }, [currentUser, applyServerSettings]);

  const allBankNames = useMemo(() => {
    const priority = ["REALPAY", "SPICE", "LAXMAN", "SACHIN"];
    const names = [...BANK_NAMES, ...customBanks.map(b => b.name)];
    const uniqueNames = Array.from(new Set(names));
    
    return uniqueNames.sort((a, b) => {
      const indexA = priority.indexOf(a);
      const indexB = priority.indexOf(b);
      
      if (indexA !== -1 && indexB !== -1) return indexA - indexB;
      if (indexA !== -1) return -1;
      if (indexB !== -1) return 1;
      
      return a.localeCompare(b);
    });
  }, [customBanks]);


  const allBankLogos = useMemo(() => {
    return {
      ...BANK_LOGOS,
      "7902099709": BANK_LOGOS["LAXMAN"] || "https://upload.wikimedia.org/wikipedia/commons/3/3a/Airtel_logo-01.png",
      "PHONEPE QR": BANK_LOGOS["REALPAY"],
      "SPICEMONEY QR": BANK_LOGOS["SPICE"],
      ...Object.fromEntries(customBanks.map(b => [b.name, b.logo]))
    };
  }, [customBanks]);

  const userIdentityKeys = useMemo(() => getUserIdentityKeys(currentUser), [currentUser]);

  const transactions = useMemo(() => {
    if (!currentUser) return [];
    return allTransactions.filter(tx => isTransactionVisibleToUser(tx, currentUser, userIdentityKeys));
  }, [allTransactions, currentUser, userIdentityKeys]);

  const recalculateBankBalances = useCallback((transactionsToProcess: Transaction[]) => {
    const balances: Record<string, number> = {};
    allBankNames.forEach((name: string) => balances[name] = 0);

    let transactionsForBank = transactionsToProcess;
    if (currentUser && !isAdminUser(currentUser)) {
      transactionsForBank = transactionsToProcess.filter(tx => isTransactionVisibleToUser(tx, currentUser, userIdentityKeys));
    }

    transactionsForBank.forEach(tx => {
      const bankKey = normalizeBankName(tx.bank)?.toUpperCase();
      if (bankKey) {
        let isIn = false;
        if (tx.paymentMethod === 'upi') {
          isIn = tx.type === 'credit';
        } else {
          const isDeposit = !tx.company || tx.company === 'NA';
          if (isDeposit) isIn = tx.type === 'debit';
          else isIn = tx.type === 'credit';
        }
        if (isIn) {
          balances[bankKey] = (balances[bankKey] || 0) + tx.amount;
        } else {
          balances[bankKey] = (balances[bankKey] || 0) - tx.amount;
        }
      }
    });
    return balances;
  }, [currentUser, userIdentityKeys, allBankNames]);

  const recalculateVault = useCallback((transactionsToProcess: Transaction[]) => {
    const newVault = initializeVault();

    // User ko sirf apne hi cash transactions ke notes count hone chahiye, baki users ke nahi
    const transactionsForVault = transactionsToProcess.filter(tx => {
      return isUserOwnTransaction(tx, currentUser, userIdentityKeys);
    });

    transactionsForVault.forEach(tx => {
      if (tx.paymentMethod === 'cash' && tx.breakdown) {
        let bd = tx.breakdown;
        if (typeof bd === 'string') {
          try {
            bd = JSON.parse(bd);
          } catch {
            bd = {};
          }
        }
        if (bd && typeof bd === 'object') {
          for (const denomStr in bd) {
            const denom = parseInt(denomStr, 10);
            const count = Number((bd as any)[denomStr] ?? (bd as any)[denom] ?? 0);
            if (!isNaN(denom) && !isNaN(count) && DENOMINATIONS.includes(denom)) {
              if (tx.type === 'credit') {
                newVault[denom] = (newVault[denom] || 0) + count;
              } else if (tx.type === 'debit') {
                newVault[denom] = (newVault[denom] || 0) - count;
              }
            }
          }
        }
      }
    });
    return newVault;
  }, [currentUser, userIdentityKeys]);

  const calculatedVault = useMemo(() => recalculateVault(allTransactions), [allTransactions, recalculateVault]);

  // ✅ Optimistic vault update helper — databaseVault ko immediately update karta hai
  // server confirmation ka wait nahi karna padta (admin aur non-admin dono ke liye)
  const applyBreakdownToVault = useCallback((breakdown: Record<string, number> | undefined, txType: 'credit' | 'debit', factor: 1 | -1) => {
    if (!breakdown || typeof breakdown !== 'object') return;
    setDatabaseVault(prev => {
      const base = prev !== null ? prev : calculatedVault;
      const next = { ...base };
      for (const denomStr in breakdown) {
        const denom = parseInt(denomStr, 10);
        const count = Number(breakdown[denomStr] || 0);
        if (!isNaN(denom) && !isNaN(count) && DENOMINATIONS.includes(denom)) {
          const delta = txType === 'credit' ? count * factor : -count * factor;
          next[denom] = (next[denom] || 0) + delta;
        }
      }
      return next;
    });
  }, [calculatedVault]);

  const refreshScopedDatabaseVault = () => {
    if (!currentUser) {
      setDatabaseVault(null);
      return Promise.resolve();
    }
    // Har user (admin samet) sirf apne user-scoped notes fetch karega, global table nahi
    return aivenDatabase.getUserCashNoteInventory(getUserIdentityKeys(currentUser))
      .then(inventory => {
        const counts = inventory?.counts;
        if (counts && typeof counts === 'object') {
          setDatabaseVault({ ...initializeVault(), ...counts });
        }
      })
      .catch(error => console.warn('Cash note inventory refresh failed:', error));
  };

  const refreshServerOverview = () => {
    if (!currentUser) {
      setServerOverview(null);
      return Promise.resolve();
    }
    return aivenDatabase.getOverviewSummary()
      .then(overview => {
        if (overview && typeof overview === 'object') {
          setServerOverview(overview);
        }
      })
      .catch(error => console.warn('Overview summary refresh failed:', error));
  };

  // Authoritative PostgreSQL summary tables (`cash_note_inventory_by_user` & `bank_balance_summary`)
  // ensure Vault and Accounts remain 100% exact even when only recent slices are loaded.
  const vault = useMemo(() => {
    if (databaseVault !== null) {
      const next = { ...initializeVault(), ...databaseVault };
      allTransactions.forEach(tx => {
        const idStr = String(tx.id);
        if (!tx.isSynced && (idStr.startsWith('temp_') || idStr.startsWith('recovered_')) && isUserOwnTransaction(tx, currentUser, userIdentityKeys)) {
          if (tx.paymentMethod === 'cash' && tx.breakdown && typeof tx.breakdown === 'object') {
            for (const denomStr in tx.breakdown) {
              const denom = parseInt(denomStr, 10);
              const count = Number((tx.breakdown as any)[denomStr] ?? (tx.breakdown as any)[denom] ?? 0);
              if (!isNaN(denom) && !isNaN(count) && DENOMINATIONS.includes(denom)) {
                next[denom] = (next[denom] || 0) + (tx.type === 'credit' ? count : -count);
              }
            }
          }
        }
      });
      return next;
    }
    return calculatedVault;
  }, [databaseVault, calculatedVault, allTransactions, currentUser, userIdentityKeys]);

  const bankBalances = useMemo(() => {
    if (serverOverview?.bankBalances) {
      const balances: Record<string, number> = {};
      allBankNames.forEach((name: string) => { balances[name] = 0; });
      Object.entries(serverOverview.bankBalances).forEach(([bank, bal]) => {
        balances[bank] = Number(bal) || 0;
      });
      const pendingNew = allTransactions.filter(tx => {
        const idStr = String(tx.id);
        return !tx.isSynced && (idStr.startsWith('temp_') || idStr.startsWith('recovered_'));
      });
      if (pendingNew.length > 0) {
        const delta = recalculateBankBalances(pendingNew);
        Object.entries(delta).forEach(([bank, amt]) => {
          balances[bank] = (balances[bank] || 0) + (Number(amt) || 0);
        });
      }
      return balances;
    }
    return recalculateBankBalances(allTransactions);
  }, [serverOverview, allBankNames, allTransactions, recalculateBankBalances]);

  const personNames = useMemo(() => {
    const names = new Set(transactions.map(tx => tx.person).filter(Boolean) as string[]);
    return Array.from(names).sort();
  }, [transactions]);

  const manualSync = useCallback(async (forceFull: boolean = false) => {
    if (!currentUser) return;

    // Cooldown reset karo — manual sync hamesha force karta hai
    lastFetchTimeRef.current = 0;
    syncInProgressRef.current = false;

    setSyncStatus('syncing');
    try {
      console.log('🔄 Starting manual sync with PostgreSQL...');

      const queuedDeleteResult = await flushPendingDeletes();
      if (queuedDeleteResult.confirmedIds.length > 0) {
        console.log(`✅ Manual sync confirmed ${queuedDeleteResult.confirmedIds.length} queued deletion(s).`);
      }

      const localTransactions = (await localDB.getTransactions()).map(normalizeTransactionBank);
      console.log(`💿 Loaded ${localTransactions.length} local transactions for sync.`);

      // ✅ Upload any unsynced (offline) local transactions to Aiven PostgreSQL first
      // FIX: !tx.isSynced covers both false AND undefined (older records)
      const unsyncedLocal = localTransactions.filter(tx => !tx.isSynced);
      const idRecordMap: Record<string, string> = {};

      for (const localTx of unsyncedLocal) {
        if (activeProcessingTransactionIdsRef.current.has(localTx.id)) {
          console.log(`⏳ Skipping transaction ${localTx.id} in manual sync — already actively uploading.`);
          continue;
        }
        console.log(`📤 Uploading offline transaction ${localTx.id} to Aiven PostgreSQL.`);

        let txToSend: Transaction = { ...localTx };

        // Offline photo/slip upload to Cloudinary before sending transaction to server
        if (txToSend.slip && txToSend.slip.startsWith('data:')) {
          console.log(`📤 Manual sync: Uploading offline slip for ${txToSend.id} to Cloudinary...`);
          try {
            const uploadedUrl = await uploadSlip(txToSend.slip);
            if (uploadedUrl) {
              txToSend.slip = uploadedUrl;
              console.log(`✅ Manual sync: Offline slip uploaded to Cloudinary: ${uploadedUrl}`);
              await localDB.saveTransaction(txToSend);
              setAllTransactions(prev => prev.map(tx => tx.id === txToSend.id ? { ...tx, slip: uploadedUrl } : tx));
            } else {
              console.warn(`⚠️ Cloudinary upload not ready for ${txToSend.id}. Skipping until network is stable.`);
              continue;
            }
          } catch (slipErr) {
            console.warn(`⚠️ Cloudinary upload error for ${txToSend.id}:`, slipErr);
            continue;
          }
        }

        if (!txToSend.id.toString().startsWith('temp_') && !txToSend.id.toString().startsWith('recovered_')) {
          const updated = await aivenDatabase.updateTransaction(txToSend);
          if (updated) {
            const syncedTx = { ...txToSend, isSynced: true };
            pendingUpdateIdsRef.current.delete(txToSend.id);
            recentlyUpdatedIdsRef.current.add(txToSend.id);
            await localDB.saveTransaction(syncedTx);
            // ✅ UI mein bhi synced mark karo
            setAllTransactions(prev => prev.map(tx => tx.id === txToSend.id ? syncedTx : tx));
            continue;
          }
        }

        const newServerId = await aivenDatabase.addTransaction(txToSend);
        if (newServerId) {
          const oldId = txToSend.id;
          idRecordMap[oldId] = newServerId;

          const syncedTx = { ...txToSend, id: newServerId, isSynced: true };

          if (oldId !== newServerId) {
            await localDB.deleteTransaction(oldId);
          }
          await localDB.saveTransaction(syncedTx);

          // ✅ UI mein temp_ ID ko real server ID se replace karo — transaction gayab nahi hogi
          setAllTransactions(prev => prev.map(tx =>
            tx.id === oldId ? syncedTx : tx
          ));

          console.log(`✅ Offline transaction uploaded with slip: ${oldId} → ${newServerId}`);
        }
      }

      // Step 3: Aiven PostgreSQL se incremental/full fetch depending on local data
      console.log('📥 Fetching latest data from PostgreSQL...');

      const numericIds = localTransactions
        .map(tx => parseInt(tx.id))
        .filter(id => !isNaN(id));
      const maxId = numericIds.length > 0 ? Math.max(...numericIds) : 0;

      let fetchedTransactions: Transaction[] = [];
      let isFullSync = false;
      
      if (localTransactions.length > 0 && maxId > 0 && !forceFull) {
        console.log('🔄 Performing Incremental Sync...');
        fetchedTransactions = await aivenDatabase.getNewTransactions(maxId);
      } else {
        console.log('🔄 Performing Full Sync...');
        fetchedTransactions = await aivenDatabase.getAllTransactions(-1);
        isFullSync = true;
      }
      console.log(`📥 Manual Sync: Received ${fetchedTransactions.length} records for reconciliation.`);

      setDatabaseConnected(true);
      void syncSharedSettings();
      void refreshScopedDatabaseVault();
      void refreshServerOverview();
      if (isFullSync) {
        setHasFullHistoryLoaded(true);
      }

      const syncedFromServer = fetchedTransactions.map(tx => normalizeTransactionBank({ ...tx, isSynced: true }));

      // ✅ Functional update: current UI state se pendingInMemory lo (fresh)
      setAllTransactions(prev => {
        const pendingInMemory = prev.filter(tx => !tx.isSynced);
        let mergedList: Transaction[];
        if (isFullSync) {
          mergedList = reconcileAuthoritativeFullSync(syncedFromServer, prev);
        } else {
          // Incremental: only add NEW records from server, keep existing synced locals
          const serverIds = new Set(syncedFromServer.map(tx => tx.id));
          const existingSynced = prev.filter(tx => tx.isSynced && !serverIds.has(tx.id));
          mergedList = [...syncedFromServer, ...existingSynced, ...pendingInMemory];
        }
        const deduplicatedList = deduplicateTransactions(mergedList);
        const finalSorted = sortTransactionsByDate(filterDeletedIds(deduplicatedList));

        console.log(`📊 Manual Sync Result: Server=${syncedFromServer.length}, Pending=${pendingInMemory.length}, Final=${finalSorted.length}`);

        // Background: LocalDB update
        if (isFullSync) {
          localDB.clearAndRepopulateTransactions(finalSorted).catch(e =>
            console.error('LocalDB repopulate error in manualSync:', e)
          );
        } else {
          // Incrementally save the new/updated transactions
          (async () => {
            try {
              for (const tx of syncedFromServer) {
                await localDB.saveTransaction(tx);
              }
            } catch (e) {
              console.error('LocalDB incremental save error in manualSync:', e);
            }
          })();
        }

        return finalSorted;
      });

      // recalculatedVault and bankBalances will automatically update via useMemo

      console.log('✅ Vault and bank balances updated.');

      setSyncStatus('success');
      console.log('✅ Manual sync completed successfully.');
    } catch (error) {
      setDatabaseConnected(false);
      setSyncStatus('error');
      console.error('💥 Manual sync failed:', error);
    }
  // recalculate functions useMemo se auto-update hoti hain — yahan dep nahi chahiye
  }, [currentUser]);

  // Ensure initialLoad runs EXACTLY ONCE per USER (resets on account switch)
  const hasInitialLoadRun = useRef(false);

  useEffect(() => {
    // --- ACCOUNT SWITCH DETECTION ---
    // Agar naya user aaya hai toh pehle wala saara data saaf karo
    if (!currentUser) {
      // Sign out: sirf tab clear karo jab pehle koi user tha
      // \u26a0\ufe0f IMPORTANT: AuthContext ab sirf explicit logout par null set karta hai.
      // Screen lock / background / network disconnect par null NAHI aata.
      // Isliye yahan safely clear kar sakte hain jab pehle user tha.
      if (currentUserUidRef.current !== null) {
        console.log('\ud83d\udd12 Genuine logout detected in AppContext. Clearing UI state...');
        realtimeSync.disconnect();
        setAllTransactions([]);
        setDatabaseVault(null);
        setServerOverview(null);
        setHasFullHistoryLoaded(false);
        setDatabaseConnected(false);
        setSyncStatus('idle');
        // \u274c IndexedDB clear mat karo — next login ke liye local data preserve karo
        hasInitialLoadRun.current = false;
        currentUserUidRef.current = null;
      }
      return;
    }

    // Naya user aaya — purana data saaf karo pehle
    if (currentUserUidRef.current !== null && currentUserUidRef.current !== currentUser.uid) {
      console.log('🔄 Account switched! Clearing previous user data...');
      setAllTransactions([]);
      setDatabaseVault(null);
      setServerOverview(null);
      setHasFullHistoryLoaded(false);
      setDatabaseConnected(false);
      setSyncStatus('idle');
      syncInProgressRef.current = false;
      localDB.clearAndRepopulateTransactions([]).catch(() => { });
      hasInitialLoadRun.current = false;
    }

    // Current user UID track karo
    currentUserUidRef.current = currentUser.uid;

    if (hasInitialLoadRun.current) return; // Already ran — skip
    hasInitialLoadRun.current = true;

    // App open hone par SIRF EK BAAR PostgreSQL se sync karo
    const initialLoad = async () => {
      setSyncStatus('syncing');
      try {
        // Step 1: LocalDB se turant load karo
        console.log('⚡ Loading from LocalDB...');
        const queuedDeleteResult = await flushPendingDeletes();
        if (queuedDeleteResult.confirmedIds.length > 0) {
          console.log(`✅ App-open sync confirmed ${queuedDeleteResult.confirmedIds.length} queued deletion(s).`);
        }

        const localTransactions = (await localDB.getTransactions()).map(normalizeTransactionBank);
        if (localTransactions && localTransactions.length > 0) {
          const sortedLocal = sortTransactionsByDate(filterDeletedIds(localTransactions));
          setAllTransactions(sortedLocal);
          console.log(`✅ LocalDB se ${sortedLocal.length} transactions loaded.`);
        }

        // Step 2: The first network response is deliberately bounded. Existing
        // IndexedDB data is shown above immediately; a new APK receives only the
        // newest slice first, then walks older Neon + Archive pages quietly in background.
        aivenDatabase.initializeDatabase().catch(e => console.warn('DB init error (background):', e));
        void syncSharedSettings();
        console.log('📥 Initial Sync: fetching the newest 1,000 PostgreSQL records.');
        const fetched: Transaction[] = await aivenDatabase.getRecentTransactions(1_000);
        // Fetch authoritative PostgreSQL summaries (Vault, Accounts, Companies, All-Time totals)
        void refreshScopedDatabaseVault();
        void refreshServerOverview();

        setDatabaseConnected(true);

        if (fetched.length > 0) {
          const syncedFromAiven = fetched.map(tx => normalizeTransactionBank({ ...tx, isSynced: true }));
          const pendingLocal = localTransactions.filter(tx => !tx.isSynced);
          const mergedList = [...syncedFromAiven, ...localTransactions.filter(tx => tx.isSynced), ...pendingLocal];
          const finalSorted = sortTransactionsByDate(filterDeletedIds(deduplicateTransactions(mergedList)));

          setAllTransactions(finalSorted);
          try {
            // `put` only the current window. Do not clear and rewrite a 10k cache
            // on every app open because that is a major Android WebView slowdown.
            await localDB.saveTransactions(syncedFromAiven);
          } catch (cacheError) {
            console.warn('Local cache update skipped after successful server sync:', cacheError);
          }
          console.log(`✅ App open sync complete. Reconciled ${fetched.length} recent records. Total visible: ${finalSorted.length}`);

          // A client may have been closed while another device added, edited or
          // deleted data. Replay every missed durable database change before the
          // background history walk continues.
          const recoveredChanges = await reconcileDurableTransactionChanges();
          if (recoveredChanges > 0) {
            console.log(`✅ App-open durable recovery applied ${recoveredChanges} missed change(s).`);
            void refreshScopedDatabaseVault();
            void refreshServerOverview();
          }

          if (fetched.length < 1_000) {
            setHasFullHistoryLoaded(true);
          } else if (localTransactions.length <= 1_000) {
            // Quietly walk remaining Neon + Archive pages so all balances & vault match full history
            const sessionUid = currentUser.uid;
            void (async () => {
              try {
                let cursorId = fetched[fetched.length - 1]?.id;
                while (cursorId && currentUserUidRef.current === sessionUid) {
                  const page = await aivenDatabase.getTransactionPage(1_000, cursorId);
                  if (currentUserUidRef.current !== sessionUid || page.length === 0) break;
                  const normalizedPage = page.map(tx => normalizeTransactionBank({ ...tx, isSynced: true }));
                  const safePage = normalizedPage.filter(tx => !pendingDeleteIdsRef.current.has(String(tx.id)));
                  if (safePage.length > 0) {
                    await localDB.saveTransactions(safePage).catch(() => {});
                    setAllTransactions(prev => {
                      const localPriority = new Set([...pendingUpdateIdsRef.current, ...pendingDeleteIdsRef.current]);
                      const merged = new Map<string, Transaction>();
                      prev.forEach(tx => merged.set(String(tx.id), tx));
                      safePage.forEach(tx => {
                        const key = String(tx.id);
                        if (!localPriority.has(key) && !merged.has(key)) merged.set(key, tx);
                      });
                      return sortTransactionsByDate(filterDeletedIds(deduplicateTransactions([...merged.values()])));
                    });
                  }
                  if (page.length < 1_000) break;
                  cursorId = page[page.length - 1]?.id;
                }
                if (currentUserUidRef.current === sessionUid) {
                  setHasFullHistoryLoaded(true);
                }
              } catch (walkErr) {
                console.warn('Background full-history walk paused:', walkErr);
              }
            })();
          }
        } else {
          console.log('ℹ️ No recent records returned from PostgreSQL. Using local data.');
          if (localTransactions.length > 0) {
            setAllTransactions(sortTransactionsByDate(filterDeletedIds(localTransactions)));
          }
          setHasFullHistoryLoaded(true);
        }

        setSyncStatus('success');
      } catch (error) {
        setDatabaseConnected(false);
        setSyncStatus('error');
        console.error('Initial sync failed:', error);
      }
    };

    initialLoad();
  }, [currentUser, recalculateVault, recalculateBankBalances]);

  // Real-time synchronization listener + polling fallback
  useEffect(() => {
    if (!currentUser) return;

    const FETCH_COOLDOWN_MS = 20000; // 20 second cooldown between fetches

    const refreshAllFromAiven = async (force = false) => {
      const now = Date.now();
      const timeSinceLastFetch = now - lastFetchTimeRef.current;

      // Throttle: agar 20 second se pehle fetch ho chuka hai, skip karo (unless forced)
      if (!force && timeSinceLastFetch < FETCH_COOLDOWN_MS) {
        console.log(`⏱️ Fetch skipped — last fetch was ${Math.round(timeSinceLastFetch / 1000)}s ago.`);
        return;
      }

      if (syncInProgressRef.current) {
        // Never lose a Web → APK event merely because another refresh was running.
        // The finalizer below immediately performs one more authoritative fetch.
        if (force) queuedRealtimeRefreshRef.current = true;
        return;
      }
      syncInProgressRef.current = true;
      lastFetchTimeRef.current = now;

      try {
        const queuedDeleteResult = await flushPendingDeletes();
        const localTransactions = await localDB.getTransactions();

        // Push unsynced local records. Existing server IDs are edits and must use PUT;
        // only temporary/recovered IDs represent genuinely new transactions that need POST.
        const unsyncedLocal = localTransactions.filter(tx => !tx.isSynced);
        if (unsyncedLocal.length > 0) {
          console.log(`📤 Auto-syncing ${unsyncedLocal.length} offline transaction(s)...`);
          for (const tx of unsyncedLocal) {
            if (activeProcessingTransactionIdsRef.current.has(tx.id)) {
              console.log(`⏳ Skipping transaction ${tx.id} in auto-sync — already actively uploading.`);
              continue;
            }
            const isExistingServerTransaction = !tx.id.startsWith('temp_') && !tx.id.startsWith('recovered_');

            let txToSend: Transaction = { ...tx };

            // Upload offline slip to Cloudinary before sending transaction to server
            if (txToSend.slip && txToSend.slip.startsWith('data:')) {
              console.log(`📤 Auto-sync: Uploading offline slip for ${txToSend.id} to Cloudinary...`);
              try {
                const uploadedUrl = await uploadSlip(txToSend.slip);
                if (uploadedUrl) {
                  txToSend.slip = uploadedUrl;
                  console.log(`✅ Auto-sync: Offline slip uploaded to Cloudinary: ${uploadedUrl}`);
                  await localDB.saveTransaction(txToSend);
                  setAllTransactions(prev => prev.map(t => t.id === txToSend.id ? { ...t, slip: uploadedUrl } : t));
                } else {
                  console.warn(`⚠️ Cloudinary slip upload not ready for ${txToSend.id}. Will retry.`);
                  continue; // Don't upload without the slip! Wait for next sync when connection is ready.
                }
              } catch (slipErr) {
                console.warn(`⚠️ Cloudinary slip upload error for ${txToSend.id}:`, slipErr);
                continue;
              }
            }

            if (isExistingServerTransaction) {
              const updated = await aivenDatabase.updateTransaction({ ...txToSend, isSynced: true });
              if (updated) {
                const syncedTx = { ...txToSend, isSynced: true };
                await localDB.saveTransaction(syncedTx);
                setAllTransactions(prev => prev.map(t => t.id === txToSend.id ? syncedTx : t));
                pendingUpdateIdsRef.current.delete(txToSend.id);
                recentlyUpdatedIdsRef.current.add(txToSend.id);
                realtimeSync.notifyUpdate({ action: 'update', transaction: syncedTx });
                console.log(`✅ Auto-synced transaction update with slip: ${txToSend.id}`);
              }
              continue;
            }

            const oldId = tx.id;
            const newServerId = await aivenDatabase.addTransaction(txToSend);
            if (newServerId) {
              const syncedTx = { ...txToSend, id: newServerId, isSynced: true };
              await localDB.deleteTransaction(oldId);
              await localDB.saveTransaction(syncedTx);
              setAllTransactions(prev => prev.map(t => t.id === oldId ? syncedTx : t));
              realtimeSync.notifyUpdate({ action: 'add', transaction: syncedTx });
              console.log(`✅ Auto-uploaded offline transaction with slip: ${oldId} → ${newServerId}`);
            }
          }
        }

        // First replay the durable server cursor. This covers add/update/delete
        // operations that occurred while this web tab or APK was closed.
        const recoveredChanges = await reconcileDurableTransactionChanges();
        if (recoveredChanges > 0) {
          console.log(`✅ Durable recovery applied ${recoveredChanges} missed database change(s).`);
        }

        // Reconcile recent transactions AND any records modified directly in SQL database
        const recentlyUpdatedIds = new Set(recentlyUpdatedIdsRef.current);
        // Track last check time for modified-since reconciliation
        const lastSyncKey = 'ali_last_modified_sync_ts';
        const lastSyncTs = localStorage.getItem(lastSyncKey) || new Date(Date.now() - 30 * 60 * 1000).toISOString();
        const fetchStartTime = new Date().toISOString();

        const [recentSettled, modifiedSettled] = await Promise.allSettled([
          aivenDatabase.getRecentTransactions(500),
          aivenDatabase.getTransactionsModifiedSince(lastSyncTs),
        ]);
        const fetchedRecent = recentSettled.status === 'fulfilled' ? recentSettled.value : [];
        const fetchedModified = modifiedSettled.status === 'fulfilled' ? modifiedSettled.value : [];
        if (recentSettled.status === 'rejected') {
          throw recentSettled.reason;
        }
        if (modifiedSettled.status === 'fulfilled') {
          localStorage.setItem(lastSyncKey, fetchStartTime);
        }

        // Merge recent and modified records uniquely
        const txMap = new Map<string, any>();
        fetchedRecent.forEach(tx => txMap.set(String(tx.id), tx));
        fetchedModified.forEach(tx => txMap.set(String(tx.id), tx));
        const fetched = Array.from(txMap.values());

        // Inventory is a seven-row response and stays independent from the large
        // transaction history request, so a temporary inventory failure cannot
        // block normal transaction synchronization.
        void refreshScopedDatabaseVault();
        void refreshServerOverview();
        if (force) {
          void syncSharedSettings();
        }
        const syncedFromAiven = fetched.map(tx => normalizeTransactionBank({ ...tx, isSynced: true }));
        const localPriorityIds = new Set([
          ...pendingUpdateIdsRef.current,
          ...recentlyUpdatedIds,
          ...pendingDeleteIdsRef.current,
        ]);

        if (syncedFromAiven.length > 0) {
          setAllTransactions(prev => {
            const incomingById = new Map(syncedFromAiven.map(tx => [tx.id, tx]));
            const merged = prev.map(tx => {
              // An optimistic edit or a queued deletion must never be overwritten
              // by a delayed routine response.
              if (localPriorityIds.has(tx.id) || !tx.isSynced) return tx;
              return incomingById.get(tx.id) || tx;
            });
            const presentIds = new Set(merged.map(tx => tx.id));
            for (const tx of syncedFromAiven) {
              if (!presentIds.has(tx.id) && !localPriorityIds.has(tx.id)) merged.push(tx);
            }
            return sortTransactionsByDate(filterDeletedIds(deduplicateTransactions(merged)));
          });

          // Persist only the small safe window; a full clear-and-repopulate is now
          // reserved for the user's explicit full manual synchronization.
          const safeForCache = syncedFromAiven.filter(tx => !pendingDeleteIdsRef.current.has(tx.id));
          localDB.saveTransactions(safeForCache).catch(e => console.error('LocalDB recent sync error:', e));
        }

        if (recentlyUpdatedIds.size > 0) {
          recentlyUpdatedIdsRef.current.clear();
        }
        if (queuedDeleteResult.confirmedIds.length > 0) {
          console.log(`✅ Reconciliation retained ${queuedDeleteResult.confirmedIds.length} confirmed deletion(s).`);
        }

        setDatabaseConnected(true);
      } catch (error) {
        setDatabaseConnected(false);
        console.error('Full PostgreSQL refresh failed:', error);
      } finally {
        syncInProgressRef.current = false;

        // A socket/reconnect event may have arrived during the request above. Run
        // exactly one follow-up fetch so the event cannot be dropped by the lock.
        if (queuedRealtimeRefreshRef.current) {
          queuedRealtimeRefreshRef.current = false;
          window.setTimeout(() => void refreshAllFromAiven(true), 0);
        }
      }
    };

    // 1. Connect socket and track connection status
    void realtimeSync.connectAuthenticatedSocket();
    realtimeSync.setStatusCallback((connected: boolean) => {
      setSocketConnected(connected);
    });
    realtimeSync.setSettingsCallback((settings) => {
      applyServerSettings(settings);
    });

    // App foreground mein forced full-refresh (cooldown bypass)
    realtimeSync.setPollCallback(() => refreshAllFromAiven(true));

    // Socket event se direct UI update instant hota hai. Is small delayed full
    // refresh se Android WebView reconnect/missed-event edge cases bhi Aiven ke
    // authoritative data se recover ho jaate hain.
    let realtimeRefreshTimer: number | undefined;
    const scheduleAuthoritativeRealtimeRefresh = () => {
      if (realtimeRefreshTimer !== undefined) window.clearTimeout(realtimeRefreshTimer);
      realtimeRefreshTimer = window.setTimeout(() => {
        realtimeRefreshTimer = undefined;
        void refreshAllFromAiven(true);
      }, 350);
    };

    // 2. Socket-based instant update (when connected)
    realtimeSync.setSyncCallback(async (remoteData: any) => {
      if (remoteData && remoteData.action) {
        console.log(`📡 Instant update received: ${remoteData.action}`);
        // Har user (admin samet) sirf apne user-scoped notes reload karega,
        // kisi dusre user ke notes unke Total Vault display ka hissa nahi banenge
        void refreshScopedDatabaseVault();
        void refreshServerOverview();

        // Reconnect par ya manual reconciliation par full database refresh karo.
        // Yeh missed background events ko APK mein wapas le aata hai.
        if (remoteData.action === 'sync') {
          scheduleAuthoritativeRealtimeRefresh();
          return;
        }

        if (remoteData.action === 'add' && remoteData.transaction) {
          const incomingTx = normalizeTransactionBank({ ...remoteData.transaction, isSynced: true });

          // ✅ BUG FIX: Agar yeh transaction delete ho chuki hai (pendingDeleteIds mein hai)
          // toh socket se aayi bhi ho toh wapas mat add karo — yahi ghost transaction ka cause tha!
          const incomingId = String(incomingTx.id);
          if (pendingDeleteIdsRef.current.has(incomingId)) {
            console.log(`🚫 Socket 'add' blocked — transaction ${incomingId} is in pendingDeleteIds (deleted locally).`);
            return;
          }

          const tempIdsToDelete = new Set<string>();

          setAllTransactions(prev => {
            // Check if transaction with this ID already exists — skip to avoid double-add
            const exactMatch = prev.find(tx => String(tx.id) === incomingId);
            if (exactMatch) return prev;

            if (pendingDeleteIdsRef.current.has(incomingId)) return prev;

            const existingDuplicate = prev.find(tx => isDuplicateTransaction(tx, incomingTx));

            if (existingDuplicate) {
              // Replace temp_ or duplicate with the synced server version
              const updated = prev.map(tx => {
                if (String(tx.id) === String(existingDuplicate.id)) {
                  if (String(tx.id) !== incomingId) tempIdsToDelete.add(String(tx.id));
                  return incomingTx;
                }
                return tx;
              });
              return sortTransactionsByDate(updated);
            }

            // New transaction from another device — add to top
            return sortTransactionsByDate([incomingTx, ...prev]);
          });

          // Optimistic vault update on remote add sirf tab karo agar transaction current user ki ho
          if (!remoteData.noteInventory && incomingTx.paymentMethod === 'cash' && incomingTx.breakdown) {
            if (isUserOwnTransaction(incomingTx, currentUser, userIdentityKeys)) {
              applyBreakdownToVault(incomingTx.breakdown as Record<string, number>, incomingTx.type as 'credit' | 'debit', 1);
            }
          }

          // pendingDelete mein hai toh LocalDB mein bhi mat save karo
          if (!pendingDeleteIdsRef.current.has(incomingId)) {
            localDB.saveTransaction(incomingTx).catch(e => console.error('LocalDB Add Error:', e));
          }
          for (const tempId of tempIdsToDelete) {
            localDB.deleteTransaction(tempId).catch(e => console.error('LocalDB TempDel Error:', e));
          }
        }
        else if (remoteData.action === 'update' && remoteData.transaction) {
          const incomingTx = normalizeTransactionBank({ ...remoteData.transaction, isSynced: true });
          const incomingId = String(incomingTx.id);
          const previousId = remoteData.previousTransaction?.id ? String(remoteData.previousTransaction.id) : null;

          // Delete ho chuki transaction ka update ignore karo
          if (pendingDeleteIdsRef.current.has(incomingId)) {
            console.log(`🚫 Socket 'update' blocked — transaction ${incomingId} is deleted locally.`);
            return;
          }

          let ignoredBecauseLocalUpdatePending = false;
          setAllTransactions(prev => {
            const localPendingEdit = prev.find(tx =>
              (String(tx.id) === incomingId || (previousId && String(tx.id) === previousId)) && !tx.isSynced
            );
            const recentlyConfirmedLocalEdit =
              pendingUpdateIdsRef.current.has(incomingId) ||
              recentlyUpdatedIdsRef.current.has(incomingId);
            if (localPendingEdit || recentlyConfirmedLocalEdit) {
              ignoredBecauseLocalUpdatePending = true;
              console.log(`🛡️ Socket update ignored for ${incomingId}; local edit is pending.`);
              return prev;
            }

            let found = false;
            const next = prev.map(tx => {
              const currentId = String(tx.id);
              if (currentId === incomingId || (previousId && currentId === previousId)) {
                found = true;
                return incomingTx;
              }
              return tx;
            });

            if (!found) {
              // Check if a temp transaction or content duplicate exists before unshifting
              const duplicateIdx = next.findIndex(tx => isDuplicateTransaction(tx, incomingTx));
              if (duplicateIdx !== -1) {
                next[duplicateIdx] = incomingTx;
              } else if (!pendingDeleteIdsRef.current.has(incomingId)) {
                next.unshift(incomingTx);
              }
            }

            next.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
            return next;
          });
          // Never persist a delayed socket payload over a local pending edit or a deleted row.
          if (!ignoredBecauseLocalUpdatePending && !pendingDeleteIdsRef.current.has(incomingId)) {
            try { await localDB.saveTransaction(incomingTx); } catch (e) { console.error('LocalDB Update Error:', e); }
          }
        }
        else if (remoteData.action === 'delete' && remoteData.ids) {
          const deleteIdsSet = new Set((remoteData.ids || []).map(String));
          setAllTransactions(prev => {
            if (!remoteData.noteInventory) {
              const deletedCashTxs = prev.filter(tx => deleteIdsSet.has(String(tx.id)) && tx.paymentMethod === 'cash' && tx.breakdown);
              deletedCashTxs.forEach(tx => {
                applyBreakdownToVault(tx.breakdown as Record<string, number>, tx.type as 'credit' | 'debit', -1);
              });
            }
            return prev.filter(tx => !deleteIdsSet.has(String(tx.id)));
          });
          // Also remove from LocalDB in background
          try {
            for (const id of remoteData.ids) {
              await localDB.deleteTransaction(String(id));
            }
          } catch (e) { console.error('LocalDB Delete Error:', e); }
        }

        // Direct socket state merge ke baad Aiven database se reconcile karo.
        // Isse website se banayi hui entry APK list mein reliably aa jaati hai,
        // even if Android WebView ne background mein koi event miss kiya ho.
        if (['add', 'update', 'delete'].includes(remoteData.action)) {
          scheduleAuthoritativeRealtimeRefresh();
        }
      }
    });

    // Active-screen recovery: use a calm 45s safety reconciliation cadence while Socket.IO
    // is healthy (realtime pushes arrive immediately via socket) and 15s while disconnected,
    // pausing when the tab is hidden and catching up on visibility return.
    let fallbackPollTimer: number | undefined;
    const scheduleFallbackPoll = () => {
      const socketHealthy = realtimeSync.isSocketConnected();
      // Keep idle polling well above Neon's 5-minute auto-suspend threshold while
      // relying on Socket.IO pushes for instant real-time updates.
      const delay = socketHealthy ? 900000 : 60000;
      fallbackPollTimer = window.setTimeout(() => {
        const appIsVisible = typeof document === 'undefined' || !document.hidden;
        const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false;
        if (isOnline && (appIsVisible || pendingDeleteIdsRef.current.size > 0)) {
          void refreshAllFromAiven(true);
        }
        scheduleFallbackPoll();
      }, delay);
    };
    scheduleFallbackPoll();

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        if (Date.now() - lastFetchTimeRef.current >= 30000) {
          void refreshAllFromAiven(true);
        }
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    const handleOnline = () => {
      console.log('📶 Device back online. Triggering sync...');
      refreshAllFromAiven(true);
    };
    window.addEventListener('online', handleOnline);

    return () => {
      if (fallbackPollTimer !== undefined) window.clearTimeout(fallbackPollTimer);
      if (realtimeRefreshTimer !== undefined) window.clearTimeout(realtimeRefreshTimer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
      window.removeEventListener('online', handleOnline);
      realtimeSync.setSettingsCallback(null);
    };
  // recalculate functions useMemo se hain — yahan dep nahi chahiye
  }, [currentUser, applyServerSettings, syncSharedSettings]);

  useEffect(() => {
    try {
      localStorage.setItem('companyNames', JSON.stringify(companyNames));
      localStorage.setItem('locations', JSON.stringify(locations));
      localStorage.setItem('personal_udhar_people', JSON.stringify(udharPeople));
    } catch (error) {
      console.error("Failed to save dynamic settings to localStorage", error);
    }
  }, [companyNames, locations, udharPeople]);

  const addTransaction = useCallback(async (newTransactionData: Omit<Transaction, 'id'> & { manualDate?: string }) => {
    if (isSubmittingRef.current || isSubmitting) {
      throw new Error("Another submission is already in progress. Please wait.");
    }

    try {
      isSubmittingRef.current = true;
      setIsSubmitting(true);
      const transactionDate = newTransactionData.manualDate || newTransactionData.date;

      let slipToStore = (newTransactionData as any).slip;

      const tempId = generateNextTransactionId();
      const newTransaction: Transaction = normalizeTransactionBank({
        ...newTransactionData,
        id: tempId,
        clientId: tempId,
        date: transactionDate ? new Date(transactionDate).toISOString() : new Date().toISOString(),
        isSynced: false,
        slip: slipToStore
      } as Transaction);

      // ✅ STEP 1: SABSE PEHLE LocalDB mein save karo (retry ke saath)
      // Chahe offline ho ya online — data pehle local mein safe hona chahiye
      const saveToLocalWithRetry = async (tx: Transaction, retries = 3): Promise<boolean> => {
        for (let attempt = 1; attempt <= retries; attempt++) {
          try {
            await localDB.saveTransaction(tx);
            console.log(`✅ LocalDB save success (attempt ${attempt}):`, tx.id);
            return true;
          } catch (e) {
            console.warn(`⚠️ LocalDB save attempt ${attempt} failed:`, e);
            if (attempt < retries) await new Promise(r => setTimeout(r, 200 * attempt));
          }
        }
        console.error('❌ LocalDB save failed after all retries for:', tx.id);
        return false;
      };

      await saveToLocalWithRetry(newTransaction);

      // ✅ STEP 2: UI turant update karo (LocalDB save ke baad)
      // `vault` and `bankBalances` automatically overlay unsynced temp_ entries without waiting for server.
      setAllTransactions(prev => [newTransaction, ...prev].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));

      // Lock transaction ID so background auto-sync doesn't concurrently process or double-upload it
      activeProcessingTransactionIdsRef.current.add(tempId);

      // STEP 3: Every new entry attempts the PostgreSQL write immediately. databaseConnected is
      // only an observed connection state; it must never decide whether a user write is sent.
      (async () => {
        try {
          let transactionForServer: Transaction = newTransaction;

          // Receipt upload via StorageService (Cloudinary direct + Telegram fallback)
          if (slipToStore && slipToStore.startsWith('data:')) {
            console.log('📤 Uploading slip via StorageService (Cloudinary + Telegram fallback)...');
            try {
              const uploadedUrl = await uploadSlip(slipToStore);
              if (uploadedUrl) {
                transactionForServer = { ...newTransaction, slip: uploadedUrl };
                setAllTransactions(prev => prev.map(tx =>
                  tx.id === newTransaction.id ? transactionForServer : tx
                ));
                await saveToLocalWithRetry(transactionForServer);
              } else {
                console.warn('📴 Offline or slip upload pending; keeping full slip in LocalDB for online auto-sync.');
                setDatabaseConnected(false);
                return;
              }
            } catch (slipError) {
              console.warn('📴 Offline or slip upload error; keeping full slip in LocalDB for online auto-sync:', slipError);
              setDatabaseConnected(false);
              return;
            }
          }

          const serverId = await aivenDatabase.addTransaction(transactionForServer);
          if (!serverId) {
            // The unsynced local transaction remains durable and will be retried by sync.
            setDatabaseConnected(false);
            return;
          }

          if (pendingDeleteIdsRef.current.has(newTransaction.id) || pendingDeleteIdsRef.current.has(String(serverId))) {
            await aivenDatabase.deleteTransaction(serverId).catch(() => {});
            await localDB.deleteTransaction(newTransaction.id).catch(() => {});
            return;
          }

          const finalTx = { ...transactionForServer, id: serverId, isSynced: true };
          await localDB.deleteTransaction(newTransaction.id);
          await saveToLocalWithRetry(finalTx);
          setAllTransactions(prev => {
            const updated = prev.map(tx =>
              (tx.id === newTransaction.id || tx.id === serverId) ? finalTx : tx
            );
            return deduplicateTransactions(updated);
          });
          setDatabaseConnected(true);
          realtimeSync.notifyUpdate({ action: 'add', transaction: finalTx });
          void refreshScopedDatabaseVault();
          void refreshServerOverview();
        } catch (e) {
          // Keep the local isSynced:false record so the normal sync queue can retry it.
          setDatabaseConnected(false);
          console.error("Background PostgreSQL save error:", e);
        } finally {
          activeProcessingTransactionIdsRef.current.delete(tempId);
        }
      })();

      setSyncStatus('idle');

    } catch (error) {
      console.error('Error in transaction process:', error);
      setSyncStatus('error');
      alert(`Error saving transaction: ${error instanceof Error ? error.message : 'Unknown error'}. Please check your connection.`);
    } finally {
      setIsSubmitting(false);
      isSubmittingRef.current = false;
    }
  }, [isSubmitting, databaseConnected]);

  const addForwardEntry = useCallback(async (debitTransaction: Omit<Transaction, 'id'>, creditTransaction: Omit<Transaction, 'id'>) => {
    if (isSubmittingRef.current || isSubmitting) {
      console.warn("Submission in progress. Please wait.");
      return;
    }

    try {
      isSubmittingRef.current = true;
      setIsSubmitting(true);

      const debitTempId = generateNextTransactionId();
      const newDebitTransaction: Transaction = {
        ...debitTransaction,
        id: debitTempId,
        clientId: debitTempId,
        isSynced: false,
      };

      const creditTempId = generateNextTransactionId();
      const newCreditTransaction: Transaction = {
        ...creditTransaction,
        id: creditTempId,
        clientId: creditTempId,
        isSynced: false,
      };

      // ✅ FIX: LocalDB mein PEHLE save karo (phir UI update)
      // Pehle UI update hota tha aur LocalDB baad mein — agar error aata toh data lost ho jaata
      try {
        await localDB.saveTransaction(newDebitTransaction);
        await localDB.saveTransaction(newCreditTransaction);
        console.log('✅ Forward entry saved to LocalDB:', debitTempId, creditTempId);
      } catch (e) {
        console.error("❌ LocalDB forward entry save failed:", e);
      }

      activeProcessingTransactionIdsRef.current.add(debitTempId);
      activeProcessingTransactionIdsRef.current.add(creditTempId);

      // UI update after LocalDB save
      setAllTransactions(prev => [newDebitTransaction, newCreditTransaction, ...prev].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));

      (async () => {
        setSyncStatus('syncing');
        try {
          // The connection flag is diagnostic only. Always attempt both PostgreSQL writes.
          const [serverIdDebit, serverIdCredit] = await Promise.all([
            aivenDatabase.addTransaction(newDebitTransaction),
            aivenDatabase.addTransaction(newCreditTransaction),
          ]);

          if (serverIdDebit && serverIdCredit) {
            const oldIdDebit = newDebitTransaction.id;
            const oldIdCredit = newCreditTransaction.id;

            const syncDebit = { ...newDebitTransaction, id: serverIdDebit, isSynced: true };
            const syncCredit = { ...newCreditTransaction, id: serverIdCredit, isSynced: true };

            // Cleanup old local temp IDs and save new ones
            await localDB.deleteTransaction(oldIdDebit);
            await localDB.deleteTransaction(oldIdCredit);
            await localDB.saveTransaction(syncDebit);
            await localDB.saveTransaction(syncCredit);

            setAllTransactions(prev => prev.map(tx => {
              if (tx.id === oldIdDebit) return syncDebit;
              if (tx.id === oldIdCredit) return syncCredit;
              return tx;
            }));

            // Notify other devices about new forward entry with real IDs
            realtimeSync.notifyUpdate({ action: 'add', transaction: syncDebit });
            realtimeSync.notifyUpdate({ action: 'add', transaction: syncCredit });
            console.log(`✅ Forward entry synced to Aiven PostgreSQL: ${serverIdDebit}, ${serverIdCredit}`);
          } else {
            // ✅ FIX: Partial upload — jo upload hua uska ID update karo, jo nahi hua woh isSynced:false rahe (retry on next sync)
            console.warn(`⚠️ Forward entry partial upload: debit=${serverIdDebit}, credit=${serverIdCredit}. Missing ones will retry on next sync.`);
            if (serverIdDebit) {
              const syncDebit = { ...newDebitTransaction, id: serverIdDebit, isSynced: true };
              await localDB.deleteTransaction(newDebitTransaction.id);
              await localDB.saveTransaction(syncDebit);
              setAllTransactions(prev => prev.map(tx => tx.id === newDebitTransaction.id ? syncDebit : tx));
            }
            if (serverIdCredit) {
              const syncCredit = { ...newCreditTransaction, id: serverIdCredit, isSynced: true };
              await localDB.deleteTransaction(newCreditTransaction.id);
              await localDB.saveTransaction(syncCredit);
              setAllTransactions(prev => prev.map(tx => tx.id === newCreditTransaction.id ? syncCredit : tx));
            }
          }

        setDatabaseConnected(Boolean(serverIdDebit && serverIdCredit));
        setSyncStatus(serverIdDebit && serverIdCredit ? 'success' : 'idle');
        if (serverIdDebit || serverIdCredit) {
          void refreshScopedDatabaseVault();
          void refreshServerOverview();
        }
      } finally {
        activeProcessingTransactionIdsRef.current.delete(debitTempId);
        activeProcessingTransactionIdsRef.current.delete(creditTempId);
      }
      })().catch(error => {
        setSyncStatus('error');
        console.error(`Failed to save or sync forward entry:`, error);
      });
    } catch (error) {
      console.error("Error adding forward entry:", error);
      setSyncStatus('error');
    } finally {
      setIsSubmitting(false);
      isSubmittingRef.current = false;
    }
  }, [isSubmitting, databaseConnected]);

  const settleBankBalance = useCallback(async (sourceBank: string, targetBank: string, amount: number, recordedBy: string, location: string, service?: string) => {
    if (amount <= 0) return;
    if (isSubmittingRef.current || isSubmitting) {
      throw new Error('Another transfer is already in progress. Please wait.');
    }

    setIsSubmitting(true);
    isSubmittingRef.current = true;

    const serviceLabel = service || 'SETTLEMENT';

    try {
      const timestamp = new Date().toISOString();
      // 1. Debit from source
      const debitTx: Omit<Transaction, 'id'> = {
        type: 'debit',
        paymentMethod: 'upi',
        company: 'INTERNAL TRANSFER',
        person: `${serviceLabel} (TO ${targetBank})`,
        bank: sourceBank,
        location: location,
        recordedBy: recordedBy,
        amount: amount,
        notes: `${serviceLabel} transfer to ${targetBank}`,
        date: timestamp,
        breakdown: {}
      };

      // 2. Credit to target
      const creditTx: Omit<Transaction, 'id'> = {
        type: 'credit',
        paymentMethod: 'upi',
        company: 'INTERNAL TRANSFER',
        person: `${serviceLabel} (FROM ${sourceBank})`,
        bank: targetBank,
        location: location,
        recordedBy: recordedBy,
        amount: amount,
        notes: `${serviceLabel} received from ${sourceBank}`,
        date: timestamp,
        breakdown: {}
      };

      const now = Date.now();
      const id1 = `temp_${now}_1`;
      const id2 = `temp_${now + 1}_2`;
      const newTransactions = [
        { ...debitTx, id: id1, clientId: id1, isSynced: false },
        { ...creditTx, id: id2, clientId: id2, isSynced: false }
      ];

      activeProcessingTransactionIdsRef.current.add(id1);
      activeProcessingTransactionIdsRef.current.add(id2);

      try {
        await localDB.saveTransaction(newTransactions[0]);
        await localDB.saveTransaction(newTransactions[1]);
      } catch (e) {
        console.error('LocalDB settlement pre-save failed:', e);
      }

      // Use functional update to avoid stale allTransactions closure
      setAllTransactions(prev => [...newTransactions, ...prev].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
      // Balances and Vault update automatically via useMemo when allTransactions changes

      // Persist in the background. The connection indicator must not suppress a user write.
      (async () => {
        try {
          let allWritesSucceeded = true;
          for (const tx of newTransactions) {
            const serverId = await aivenDatabase.addTransaction(tx);
            if (serverId) {
              const synced = { ...tx, id: serverId, isSynced: true };
              await localDB.deleteTransaction(tx.id);
              await localDB.saveTransaction(synced);
              setAllTransactions(prev => prev.map(t => t.id === tx.id ? synced : t));
              realtimeSync.notifyUpdate({ action: 'add', transaction: synced });
            } else {
              allWritesSucceeded = false;
            }
          }
          setDatabaseConnected(allWritesSucceeded);
          void refreshServerOverview();
        } finally {
          activeProcessingTransactionIdsRef.current.delete(id1);
          activeProcessingTransactionIdsRef.current.delete(id2);
        }
      })().catch(error => {
        setDatabaseConnected(false);
        console.error('Failed to save settlement transactions to PostgreSQL:', error);
      });
    } catch (error) {
      console.error('Settlement transaction failed:', error);
    } finally {
      setIsSubmitting(false);
      isSubmittingRef.current = false;
    }
  }, [isSubmitting, databaseConnected]);

  const updateTransaction = useCallback(async (updatedTransaction: Transaction & { manualDate?: string }) => {
    const normalizedTransaction = normalizeTransactionBank(
      updatedTransaction.manualDate
        ? { ...updatedTransaction, date: new Date(updatedTransaction.manualDate).toISOString() }
        : { ...updatedTransaction }
    );

    // An edit remains local-priority until PostgreSQL confirms its write. This prevents a
    // polling snapshot or a delayed socket event from temporarily restoring the old row.
    const optimisticUpdate: Transaction = { ...normalizedTransaction, isSynced: false };
    pendingUpdateIdsRef.current.add(optimisticUpdate.id);

    try {
      await localDB.saveTransaction(optimisticUpdate);
    } catch (e) {
      console.warn('⚠️ LocalDB pre-save failed on update:', e);
    }

    // UI update (LocalDB save ke baad). Keep isSynced:false until the PUT succeeds.
    const capturedOriginal = allTransactionsRef.current.find(tx => String(tx.id) === String(optimisticUpdate.id));
    setAllTransactions(prev => {
      const updated = prev.map(tx => String(tx.id) === String(optimisticUpdate.id) ? optimisticUpdate : tx)
        .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
      return updated;
    });

    // ✅ OPTIMISTIC VAULT: Edit ke baad vault turant diff apply karo
    if (capturedOriginal && capturedOriginal.paymentMethod === 'cash' && capturedOriginal.breakdown) {
      applyBreakdownToVault(capturedOriginal.breakdown as Record<string, number>, capturedOriginal.type as 'credit' | 'debit', -1);
    }
    if (optimisticUpdate.paymentMethod === 'cash' && optimisticUpdate.breakdown) {
      applyBreakdownToVault(optimisticUpdate.breakdown as Record<string, number>, optimisticUpdate.type as 'credit' | 'debit', 1);
    }

    // Save flow tabhi successful mana jayega jab PostgreSQL PUT confirm ho.
    // Edit page is promise ko await karta hai, isliye false-success redirect nahi hoga.
    await (async () => {
      // Wait briefly if this temp_ transaction is still actively being uploaded by addTransaction
      let waitSteps = 0;
      while (activeProcessingTransactionIdsRef.current.has(optimisticUpdate.id) && waitSteps < 20) {
        await new Promise(resolve => setTimeout(resolve, 250));
        waitSteps += 1;
      }

      activeProcessingTransactionIdsRef.current.add(optimisticUpdate.id);
      try {
        // Working copy banao — original React state object ko mutate mat karo.
        let txToProcess: Transaction = { ...optimisticUpdate };

        let oldMessageIdToDelete: string | undefined;

        // Check if there was an old slip that is being updated or removed
        if (capturedOriginal && capturedOriginal.slip && capturedOriginal.slip !== txToProcess.slip) {
          deleteSlip(capturedOriginal.slip).catch(err => console.warn('Old slip deletion failed:', err));
        }

        // Upload updated slip (agar naya slip data: URL hai to)
        if (txToProcess.slip && txToProcess.slip.startsWith('data:')) {
          console.log('📤 Uploading updated slip via StorageService in background...');
          try {
            const uploadedUrl = await uploadSlip(txToProcess.slip);
            if (uploadedUrl) {
              txToProcess = { ...txToProcess, slip: uploadedUrl };
              console.log('✅ Updated slip uploaded:', uploadedUrl);
            } else {
              console.warn('📴 Offline or slip upload pending; keeping in LocalDB for online auto-sync.');
              const unsyncedUpdate = { ...txToProcess, isSynced: false };
              await localDB.saveTransaction(unsyncedUpdate);
              setAllTransactions(prev => prev.map(tx => String(tx.id) === String(unsyncedUpdate.id) ? unsyncedUpdate : tx));
              setDatabaseConnected(false);
              return;
            }
          } catch (slipErr) {
            console.warn('📴 Slip upload failed offline; keeping in LocalDB for online auto-sync:', slipErr);
            const unsyncedUpdate = { ...txToProcess, isSynced: false };
            await localDB.saveTransaction(unsyncedUpdate);
            setAllTransactions(prev => prev.map(tx => String(tx.id) === String(unsyncedUpdate.id) ? unsyncedUpdate : tx));
            setDatabaseConnected(false);
            return;
          }
        }

        // Local DB me save karo (working copy se)
        await localDB.saveTransaction(txToProcess);

        const needsInsert = txToProcess.id.toString().startsWith('temp_') || txToProcess.id.toString().startsWith('recovered_');
        let txToBroadcast: Transaction | null = null;
        let success = false;

        if (needsInsert) {
          if (!txToProcess.clientId) {
            txToProcess = { ...txToProcess, clientId: txToProcess.id };
          }
          const serverId = await aivenDatabase.addTransaction(txToProcess);
          if (serverId) {
            txToBroadcast = { ...txToProcess, id: serverId, isSynced: true };
            await localDB.deleteTransaction(txToProcess.id);
            success = true;
          }
        } else {
          // The server receives the final synchronized record, while the UI/cache stays
          // unsynced until this request has acknowledged successfully.
          success = await aivenDatabase.updateTransaction({ ...txToProcess, isSynced: true });
          if (success) {
            txToBroadcast = { ...txToProcess, isSynced: true };
          }
        }

        if (!success) {
          const unsyncedUpdate = { ...txToProcess, isSynced: false };
          await localDB.saveTransaction(unsyncedUpdate);
          setAllTransactions(prev => prev.map(tx => String(tx.id) === String(unsyncedUpdate.id) ? unsyncedUpdate : tx));
          setDatabaseConnected(false);
          console.log(`📴 Offline update saved locally; queued for PostgreSQL sync upon reconnect.`);
          // Graceful success for offline edit — do not throw error so user workflow is uninterrupted.
          return;
        }

        if (!txToBroadcast) return;
        setDatabaseConnected(true);
        await localDB.saveTransaction(txToBroadcast);

        setAllTransactions(prev => {
          const updated = prev.map(tx =>
            String(tx.id) === String(optimisticUpdate.id) || String(tx.id) === String(txToBroadcast!.id) ? txToBroadcast! : tx
          );
          return deduplicateTransactions(updated);
        });

        // ✅ FIX: Is updated ID ko track karo — next polling mein full refresh hogi
        // Incremental sync (getNewTransactions) updated records nahi pakdti — isliye force full
        recentlyUpdatedIdsRef.current.add(txToBroadcast.id);
        pendingUpdateIdsRef.current.delete(txToBroadcast.id);
        // Cooldown reset karo taaki next polling turant full refresh kare
        lastFetchTimeRef.current = 0;

        await realtimeSync.notifyUpdate({
          action: 'update',
          transaction: txToBroadcast,
          previousTransaction: capturedOriginal
        });
        void refreshScopedDatabaseVault();
        void refreshServerOverview();
      } catch (error) {
        console.error(`❌ Transaction update failed:`, error);
        throw error;
      } finally {
        activeProcessingTransactionIdsRef.current.delete(optimisticUpdate.id);
      }
    })();
  }, [databaseConnected]);

  const deleteTransactionsByIds = useCallback(async (ids: string[]) => {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return;

    const idsSet = new Set(uniqueIds.map(String));
    const transactionsToDelete = allTransactionsRef.current.filter(tx => idsSet.has(String(tx.id)));

    // Track both transaction id AND its clientId to prevent slow-network resurrection duplicates
    const allIdsToBlock = new Set<string>(uniqueIds.map(String));
    transactionsToDelete.forEach(tx => {
      if (tx.clientId) allIdsToBlock.add(String(tx.clientId));
      if (tx.id) allIdsToBlock.add(String(tx.id));
    });

    addPendingDeletes([...allIdsToBlock]);
    setAllTransactions(prev => prev.filter(tx => !allIdsToBlock.has(String(tx.id)) && (!tx.clientId || !allIdsToBlock.has(String(tx.clientId)))));

    // ✅ OPTIMISTIC VAULT: Delete hote hi vault turant update karo (subtract deleted cash breakdown)
    for (const tx of transactionsToDelete) {
      if (tx.paymentMethod === 'cash' && tx.breakdown) {
        applyBreakdownToVault(tx.breakdown as Record<string, number>, tx.type as 'credit' | 'debit', -1);
      }
    }

    // ✅ CLOUDINARY DELETE: Deleted transactions ki Cloudinary images bhi delete karo
    transactionsToDelete.forEach(tx => {
      const slip = String(tx.slip || '');
      if (slip.includes('res.cloudinary.com')) {
        deleteSlip(slip).catch(err => console.warn('Cloudinary slip deletion failed:', err));
      }
    });

    try {
      // Remove local cache immediately. The queue above remains the source of truth for
      // the remote deletion until Aiven confirms it after a reconnect.
      for (const id of uniqueIds) {
        await localDB.deleteTransaction(id);
      }
    } catch (error) {
      // The intent is still safely stored in localStorage, so it will not be lost even
      // if IndexedDB is temporarily unavailable on this device.
      console.warn('Local delete cache update failed; queued server deletion is retained:', error);
    }

    let queuedDeleteResult = { confirmedIds: [] as string[], pendingIds: uniqueIds };
    try {
      queuedDeleteResult = await flushPendingDeletes();
      if (queuedDeleteResult.pendingIds.length > 0) {
        setDatabaseConnected(false);
        console.log(`📴 ${queuedDeleteResult.pendingIds.length} deletion(s) remain queued for the next reconnect.`);
      } else if (queuedDeleteResult.confirmedIds.length > 0) {
        console.log(`✅ PostgreSQL delete confirmed for ${queuedDeleteResult.confirmedIds.length} transaction(s).`);
        lastFetchTimeRef.current = 0;
        void refreshScopedDatabaseVault();
        void refreshServerOverview();
      }
    } catch (error) {
      setDatabaseConnected(false);
      console.warn('PostgreSQL deletion request failed; delete intent remains queued:', error);
    }
  }, [flushPendingDeletes]);


  const runSettingMutation = useCallback(async (op: PendingSettingOp) => {
    pendingSettingsMutationsRef.current += 1;
    try {
      const settings = await executePendingSettingOp(op);
      if (settings) {
        applyServerSettings(settings);
      } else {
        enqueuePendingSettingOp(op);
      }
    } catch {
      enqueuePendingSettingOp(op);
    } finally {
      pendingSettingsMutationsRef.current = Math.max(0, pendingSettingsMutationsRef.current - 1);
    }
  }, [applyServerSettings]);

  const addCompany = useCallback(async (companyName: string) => {
    const upper = companyName.trim().toUpperCase();
    if (!upper) return;
    setCompanyNames(prev => prev.includes(upper) ? prev : [...prev, upper].sort());
    await runSettingMutation({ kind: 'addCompany', name: upper });
  }, [runSettingMutation]);

  const deleteCompany = useCallback(async (companyName: string) => {
    const upper = companyName.trim().toUpperCase();
    setCompanyNames(prev => prev.filter(c => c.toUpperCase() !== upper));
    await runSettingMutation({ kind: 'deleteCompany', name: upper });
  }, [runSettingMutation]);

  const addLocation = useCallback(async (location: string) => {
    const upper = location.trim().toUpperCase();
    if (!upper) return;
    setLocations(prev => prev.includes(upper) ? prev : [...prev, upper].sort());
    await runSettingMutation({ kind: 'addLocation', name: upper });
  }, [runSettingMutation]);

  const deleteLocation = useCallback(async (location: string) => {
    const upper = location.trim().toUpperCase();
    setLocations(prev => prev.filter(l => l.toUpperCase() !== upper));
    await runSettingMutation({ kind: 'deleteLocation', name: upper });
  }, [runSettingMutation]);

  const addUdharPerson = useCallback(async (name: string) => {
    const upper = name.trim().toUpperCase();
    if (!upper) return;
    const colors = ['blue', 'orange', 'green', 'purple', 'indigo', 'rose'];
    const color = colors[udharPeople.length % colors.length];
    setUdharPeople(prev => prev.some(p => p.name.toUpperCase() === upper) ? prev : [...prev, { name: upper, color }]);
    await runSettingMutation({ kind: 'addUdharPerson', name: upper, color });
  }, [runSettingMutation, udharPeople.length]);

  const deleteUdharPerson = useCallback(async (name: string) => {
    const upper = name.trim().toUpperCase();
    setUdharPeople(prev => prev.filter(p => p.name.toUpperCase() !== upper));
    await runSettingMutation({ kind: 'deleteUdharPerson', name: upper });
  }, [runSettingMutation]);


  const clearLocalDB = useCallback(async () => {
    try {
      await localDB.clearTransactions();
      setAllTransactions([]);
      console.log('✅ Local database cleared successfully.');
    } catch (error) {
      console.error('❌ Failed to clear local database:', error);
    }
  }, []);

  const addBank = useCallback(async (name: string, logo?: string) => {
    const normalized = normalizeBankName(name)?.toUpperCase() || '';
    if (!normalized) return;
    const resolvedLogo = logo?.trim() || 'https://cdn-icons-png.flaticon.com/512/2830/2830284.png';
    setCustomBanks(prev => {
      const updated = sanitizeCustomBanks([...prev, { name: normalized, logo: resolvedLogo }]);
      try { localStorage.setItem('customBanks', JSON.stringify(updated)); } catch {}
      return updated;
    });
    await runSettingMutation({ kind: 'addBank', name: normalized, logo: resolvedLogo });
  }, [runSettingMutation]);

  const deleteBank = useCallback(async (name: string) => {
    const upper = name.trim().toUpperCase();
    setCustomBanks(prev => {
      const updated = prev.filter(b => b.name.toUpperCase() !== upper);
      try { localStorage.setItem('customBanks', JSON.stringify(updated)); } catch {}
      return updated;
    });
    await runSettingMutation({ kind: 'deleteBank', name: upper });
  }, [runSettingMutation]);

  const updateBank = useCallback(async (oldName: string, newName: string) => {
    const oldUpper = oldName.trim().toUpperCase();
    const newUpper = normalizeBankName(newName)?.toUpperCase() || '';
    if (!oldUpper || !newUpper) return;
    setCustomBanks(prev => {
      const updated = sanitizeCustomBanks(prev.map(b => b.name.toUpperCase() === oldUpper ? { ...b, name: newUpper } : b));
      try { localStorage.setItem('customBanks', JSON.stringify(updated)); } catch {}
      return updated;
    });
    setAllTransactions(prev => prev.map(tx =>
      tx.bank && tx.bank.trim().toUpperCase() === oldUpper ? { ...tx, bank: newUpper } : tx
    ));
    await runSettingMutation({ kind: 'updateBank', oldName: oldUpper, newName: newUpper });
  }, [runSettingMutation]);

  const value = {
    user: currentUser,
    transactions,
    vault,
    companyNames,
    locations,
    udharPeople,
    personNames,
    addTransaction,
    addForwardEntry,
    settleBankBalance,
    updateTransaction,
    deleteTransactionsByIds,
    addCompany,
    deleteCompany,
    addLocation,
    deleteLocation,
    addUdharPerson,
    deleteUdharPerson,
    databaseConnected,
    socketConnected,
    syncStatus,
    manualSync,
    clearLocalDB,
    bankBalances,
    serverOverview,
    hasFullHistoryLoaded,
    totalSystemCount: serverOverview?.allTimeGrandTotals?.txCount || allTransactions.length,
    reconnectSocket: () => realtimeSync.reconnect(),
    addBank,
    deleteBank,
    updateBank,
    allBankNames,
    allBankLogos,
    userIdentityKeys,
  };


  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};
