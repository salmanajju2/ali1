
import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, '.', '');
    const apiTarget = env.VITE_API_ORIGIN || 'https://ali1-8qpe.onrender.com';
    return {
        plugins: [react()],
        define: {
            'process.env': {} // Don't dump entire system env
        },
        server: {
            port: 3000,
            // Needed only for the temporary local test link exposed by the sandbox.
            allowedHosts: true,
            // Local test mode keeps the browser same-origin while forwarding API
            // and Socket.IO traffic to the configured backend (default: Render).
            proxy: {
                '/api': {
                    target: apiTarget,
                    changeOrigin: true,
                    secure: apiTarget.startsWith('https://'),
                },
                '/socket.io': {
                    target: apiTarget,
                    changeOrigin: true,
                    secure: apiTarget.startsWith('https://'),
                    ws: true,
                },
                '/telegram': {
                    target: apiTarget,
                    changeOrigin: true,
                    secure: apiTarget.startsWith('https://'),
                },
            },
        },
        build: {
            outDir: 'dist',
            sourcemap: false,
            rollupOptions: {
                output: {
                    manualChunks: undefined
                }
            }
        },
        resolve: {
            alias: {
                '@': path.resolve(__dirname, '.'),
            }
        }
    };
});
