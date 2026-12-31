import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const paths = {
  dispatcher: 'dist/release/dispatcher',
  provisioner: 'dist/release/provisioner',
  access: 'dist/release/access',
  site: 'dist/release/site',
  owner: 'dist/release/owner',
  personal: 'www/dist',
};
const embedded = { ios: 'ios/App/App', android: 'android/app/src/main/assets' };
const inventory = 'dist/release/inventory';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const common =
  /\b(Amara|Nadia|Iris)\b|LocalEnvironments|createLocalAccess|ensureProfile|verifyFixture|sampleRecordPdf|access\/sample|identity\/preview|sample\/(?:start|action|reset|exit)|demo\/load-persona|X-HerSpace-Sample|PreviewBox|preview_mock|previewSilence|previewTranscript|simulated-removed|Simulate Check-In|Choose a test identity|Test microphone|sample voice|Explore a sample|127\.0\.0\.1:8096|__HERSPACE_DEV__|__HERSPACE_SITE__/i;
const privateOnly =
  /\b(Amara|Nadia|Iris|June)\b|fictional|simulated|sample transcript|silent preview|\.persona\b|\.sample-control|\.guided-response/i;
const devModules =
  /^src\/(demo\/|access\/(service|environments|sample)\.|server\/index\.|domain\/preview-audio\.)|\/(GuidedSample|Identity)\.tsx$|\/development\.css$/;

