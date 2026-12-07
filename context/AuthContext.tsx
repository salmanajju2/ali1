import React, { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  createUserWithEmailAndPassword,
  onIdTokenChanged,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
  type User as FirebaseUser,
} from 'firebase/auth';
import { API_ORIGIN } from '../services/apiConfig';
import { firebaseAuth } from '../services/firebase';

const TOKEN_STORAGE_KEY = 'ali_enterprises_firebase_id_token';
const CACHED_PROFILE_STORAGE_KEY = 'ali_cached_user_profile_v1';
const AUTH_HYDRATION_TIMEOUT_MS = 45000;
const AUTH_HYDRATION_MAX_ATTEMPTS = 4;
const inFlightHydrations = new Map<string, Promise<User>>();

const readCachedUserProfile = (uid: string): User | null => {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(CACHED_PROFILE_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && parsed.uid === uid) return parsed as User;
  } catch {}
  return null;
};

const writeCachedUserProfile = (user: User | null) => {
  if (typeof window === 'undefined') return;
  try {
    if (user) window.localStorage.setItem(CACHED_PROFILE_STORAGE_KEY, JSON.stringify(user));
    else window.localStorage.removeItem(CACHED_PROFILE_STORAGE_KEY);
  } catch {}
};

export interface User {
  uid: string;
  email: string | null;
  displayName: string | null;
  isAdmin: boolean;
}

interface AuthContextType {
  currentUser: User | null;
  login: (email: string, password: string) => Promise<void>;
  register: (email: string, password: string, displayName?: string) => Promise<void>;
  logout: () => Promise<void>;
  loading: boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const storeToken = (token: string | null) => {
  if (typeof window === 'undefined') return;
  try {
    if (token) window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Firebase remains the source of truth if browser storage is unavailable.
  }
};

export const getSessionToken = (): string | null => {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
};

export const refreshSessionToken = async (forceRefresh = false): Promise<string | null> => {
  const firebaseUser = firebaseAuth.currentUser;
  if (!firebaseUser) {
    // Firebase restores IndexedDB auth asynchronously on page load; do not wipe the
    // persisted token while currentUser is still null during early socket/API calls.
    return getSessionToken();
  }
  const token = await firebaseUser.getIdToken(forceRefresh);
  storeToken(token);
  return token;
};

const mapFirebaseError = (error: any): Error => {
  const code = String(error?.code || '');
  const messages: Record<string, string> = {
    'auth/user-not-found': 'Yeh email registered nahi hai.',
    'auth/wrong-password': 'Password galat hai.',
    'auth/invalid-credential': 'Email ya password galat hai.',
    'auth/invalid-email': 'Email address sahi nahi hai.',
    'auth/email-already-in-use': 'Is email par account pehle se registered hai.',
    'auth/weak-password': 'Password kam az kam 6 characters ka hona chahiye.',
    'auth/too-many-requests': 'Bahut zyada attempts. Thodi der baad try karein.',
    'auth/network-request-failed': 'Network error. Internet check karein.',
  };
  return new Error(messages[code] || error?.message || 'Login failed. Please try again.');
};

const createHttpError = (message: string, status: number): Error & { status?: number } => {
  const err = new Error(message) as Error & { status?: number };
  err.status = status;
  return err;
};

const parseApiUser = async (response: Response): Promise<User> => {
  let payload: any = null;
  try {
    payload = await response.json();
  } catch {
    // Keep the status-based error below.
  }
  if (!response.ok || !payload?.user) {
    if (response.status === 429 && !payload?.error) {
      throw createHttpError(
        'Server temporary rate-limit par hai (429). 10-15 second ruk kar dobara Sign In karein.',
        429
      );
    }
    throw createHttpError(
      payload?.error || `Authentication service failed (${response.status}).`,
      response.status
    );
  }
  return payload.user as User;
};

const isTransientStatus = (status: number): boolean =>
  status === 408 || status === 425 || status === 429 || status >= 500;

const getRetryDelayMs = (response: Response, attempt: number): number => {
  if (response.status === 429) {
    const retryAfterSec = Number.parseInt(response.headers.get('Retry-After') || '', 10);
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      return Math.min(Math.max(retryAfterSec * 1000, 2000), 15000);
    }
    return 2500 * attempt;
  }
  return 1500 * attempt;
};

