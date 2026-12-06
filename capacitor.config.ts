import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.ali.enterprises',
  appName: 'ali-enterprises',
  webDir: 'dist',
  plugins: {
    // Use WebView's native Chromium fetch stack instead of Java HttpURLConnection
    // so Cloudflare/Render does not flag Android requests with 429 challenges.
    CapacitorHttp: {
      enabled: false,
    },
  },
  android: {
    allowMixedContent: true, // HTTP + HTTPS dono allow karo
    webContentsDebuggingEnabled: true, // Debug ke liye
  },
  server: {
    // APK ke liye Socket server hostname explicitly allow karo
    allowNavigation: [
      'ali1-8qpe.onrender.com',
      'ali-ltyt.onrender.com',
      '*.onrender.com',
    ],
  },
};

export default config;
