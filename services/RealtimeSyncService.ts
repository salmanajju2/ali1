import { io, Socket } from 'socket.io-client';
import { API_ORIGIN } from './apiConfig';
import { getSessionToken, refreshSessionToken } from '../context/AuthContext';

class RealtimeSyncService {
  private socket: Socket | null = null;
  private isInitialized = false;
  private syncCallback: ((data?: any) => Promise<void>) | null = null;
  private settingsCallback: ((settings: any) => void) | null = null;
  private pollCallback: (() => Promise<void>) | null = null;
  private onStatusChange: ((connected: boolean) => void) | null = null;
  private disconnectedPollTimer: number | null = null;
  private readonly DISCONNECTED_POLL_MS = 20000;
  private lastWakeUpAt = 0;
  private readonly WAKE_UP_COOLDOWN_MS = 30000;

  private getSocketUrl() {
    // In a native APK the frontend runs under a local WebView origin. The
    // shared origin helper selects the public Render Socket.IO host there.
    return API_ORIGIN;
  }

  constructor() {
    this.init();
    this.registerCapacitorLifecycle();
  }

  public setSyncCallback(callback: (data?: any) => Promise<void>) {
    this.syncCallback = callback;

    // AppContext callback socket connection ke baad register ho sakta hai. Agar
    // connect event pehle fire ho gaya, toh initial server refresh miss nahi hona chahiye.
    if (this.socket?.connected) {
      void this.syncCallback({ action: 'sync', reason: 'callback-registered' });
    } else {
      void this.connectAuthenticatedSocket();
      this.startDisconnectedPolling();
    }
  }

  public setPollCallback(callback: () => Promise<void>) {
    this.pollCallback = callback;
    if (this.socket?.connected) this.stopDisconnectedPolling();
    else this.startDisconnectedPolling();
  }

  public setSettingsCallback(callback: ((settings: any) => void) | null) {
    this.settingsCallback = callback;
  }

  public setStatusCallback(callback: (connected: boolean) => void) {
    this.onStatusChange = callback;

    // AppContext ka callback socket ke `connect` event ke baad register ho sakta hai.
    // Current state immediately replay karne se already-connected socket stale
    // `Offline` indicator nahi dikhata.
    callback(this.isSocketConnected());
  }

  private wakeUpServer(socketUrl: string) {
    const now = Date.now();
    if (now - this.lastWakeUpAt < this.WAKE_UP_COOLDOWN_MS) return;
    this.lastWakeUpAt = now;
    fetch(`${socketUrl}/api/health`, { method: 'GET', credentials: 'omit' }).catch(() => {
      // Ignore wake-up errors; this only warms the Render instance when idle.
    });
  }

  private async init() {
    if (this.isInitialized) return;

    const socketUrl = this.getSocketUrl();
    console.log(`Connecting to Socket Server at ${socketUrl}...`);

    const hasSession = Boolean(getSessionToken());
    if (hasSession) {
      this.wakeUpServer(socketUrl);
    }

    this.socket = io(socketUrl, {
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      randomizationFactor: 0.5,
      timeout: 15000,
      // Prioritize WebSocket transport with polling fallback
      transports: ['websocket', 'polling'],
      auth: (callback: (auth: { token: string | null }) => void) => {
        void refreshSessionToken()
          .then((token) => callback({ token: token || getSessionToken() }))
          .catch(() => callback({ token: getSessionToken() }));
      },
      withCredentials: false,
      forceNew: false,
      upgrade: true,
      rememberUpgrade: true,
      // Connect only once a user session exists so the login screen never spams Render/Cloudflare.
      autoConnect: hasSession,
    });

    const onWindowWakeUp = () => {
      if (getSessionToken()) {
        this.wakeUpServer(socketUrl);
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWindowWakeUp, { passive: true });
    }

    this.socket.on('connect', () => {
      this.stopDisconnectedPolling();
      console.log('⚡ Connected to Socket Server (Realtime Sync active).');

      if (this.onStatusChange) this.onStatusChange(true);

      // A device can miss an event while Android WebView reconnects after a
      // background/network transition. Ask AppContext for one authoritative
      // PostgreSQL refresh as soon as the socket is available again.
      void this.syncCallback?.({ action: 'sync', reason: 'socket-connected' });
      // Explicitly ask for reconciliation as well. This keeps the APK correct if
      // a proxy restored a stale transport without replaying its missed broadcast.
      this.socket?.emit('transaction-updated', { action: 'sync-status-check', testId: `apk-reconnect-${Date.now()}` });
    });

    this.socket.on('trigger-sync', async (data: any) => {
      console.log('📡 Received sync trigger:', data.action);
      if (this.syncCallback) {
        await this.syncCallback(data);
      }
    });

    this.socket.on('settings-updated', (payload: any) => {
      if (payload?.settings && this.settingsCallback) {
        this.settingsCallback(payload.settings);
      }
    });

    this.socket.on('disconnect', (reason) => {
      console.log('❌ Socket disconnected:', reason);
      if (this.onStatusChange) this.onStatusChange(false);
      this.startDisconnectedPolling();
      if (reason === 'io server disconnect' || reason === 'transport close') {
        this.socket?.connect();
      }
    });

    this.socket.on('connect_error', async (err) => {
      console.warn('⚠️ Socket connection error:', err.message);
      if (this.onStatusChange) this.onStatusChange(false);
      this.startDisconnectedPolling();

      // If token expired or auth error, refresh token and reconnect
      if (err.message?.includes('Sign-in') || err.message?.includes('token') || err.message?.includes('Auth')) {
        const freshToken = await refreshSessionToken().catch(() => null);
        if (freshToken && this.socket) {
          this.socket.auth = { token: freshToken };
          this.socket.connect();
        }
      }
    });

    this.isInitialized = true;
  }

