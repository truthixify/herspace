import '../src/demo/enable.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createLocalAccess } from '../src/access/service.ts';
import { captureLimitMs } from '../src/domain/audio-format.ts';

const command = promisify(execFile);
const target = 'xyz.herspace.app.development';

function journalRelay(port, { attempts, disconnect }) {
  return createServer((input, output) => {
    const { method, url: path, headers } = input;
    if (disconnect?.(method, path)) {
      output.destroy();
      return;
    }
    const forward = request({ host: '127.0.0.1', port, method, path, headers }, (response) => {
      response.on('error', () => output.destroy());
      if (
        attempts &&
        method === 'POST' &&
        path === '/api/logs' &&
        response.statusCode >= 200 &&
        response.statusCode < 300
      ) {
        response.resume();
        response.once('end', () => {
          attempts.add(headers['idempotency-key']);
          output.destroy();
        });
        return;
      }
      output.writeHead(response.statusCode, response.headers);
      response.pipe(output);
    });
    input.on('error', () => forward.destroy());
    output.on('close', () => forward.destroy());
    forward.on('error', () => output.destroy());
    input.pipe(forward);
  });
}

export async function androidJourney(t, { disconnect } = {}) {
  const { ANDROID_SERIAL: serial, ANDROID_TEST_AVD: expected } = process.env;
  assert.match(serial ?? '', /^emulator-\d+$/, 'Select a dedicated emulator.');
  assert.match(expected ?? '', /^[A-Za-z0-9_.-]+$/, 'Name the dedicated test AVD.');
  const run = async (args, duration = 0) =>
    (await command('adb', ['-s', serial, ...args], { timeout: 90000 + duration })).stdout.trim();
  const adb = (...args) => run(args);
  assert.equal(await adb('shell', 'getprop', 'ro.kernel.qemu'), '1');
  assert.equal((await adb('emu', 'avd', 'name')).split(/\r?\n/)[0], expected);
  const runner = target + '.test/androidx.test.runner.AndroidJUnitRunner';
  assert.ok(
    (await adb('shell', 'pm', 'list', 'instrumentation')).includes(
      runner + ' (target=' + target + ')',
    ),
  );
  assert.doesNotMatch(await adb('reverse', '--list'), /\btcp:8096\b/);
  const directory = mkdtempSync(join(tmpdir(), 'herspace-android-journey-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let receiver = 8096;
  if (disconnect) {
    const relay = journalRelay(receiver, { disconnect });
    relay.listen(0, '127.0.0.1');
    await once(relay, 'listening');
    receiver = relay.address().port;
    t.after(async () => {
      const stopped = once(relay, 'close');
      relay.close();
      relay.closeAllConnections();
      await stopped;
    });
  }
  async function testFile() {
    const copy = 'brief-' + randomUUID() + '.pdf';
    const path = '/sdcard/Download/' + copy;
    await adb('shell', 'test', '!', '-e', path);
    t.after(() => adb('shell', 'rm', '-f', path));
    return { copy, path };
  }
  async function exercise(
    method,
    {
      loseLogReplies = false,
      copy,
      fontCheck = false,
      appearanceCheck = false,
      peer,
      observe,
      speech,
      report,
    } = {},
  ) {
    if (copy) assert.match(copy, /^brief-[a-f0-9-]{36}\.pdf$/);
    if (report) assert.match(report, /^report-[a-f0-9]{10}\.pdf$/);
    if (speech) assert.match(speech, /^reply-[a-f0-9-]{36}\.mp3$/);
    const interrupted = new Set();
    const accepted = new Set();
    let relay;
    let connected = false;
    const app = createLocalAccess({ directory });
    app.server.on('request', (req, res) => {
      observe?.(req.method, req.url);
      if (req.method !== 'POST' || req.url !== '/api/logs') return;
      res.once('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300)
          accepted.add(req.headers['idempotency-key']);
      });
    });
    try {
      // Only a supervised second client needs to discover this server on the fixed port.
      const exclusive = !peer && !disconnect && !loseLogReplies;
      app.server.listen(loseLogReplies || exclusive ? 0 : 8096, '127.0.0.1');
      await once(app.server, 'listening');
      if (loseLogReplies) {
        relay = journalRelay(app.server.address().port, { attempts: interrupted });
        relay.listen(8096, '127.0.0.1');
        await once(relay, 'listening');
      }
      const port = exclusive ? app.server.address().port : receiver;
      await adb('reverse', '--no-rebind', 'tcp:8096', 'tcp:' + port);
      connected = true;
      const runAndroid = async () => {
        const result = await run(
          [
            'shell',
            'am',
            'instrument',
            '-w',
            '-e',
            'class',
            'xyz.herspace.app.' + method,
            ...(copy ? ['-e', 'copy', copy] : []),
            ...(report ? ['-e', 'report', report] : []),
            ...(speech ? ['-e', 'speech', speech] : []),
            ...(fontCheck ? ['-e', 'fontCheck', 'true'] : []),
            ...(appearanceCheck ? ['-e', 'appearanceCheck', 'true'] : []),
            runner,
          ],
          method === 'VoiceJourneyTest#recordForLimit' ? captureLimitMs : 0,
        );
        assert.ok(
          /^OK \(1 test\)$/m.test(result) && !result.includes('FAILURES!!!'),
          (result.match(/Unavailable: [^\r\n]*/)?.[0] ?? 'Android action failed during ' + method) +
            ' Accepted check-ins ' +
            accepted.size,
        );
      };
      const runs = await Promise.allSettled([runAndroid(), peer?.()]);
      for (const run of runs) if (run.status === 'rejected') throw run.reason;
    } finally {
      if (relay?.listening) {
        const stopped = once(relay, 'close');
        relay.close();
        relay.closeAllConnections();
        await stopped;
      }
      try {
        await adb('shell', 'am', 'force-stop', target);
      } finally {
        try {
          if (connected) await adb('reverse', '--remove', 'tcp:8096');
        } finally {
          await app.close();
        }
      }
    }
    if (loseLogReplies) {
      assert.equal(interrupted.size, 1);
      assert.ok([...interrupted][0]);
      assert.deepEqual(interrupted, accepted);
    }
    return accepted;
  }
  return { directory, exercise, adb, testFile };
}
