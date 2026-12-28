import type { IncomingMessage, ServerResponse } from 'node:http';
import { HTTPError } from '../server/http.js';

const origins = new Set(['capacitor://localhost', 'https://localhost']);
const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const headers = [
  'authorization',
  'cache-control',
  'pragma',
  'content-type',
  'if-match',
  'idempotency-key',
  'x-herspace-client',
  'x-herspace-device',
  'x-herspace-request',
  'x-herspace-recovery',
  'x-herspace-scope',
  'x-herspace-verification',
  ...(globalThis.__HERSPACE_DEV__ ? ['x-herspace-sample'] : []),
];

export function nativeOrigin(req: IncomingMessage) {
  return origins.has(req.headers.origin ?? '');
}

export function nativeRequest(req: IncomingMessage, res: ServerResponse) {
  if (!nativeOrigin(req)) return false;
  if (req.headers.cookie) throw new HTTPError(403, 'Use a paired phone session.');
  res.setHeader('Vary', 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers');
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin!);
  res.setHeader(
    'Access-Control-Expose-Headers',
    globalThis.__HERSPACE_DEV__
      ? 'Content-Disposition, ETag, X-HerSpace-Sample, X-HerSpace-Session'
      : 'Content-Disposition, ETag, X-HerSpace-Session',
  );
  if (req.method === 'OPTIONS') {
    const method = req.headers['access-control-request-method'];
    const requested = String(req.headers['access-control-request-headers'] ?? '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (
      typeof method !== 'string' ||
      !methods.includes(method) ||
      requested.some((field) => !headers.includes(field))
    ) {
      throw new HTTPError(403, 'Unsupported phone request.');
    }
    res.setHeader('Access-Control-Allow-Methods', methods.join(', '));
    res.setHeader('Access-Control-Allow-Headers', headers.join(', '));
    res.setHeader('Access-Control-Max-Age', '300');
    res.writeHead(204).end();
  } else if (!methods.includes(req.method ?? '') || req.headers['x-herspace-request'] !== '1') {
    throw new HTTPError(403, 'Restart this request inside HerSpace.');
  }
  return true;
}