const performHydration = async (firebaseUser: FirebaseUser): Promise<User> => {
  let forceRefreshNext = false;
  let retried401 = false;
  let lastError: unknown;

  for (let attempt = 1; attempt <= AUTH_HYDRATION_MAX_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), AUTH_HYDRATION_TIMEOUT_MS);

    try {
      const token = await firebaseUser.getIdToken(forceRefreshNext);
      forceRefreshNext = false;
      if (!token) throw new Error('Firebase session token was not available.');
      storeToken(token);

      const response = await fetch(`${API_ORIGIN}/api/auth/me`, {
        headers: { Authorization: `Bearer ${token}` },
        credentials: 'omit',
        signal: controller.signal,
      });

      if (response.status === 401 && !retried401) {
        retried401 = true;
        forceRefreshNext = true;
        continue;
      }

      if (isTransientStatus(response.status) && attempt < AUTH_HYDRATION_MAX_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, getRetryDelayMs(response, attempt)));
        continue;
      }

      const user = await parseApiUser(response);
      return {
        uid: firebaseUser.uid,
        email: firebaseUser.email,
        displayName: firebaseUser.displayName || user.displayName,
        isAdmin: Boolean(user.isAdmin),
      };
    } catch (error: any) {
      lastError = error;
      const isNetworkOrAbort = error?.name === 'AbortError' || error instanceof TypeError;
      if (isNetworkOrAbort && attempt < AUTH_HYDRATION_MAX_ATTEMPTS) {
        await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
        continue;
      }
      if (isNetworkOrAbort) {
        throw new Error('Server se connection nahi ho pa raha. Internet check karke dobara try karein.');
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Authentication service temporarily unavailable.');
};

const hydrateBackendUser = async (firebaseUser: FirebaseUser): Promise<User> => {
  const existing = inFlightHydrations.get(firebaseUser.uid);
  if (existing) return existing;

  const hydrationPromise = performHydration(firebaseUser).finally(() => {
    inFlightHydrations.delete(firebaseUser.uid);
  });
  inFlightHydrations.set(firebaseUser.uid, hydrationPromise);
  return hydrationPromise;
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within an AuthProvider');
  return context;
};

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const currentUserRef = useRef<User | null>(null);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  useEffect(() => {
    const applyStableUser = (nextUser: User | null) => {
      writeCachedUserProfile(nextUser);
      setCurrentUser(prev => {
        if (
          prev &&
          nextUser &&
          prev.uid === nextUser.uid &&
          prev.email === nextUser.email &&
          prev.displayName === nextUser.displayName &&
          prev.isAdmin === nextUser.isAdmin
        ) {
          return prev;
        }
        return nextUser;
      });
    };

    const unsubscribe = onIdTokenChanged(firebaseAuth, async (firebaseUser) => {
      if (!firebaseUser) {
        storeToken(null);
        applyStableUser(null);
        setLoading(false);
        return;
      }
      try {
        const user = await hydrateBackendUser(firebaseUser);
        applyStableUser(user);
      } catch (error: any) {
        console.error('Unable to hydrate backend Firebase user:', error);
        const isAuthRejection = error?.status === 401;
        if (isAuthRejection) {
          storeToken(null);
          applyStableUser(null);
        } else if (currentUserRef.current?.uid === firebaseUser.uid) {
          // Keep existing signed-in session during transient offline/5xx states.
        } else {
          // Cold start offline: allow localDB/offline work using the cached user profile.
          const cached = readCachedUserProfile(firebaseUser.uid);
          const fallbackUser: User = cached || {
            uid: firebaseUser.uid,
            email: firebaseUser.email,
            displayName: firebaseUser.displayName || (firebaseUser.email ? firebaseUser.email.split('@')[0] : 'User'),
            isAdmin: false,
          };
          applyStableUser(fallbackUser);
        }
      } finally {
        setLoading(false);
      }
    });
    return unsubscribe;
  }, []);

  const login = async (email: string, password: string) => {
    try {
      const credential = await signInWithEmailAndPassword(firebaseAuth, email.trim(), password);
      const user = await hydrateBackendUser(credential.user);
      setCurrentUser(user);
    } catch (error: any) {
      throw mapFirebaseError(error);
    }
  };

  const register = async (email: string, password: string, displayName?: string) => {
    try {
      const credential = await createUserWithEmailAndPassword(firebaseAuth, email.trim(), password);
      if (displayName?.trim()) {
        await updateProfile(credential.user, { displayName: displayName.trim() });
      }
      const user = await hydrateBackendUser(credential.user);
      setCurrentUser(user);
    } catch (error: any) {
      throw mapFirebaseError(error);
    }
  };

  const logout = async () => {
    try {
      await signOut(firebaseAuth);
    } finally {
      storeToken(null);
      setCurrentUser(null);
    }
  };

  return (
    <AuthContext.Provider value={{ currentUser, login, register, logout, loading }}>
      {!loading && children}
    </AuthContext.Provider>
  );
};
