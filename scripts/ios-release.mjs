import { X509Certificate } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  appId,
  bundle,
  walk,
  candidates,
  command,
  describe,
  digest,
  requireCheck,
  requireCleanRelease,
  run,
  saveJson,
  secret,
  source,
} from './mobile-release.mjs';

const profileId = /^[A-F0-9]{8}(-[A-F0-9]{4}){3}-[A-F0-9]{12}$/i;
const teamId = /^[A-Z0-9]{10}$/;

function extract(input, key, format = 'raw') {
  return command('plutil', ['-extract', key, format, '-o', '-', '-'], { input }).toString().trim();
}

function plistObject(input) {
  return JSON.parse(command('plutil', ['-convert', 'json', '-o', '-', '-'], { input }));
}

export function validateDistribution({ team, uuid, expires, entitlements, restricted }) {
  requireCheck(
    teamId.test(team) && profileId.test(uuid),
    'Check the distribution team and installed profile UUID.',
  );
  requireCheck(Date.parse(expires) > Date.now(), 'The App Store profile must be current.');
  requireCheck(
    !restricted &&
      entitlements['application-identifier'] === team + '.' + appId &&
      entitlements['get-task-allow'] === false &&
      entitlements['aps-environment'] === 'production' &&
      entitlements['beta-reports-active'] === true,
    'Use an App Store Connect profile for xyz.herspace.app with TestFlight enabled and debugging off.',
  );
}

function profile(file) {
  const data = command('security', ['cms', '-D', '-i', file]);
  const xml = command('plutil', ['-convert', 'xml1', '-o', '-', '-'], { input: data }).toString();
  const details = {
    uuid: extract(data, 'UUID'),
    team: extract(data, 'TeamIdentifier.0'),
    expires: extract(data, 'ExpirationDate'),
    entitlements: plistObject(extract(data, 'Entitlements', 'xml1')),
    restricted: /<key>(ProvisionedDevices|ProvisionsAllDevices)<\/key>/.test(xml),
  };
  validateDistribution(details);
  const certificate = Buffer.from(extract(data, 'DeveloperCertificates.0'), 'base64');
  const signer = new X509Certificate(certificate);
  requireCheck(
    /(^|\n)CN=Apple Distribution: /.test(signer.subject) &&
      Date.parse(signer.validFrom) <= Date.now() &&
      Date.parse(signer.validTo) > Date.now(),
    'The profile needs a current Apple Distribution certificate.',
  );
  return { uuid: details.uuid, team: details.team, signerSha256: digest(certificate) };
}

function signing() {
  requireCheck(
    process.platform === 'darwin',
    'A signed IPA needs macOS, Xcode 27+, an Apple Distribution identity and an installed App Store profile.',
  );
  const version = command('xcodebuild', ['-version'])
    .toString()
    .match(/^Xcode (\d+)/)?.[1];
  const installed = command('security', ['find-identity', '-v', '-p', 'codesigning']).toString();
  const missing = [];
  if (!(Number(version) >= 27)) missing.push('Xcode 27 or later');
  if (!installed.includes('"Apple Distribution: '))
    missing.push('an Apple Distribution identity with its private key');
  if (!process.env.HERSPACE_IOS_PROFILE)
    missing.push('HERSPACE_IOS_PROFILE pointing to the installed App Store profile');
  requireCheck(
    missing.length === 0,
    'Device archive requires ' + missing.join(', ') + '. No IPA exported.',
  );
  return profile(secret('HERSPACE_IOS_PROFILE'));
}

