/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `base` is configurable via VITE_BASE so the built SPA can later be served from
// a sub-path on a static host without a code change (defaults to root).
//
// `server.proxy` forwards `/api` to the dashboard API in local dev so the SPA
// stays same-origin and dodges the API's default cross-origin denial (it rejects
// unallowlisted origins). Target is `VITE_API_PROXY` (default the local API on
// :8080). Production is same-origin, so no proxy is needed there. This is a
// dev-server-only concern and does not affect the built bundle.
export default defineConfig({
  base: process.env.VITE_BASE ?? '/',
  plugins: [react()],
  server: {
    proxy: {
      '/api': {
        target: process.env.VITE_API_PROXY ?? 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/test/setup.ts',
    css: false,
  },
});