  private lastPollTime = 0;
  private readonly POLL_DEBOUNCE_MS = 1500; // fast foreground refresh without repeated storms

  public async connectAuthenticatedSocket() {
    if (!this.socket) {
      await this.init();
    }
    if (this.socket?.connected) return;
    const token = (await refreshSessionToken().catch(() => null)) || getSessionToken();
    if (this.socket) {
      this.socket.auth = { token: token || null };
      this.socket.connect();
    }
  }

  private startDisconnectedPolling() {
    if (this.disconnectedPollTimer !== null || !this.pollCallback) return;
    this.disconnectedPollTimer = window.setInterval(() => {
      if (this.socket?.connected) {
        this.stopDisconnectedPolling();
        return;
      }
      if (!getSessionToken()) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      void this.pollCallback?.();
    }, this.DISCONNECTED_POLL_MS);
  }

  private stopDisconnectedPolling() {
    if (this.disconnectedPollTimer === null) return;
    window.clearInterval(this.disconnectedPollTimer);
    this.disconnectedPollTimer = null;
  }

  private registerCapacitorLifecycle() {
    setTimeout(() => {
      try {
        import('@capacitor/app').then((mod) => {
          mod.App.addListener('appStateChange', (state: { isActive: boolean }) => {
            if (state.isActive) {
              const now = Date.now();
              if (now - this.lastPollTime < this.POLL_DEBOUNCE_MS) {
                console.log('App foregrounded. Socket reconnect only (poll debounced).');
                if (this.socket && !this.socket.connected) {
                  void this.connectAuthenticatedSocket();
                }
                return;
              }
              this.lastPollTime = now;
              console.log('App foregrounded. Reconnecting socket and refreshing data.');
              if (this.socket && !this.socket.connected) {
                void this.connectAuthenticatedSocket();
              }
              void this.pollCallback?.();
            }
          });
          console.log('Capacitor App lifecycle listener registered.');
        }).catch(() => {
          // Browser mode.
        });
      } catch (_) {
        // Capacitor runtime not available.
      }
    }, 2000);
  }

  public notifyUpdate(data: any): Promise<void> {
    return new Promise<void>((resolve) => {
      if (!this.socket) { resolve(); return; }

      if (!this.socket.connected) {
        void this.connectAuthenticatedSocket();
      }

      console.log('Broadcasting via Socket...', data.action);
      this.socket.emit('transaction-updated', data);
      resolve();
    });
  }

  public isSocketConnected(): boolean {
    return this.socket?.connected ?? false;
  }

  public reconnect() {
    console.log('Manual reconnect triggered...');
    if (this.socket) {
      this.socket.disconnect();
      void this.connectAuthenticatedSocket();
    } else {
      this.isInitialized = false;
      void this.init().then(() => this.connectAuthenticatedSocket());
    }
  }
}

export const realtimeSync = new RealtimeSyncService();
