import { spawnSync } from 'node:child_process';
// Run the browser and the service with the same restricted environment as local development.
if (process.argv[2] !== '--preview-child') {
  const names = ['PATH', 'HOME', 'LANG', 'TMPDIR'];
  const env = Object.fromEntries(
    names.filter((name) => process.env[name]).map((name) => [name, process.env[name]]),
  );
  const build = spawnSync('make', ['build-development'], { env, stdio: 'inherit' });
  if (build.status !== 0) process.exit(build.status ?? 1);
  const child = spawnSync(
    process.execPath,
    [process.argv[1], '--preview-child', ...process.argv.slice(2)],
    { stdio: 'inherit', env: { ...env, TZ: 'UTC' } },
  );
  if (child.error) throw child.error;
  process.exit(child.status ?? 1);
}

await import('./check-development.mjs');
