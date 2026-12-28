import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '^/download/.+': {
        target: 'http://127.0.0.1:' + (process.env.PORT ?? 8080),
        changeOrigin: false,
      },
      '/api': { target: 'http://127.0.0.1:' + (process.env.PORT ?? 8080), changeOrigin: false },
    },
  },
  build: { outDir: 'dist', target: ['safari16', 'chrome111', 'firefox114'] },
});