export function exportOptions({ team, uuid }) {
  requireCheck(teamId.test(team) && profileId.test(uuid), 'Invalid profile for export.');
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>teamID</key><string>${team}</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>Apple Distribution</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>provisioningProfiles</key><dict><key>${appId}</key><string>${uuid}</string></dict>
</dict></plist>
`;
}

export function checkApplicationContents(app) {
  const files = readdirSync(app, { recursive: true });
  requireCheck(
    !files.some((name) =>
      /(?:^|\/)(?:[^/]+\.xctest(?:plan)?|XCTest(?:Core|Support)?\.framework|XCTAutomationSupport\.framework)(?:\/|$)/i.test(
        name,
      ),
    ),
    'This app contains test code. Rebuild into a separate IOS_DERIVED_DATA directory before installation.',
  );
}

export function signedEntitlements(app) {
  const raw = command('codesign', ['--display', '--entitlements', '-', '--xml', app]);
  return plistObject(raw);
}

export function validateSignInReturn(device, grants, hasSession, restricted = false) {
  requireCheck(
    hasSession === restricted,
    restricted
      ? 'The restricted Apple sign-in session is missing from this build.'
      : 'The restricted sign-in build cannot be distributed. Rebuild with verified app links.',
  );
  if (!device.origin && !device.linkOrigin && !restricted) return;
  requireCheck(
    device.origin && device.linkOrigin && device.origin !== device.linkOrigin,
    'Configure the access service and a distinct sign-in return domain.',
  );
  if (restricted) {
    requireCheck(grants['get-task-allow'] === true, 'Restricted sign-in requires local signing.');
    return;
  }
  const host = new URL(device.linkOrigin).host;
  const domains = grants['com.apple.developer.associated-domains'];
  requireCheck(
    Array.isArray(domains) &&
      domains.includes('applinks:' + host) &&
      domains.includes('webcredentials:' + host),
    'The iOS app is missing its verified return domain.',
  );
}

function inspectApp(app, restricted = false) {
  checkApplicationContents(app);
  const info = readFileSync(join(app, 'Info.plist'));
  const platform = extract(info, 'DTPlatformName');
  if (platform === 'iphonesimulator' && !restricted) return;
  requireCheck(
    platform === 'iphoneos' && extract(info, 'CFBundleIdentifier') === appId,
    'Expected the personal iOS device build.',
  );
  command('codesign', ['--verify', '--strict', '--deep', app]);
  const grants = signedEntitlements(app);
  const device = JSON.parse(readFileSync(join(app, 'capacitor.config.json'), 'utf8')).plugins
    .HerSpaceDevice;
  const executable = readFileSync(join(app, extract(info, 'CFBundleExecutable')));
  validateSignInReturn(device, grants, executable.includes('xyz.herspace.app.auth'), restricted);
  return { info, grants };
}

export function verifyIOSApp(app, release, signer, scratch) {
  const inspected = inspectApp(app);
  requireCheck(inspected, 'Expected a signed iOS device build.');
  const { info, grants } = inspected;
  requireCheck(
    extract(info, 'CFBundleDisplayName') === 'HerSpace' &&
      extract(info, 'CFBundleURLTypes.0.CFBundleURLSchemes.0') === 'herspace' &&
      extract(info, 'UIDeviceFamily.0') === '1' &&
      extract(info, 'UIDeviceFamily.1') === '2' &&
      extract(info, 'CFBundleVersion') === String(release.build) &&
      extract(info, 'CFBundleShortVersionString') === release.version,
    'Expected a matching iOS device build.',
  );
  const embedded = profile(join(app, 'embedded.mobileprovision'));
  requireCheck(
    embedded.uuid === signer.uuid &&
      embedded.team === signer.team &&
      embedded.signerSha256 === signer.signerSha256,
    'The embedded distribution profile changed.',
  );
  const prefix = join(scratch, 'cert');
  command('codesign', ['--display', '--extract-certificates=' + prefix, app]);
  requireCheck(
    digest(readFileSync(prefix + '0')) === signer.signerSha256,
    'The iOS app signer differs from the profile.',
  );
  requireCheck(
    grants['application-identifier'] === signer.team + '.' + appId &&
      grants['com.apple.developer.team-identifier'] === signer.team &&
      grants['get-task-allow'] === false &&
      grants['aps-environment'] === 'production' &&
      grants['beta-reports-active'] === true,
    'The iOS signed entitlements do not match the intended TestFlight channel.',
  );
  return bundle(
    (name) => readFileSync(join(app, name)),
    walk(join(app, 'public')).map((name) => 'public/' + name),
  );
}

export function verifyIOS(ipa, release, signer = signing()) {
  const scratch = mkdtempSync(join(tmpdir(), 'herspace-ipa-'));
  try {
    command('ditto', ['-x', '-k', ipa, scratch]);
    const payload = join(scratch, 'Payload');
    const names = readdirSync(payload).filter((name) => name.endsWith('.app'));
    requireCheck(names.length === 1, 'Expected a single iOS application.');
    const bundleSha256 = verifyIOSApp(join(payload, names[0]), release, signer, scratch);
    return {
      ios: {
        ...describe(ipa),
        team: signer.team,
        signerSha256: signer.signerSha256,
        signatureVerified: true,
      },
      bundleSha256,
    };
  } finally {
    rmSync(scratch, { force: true, recursive: true });
  }
}

function buildIOS() {
  const release = source(),
    signer = signing();
  requireCleanRelease();
  mkdirSync(candidates, { recursive: true, mode: 0o700 });
  const output = mkdtempSync(join(candidates, 'ios-'));
  const archive = join(output, 'HerSpace.xcarchive');
  const options = join(output, 'ExportOptions.plist'),
    exported = join(output, 'export');
  writeFileSync(options, exportOptions(signer), { mode: 0o600 });
  command('plutil', ['-lint', options]);
  command('xcodebuild', [
    '-quiet',
    '-project',
    'ios/App/App.xcodeproj',
    '-scheme',
    'App',
    '-configuration',
    'Release',
    '-sdk',
    'iphoneos',
    '-destination',
    'generic/platform=iOS',
    '-archivePath',
    archive,
    '-derivedDataPath',
    join(output, 'DerivedData'),
    'CODE_SIGN_STYLE=Manual',
    'DEVELOPMENT_TEAM=' + signer.team,
    'CODE_SIGN_IDENTITY=Apple Distribution',
    'PROVISIONING_PROFILE_SPECIFIER=' + signer.uuid,
    'archive',
  ]);
  const archiveBundle = verifyIOSApp(
    join(archive, 'Products/Applications/App.app'),
    release,
    signer,
    output,
  );
  command('xcodebuild', [
    '-quiet',
    '-exportArchive',
    '-archivePath',
    archive,
    '-exportOptionsPlist',
    options,
    '-exportPath',
    exported,
  ]);
  const files = readdirSync(exported).filter((name) => name.endsWith('.ipa'));
  requireCheck(files.length === 1, 'Expected a single exported device IPA.');
  const ipa = join(output, 'herspace.ipa');
  renameSync(join(exported, files[0]), ipa);
  const verified = verifyIOS(ipa, release, signer);
  requireCheck(
    archiveBundle === verified.bundleSha256,
    'The signed IPA differs from the archived companion.',
  );
  requireCleanRelease();
  const ticket = join(output, 'ios.json');
  saveJson(ticket, { ...release, ...verified, directory: basename(output) });
  renameSync(ticket, join(candidates, 'ios.json'));
  console.log('Verified device archive ' + archive);
  console.log(ipa + ' · ' + verified.ios.bytes + ' bytes · SHA-256 ' + verified.ios.sha256);
}
if (import.meta.main) {
  const [mode, app] = process.argv.slice(2);
  await run(() => {
    if (!mode) return buildIOS();
    requireCheck(['--check-app', '--check-restricted-app'].includes(mode), 'Unknown iOS check.');
    inspectApp(app, mode === '--check-restricted-app');
  });
}
