import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const api = process.env.CIE_API_ORIGIN ?? 'http://127.0.0.1:4010';

// The dev server proxies API calls so the browser sees one origin (cookies stay SameSite=Strict).
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5190,
    strictPort: true,
    proxy: { '/v1': api, '/health': api },
  },
  preview: { host: '127.0.0.1', port: 5190, strictPort: true, proxy: { '/v1': api, '/health': api } },
  build: { sourcemap: true },
  test: { include: ['test/**/*.test.ts'] },
});
