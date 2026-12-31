import { join } from 'node:path';
import {
  appId,
  bundle,
  command,
  installedAndroid,
  rehearsal,
  requireCheck,
  run,
} from './mobile-release.mjs';

function measure() {
  const { ANDROID_SERIAL: serial, ANDROID_HOME: sdk = process.env.ANDROID_SDK_ROOT } = process.env;
  const apk = process.argv[2];
  requireCheck(
    rehearsal && apk && sdk && /^emulator-\d+$/.test(serial),
    'Select a dedicated rehearsal emulator and its closed APK.',
  );
  const read = (name) => command('unzip', ['-p', apk, 'assets/' + name]);
  const names = command('unzip', ['-Z1', apk])
    .toString()
    .split(/\r?\n/)
    .filter((name) => name.startsWith('assets/'))
    .map((name) => name.slice(7));
  const revision = bundle(read, names);
  const device = JSON.parse(read('capacitor.config.json')).plugins.HerSpaceDevice;
  requireCheck(
    device.origin === '' && device.linkOrigin === '' && device.approved === '',
    'Use a rehearsal copy with no service or return origin.',
  );
  const adb = (...args) =>
    command(join(sdk, 'platform-tools', 'adb'), ['-s', serial, ...args], { timeout: 30000 })
      .toString()
      .trim();
  const emulator = () =>
    requireCheck(
      adb('shell', 'getprop', 'ro.boot.qemu') === '1',
      'This run is restricted to an emulator.',
    );
  emulator();
  installedAndroid(apk);
  const samples = [];
  const firstFrames = [];
  let interrupted = false;
  for (let trial = 1; trial <= 20; trial++) {
    emulator();
    adb('shell', 'am', 'force-stop', appId);
    let output;
    try {
      output = adb(
        'shell',
        'am',
        'instrument',
        '-w',
        '-r',
        '-e',
        'class',
        appId + '.BundledStartupTest#measuresEntryAndOpensSignInDetails',
        '-e',
        'closedRelease',
        'true',
        appId + '.debug.test/androidx.test.runner.AndroidJUnitRunner',
      );
    } catch {
      interrupted = true;
      samples.push(null);
      firstFrames.push(null);
      console.error('Instrumentation interrupted during trial', trial);
      break;
    }
    const frame = output.match(/^INSTRUMENTATION_STATUS: stream=HerSpace first frame ms=(\d+)$/m);
    firstFrames.push(frame ? Number(frame[1]) : null);
    const time = output.match(
      /^INSTRUMENTATION_STATUS: stream=HerSpace launch to accessible entry ms=(\d+) cold=true$/m,
    );
    const ok = time && /^OK \(1 test\)$/m.test(output) && !output.includes('FAILURES!!!');
    samples.push(ok ? Number(time[1]) : null);
    console.log(
      'Trial',
      trial,
      ok ? time[1] + ' ms' : 'failed',
      'first frame ms',
      firstFrames.at(-1),
    );
  }
  const failures = samples.filter((x) => x === null).length;
  const overBudget = samples.filter((x) => x !== null && x > 2000).length;
  const p95 = !failures && samples.length === 20 ? [...samples].sort((a, b) => a - b)[18] : null;
  console.log(
    JSON.stringify({
      revision,
      trials: samples.length,
      samples,
      firstFrames,
      failures,
      interrupted,
      overBudget,
      p95,
    }),
  );
  requireCheck(
    !interrupted && !failures && samples.length === 20 && p95 !== null && p95 <= 2000,
    'Cold launch or sign-in details missed the entry target.',
  );
}

await run(measure);
