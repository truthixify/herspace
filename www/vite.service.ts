import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import { inventory } from './vite.inventory.ts';

const root = resolve(import.meta.dirname, '..');
export default defineConfig(({ mode }) => {
  if (mode !== 'dispatcher' && mode !== 'owner' && mode !== 'access' && mode !== 'provisioner')
    throw new Error('Choose a personal service build.');
  return {
    root,
    publicDir: false,
    envDir: false,
    define: { 'globalThis.__HERSPACE_DEV__': 'false', __HERSPACE_DEV__: 'false' },
    plugins: [inventory(mode)],
    build: {
      target: 'node24',
      ssr: resolve(
        root,
        mode === 'dispatcher'
          ? 'src/push/worker.ts'
          : mode === 'provisioner'
            ? 'src/provisioning/worker.ts'
            : mode === 'access'
              ? 'src/managed/server.ts'
              : 'src/personal/owner.ts',
      ),
      minify: false,
      outDir: resolve(root, 'dist/release', mode),
      emptyOutDir: true,
      rolldownOptions: { output: { entryFileNames: '[name].js' } },
    },
  };
});
