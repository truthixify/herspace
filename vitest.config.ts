import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: { __HERSPACE_DEV__: 'true' },
  test: {
    setupFiles: ['./src/demo/enable.ts'],
    include: ['test/**/*.test.ts'],
    environment: 'node',
    restoreMocks: true,
  },
});
