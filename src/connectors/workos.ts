import { createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { requireSuccess, type SpritesConnectorClient } from './gateway.js';

type AuditAction = 'mode.switched' | 'vault.brief_generated';
const jwks = z.object({
  keys: z.array(
    z.object({
      kid: z.string(),
      kty: z.literal('RSA'),
      n: z.string(),
      e: z.string(),
      alg: z.literal('RS256').optional(),
    }),
  ),
});

export class WorkOSAccess {
  private keys?: { until: number; keys: z.infer<typeof jwks>['keys'] };
  constructor(private gateway: SpritesConnectorClient) {}
  get privateAccess() {
    return !!this.gateway.config.HERSPACE_WORKOS_CLIENT_ID;
  }

  async authorized(session: string | undefined, now: Date) {
    const config = this.gateway.config;
    const client = config.HERSPACE_WORKOS_CLIENT_ID;
    if (!client) return true;
    if (!session || session.length > 8192) return false;
    try {
      const parts = session.split('.');
      if (parts.length !== 3) return false;
      const [header, payload, signature] = parts;
      if (!header || !payload || !signature) return false;
      const { kid } = z
        .object({ kid: z.string(), alg: z.literal('RS256') })
        .parse(JSON.parse(Buffer.from(header, 'base64url').toString()));
      if (!this.keys || this.keys.until <= now.getTime()) {
        const response = requireSuccess(
          'workos',
          await this.gateway.request({
            provider: 'workos',
            method: 'GET',
            path: '/sso/jwks/' + client,
          }),
        );
        this.keys = { until: now.getTime() + 300000, keys: jwks.parse(await response.json()).keys };
      }
      const jwk = this.keys.keys.find((k) => k.kid === kid);
      if (!jwk) return false;
      const key = createPublicKey({ format: 'jwk', key: jwk });
      if (
        !verify(
          'RSA-SHA256',
          Buffer.from(header + '.' + payload),
          key,
          Buffer.from(signature, 'base64url'),
        )
      )
        return false;
      const claims = z
        .object({
          iss: z.string(),
          sub: z.string(),
          client_id: z.string(),
          org_id: z.string(),
          exp: z.number(),
          nbf: z.number().optional(),
        })
        .parse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
      const seconds = now.getTime() / 1000;
      return (
        claims.iss === 'https://api.workos.com/user_management/' + client &&
        claims.client_id === client &&
        claims.sub === config.HERSPACE_WORKOS_USER_ID &&
        claims.org_id === config.HERSPACE_WORKOS_ORG_ID &&
        claims.exp > seconds &&
        (claims.nbf === undefined || claims.nbf <= seconds)
      );
    } catch {
      return false;
    }
  }

  async audit(action: AuditAction, now: Date) {
    const config = this.gateway.config;
    if (
      !config.HERSPACE_WORKOS_ORG_ID ||
      !config.HERSPACE_WORKOS_CONN_ID ||
      (this.gateway.consent && !this.gateway.consent.allows('audit'))
    )
      return;
    if (!globalThis.__HERSPACE_DEV__)
      throw new Error('This action is not approved for external audit.');
    const event = {
      action,
      occurred_at: now.toISOString(),
      actor: { type: 'user', id: config.HERSPACE_WORKOS_USER_ID ?? 'companion' },
      targets: [{ type: 'application', id: 'herspace' }],
      context: { location: '127.0.0.1' },
    };
    requireSuccess(
      'workos',
      await this.gateway.request({
        provider: 'workos',
        method: 'POST',
        path: '/audit_logs/events',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ organization_id: config.HERSPACE_WORKOS_ORG_ID, event }),
        ...(globalThis.__HERSPACE_DEV__
          ? { preview: () => new Response(null, { status: 201 }) }
          : {}),
      }),
    );
  }
}
