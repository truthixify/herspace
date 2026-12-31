import { once } from 'node:events';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { basename, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sendError } from '../src/server/http.ts';
import { serveDownload } from '../src/server/downloads.ts';
import {
  artifacts,
  approvedService,
  candidates,
  describe,
  digest,
  installedAndroid,
  json,
  rehearsal,
  requireCheck,
  requireCleanRelease,
  root,
  run,
  saveJson,
  secret,
  source,
  verifyAndroid,
} from './mobile-release.mjs';
import { verifyIOS } from './ios-release.mjs';

const apk = 'herspace.apk',
  aab = 'herspace.aab',
  ipa = 'herspace.ipa';
const latest = join(artifacts, 'latest');

export function checkCandidate(platform, ticket, release) {
  requireCheck(
    new RegExp('^' + platform + '-[a-zA-Z0-9]{6}$').test(ticket.directory) &&
      Object.entries(release).every(([key, value]) => ticket[key] === value),
    'Rebuild ' + platform + ' for the current release revision.',
  );
}
function copyCandidate(platform, release, names, output) {
  const ticket = json(join(candidates, platform + '.json'));
  checkCandidate(platform, ticket, release);
  const base = join(candidates, ticket.directory);
  requireCheck(lstatSync(base).isDirectory(), 'The candidate directory must be local.');
  for (const [name, channel] of names) {
    const file = join(base, name);
    requireCheck(lstatSync(file).isFile(), 'Candidates must be regular files.');
    copyFileSync(file, join(output, name));
    const details = describe(join(output, name));
    requireCheck(
      details.sha256 === ticket[channel]?.sha256 && details.bytes === ticket[channel]?.bytes,
      'The signed candidate bytes changed. Rebuild ' + platform + '.',
    );
  }
  return ticket;
}

export function testFlight(record, release, now = Date.now()) {
  const expiry = Date.parse(record.expiresAt),
    verified = Date.parse(record.verifiedAt);
  requireCheck(
    release.ios &&
      record.appId === release.appId &&
      record.version === release.version &&
      record.build === release.build &&
      record.ipaSha256 === release.ios.sha256 &&
      record.installVerified === true &&
      /^https:\/\/testflight\.apple\.com\/join\/[a-zA-Z0-9]+$/.test(record.url) &&
      verified <= now &&
      expiry > now &&
      expiry - verified <= 90 * 86400000,
    'Provide a current, tested TestFlight invitation for the signed IPA.',
  );
  return {
    url: record.url,
    expiresAt: new Date(expiry).toISOString(),
    installVerified: true,
    verifiedAt: new Date(verified).toISOString(),
    ipaSha256: record.ipaSha256,
  };
}

export function continuity(previous, current) {
  requireCheck(
    previous.appId === current.appId && previous.build <= current.build,
    'Build numbers must never decrease.',
  );
  for (const channel of ['android', 'ios']) {
    const old = previous[channel];
    if (!old) continue;
    requireCheck(
      current[channel] &&
        (channel === 'android'
          ? old.signerSha256 === current[channel].signerSha256
          : old.team
            ? old.team === current[channel].team
            : old.signerSha256 === current[channel].signerSha256),
      'Restore the verified ' + channel + ' channel and check the signing identity.',
    );
    if (previous.build === current.build)
      requireCheck(
        previous.revision === current.revision &&
          previous.version === current.version &&
          old.sha256 === current[channel].sha256 &&
          previous.webSha256 === current.webSha256 &&
          previous.bundleSha256 === current.bundleSha256,
        'Increment the build before replacing a signed package.',
      );
  }
}

