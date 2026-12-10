// PostgreSQL Database service via Backend API
import { API_ORIGIN } from './apiConfig';
import { refreshSessionToken } from '../context/AuthContext';
import type { OverviewSummary } from '../types';

export class AivenDatabaseService {
  private static instance: AivenDatabaseService;
  private baseUrl: string;
  // Render free instances can need more than 15 seconds to wake and establish
  // their first database connection on a mobile network.
  private readonly FETCH_TIMEOUT_MS = 45000;

  private constructor() {
    this.baseUrl = API_ORIGIN;
    console.log('🔗 PostgreSQL Backend API Service initialized.');
  }

  private async fetchWithTimeout(url: string, options: RequestInit = {}): Promise<Response> {
    // Render and Aiven can briefly be unavailable while a free instance wakes.
    // Retrying prevents that transient state from being treated as data loss.
    const method = (options.method || 'GET').toUpperCase();
    const isIdempotentMethod = method === 'GET' || method === 'HEAD' || method === 'PUT' || method === 'DELETE';
    const maximumAttempts = isIdempotentMethod ? 3 : 2;
    let forceTokenRefresh = false;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.FETCH_TIMEOUT_MS);
      let retryDelayMs = 1500 * attempt;
      try {
        const headers = new Headers(options.headers);
        const token = await refreshSessionToken(forceTokenRefresh);
        forceTokenRefresh = false;
        if (token) headers.set('Authorization', `Bearer ${token}`);
        const response = await fetch(url, {
          ...options,
          headers,
          credentials: 'omit',
          signal: controller.signal,
        });

        if (response.status === 401 && attempt < maximumAttempts) {
          forceTokenRefresh = true;
          continue;
        }

        const isTransientServerError =
          response.status === 408 ||
          response.status === 425 ||
          response.status === 429 ||
          response.status >= 500;
        if (!isTransientServerError || attempt === maximumAttempts) {
          return response;
        }
        if (response.status === 429) {
          const retryAfterSec = Number.parseInt(response.headers.get('Retry-After') || '', 10);
          if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
            retryDelayMs = Math.min(Math.max(retryAfterSec * 1000, 1500), 15000);
          } else {
            retryDelayMs = 2500 * attempt;
          }
        }
      } catch (error) {
        lastError = error;
        // Never blindly retry a timed-out POST unless caller knows it is idempotent via clientId.
        if (attempt === maximumAttempts || method === 'POST') throw error;
      } finally {
        clearTimeout(timeoutId);
      }

      await new Promise(resolve => setTimeout(resolve, retryDelayMs));
    }

    throw lastError instanceof Error ? lastError : new Error('Unable to reach the backend API.');
  }

  public static getInstance(): AivenDatabaseService {
    if (!AivenDatabaseService.instance) {
      AivenDatabaseService.instance = new AivenDatabaseService();
    }
    return AivenDatabaseService.instance;
  }

  async testConnection(): Promise<boolean> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/health`, { method: 'GET' });
      return response.ok;
    } catch (error) {
      console.error('Failed to connect to backend API:', error);
      return false;
    }
  }

  async initializeDatabase(): Promise<boolean> {
    return true; // Handled on backend startup
  }

  async repairDatabase(): Promise<{ success: boolean, message?: string, error?: string }> {
    return { success: true };
  }

  async getAllTransactions(limit = -1): Promise<any[]> {
    try {
      const query = limit > 0 ? `?limit=${encodeURIComponent(limit)}` : '';
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/transactions${query}`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return Array.isArray(data) ? data : [];
    } catch (error) {
      console.error('Error fetching transactions from PostgreSQL:', error);
      throw error;
    }
  }

  async getRecentTransactions(limit = 500): Promise<any[]> {
    try {
      const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 2_000);
      const response = await this.fetchWithTimeout(
        `${this.baseUrl}/api/transactions/recent?limit=${encodeURIComponent(safeLimit)}`
      );
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return Array.isArray(data) ? data : [];
    } catch (error) {
      console.error('Error fetching recent transactions from PostgreSQL:', error);
      throw error;
    }
  }

  async getTransactionHistory(params: {
    limit?: number;
    beforeId?: string | number;
    company?: string;
    location?: string;
    type?: string;
    recordedBy?: string;
    paymentMethod?: string;
    dateFrom?: string;
    dateTo?: string;
    search?: string;
  } = {}): Promise<{ transactions: any[]; hasMore: boolean; nextBeforeId: string | null }> {
    try {
      const searchParams = new URLSearchParams();
      Object.entries(params).forEach(([key, value]) => {
        if (value !== undefined && value !== null && value !== '' && value !== 'all') {
          searchParams.set(key, String(value));
        }
      });
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/transactions/history?${searchParams.toString()}`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return {
        transactions: Array.isArray(data.transactions) ? data.transactions : [],
        hasMore: Boolean(data.hasMore),
        nextBeforeId: data.nextBeforeId ? String(data.nextBeforeId) : null,
      };
    } catch (error) {
      console.error('Error fetching paginated transaction history:', error);
      return { transactions: [], hasMore: false, nextBeforeId: null };
    }
  }

  async getTransactionsModifiedSince(sinceIsoString: string): Promise<any[]> {
    const query = sinceIsoString ? `?since=${encodeURIComponent(sinceIsoString)}` : '';
    const response = await this.fetchWithTimeout(`${this.baseUrl}/api/transactions/modified-since${query}`);
    if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
    const data = await response.json();
    return Array.isArray(data) ? data : [];
  }

  async getTransactionChanges(afterCursor: string | number = 0, limit = 500): Promise<{
    changes: Array<{ cursor: string; action: 'add' | 'update' | 'delete'; id: string; transaction: any | null }>;
    nextCursor: string;
    hasMore: boolean;
  }> {
    const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 1_000);
    const safeCursor = Math.max(0, Number.parseInt(String(afterCursor), 10) || 0);
    try {
      const params = new URLSearchParams({ after: String(safeCursor), limit: String(safeLimit) });
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/transactions/changes?${params.toString()}`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return {
        changes: Array.isArray(data?.changes) ? data.changes : [],
        nextCursor: String(data?.nextCursor ?? safeCursor),
        hasMore: Boolean(data?.hasMore),
      };
    } catch (error) {
      console.warn('Failed to fetch durable transaction changes:', error);
      throw error;
    }
  }

  async getTransactionPage(limit = 500, beforeId?: string | number): Promise<any[]> {
    try {
      const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 2_000);
      const params = new URLSearchParams({ limit: String(safeLimit) });
      if (beforeId !== undefined && beforeId !== null && String(beforeId) !== '') {
        params.set('beforeId', String(beforeId));
      }
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/transactions?${params.toString()}`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return Array.isArray(data) ? data : [];
    } catch (error) {
      console.error('Error fetching a transaction page from PostgreSQL:', error);
      throw error;
    }
  }

  // Kept for older call sites. Routine refreshes reconcile only a bounded newest
  // window; add, update and delete events arrive through Socket.IO immediately.
  async getNewTransactions(_maxId: any): Promise<any[]> {
    return this.getRecentTransactions(500);
  }

  async getCashNoteInventory(): Promise<{ counts: Record<number, number>; totalValue: number; updatedAt?: string | null }> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/cash-note-inventory`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      const rawCounts = data?.counts && typeof data.counts === 'object' ? data.counts : {};
      const counts: Record<number, number> = {};
      Object.entries(rawCounts).forEach(([denomination, count]) => {
        const key = Number(denomination);
        const value = Number(count);
        if (Number.isFinite(key) && Number.isFinite(value)) counts[key] = value;
      });
      return {
        counts,
        totalValue: Number(data?.totalValue) || 0,
        updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : null,
      };
    } catch (error) {
      console.error('Error fetching cash note inventory from PostgreSQL:', error);
      throw error;
    }
  }

  async getUserCashNoteInventory(identityKeys: Iterable<string>): Promise<{ counts: Record<number, number>; totalValue: number; updatedAt?: string | null }> {
    try {
      const params = new URLSearchParams();
      [...identityKeys].filter(Boolean).slice(0, 8).forEach(identity => params.append('identity', identity));
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/cash-note-inventory/user?${params.toString()}`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      const rawCounts = data?.counts && typeof data.counts === 'object' ? data.counts : {};
      const counts: Record<number, number> = {};
      Object.entries(rawCounts).forEach(([denomination, count]) => {
        const key = Number(denomination);
        const value = Number(count);
        if (Number.isFinite(key) && Number.isFinite(value)) counts[key] = value;
      });
      return {
        counts,
        totalValue: Number(data?.totalValue) || 0,
        updatedAt: typeof data?.updatedAt === 'string' ? data.updatedAt : null,
      };
    } catch (error) {
      console.error('Error fetching user cash note inventory from PostgreSQL:', error);
      throw error;
    }
  }

  async getOverviewSummary(): Promise<OverviewSummary> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/summaries/overview`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      return (await response.json()) as OverviewSummary;
    } catch (error) {
      console.error('Error fetching overview summary from PostgreSQL:', error);
      throw error;
    }
  }

  async getTransaction(id: string | number): Promise<any | null> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/transactions/${encodeURIComponent(id)}`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return data && typeof data === 'object' ? data : null;
    } catch (error) {
      console.error('Error fetching transaction detail from PostgreSQL:', error);
      throw error;
    }
  }

  async addTransaction(tx: any): Promise<string | null> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/transactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tx)
      });
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return data.id || null;
    } catch (error) {
      console.error('Error adding transaction to PostgreSQL:', error);
      return null;
    }
  }

  async updateTransaction(tx: any): Promise<boolean> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/transactions/${tx.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tx)
      });
      return response.ok;
    } catch (error) {
      console.error('Error updating transaction in PostgreSQL:', error);
      return false;
    }
  }

  async deleteTransaction(id: string | number): Promise<boolean> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/transactions/${id}`, {
        method: 'DELETE'
      });

      // DELETE must be idempotent for offline replay. A response can be lost after
      // PostgreSQL already removed the row; a later retry then receives 404. In both
      // cases the desired final state (row absent) has been reached.
      return response.ok || response.status === 404;
    } catch (error) {
      console.error('Error deleting transaction from PostgreSQL:', error);
      return false;
    }
  }

  async getAppSettings(): Promise<{
    companies: string[];
    locations: string[];
    customBanks: { name: string; logo: string }[];
    udharPeople: { name: string; color: string }[];
    updatedAt?: string | null;
  } | null> {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}/api/settings`);
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return {
        companies: Array.isArray(data?.companies) ? data.companies : [],
        locations: Array.isArray(data?.locations) ? data.locations : [],
        customBanks: Array.isArray(data?.customBanks) ? data.customBanks : [],
        udharPeople: Array.isArray(data?.udharPeople) ? data.udharPeople : [],
        updatedAt: data?.updatedAt || null,
      };
    } catch (error) {
      console.warn('Failed to fetch shared app settings:', error);
      return null;
    }
  }

  private async mutateSetting(path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown) {
    try {
      const response = await this.fetchWithTimeout(`${this.baseUrl}${path}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
      const data = await response.json();
      return data?.settings || null;
    } catch (error) {
      console.error(`Failed to update shared setting (${method} ${path}):`, error);
      return null;
    }
  }

  addCompanySetting(name: string) {
    return this.mutateSetting('/api/settings/companies', 'POST', { name });
  }

  deleteCompanySetting(name: string) {
    return this.mutateSetting(`/api/settings/companies/${encodeURIComponent(name)}`, 'DELETE');
  }

  addLocationSetting(name: string) {
    return this.mutateSetting('/api/settings/locations', 'POST', { name });
  }

  deleteLocationSetting(name: string) {
    return this.mutateSetting(`/api/settings/locations/${encodeURIComponent(name)}`, 'DELETE');
  }

  addBankSetting(name: string, logo?: string) {
    return this.mutateSetting('/api/settings/banks', 'POST', { name, logo });
  }

  updateBankSetting(oldName: string, newName: string) {
    return this.mutateSetting(`/api/settings/banks/${encodeURIComponent(oldName)}`, 'PUT', { newName });
  }

  deleteBankSetting(name: string) {
    return this.mutateSetting(`/api/settings/banks/${encodeURIComponent(name)}`, 'DELETE');
  }

  addUdharPersonSetting(name: string, color?: string) {
    return this.mutateSetting('/api/settings/udhar-people', 'POST', { name, color });
  }

  deleteUdharPersonSetting(name: string) {
    return this.mutateSetting(`/api/settings/udhar-people/${encodeURIComponent(name)}`, 'DELETE');
  }
}

export const aivenDatabase = AivenDatabaseService.getInstance();
