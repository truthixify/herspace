import { randomBytes, randomUUID, generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { WorkOS } from '@workos-inc/node';
import { hostedIdentity } from '../src/managed/authkit.ts';
import { managedSettings } from '../src/managed/settings.ts';
import { once } from 'node:events';
import { request } from 'node:http';
import { managedServer } from '../dist/release/access/server.js';
export const secret = () => randomBytes(32).toString('base64url');
const id = () => randomUUID().replaceAll('-', '');
export function isolated(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'herspace-auth-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = managedSettings({
    HERSPACE_ACCESS_ORIGIN: 'https://access.herspace.invalid',
    HERSPACE_LINK_ORIGIN: 'https://open.herspace.invalid',
    HERSPACE_APPLE_APP_PREFIX: 'A1BCDE1234',
    HERSPACE_ANDROID_CERTIFICATES: new Array(32).fill('FF').join(':'),
    HERSPACE_ACCESS_SECRET: secret(),
    HERSPACE_ACCESS_DB_PATH: join(root, 'access.db'),
    WORKOS_ORG_ID: 'org_' + id(),
    WORKOS_CLIENT_ID: 'client_' + id(),
    WORKOS_API_KEY: 'sk_' + secret(),
    WORKOS_ISSUER: 'https://issuer.herspace.invalid',
  });
  return { root, config };
}
export function issuer(config) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sdk = new WorkOS(config.WORKOS_API_KEY, {
    clientId: config.WORKOS_CLIENT_ID,
    issuer: config.WORKOS_ISSUER,
    maxRetries: 0,
    fetchFn: async () => {
      throw new Error('No provider requests in isolated tests');
    },
  });
  const api = sdk.userManagement;
  const fields = {
    user: 'user_' + id(),
    session: 'session_' + id(),
    active: true,
    verified: true,
    claims: {},
    exchanges: 0,
  };
  const encode = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
  api.getJWKS = async () => async () => publicKey;
  api.authenticateWithCode = async (options) => {
    fields.exchanges++;
    fields.options = options;
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      sub: fields.user,
      sid: fields.session,
      iss: config.WORKOS_ISSUER,
      org_id: config.WORKOS_ORG_ID,
      client_id: config.WORKOS_CLIENT_ID,
      iat: now,
      auth_time: now,
      exp: now + 180,
      ...fields.claims,
    };
    const input = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode(claims);
    const jwt =
      input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
    return {
      accessToken: jwt,
      organizationId: config.WORKOS_ORG_ID,
      user: { id: fields.user, emailVerified: fields.verified },
    };
  };
  api.listSessions = async () => ({
    autoPagination: async () => [
      {
        id: fields.session,
        userId: fields.user,
        organizationId: config.WORKOS_ORG_ID,
        status: fields.active ? 'active' : 'revoked',
        endedAt: null,
        expiresAt: new Date(Date.now() + 3600_000),
      },
    ],
  });
  api.revokeSession = async () => {
    fields.active = false;
  };
  return { provider: hostedIdentity(config, api), fields };
}
export async function harness(t, customize = () => ({})) {
  const { config, root } = isolated(t);
  const { provider, fields } = issuer(config);
  Object.assign(config, customize(config, fields));
  const server = managedServer(config, provider);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve) => {
        server.stopPersonalRequests();
        server.close(resolve);
      }),
  );
  function perform(
    path,
    { body, headers = {}, method = body ? 'POST' : 'GET', client = 'web', navigation = false } = {},
  ) {
    const payload = Buffer.isBuffer(body) ? body : body ? JSON.stringify(body) : undefined;
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: server.address().port,
          path,
          method,
          headers: {
            host: new URL(config.HERSPACE_ACCESS_ORIGIN).host,
            'x-forwarded-proto': 'https',
            ...(!navigation
              ? {
                  'X-HerSpace-Request': '1',
                  Origin:
                    client === 'ios'
                      ? 'capacitor://localhost'
                      : client === 'android'
                        ? 'https://localhost'
                        : config.HERSPACE_ACCESS_ORIGIN,
                }
              : {}),
            ...(payload
              ? {
                  'Content-Type': 'application/json',
                  'Content-Length': String(Buffer.byteLength(payload)),
                }
              : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const bytes = Buffer.concat(chunks);
            resolve({
              status: res.statusCode,
              headers: res.headers,
              raw: bytes,
              body: res.headers['content-type']?.startsWith('application/json')
                ? JSON.parse(bytes)
                : bytes.toString(),
            });
          });
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  }
  return { server, perform, fields, provider, root, config };
}