export async function verifyDownload(directory, manifest, policy) {
  const server = createServer(
    (req, res) =>
      void serveDownload(
        directory,
        req.url,
        res,
        req.method === 'HEAD',
        manifest.rehearsal ? 'rehearsal' : policy,
      ).catch((error) => sendError(res, error)),
  );
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port + '/download/';
    const get = (name, method = 'GET') => fetch(origin + name, { method, redirect: 'error' });
    const info = await (await get('manifest.json')).json();
    const { android, testFlight, version, build } = manifest;
    const expected = {
      android: android
        ? { version, build, sha256: android.sha256, bytes: android.bytes, minSdk: android.minSdk }
        : null,
      testFlight: testFlight ? { version, build, url: testFlight.url } : null,
    };
    requireCheck(
      isDeepStrictEqual(info, expected),
      'The public manifest does not match the verified channels.',
    );
    for (const name of [ipa, aab, 'ExportOptions.plist', 'other.apk']) {
      requireCheck(
        (await get(name)).status === 404,
        'Private artifact exposed by the download server.',
      );
    }
    for (const method of ['HEAD', 'GET']) {
      const result = await get(apk, method);
      if (!android) {
        requireCheck(result.status === 404, 'The APK must be unavailable.');
        continue;
      }
      requireCheck(
        result.status === 200 &&
          result.headers.get('content-type') === 'application/vnd.android.package-archive' &&
          result.headers.get('content-disposition') === 'attachment; filename="herspace.apk"' &&
          result.headers.get('content-length') === String(android.bytes),
        'Invalid APK download headers.',
      );
      if (method === 'GET') {
        const bytes = Buffer.from(await result.arrayBuffer());
        requireCheck(
          bytes.length === android.bytes &&
            digest(bytes) === android.sha256 &&
            bytes.equals(readFileSync(join(directory, apk))),
          'The server did not return the signed, installed APK.',
        );
      }
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

export async function publicFiles(output, manifest) {
  const folder = join(output, 'public');
  mkdirSync(folder, { mode: 0o700 });
  const {
    schemaVersion,
    appId,
    version,
    build,
    revision,
    rehearsal,
    webSha256,
    bundleSha256,
    origin,
    linkOrigin,
    android,
    ios,
    testFlight,
  } = manifest;
  const client = {
    schemaVersion,
    appId,
    version,
    build,
    revision,
    rehearsal,
    webSha256,
    bundleSha256,
    origin,
    linkOrigin,
  };
  if (testFlight && ios) {
    const { team, sha256, signerSha256, signatureVerified } = ios;
    client.ios = { team, sha256, signerSha256, signatureVerified };
    const { url, expiresAt, installVerified, verifiedAt, ipaSha256 } = testFlight;
    client.testFlight = { url, expiresAt, installVerified, verifiedAt, ipaSha256 };
  }
  if (android) {
    const { bytes, sha256, signerSha256, minSdk, signatureVerified, installVerified } = android;
    client.android = { bytes, sha256, signerSha256, minSdk, signatureVerified, installVerified };
    copyFileSync(join(output, apk), join(folder, apk));
  }
  const file = join(folder, 'manifest.json');
  saveJson(file, client);
  const manifestSha256 = describe(file).sha256;
  const policy = {
    manifestSha256,
    webSha256: manifest.webSha256,
    origin: manifest.origin,
    linkOrigin: manifest.linkOrigin,
    appleTeam: ios?.team,
    androidCertificates: manifest.android ? [manifest.android.signerSha256] : [],
  };
  await verifyDownload(folder, manifest, policy);
  return manifestSha256;
}

async function packageMobile() {
  const hasAndroid = existsSync(join(candidates, 'android.json')),
    hasIOS = existsSync(join(candidates, 'ios.json'));
  requireCheck(
    hasAndroid || hasIOS,
    'Build a signed candidate with make android-apk or make ios-ipa first.',
  );
  requireCleanRelease();
  const release = source();
  const versions = join(artifacts, 'releases');
  mkdirSync(versions, { recursive: true, mode: 0o700 });
  const output = mkdtempSync(join(versions, release.version + '-' + release.build + '-'));
  const service = approvedService(
    json(join(root, 'android/app/src/main/assets/capacitor.config.json')),
  );
  const manifest = { schemaVersion: 2, ...release, rehearsal, ...service };
  if (hasAndroid) {
    const ticket = copyCandidate(
      'android',
      release,
      [
        [apk, 'android'],
        [aab, 'play'],
      ],
      output,
    );
    const file = join(output, apk);
    const verified = verifyAndroid(file, join(output, aab), release);
    requireCheck(
      ticket.bundleSha256 === verified.bundleSha256 &&
        isDeepStrictEqual(ticket.android, verified.android) &&
        isDeepStrictEqual(ticket.play, verified.play),
      'The Android release record changed.',
    );
    Object.assign(manifest, verified);
    manifest.android.installVerified = installedAndroid(file);
    writeFileSync(file + '.sha256', verified.android.sha256 + '  ' + apk + '\n', { mode: 0o600 });
    console.log(
      'Confirmed foreground launch, signing identity, package version and installed APK bytes.',
    );
  }
  if (hasIOS) {
    const ticket = copyCandidate('ios', release, [[ipa, 'ios']], output);
    const verified = verifyIOS(join(output, ipa), release);
    requireCheck(
      ticket.bundleSha256 === verified.bundleSha256 && isDeepStrictEqual(ticket.ios, verified.ios),
      'The iOS release record changed.',
    );
    requireCheck(
      !manifest.bundleSha256 || manifest.bundleSha256 === verified.bundleSha256,
      'The two apps contain different companions.',
    );
    Object.assign(manifest, verified);
  }
  if (process.env.HERSPACE_TESTFLIGHT_RECEIPT)
    manifest.testFlight = testFlight(json(secret('HERSPACE_TESTFLIGHT_RECEIPT')), manifest);
  const old = lstatSync(latest, { throwIfNoEntry: false });
  if (old) {
    requireCheck(
      old.isSymbolicLink() && /^releases\/[\w.-]+$/.test(readlinkSync(latest)),
      'Keep the current release safe. The latest path must point to a managed release.',
    );
    continuity(json(join(latest, 'manifest.json')), manifest);
  }
  saveJson(join(output, 'manifest.json'), manifest);
  const publication = await publicFiles(output, manifest);
  if (!rehearsal) console.log('Approved manifest SHA-256 for the access host: ' + publication);
  console.log(
    'Verified local GET and HEAD, public manifest, private store packages and download bytes.',
  );
  const pointer = join(artifacts, '.' + basename(output));
  symlinkSync(relative(artifacts, output), pointer, 'dir');
  renameSync(pointer, latest);
  console.log((rehearsal ? 'Local rehearsal only. ' : '') + 'Verified packages in ' + latest + '/');
}
if (import.meta.main) await run(packageMobile);
