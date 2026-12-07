import { defaultClientConditions, defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Where `npm run dev` forwards /api (HTTP and websockets). Override if 8080 is taken locally.
const apiTarget = process.env.PRINTHUB_DEV_API ?? 'http://localhost:8080';

export default defineConfig({
  plugins: [react()],
  // Workspace packages expose TypeScript source under the `development` condition; `build` would otherwise pick dist.
  resolve: { conditions: ['development', ...defaultClientConditions] },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: apiTarget, ws: true, changeOrigin: false },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
