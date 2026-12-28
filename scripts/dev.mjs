import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const names = [
  'PATH',
  'HOME',
  'LANG',
  'TZ',
  'PORT',
  'HERSPACE_DB_PATH',
  'HERSPACE_DEMO_MODE',
  'HERSPACE_SURFACE',
  'HERSPACE_LOCAL_CAPACITY',
];
const env = Object.fromEntries(
  names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]),
);
const service = spawn(
  process.execPath,
  [resolve('node_modules/tsx/dist/cli.mjs'), 'watch', 'src/server/index.ts'],
  {
    env: { ...env, HERSPACE_CONNECTOR_MODE: 'preview', HERSPACE_BIND_HOST: '127.0.0.1' },
    stdio: 'inherit',
  },
);
const web = spawn(process.execPath, [resolve('www/node_modules/vite/bin/vite.js')], {
  cwd: resolve('www'),
  env,
  stdio: 'inherit',
});
const stop = () => {
  service.kill('SIGTERM');
  web.kill('SIGTERM');
};
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, stop);
for (const child of [service, web])
  child.once('exit', (code) => {
    if (code) process.exitCode = code;
    stop();
  });
