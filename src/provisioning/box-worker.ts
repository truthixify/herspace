import { createServer } from 'node:http';
import { chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { boxAction, boxResult } from '../connectors/box-flow.js';
import { z } from 'zod';
import { readBody } from '../server/http.js';
import type { BoxLink } from './box-link.js';

const envelope = z.strictObject({ origin: z.string().max(256), input: boxAction });
export async function serveLinks(path: string, link: BoxLink) {
  const file = join(dirname(path), 'herspace-box.sock');
  if (Buffer.byteLength(file) > 100) throw new Error('Use a short registry volume path.');
  const server = createServer(
    { requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 2048 },
    async (req, res) => {
      try {
        if (
          req.method !== 'POST' ||
          req.url !== '/box' ||
          req.headers['content-type'] !== 'application/json'
        )
          throw new Error();
        const { origin, input } = envelope.parse(
          JSON.parse((await readBody(req, 8192)).toString('utf8')),
        );
        const reply = boxResult.parse(await link.handle(input, origin));
        res
          .writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
          .end(JSON.stringify(reply));
      } catch {
        res.writeHead(400).end();
      }
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(file, () => {
      const finish = () => server.close();
      try {
        chmodSync(file, 0o600);
      } catch (error) {
        finish();
        reject(error);
        return;
      }
      resolve();
    });
  });
  return server;
}
