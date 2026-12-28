import type { Guidance } from '../domain/safety-rules.js';
import { serveDownload } from './downloads.js';
import { SharingError } from '../domain/consent.js';
import { sha } from '../personal/delegation.js';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { z } from 'zod';
import { VoiceInputError, audioLimit } from '../connectors/deepgram.js';
import { FileLimitError, maxBoxUpload } from '../connectors/box.js';
import { GatewayError } from '../connectors/gateway.js';
import { RecordFormatError } from '../vault/pdf-extractor.js';

export function setResponsePolicy(res: ServerResponse) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; img-src 'self' data:; media-src 'self' blob: data:; style-src 'self' 'unsafe-inline'",
  );
}

export class HTTPError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly urgentAction?: Guidance,
  ) {
    super(message);
  }
}

const guards = new WeakMap<ServerResponse, () => void>();
export function guardResponse(response: ServerResponse, check: () => void) {
  guards.set(response, check);
}
export function sendJson(response: ServerResponse, data: unknown, status = 200) {
  if (status < 400) guards.get(response)?.();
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
  const status =
    error instanceof HTTPError || error instanceof SharingError
      ? error.status
      : error instanceof z.ZodError
        ? 400
        : error instanceof FileLimitError
          ? 413
          : error instanceof VoiceInputError || error instanceof RecordFormatError
            ? 422
            : error instanceof GatewayError
              ? 502
              : 500;
  const codes: Record<number, string> = {
    400: 'invalid_request',
    401: 'verification_required',
    403: 'forbidden',
    404: 'not_found',
    409: 'conflict',
    410: 'expired',
    412: 'stale_revision',
    413: 'file_too_large',
    415: 'unsupported_format',
    422: 'invalid_content',
    429: 'busy',
    502: 'provider_unavailable',
    503: 'temporarily_unavailable',
  };
  const message =
    error instanceof HTTPError ||
    error instanceof SharingError ||
    error instanceof FileLimitError ||
    error instanceof VoiceInputError ||
    error instanceof RecordFormatError ||
    error instanceof GatewayError
      ? error.message
      : error instanceof z.ZodError
        ? 'Please check the submitted values.'
        : 'The request could not be completed.';
  const retryable = status === 429 || status >= 500;
  let action = error instanceof HTTPError ? error.urgentAction : undefined;
  if (action) {
    try {
      guards.get(response)?.();
    } catch {
      action = undefined;
    }
  }
  return sendJson(
    response,
    {
      error: message,
      ...(action ? { urgentAction: action } : {}),
      code: codes[status] ?? 'request_failed',
      reference: randomUUID(),
      retryable,
      guidance: retryable
        ? 'Please try again later.'
        : status === 401
          ? 'Verify your identity again.'
          : 'Check this action before trying again.',
    },
    status,
  );
}

const authenticated = new WeakMap<IncomingMessage, Buffer<ArrayBuffer>>();
export function payloadLimit(method: string, target: string) {
  if (method === 'GET' || method === 'HEAD') return 0;
  const path = target.split('?')[0];
  if (method === 'POST' && (path === '/api/vault/upload' || path === '/api/vault/local'))
    return maxBoxUpload;
  if (method === 'POST' && path === '/api/companion/voice') return audioLimit - 1 + 64 * 1024;
  return 64 * 1024;
}
export async function authenticateBody(request: IncomingMessage, expected: string) {
  const body = await readBody(request, payloadLimit(request.method ?? '', request.url ?? ''));
  if (sha(body) !== expected) throw new HTTPError(401, 'Verify this device to continue.');
  authenticated.set(request, body);
}

export async function readBody(request: IncomingMessage, max: number) {
  const tooLarge = new HTTPError(413, 'Request is too large.');
  if (Number(request.headers['content-length']) > max) throw tooLarge;
  const verified = authenticated.get(request);
  if (verified) {
    if (verified.byteLength > max) throw tooLarge;
    return verified;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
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
  const bytes = await readBody(request, field === 'file' ? limit : limit + 64 * 1024);
  const form = await new Response(bytes, { headers: { 'content-type': type } })
    .formData()
    .catch(() => {
      throw new HTTPError(400, 'Invalid upload.');
    });
  if (
    !globalThis.__HERSPACE_DEV__ &&
    ([...form.keys()].some(
      (name) =>
        name !== field &&
        !(
          field === 'audio' &&
          name === 'spoken' &&
          form.getAll(name).length === 1 &&
          form.get(name) === '1'
        ),
    ) ||
      form.getAll(field).length !== 1)
  )
    throw new HTTPError(422, 'Submit a single file.');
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
  releases = resolve('artifacts/latest'),
) {
  if (path.startsWith('/download/') && path !== '/download/')
    return serveDownload(releases, path, response, head);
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
    'Cache-Control':
      path === '/app' || path.startsWith('/app/')
        ? 'private, no-store'
        : path.startsWith('/assets/')
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
  });
  response.end(head ? undefined : bytes);
}
