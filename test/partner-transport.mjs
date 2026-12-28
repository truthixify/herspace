import { readFileSync, appendFileSync, watchFile, unwatchFile, existsSync } from 'node:fs';
const path = process.env.HERSPACE_DB_PATH;
const local = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (url.hostname === '127.0.0.1') return local(input, options);
  if (
    url.origin !== 'http://sprite.internal' ||
    !url.pathname.startsWith('/v1/gateway/') ||
    options.redirect !== 'error'
  )
    throw new Error('Unexpected test origin');
  const rule = JSON.parse(readFileSync(path + '.routes', 'utf8'));
  if (url.pathname === '/v1/gateway/list') return Response.json(rule.list);
  const headers = new Headers(options.headers);
  if (headers.has('authorization') || headers.has('cookie'))
    throw new Error('Unexpected credentials');
  appendFileSync(
    path + '.requests',
    JSON.stringify({
      method: options.method,
      path: url.pathname,
      query: url.search,
      body: options.body && typeof options.body === 'string' ? JSON.parse(options.body) : undefined,
      headers: Object.fromEntries(headers),
    }) + '\n',
  );
  const reply = rule.replies?.[url.pathname + url.search] ?? rule.replies?.[url.pathname];
  if (reply?.hold) {
    const proceed = path + '.proceed';
    if (!existsSync(proceed))
      await new Promise((resolve, reject) => {
        const done = () => {
          unwatchFile(proceed, check);
          options.signal?.removeEventListener('abort', abort);
        };
        const check = () => {
          if (existsSync(proceed)) {
            done();
            resolve();
          }
        };
        const abort = () => {
          done();
          reject(new Error('Test transfer cancelled'));
        };
        options.signal?.addEventListener('abort', abort, { once: true });
        watchFile(proceed, { interval: 20 }, check);
        check();
      });
  }
  if (reply?.bytes !== undefined)
    return new Response(Buffer.from(reply.bytes, 'base64'), {
      status: reply.status,
      headers: reply.headers,
    });
  return Response.json(reply?.body ?? {}, { status: reply?.status ?? 503 });
};
