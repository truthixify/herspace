import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const command = (tool, args, options = {}) =>
  execFileSync(tool, args, { encoding: 'utf8', ...options }).trim();
const simctl = (...args) => command('xcrun', ['simctl', ...args]);

export function temporaryAppleInstall(t) {
  assert.equal(process.env.HERSPACE_LOCAL_REHEARSAL, '1');
  const model = process.env.IOS_SIMULATOR_ID;
  assert.match(model ?? '', /^[A-F0-9-]{36}$/i);
  const devices = () => JSON.parse(simctl('list', 'devices', 'available', '--json')).devices;
  const [runtime, list] =
    Object.entries(devices()).find(([, rows]) => rows.some((device) => device.udid === model)) ??
    [];
  assert.match(runtime ?? '', /^com\.apple\.CoreSimulator\.SimRuntime\.iOS-/);
  const { deviceTypeIdentifier } = list.find((device) => device.udid === model);
  assert.match(deviceTypeIdentifier, /^com\.apple\.CoreSimulator\.SimDeviceType\.i(Pad|Phone)-/);
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'hs-apple-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const name = 'HerSpace isolated ' + randomUUID();
  const id = simctl('create', name, deviceTypeIdentifier, runtime);
  assert.match(id, /^[A-F0-9-]{36}$/i);
  assert.notEqual(model, id);
  const identify = () => {
    const device = devices()[runtime].find((row) => row.udid === id);
    assert.equal(device?.name, name);
    return device;
  };
  t.after(() => {
    if (identify().state !== 'Shutdown') simctl('shutdown', id);
    simctl('delete', id);
  });
  t.diagnostic('Temporary simulator ' + deviceTypeIdentifier + ' on ' + runtime);
  const run = (tool, args) => command(tool, args, { cwd: dir });
  function build() {
    for (const item of [
      'package.json',
      'capacitor.config.ts',
      'scripts/inspect-release.mjs',
      'scripts/link-entitlements.mjs',
      'dist/release/inventory/personal.json',
      'www/dist',
      'ios/App',
      // Capacitor rewrites plug-in manifests during sync. Use independent copies.
      'node_modules/@capacitor',
      'node_modules/typescript',
    ])
      cpSync(item, join(dir, item), {
        recursive: true,
        verbatimSymlinks: true,
        filter: (path) =>
          !/(?:\/xcuserdata|\/\.swiftpm|\/App\/public|\/capacitor\.config\.json|\/android\/build)(?:\/|$)/.test(
            path,
          ),
      });
    execFileSync(resolve('node_modules/.bin/cap'), ['sync', 'ios'], {
      cwd: dir,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: {
        ...process.env,
        HERSPACE_DEVELOPMENT_SYNC: '',
        HERSPACE_MOBILE_ENDPOINTS: '',
        HERSPACE_MOBILE_ORIGIN: 'https://access.localhost',
        HERSPACE_LINK_ORIGIN: 'https://return.localhost',
      },
    });
    run(process.execPath, ['scripts/link-entitlements.mjs']);
    t.diagnostic(run(process.execPath, ['scripts/inspect-release.mjs', 'ios']));
  }
  const apple = [
    '-project',
    'ios/App/App.xcodeproj',
    '-scheme',
    'App',
    '-configuration',
    'Release',
    '-sdk',
    'iphonesimulator',
    '-destination',
    'id=' + id,
    '-derivedDataPath',
    join(dir, 'Build'),
    'CODE_SIGN_IDENTITY=-',
    'ONLY_ACTIVE_ARCH=YES',
    'NODE_BINARY=' + process.execPath,
    '-parallel-testing-enabled',
    'NO',
    'OTHER_SWIFT_FLAGS=$(inherited) -D HERSPACE_RESTRICTED_AUTH -D HERSPACE_LOOPBACK_CHECK',
  ];
  async function xcode(action, method = '') {
    const reports = mkdtempSync(join(realpathSync(tmpdir()), 'hs-apple-results-'));
    const result = join(reports, 'Apple.xcresult');
    const selection = '-only-testing:HerSpaceUITests/LocalAccountTests' + method;
    const proc = spawn('xcodebuild', [...apple, selection, '-resultBundlePath', result, action], {
      cwd: dir,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    const [status] = await once(proc, 'exit');
    if (method === '/testOptionalSetupAndConversation' && process.env.HERSPACE_IOS_SETUP_EVIDENCE)
      command('xcrun', [
        'xcresulttool',
        'export',
        'attachments',
        '--path',
        result,
        '--output-path',
        process.env.HERSPACE_IOS_SETUP_EVIDENCE,
      ]);
    if (status === 0) rmSync(reports, { recursive: true, force: true });
    else t.diagnostic('Isolated Apple failure results ' + result);
    assert.equal(status, 0, action + ' failed on the isolated simulator');
  }
  async function prepare() {
    build();
    await xcode('build-for-testing');
    const app = join(dir, 'Build/Build/Products/Release-iphonesimulator/App.app');
    const config = JSON.parse(readFileSync(join(app, 'capacitor.config.json'), 'utf8'));
    assert.equal(config.appId, 'xyz.herspace.app');
    assert.deepEqual(config.plugins.HerSpaceDevice, {
      origin: 'https://access.localhost',
      linkOrigin: 'https://return.localhost',
      approved: '',
    });
    run('diff', [
      '-rq',
      '-x',
      'cordova.js',
      '-x',
      'cordova_plugins.js',
      'www/dist',
      join(app, 'public'),
    ]);
    identify();
    simctl('bootstatus', id, '-b');
    run('openssl', [
      'req',
      '-quiet',
      '-x509',
      '-nodes',
      '-newkey',
      'rsa:2048',
      '-days',
      '1',
      '-subj',
      '/CN=access.localhost',
      '-addext',
      'subjectAltName=DNS:access.localhost',
      '-addext',
      'basicConstraints=critical,CA:FALSE',
      '-addext',
      'extendedKeyUsage=serverAuth',
      '-keyout',
      'key.pem',
      '-out',
      'server.crt',
    ]);
    simctl('keychain', id, 'add-root-cert', join(dir, 'server.crt'));
    return { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(join(dir, 'server.crt')) };
  }
  return {
    prepare,
    choices: () => xcode('test-without-building', '/testOptionalSetupAndConversation'),
    offline: () => xcode('test-without-building', '/testRetryWithoutAccessService'),
    exercise: () => xcode('test-without-building', '/testAccountReturnAndSavedCheckIn'),
    choose: () => xcode('test-without-building', '/testSelectFolderAndCancelDelivery'),
    approve: () => xcode('test-without-building', '/testConfirmDeliveryAndVerifyCopies'),
  };
}
