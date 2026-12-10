// Implementing the application's shared TypeScript types
export type NoteCounts = {
  [denomination: number]: number;
};

export type TransactionType = 'credit' | 'debit';
export type PaymentMethod = 'cash' | 'upi';

export interface Transaction {
  id: string;
  date: string; // ISO string format
  manualDate?: string; // Optional manual date from user input
  type: TransactionType;
  paymentMethod: PaymentMethod;
  company?: string; // Optional
  person?: string; // Optional
  bank?: string; // Optional: which bank the payment was made to
  slip?: string; // Optional: base64 image data or URL for the transaction slip
  location: string;
  recordedBy: string;
  amount: number;
  notes: string;
  breakdown: NoteCounts; // For cash transactions only
  isSynced?: boolean; // Track if this transaction has been synced to Aiven PostgreSQL
  isSettlement?: boolean; // Track if this is an automated settlement transaction
  clientId?: string; // Stable local ID used to prevent duplicate server inserts
}

export interface CompanySummary {
  companyName: string;
  totalCredit: number;
  totalDebit: number;
  netBalance: number;
}

export interface ServerCompanySummaryRow {
  displayName: string;
  location: string;
  companyName: string;
  totalCredit: number;
  totalDebit: number;
  cashIn: number;
  cashOut: number;
  upiIn: number;
  upiOut: number;
  netBalance: number;
  transactionCount: number;
  lastTransactionDate: string;
}

export interface ServerBankStatRow {
  totalIn: number;
  totalOut: number;
  netBalance: number;
  txCount: number;
  lastTxDate: string;
}

export interface ServerLocationTotalsRow {
  credit: number;
  debit: number;
  net: number;
  cashIn: number;
  cashOut: number;
  upiIn: number;
  upiOut: number;
  txCount: number;
}

export interface ServerHistoryCashTotalsRow {
  totalCredit: number;
  totalDebit: number;
  netBalance: number;
  txCount: number;
}

export interface OverviewSummary {
  isAdmin: boolean;
  companySummaries: ServerCompanySummaryRow[];
  allTimeLocationTotals: Record<string, ServerLocationTotalsRow>;
  allTimeGrandTotals: ServerLocationTotalsRow;
  commissionTotalAllTime: number;
  bankBalances: Record<string, number>;
  bankStats: Record<string, ServerBankStatRow>;
  aliMasterStats: ServerBankStatRow;
  finoMasterStats: ServerBankStatRow;
  historyCashTotals: {
    byLocation: Record<string, ServerHistoryCashTotalsRow>;
    total: ServerHistoryCashTotalsRow;
  };
  updatedAt?: string | null;
}
