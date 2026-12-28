import { createHash, X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const env = process.env;
export const root = fileURLToPath(new URL('../', import.meta.url));
export const rehearsal = env.HERSPACE_LOCAL_REHEARSAL === '1';
export const artifacts = join(root, 'artifacts', rehearsal ? 'rehearsal' : '');
export const candidates = join(artifacts, 'candidates');
export const appId = 'xyz.herspace.app';
const android = join(root, 'android/app/build/outputs');
const sdk = env.ANDROID_HOME ?? env.ANDROID_SDK_ROOT ?? '';
const tools = join(sdk, 'build-tools', '37.0.0');

export function requireCheck(value, message) {
  if (!value) throw new Error(message);
}
export function command(tool, args, options = {}) {
  try {
    return execFileSync(tool, args, {
      cwd: root,
      stdio: 'pipe',
      maxBuffer: 32 * 1024 * 1024,
      ...options,
    });
  } catch (error) {
    throw new Error(
      basename(tool) +
        ' failed (' +
        (error.status ?? error.code) +
        '). Check the installed toolchain and signing inputs.',
    );
  }
}
export const digest = (data) => createHash('sha256').update(data).digest('hex');
export const describe = (file) => {
  const data = readFileSync(file);
  return { bytes: data.length, sha256: digest(data) };
};
export const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
export function saveJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
}
export function requireCleanRelease() {
  if (!rehearsal)
    requireCheck(
      !command('git', [
        'status',
        '--porcelain',
        '--untracked-files=normal',
        '--',
        'src',
        'www',
        'ios',
        'android',
        'capacitor.config.ts',
        'scripts',
        'package.json',
        'package-lock.json',
        'Makefile',
      ]).length,
      'Commit the release inputs before signing. For an isolated install test set HERSPACE_LOCAL_REHEARSAL=1.',
    );
}
export function source() {
  const version = json(join(root, 'package.json')).version;
  const gradle = readFileSync(join(root, 'android/app/build.gradle'), 'utf8');
  const xcode = readFileSync(join(root, 'ios/App/App.xcodeproj/project.pbxproj'), 'utf8');
  const build = Number(gradle.match(/versionCode (\d+)/)?.[1]);
  requireCheck(
    /^[0-9]+\.[0-9]+\.[0-9]+$/.test(version) &&
      build > 0 &&
      gradle.includes('versionName "' + version + '"') &&
      gradle.includes('applicationId "' + appId + '"') &&
      ['CURRENT_PROJECT_VERSION = ' + build + ';', 'MARKETING_VERSION = ' + version + ';'].every(
        (field) => xcode.split(field).length === 3,
      ) &&
      xcode.split('PRODUCT_BUNDLE_IDENTIFIER = ' + appId + ';').length === 2 &&
      xcode.includes('PRODUCT_BUNDLE_IDENTIFIER = ' + appId + '.development;'),
    'Align the Android and iOS build numbers, app ID and package version.',
  );
  const revision = command('git', ['rev-parse', 'HEAD']).toString().trim();
  requireCheck(/^[a-f0-9]{40}$/.test(revision), 'A source revision is required.');
  return { appId, version, build, revision };
}
const walk = (dir, part = '') =>
  readdirSync(join(dir, part), { withFileTypes: true }).flatMap((entry) => {
    const name = join(part, entry.name);
    requireCheck(!entry.isSymbolicLink(), 'App assets must be regular files.');
    return entry.isDirectory() ? walk(dir, name) : [name];
  });
