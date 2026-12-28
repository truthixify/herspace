import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { z } from 'zod';
import { VoiceInputError } from '../connectors/deepgram.js';
import { FileLimitError } from '../connectors/box.js';
import { GatewayError } from '../connectors/gateway.js';
import { RecordFormatError } from '../vault/pdf-extractor.js';

export class HTTPError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function sendJson(response: ServerResponse, data: unknown, status = 200) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(data));
}

export function sendError(response: ServerResponse, error: unknown) {
  if (response.headersSent) {
    response.end();
    return;
  }
  if (error instanceof HTTPError) return sendJson(response, { error: error.message }, error.status);
  if (error instanceof z.ZodError)
    return sendJson(response, { error: 'Please check the submitted values.' }, 400);
  if (error instanceof FileLimitError) return sendJson(response, { error: error.message }, 413);
  if (error instanceof VoiceInputError || error instanceof RecordFormatError)
    return sendJson(response, { error: error.message }, 422);
  if (error instanceof GatewayError) return sendJson(response, { error: error.message }, 502);
  sendJson(response, { error: 'The request could not be completed.' }, 500);
}

async function readBody(request: IncomingMessage, max: number) {
  const tooLarge = new HTTPError(413, 'Request is too large.');
  if (Number(request.headers['content-length']) > max) throw tooLarge;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > max) throw tooLarge;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const data = await readBody(request, 64 * 1024);
  if (!data.length) return {};
  if (!/^application\/json\b/i.test(request.headers['content-type'] ?? ''))
    throw new HTTPError(415, 'Expected a JSON request.');
  try {
    return JSON.parse(data.toString('utf8'));
  } catch {
    throw new HTTPError(400, 'Invalid JSON.');
  }
}

export async function multipart(request: IncomingMessage, field: string, limit: number) {
  const type = request.headers['content-type'] ?? '';
  if (!/^multipart\/form-data;/i.test(type)) throw new HTTPError(415, 'Expected a file upload.');
  const bytes = await readBody(request, limit + 64 * 1024);
  const form = await new Response(bytes, { headers: { 'content-type': type } })
    .formData()
    .catch(() => {
      throw new HTTPError(400, 'Invalid upload.');
    });
  const file = form.get(field);
  if (!(file instanceof File) || !file.size)
    throw new HTTPError(400, 'A nonempty file is required.');
  if (file.size > limit) throw new HTTPError(413, 'File is too large.');
  return {
    bytes: new Uint8Array(await file.arrayBuffer()),
    mimeType: file.type,
    filename: file.name,
    form,
  };
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
};

export async function serveWeb(
  root: string,
  path: string,
  response: ServerResponse,
  head: boolean,
) {
  const file = extname(path) ? resolve(root, '.' + path) : resolve(root, 'index.html');
  const contentType = mime[extname(file)];
  if (!file.startsWith(resolve(root) + sep) || !contentType)
    throw new HTTPError(404, 'File not found.');
  const bytes = await readFile(file).catch(() => {
    throw new HTTPError(404, 'Web application unavailable.');
  });
  response.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': bytes.length,
    'Cache-Control': path.startsWith('/assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache',
  });
  response.end(head ? undefined : bytes);
}
