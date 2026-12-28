import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';

export async function backgroundBrowser(args = []) {
  const profile = mkdtempSync(join(tmpdir(), 'herspace-browser-'));
  const proc = spawn(
    process.env.CHROME_BIN ??
      (process.platform === 'darwin'
        ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
        : 'google-chrome'),
    [
      '--user-data-dir=' + profile,
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-sync',
      '--no-proxy-server',
      '--remote-debugging-pipe',
      ...args,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const pending = new Map();
  const closed = () => {
    for (const p of pending.values()) p.reject(new Error('Chrome closed before the check.'));
    pending.clear();
  };
  proc.once('error', closed);
  proc.once('exit', closed);
  let seq = 0,
    tail = '';
  proc.stdio[4].setEncoding('utf8');
  proc.stdio[4].on('data', (chunk) => {
    const parts = (tail + chunk).split('\0');
    tail = parts.pop();
    for (const part of parts) {
      const event = JSON.parse(part);
      if (!pending.has(event.id)) continue;
      const { resolve, reject } = pending.get(event.id);
      pending.delete(event.id);
      if (event.error) reject(new Error(event.error.message));
      else resolve(event.result);
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      if (proc.exitCode !== null || proc.signalCode) {
        reject(new Error('Browser is closed.'));
        return;
      }
      const id = ++seq;
      pending.set(id, { resolve, reject });
      proc.stdio[3].write(JSON.stringify({ id, sessionId, method, params }) + '\0');
    });
  const close = async () => {
    if (proc.exitCode === null) {
      const done = once(proc, 'exit');
      proc.kill('SIGTERM');
      await done;
    }
    rmSync(profile, { recursive: true, force: true });
  };
  return { send, close };
}