export function bundle(read) {
  const dist = join(root, 'www/dist');
  const hash = createHash('sha256');
  for (const name of walk(dist).sort()) {
    const bytes = read('public/' + name);
    requireCheck(
      bytes.equals(readFileSync(join(dist, name))),
      'Bundled web content changed. Run make mobile-sync and rebuild.',
    );
    hash.update(name + '\0' + digest(bytes) + '\n');
  }
  const config = JSON.parse(read('capacitor.config.json'));
  requireCheck(
    config.appId === appId &&
      config.webDir === 'www/dist' &&
      !config.server?.url &&
      config.loggingBehavior === 'none',
    'Unexpected native configuration.',
  );
  delete config.packageClassList;
  const expected = json(join(root, 'android/app/src/main/assets/capacitor.config.json'));
  const ios = json(join(root, 'ios/App/App/capacitor.config.json'));
  delete ios.packageClassList;
  for (const other of [expected, ios])
    requireCheck(
      JSON.stringify(config) === JSON.stringify(other),
      'Native service configuration differs. Sync both platforms.',
    );
  return hash.update(JSON.stringify(config)).digest('hex');
}
export function secret(name, alternate) {
  const file = env[name] ?? alternate;
  requireCheck(file, 'Set ' + name + ' to a private file outside this checkout.');
  requireCheck(existsSync(file), 'Missing ' + name + ' file.');
  const path = realpathSync(file);
  const info = statSync(path);
  requireCheck(
    !path.startsWith(root) &&
      info.isFile() &&
      (info.mode & 0o077) === 0 &&
      (process.getuid === undefined || info.uid === process.getuid()),
    name + ' must be an owner-only file outside this checkout.',
  );
  return path;
}
function signing() {
  const store = secret('HERSPACE_ANDROID_KEYSTORE');
  const alias = env.HERSPACE_ANDROID_ALIAS;
  const pass = secret('HERSPACE_ANDROID_STORE_PASSWORD_FILE');
  const key = secret('HERSPACE_ANDROID_KEY_PASSWORD_FILE', pass);
  requireCheck(
    alias && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(alias),
    'Set HERSPACE_ANDROID_ALIAS to the release alias.',
  );
  const certificate = command('keytool', [
    '-exportcert',
    '-alias',
    alias,
    '-keystore',
    store,
    '-storepass:file',
    pass,
  ]);
  verifyCertificate(certificate);
  return { store, alias, pass, key };
}
function verifyCertificate(certificate) {
  const cert = new X509Certificate(certificate);
  requireCheck(
    !cert.subject.includes('CN=Android Debug'),
    'The debug signer cannot sign a release.',
  );
  requireCheck(
    Date.parse(cert.validFrom) <= Date.now() && Date.parse(cert.validTo) > Date.now(),
    'The Android signing certificate is outside its validity period.',
  );
  requireCheck(
    rehearsal || !cert.subject.includes('HerSpace Local Install Test'),
    'This rehearsal signer is restricted to local tests.',
  );
  checkPin(digest(cert.raw));
}
function checkPin(signer) {
  requireCheck(
    /^[a-f0-9]{64}$/.test(signer) &&
      signer === env.HERSPACE_ANDROID_SIGNER_SHA256?.replaceAll(':', '').toLowerCase(),
    'Set HERSPACE_ANDROID_SIGNER_SHA256 to the trusted certificate fingerprint. Do not rotate it during an upgrade.',
  );
}
export function verifyAndroid(apk, aab, release) {
  const signed = command(join(tools, 'apksigner'), [
    'verify',
    '--verbose',
    '--print-certs',
    apk,
  ]).toString();
  requireCheck(
    /Verified using v[23] scheme .*: true/.test(signed) && /^Number of signers: 1$/m.test(signed),
    'One supported release signer is required.',
  );
  const pins = [
    ...signed.matchAll(
      /^(?:Signer #1|V[23](?:\.\d+)? Signer:) certificate SHA-256 digest: ([\da-f]{64})$/gm,
    ),
  ].map((match) => match[1]);
  requireCheck(
    new Set(pins).size === 1,
    'Expected one signer fingerprint across signature schemes.',
  );
  const signerSha256 = pins[0];
  checkPin(signerSha256);
  command(join(tools, 'zipalign'), ['-c', '-P', '16', '4', apk]);
  const badging = command(join(tools, 'aapt2'), ['dump', 'badging', apk]).toString();
  requireCheck(
    badging.startsWith(
      "package: name='" +
        appId +
        "' versionCode='" +
        release.build +
        "' versionName='" +
        release.version +
        "'",
    ) &&
      /^(?:minSdkVersion|sdkVersion):'26'$/m.test(badging) &&
      /^targetSdkVersion:'37'$/m.test(badging) &&
      /^application-label:'HerSpace'$/m.test(badging) &&
      /^launchable-activity: name='xyz\.herspace\.app\.MainActivity'\s+label='HerSpace' /m.test(
        badging,
      ) &&
      !badging.includes('application-debuggable'),
    'Check the HerSpace launcher name, release configuration, version and SDK levels.',
  );
  const jar = command('jarsigner', ['-J-Duser.language=en', '-verify', '-verbose', aab]).toString();
  requireCheck(
    /jar verified\./.test(jar) && !/unsigned entries|treated as unsigned/i.test(jar),
    'Verify every signed bundle entry.',
  );
  const certificates = command('keytool', ['-printcert', '-rfc', '-jarfile', aab]).toString();
  verifyCertificate(certificates);
  requireCheck(
    digest(new X509Certificate(certificates).raw) === signerSha256,
    'The Play bundle signer differs from the APK signer.',
  );
  const embedded = (file, prefix) =>
    bundle((name) => command('unzip', ['-p', file, prefix + name]));
  const bundleSha256 = embedded(apk, 'assets/');
  requireCheck(
    embedded(aab, 'base/assets/') === bundleSha256,
    'The APK and bundle contain different companions.',
  );
  return {
    android: { ...describe(apk), minSdk: 26, signerSha256, signatureVerified: true },
    play: { ...describe(aab), signerSha256 },
    bundleSha256,
  };
}
export function buildAndroid() {
  const release = source();
  const { store, alias, pass, key } = signing();
  requireCleanRelease();
  requireCheck(
    existsSync(join(tools, 'apksigner')),
    'Install Android build tools 37.0.0 and set ANDROID_HOME.',
  );
  command('./gradlew', ['--console=plain', ':app:assembleRelease', ':app:bundleRelease'], {
    cwd: join(root, 'android'),
    stdio: 'inherit',
  });
  mkdirSync(candidates, { recursive: true, mode: 0o700 });
  const output = mkdtempSync(join(candidates, 'android-'));
  const apk = join(output, 'herspace.apk'),
    aab = join(output, 'herspace.aab');
  const aligned = join(output, 'aligned-unsigned.apk');
  command(join(tools, 'zipalign'), [
    '-P',
    '16',
    '4',
    join(android, 'apk/release/app-release-unsigned.apk'),
    aligned,
  ]);
  command(join(tools, 'apksigner'), [
    'sign',
    '--ks',
    store,
    '--ks-key-alias',
    alias,
    '--ks-pass',
    'file:' + pass,
    ...(key === pass ? [] : ['--key-pass', 'file:' + key]),
    '--out',
    apk,
    aligned,
  ]);
  command('jarsigner', [
    '-keystore',
    store,
    '-storepass:file',
    pass,
    '-keypass:file',
    key,
    '-signedjar',
    aab,
    join(android, 'bundle/release/app-release.aab'),
    alias,
  ]);
  const verified = verifyAndroid(apk, aab, release);
  requireCleanRelease();
  const ticket = join(output, 'android.json');
  saveJson(ticket, { ...release, ...verified, directory: basename(output) });
  renameSync(ticket, join(candidates, 'android.json'));
  console.log(
    'Verified signed APK and AAB for ' +
      appId +
      ' ' +
      release.version +
      ' (' +
      release.build +
      ').',
  );
  console.log(apk + ' · ' + verified.android.bytes + ' bytes · SHA-256 ' + verified.android.sha256);
  console.log(aab + ' · ' + verified.play.bytes + ' bytes · SHA-256 ' + verified.play.sha256);
}

export function installedAndroid(apk) {
  const serial = env.ANDROID_SERIAL;
  requireCheck(
    serial && /^[a-zA-Z0-9][a-zA-Z0-9.:_-]*$/.test(serial),
    'Set ANDROID_SERIAL to the test device with this release installed.',
  );
  const adb = (...args) => command(join(sdk, 'platform-tools', 'adb'), ['-s', serial, ...args]);
  const path = adb('shell', 'pm', 'path', appId)
    .toString()
    .trim()
    .match(/^package:(\/data\/app\/[a-zA-Z0-9_~+=.\/-]+\/base\.apk)$/)?.[1];
  requireCheck(
    path,
    'Install the verified standalone APK on the selected device and open it first.',
  );
  const data = adb('exec-out', 'cat', path);
  requireCheck(
    data.equals(readFileSync(apk)),
    'Installed package does not match the signed APK bytes.',
  );
  const activity = adb('shell', 'dumpsys', 'activity', 'activities', appId).toString();
  requireCheck(
    activity
      .split('\n')
      .some((line) => /ResumedActivity/.test(line) && line.includes(appId + '/.MainActivity')),
    'Open HerSpace on the selected device to verify launch.',
  );
  return true;
}

export async function run(task) {
  try {
    await task();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (import.meta.main) await run(buildAndroid);
