import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src/renderer', import.meta.url)),
      '@shared-desktop': fileURLToPath(new URL('./src/shared', import.meta.url)),
    },
  },
  test: {
    pool: 'threads',
    cache: false,
    environment: 'jsdom',
    globals: true,
    setupFiles: [fileURLToPath(new URL('./src/renderer/test/setup.ts', import.meta.url))],
    include: ['src/**/*.test.{ts,tsx}'],
    testTimeout: 30_000,
  },
});
