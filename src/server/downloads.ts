import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { z } from 'zod';

const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const release = z.object({
  appId: z.literal('xyz.herspace.app'),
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

export async function readDownloads(directory: string) {
  const publicInfo: Downloads = { android: null, testFlight: null };
  let apk: Buffer | null = null;
  const manifest = await regularFile(join(directory, 'manifest.json'), 65536).catch(() => null);
  if (manifest) {
    const parsed = release.safeParse(JSON.parse(manifest.toString('utf8')));
    if (parsed.success) {
      const { android, testFlight, version, build } = parsed.data;
      if (testFlight && Date.parse(testFlight.expiresAt) > Date.now())
        publicInfo.testFlight = { version, build, url: testFlight.url };
      if (android) {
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
  directory: string,
  path: string,
  res: ServerResponse,
  head: boolean,
) {
  const result = await readDownloads(directory).catch(() => null);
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
