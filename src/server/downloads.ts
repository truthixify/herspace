import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';

const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const release = z.object({
  appId: z.literal('xyz.herspace.app'),
  rehearsal: z.boolean().optional(),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  build: z.int().positive(),
  revision: z.string().regex(/^[0-9a-f]{40}$/),
  android: z
    .object({
      bytes: z
        .int()
        .positive()
        .max(256 * 1024 * 1024),
      sha256: checksum,
      signerSha256: checksum,
      minSdk: z.literal(26),
      signatureVerified: z.literal(true),
      installVerified: z.literal(true),
    })
    .optional(),
  testFlight: z
    .object({
      url: z.string().regex(/^https:\/\/testflight\.apple\.com\/join\/[a-zA-Z0-9]+$/),
      installVerified: z.literal(true),
      expiresAt: z.iso.datetime(),
    })
    .optional(),
});
export type ChannelPolicy = {
  manifestSha256?: string;
  webSha256?: string;
  origin: string;
  linkOrigin?: string;
  androidCertificates?: string[];
  appleTeam?: string;
};
type Channel = 'public' | 'rehearsal' | ChannelPolicy;
const publication = z.object({
  schemaVersion: z.literal(2),
  rehearsal: z.literal(false),
  webSha256: checksum,
  bundleSha256: checksum,
  origin: z.string(),
  linkOrigin: z.string(),
  ios: z
    .object({
      team: z.string().regex(/^[A-Z0-9]{10}$/),
      sha256: checksum,
      signerSha256: checksum,
      signatureVerified: z.literal(true),
    })
    .optional(),
  testFlight: z
    .object({ ipaSha256: checksum, verifiedAt: z.iso.datetime(), expiresAt: z.iso.datetime() })
    .optional(),
});
function permitted(input: unknown, policy: ChannelPolicy) {
  const record = publication.safeParse(input);
  if (
    !record.success ||
    record.data.webSha256 !== policy.webSha256 ||
    record.data.origin !== policy.origin ||
    !policy.linkOrigin ||
    record.data.linkOrigin !== policy.linkOrigin ||
    policy.origin === policy.linkOrigin
  )
    return;
  const { ios, testFlight } = record.data;
  const checked = testFlight && Date.parse(testFlight.verifiedAt);
  return {
    testFlight: !!(
      ios &&
      testFlight &&
      checked &&
      checked <= Date.now() &&
      Date.parse(testFlight.expiresAt) - checked <= 90 * 86400000 &&
      ios.team === policy.appleTeam &&
      ios.sha256 === testFlight.ipaSha256
    ),
    android: (signer: string) =>
      policy.androidCertificates?.some(
        (pin) => pin.replaceAll(':', '').toLowerCase() === signer,
      ) === true,
  };
}
export type Downloads = {
  android: { version: string; build: number; bytes: number; sha256: string; minSdk: number } | null;
  testFlight: { version: string; build: number; url: string } | null;
};

async function regularFile(path: string, limit: number, exact = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || (exact ? info.size !== limit : info.size > limit)) return null;
    const buffer = await file.readFile();
    return info.size === buffer.length ? buffer : null;
  } finally {
    await file.close();
  }
}

export async function readDownloads(directory: string, channel: Channel = 'public') {
  const publicInfo: Downloads = { android: null, testFlight: null };
  let apk: Buffer | null = null;
  const controlled = typeof channel === 'object';
  if (controlled && !channel.manifestSha256) return { publicInfo, apk };
  const manifest = await regularFile(join(directory, 'manifest.json'), 65536).catch(() => null);
  if (manifest) {
    if (
      controlled &&
      createHash('sha256').update(manifest).digest('hex') !== channel.manifestSha256
    )
      return { publicInfo, apk };
    let document: unknown;
    try {
      document = JSON.parse(manifest.toString('utf8'));
    } catch {
      return { publicInfo, apk };
    }
    const allowed = controlled ? permitted(document, channel) : undefined;
    if (controlled && !allowed) return { publicInfo, apk };
    const parsed = release.safeParse(document);
    if (parsed.success && (parsed.data.rehearsal === true) === (channel === 'rehearsal')) {
      const { android, testFlight, version, build } = parsed.data;
      if (
        testFlight &&
        (!controlled || allowed?.testFlight) &&
        Date.parse(testFlight.expiresAt) > Date.now()
      )
        publicInfo.testFlight = { version, build, url: testFlight.url };
      if (android && (!controlled || allowed?.android(android.signerSha256))) {
        const { sha256, bytes, minSdk } = android;
        const file = await regularFile(join(directory, 'herspace.apk'), bytes, true).catch(
          () => null,
        );
        if (file && createHash('sha256').update(file).digest('hex') === sha256) {
          apk = file;
          publicInfo.android = { version, build, sha256, bytes, minSdk };
        }
      }
    }
  }
  return { publicInfo, apk };
}
export async function serveDownload(
  directory: string | undefined,
  path: string,
  res: ServerResponse,
  head: boolean,
  channel: Channel = 'public',
) {
  const result =
    directory && (path === '/download/manifest.json' || path === '/download/herspace.apk')
      ? await readDownloads(directory, channel).catch(() => null)
      : null;
  res.setHeader('Cache-Control', 'no-store');
  if (path === '/download/manifest.json') {
    const contents = Buffer.from(
      JSON.stringify(result?.publicInfo ?? { android: null, testFlight: null }),
    );
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': contents.length,
    });
    res.end(head ? undefined : contents);
    return;
  }
  if (path === '/download/herspace.apk' && result?.apk) {
    res.writeHead(200, {
      'Content-Disposition': 'attachment; filename="herspace.apk"',
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': result.apk.length,
    });
    res.end(head ? undefined : result.apk);
    return;
  }
  res.writeHead(404);
  res.end();
}
