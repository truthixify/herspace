import { defineConfig } from 'vite';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OpeningStatus } from './src/components/OpeningStatus.tsx';
import { Mark } from './src/components/Botanical.tsx';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

import { inventory } from './vite.inventory.ts';
import { urgentHelp } from '../src/domain/safety-rules.ts';

const paragraph = (text: string) =>
  '<p>' + text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</p>';

const opening = `<main class="access-wrap launch">
  <div class="access-frame">
    <header class="app-head">
      <h1 class="wordmark">${renderToStaticMarkup(createElement(Mark))}HerSpace</h1>
    </header>
    <div class="access-content">
      ${renderToStaticMarkup(createElement(OpeningStatus))}
      <div class="form-stack">
        <a class="secondary" href="/app">Try again</a>
        ${paragraph(urgentHelp)}
      </div>
    </div>
  </div>
</main>`;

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
      !development &&
        !site && {
          name: 'bundled-opening',
          transformIndexHtml: {
            order: 'pre' as const,
            handler: (html: string) =>
              html.replace('<div id="root"></div>', () => `<div id="root">${opening}</div>`),
          },
        },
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
