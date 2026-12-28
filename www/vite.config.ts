import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

import { inventory } from './vite.inventory.ts';

export default defineConfig(({ command, mode }) => {
  const development = command === 'serve' || mode === 'fixture';
  const site = mode === 'site';
  if (!development && !site && mode !== 'personal')
    throw new Error('Select a HerSpace build target.');
  return {
    envDir: false,
    define: { __HERSPACE_DEV__: String(development) },
    plugins: [
      react(),
      tailwindcss(),
      ...(development ? [] : [inventory(mode)]),
      development && {
        name: 'development-styles',
        transformIndexHtml: {
          order: 'pre' as const,
          handler: (html: string) =>
            html.replace(
              '</head>',
              '<link rel="stylesheet" href="/src/styles/development.css" /></head>',
            ),
        },
      },
      site && {
        name: 'site-entry',
        transformIndexHtml: {
          order: 'pre' as const,
          handler: (html: string) => html.replace('/src/main.tsx', '/src/site/main.tsx'),
        },
      },
    ],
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
    build: {
      outDir: development ? '../dist/development/www' : site ? '../dist/release/site' : 'dist',
      emptyOutDir: true,
      assetsDir: site ? 'site-assets' : 'assets',
      target: ['safari16', 'chrome111', 'firefox114'],
      ...(!development && !site
        ? {
            rolldownOptions: {
              input: { index: 'index.html', push: 'src/push-worker.js' },
              output: {
                entryFileNames: (entry: { name: string }) =>
                  entry.name === 'push' ? 'app/push.js' : 'assets/[name]-[hash].js',
              },
            },
          }
        : {}),
    },
  };
});
