import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkApplicationContents } from './ios-release.mjs';
import {
  appId,
  bundle,
  command,
  digest,
  rehearsal,
  requireCheck,
  run,
  walk,
} from './mobile-release.mjs';

export function closedSimulator(info, config) {
  const device = config.plugins?.HerSpaceDevice;
  requireCheck(
    info.DTPlatformName === 'iphonesimulator' &&
      info.CFBundleIdentifier === appId &&
      config.appId === appId &&
      !config.server?.url &&
      device?.origin === '' &&
      device.linkOrigin === '' &&
      device.approved === '',
    'Use an unconfigured HerSpace simulator copy. Leave connected apps on a separate simulator.',
  );
}

function inspect(app) {
  requireCheck(
    existsSync(join(app, 'Info.plist')),
    'The registered simulator app is missing. Check its installation before running launch tests.',
  );
  const plist = command('plutil', ['-convert', 'json', '-o', '-', join(app, 'Info.plist')]);
  closedSimulator(JSON.parse(plist), JSON.parse(readFileSync(join(app, 'capacitor.config.json'))));
  command('codesign', ['--verify', '--deep', '--strict', app]);
}

export function fingerprint(app) {
  checkApplicationContents(app);
  return fileDigest(app);
}

function fileDigest(app) {
  const names = walk(app).sort();
  return digest(
    JSON.stringify(names.map((entry) => [entry, digest(readFileSync(join(app, entry)))])),
  );
}

function verify() {
  const [mode, app] = process.argv.slice(2);
  const id = process.env.IOS_SIMULATOR_ID ?? '';
  requireCheck(
    rehearsal &&
      app &&
      ['install', 'verify'].includes(mode) &&
      /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id),
    'Select an unconfigured app and a dedicated test simulator for the launch check.',
  );
  inspect(app);
  const expected = fingerprint(app);
  const web = bundle((file) => readFileSync(join(app, file)), walk(app));
  const sim = (operation, ...args) => command('xcrun', ['simctl', operation, id, ...args]);
  const installed = () => sim('get_app_container', appId, 'app').toString().trim();
  if (mode === 'install') {
    sim('bootstatus', '-b');
    const apps = JSON.parse(
      command('plutil', ['-convert', 'json', '-o', '-', '-'], {
        input: sim('listapps'),
      }),
    );
    const prior = Object.hasOwn(apps, appId) ? installed() : null;
    if (prior) inspect(prior);
    if (!prior || fileDigest(prior) !== expected) sim('install', app);
  }
  const current = installed();
  inspect(current);
  requireCheck(
    fingerprint(current) === expected,
    'The simulator is running a different build. Discard these launch measurements.',
  );
  console.log('Verified installed simulator app', expected, 'embedded companion', web);
}

if (import.meta.main) await run(verify);
