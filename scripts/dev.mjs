import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const names = ['PATH', 'HOME', 'LANG', 'TZ', 'PORT', 'HERSPACE_DB_PATH', 'HERSPACE_DEMO_MODE'];
const env = Object.fromEntries(
  names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]),
);
const server = spawn(
  process.execPath,
  [resolve('node_modules/tsx/dist/cli.mjs'), 'watch', 'src/server/index.ts'],
  {
    env: { ...env, HERSPACE_CONNECTOR_MODE: 'preview' },
    stdio: 'inherit',
  },
);
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.kill(signal));
server.once('exit', (code) => {
  process.exitCode = code ?? 0;
});