function list(dir, prefix = '') {
  return readdirSync(join(dir, prefix), { withFileTypes: true })
    .flatMap((item) => {
      assert.ok(!item.isSymbolicLink(), 'Unexpected link in a bundled asset');
      const name = prefix + item.name;
      if (item.isDirectory()) return list(dir, name + '/');
      assert.ok(item.isFile(), 'Expected a regular release file');
      return [name];
    })
    .sort();
}
function inspect(surface) {
  const native = Object.hasOwn(embedded, surface);
  const name = native ? 'personal' : surface;
  assert.ok(Object.hasOwn(paths, name), 'Unknown release target.');
  const root = paths[name];
  const manifest = json(join(inventory, name + '.json'));
  assert.equal(name, manifest.surface);
  const files = list(root);
  assert.deepEqual(
    manifest.chunks.map((chunk) => chunk.file).sort(),
    files.filter((x) => x.endsWith('.js')),
  );
  const modules = manifest.chunks.flatMap((chunk) => chunk.modules);
  assert.ok(modules.length, 'No modules in release graph.');
  for (const module of modules) {
    assert.doesNotMatch(module, devModules);
    if (name === 'site') assert.doesNotMatch(module, /\/(access|native|screens)\/|\/api\.ts$/);
    else assert.doesNotMatch(module, /\/site\//);
  }
  let source = '';
  const entries = [];
  for (const file of files) {
    assert.doesNotMatch(file, /\.map$|(^|\/)(?:fixtures?|mock|demo|\.env)(?:\.|\/|$)/i);
    const bytes = readFileSync(join(root, file));
    const hash = sha(bytes);
    const chunk = manifest.chunks.find((item) => item.file === file);
    if (chunk) assert.equal(hash, chunk.sha256, 'Content changed after compilation: ' + file);
    if (/\.(?:js|css|html|json|svg|webmanifest)$/.test(file)) {
      const code = bytes.toString();
      const found =
        code.match(common) ??
        (name === 'site'
          ? code.match(/\/api\/(?:session|state|events|identity)\b/)
          : code.match(privateOnly));
      if (found)
        throw new Error('Unexpected content in ' + surface + ' ' + file + ' (' + found[0] + ')');
      if (chunk) source += code + '\n';
    }
    entries.push({ file, bytes: bytes.length, sha256: hash });
  }
  if (native) {
    const directory = embedded[surface];
    const config = json(join(directory, 'capacitor.config.json'));
    assert.ok(
      config.appId === 'xyz.herspace.app' &&
        config.webDir === 'www/dist' &&
        !config.server?.url &&
        config.loggingBehavior === 'none',
      'Run make mobile-sync to bundle the personal client.',
    );
    const mobile = join(directory, 'public');
    const assets = list(mobile);
    assert.deepEqual(
      assets.filter((f) => f !== 'cordova_plugins.js' && f !== 'cordova.js'),
      files,
    );
    for (const record of entries)
      assert.equal(
        sha(readFileSync(join(mobile, record.file))),
        record.sha256,
        'Different embedded asset ' + record.file,
      );
    for (const shim of assets.filter((f) => f === 'cordova_plugins.js' || f === 'cordova.js'))
      assert.equal(readFileSync(join(mobile, shim)).length, 0, 'Unexpected Cordova code');
  }
  const direct = [...source.matchAll(/\b(?:GET|POST|PATCH|DELETE|PUT) \/api\/[\w/-]+/g)].map(
    (m) => m[0],
  );
  const patterns = [...source.matchAll(/\.match\(\/\^\\\/api\\\/(.+?)\$\/\)/g)].map(
    (m) => '/api/' + m[1].replaceAll('\\/', '/'),
  );
  const strings = [
    ...source.matchAll(
      /["'\x60]((?:\/api\/|(?:identity|session|devices|account|profile|history|reminders|companion|vault|relief|consents|inbox|pregnancies|operations|exports|removals|box|patterns|appointments|sprite)\/)[\w/-]*)/g,
    ),
  ].map((m) => m[1]);
  const routes = [...new Set([...direct, ...patterns, ...strings])].sort();
  if (name !== 'provisioner')
    assert.doesNotMatch(source, /SPRITES_(?:PROVISION|INVENTORY)_TOKEN|HERSPACE_IMAGE_AUTH/);
  else assert.ok(modules.includes('src/provisioning/fly.ts'));
  if (name !== 'dispatcher') {
    assert.doesNotMatch(source, /HERSPACE_(?:APNS_KEY_FILE|VAPID_KEY_FILE|FCM_ACCOUNT_FILE)/);
    assert.ok(!modules.includes('src/push/config.ts'));
  }
  if (name === 'dispatcher') {
    for (const module of ['apple', 'firebase', 'browser', 'worker', 'config'])
      assert.ok(modules.includes('src/push/' + module + '.ts'));
    assert.ok(!modules.includes('src/managed/server.ts'));
    assert.ok(!modules.includes('src/personal/owner.ts'));
  } else if (name === 'access') {
    for (const path of [
      'POST /api/identity/start',
      'GET /api/identity/callback',
      'POST /api/identity/complete',
      'POST /api/identity/cancel',
    ])
      assert.ok(routes.includes(path), path);
    assert.ok(modules.includes('src/managed/authkit.ts'));
    assert.ok(modules.includes('src/managed/routing.ts'));
    assert.ok(!modules.includes('src/personal/owner.ts'));
    assert.ok(!modules.includes('src/provisioning/fly.ts'));
  } else {
    assert.doesNotMatch(source, /WORKOS_API_KEY|HERSPACE_ACCESS_SECRET|@workos-inc\/node/);
  }
  if (name === 'owner') {
    assert.ok(modules.includes('src/personal/authority.ts'));
    assert.ok(!modules.includes('src/managed/sign.ts'));
    assert.doesNotMatch(source, /HERSPACE_(?:AUTHORITY|SCHEDULER)_PRIVATE_KEY|SPRITES_ROUTE_TOKEN/);
  }
  if (name === 'owner')
    for (const required of [
      'GET /api/state',
      'POST /api/logs',
      'POST /api/cron/tick',
      'GET /api/events',
    ])
      assert.ok(routes.includes(required), required);
  const hash = sha(JSON.stringify(entries));
  const result = { surface, sha256: hash, assets: entries, routeLiterals: routes };
  writeFileSync(join(inventory, surface + '-assets.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(
    'Checked ' +
      surface +
      ': ' +
      entries.length +
      ' files, ' +
      modules.length +
      ' source modules, ' +
      routes.length +
      ' route references. SHA-256 ' +
      hash,
  );
}
for (const surface of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(paths))
  inspect(surface);
