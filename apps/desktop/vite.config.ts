import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

export default defineConfig(({ command }) => ({
  plugins: [react()],
  resolve: {
    alias: {
      '@restaurant/validation': resolve('../../packages/validation/src/index.ts'),
      '@restaurant/types': resolve('../../packages/types/src/index.ts'),
    },
  },
  // Separate dev caches prevent another POS/Vite process from locking files
  // while Windows replaces optimized dependencies.
  ...(command === 'serve'
    ? { cacheDir: resolve('node_modules', '.vite-pos-dev', randomUUID()) }
    : {}),
  clearScreen: false,
  server: {
    strictPort: true,
    host: '127.0.0.1',
    port: 1420,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: { target: process.env.TAURI_ENV_PLATFORM === 'windows' ? 'chrome105' : 'safari13' },
}));
