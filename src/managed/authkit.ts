import { WorkOS } from '@workos-inc/node';
import type { Settings } from './settings.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const verifiedUser = z.strictObject({
  user: z.string().regex(/^user_[a-zA-Z0-9]+$/),
  session: z.string().regex(/^session_[a-zA-Z0-9]+$/),
  authenticated: z.int().positive(),
});
export type VerifiedUser = z.infer<typeof verifiedUser>;
export interface HostedIdentity {
  authorize(input: { state: string; verifier: string; enroll: boolean }): string;
  exchange(code: string, verifier: string, issued: number): Promise<VerifiedUser>;
  active(identity: VerifiedUser): Promise<boolean>;
  revoke(session: string): Promise<void>;
}
export const challenge = (s: string) => createHash('sha256').update(s).digest('base64url');
export function authKit(c: Settings) {
  const clientId = c.WORKOS_CLIENT_ID;
  const sdk = new WorkOS(c.WORKOS_API_KEY, {
    clientId,
    issuer: c.WORKOS_ISSUER,
    timeout: 8000,
    maxRetries: 0,
  });
  return hostedIdentity(c, sdk.userManagement);
}
type Methods = Pick<
  WorkOS['userManagement'],
  | 'getAuthorizationUrl'
  | 'authenticateWithCode'
  | 'verifyAccessToken'
  | 'listSessions'
  | 'revokeSession'
>;
export function hostedIdentity(c: Settings, workos: Methods): HostedIdentity {
  const clientId = c.WORKOS_CLIENT_ID;
  const organization = c.WORKOS_ORG_ID;
  const redirectUri = c.HERSPACE_ACCESS_ORIGIN + '/api/identity/callback';
  return {
    authorize({ state, verifier, enroll }) {
      return workos.getAuthorizationUrl({
        provider: 'authkit',
        organizationId: organization,
        state,
        clientId,
        redirectUri,
        maxAge: 0,
        codeChallenge: challenge(verifier),
        codeChallengeMethod: 'S256',
        screenHint: enroll && !c.HERSPACE_RESTRICTED_MEMBER ? 'sign-up' : 'sign-in',
      });
    },
    async exchange(code, codeVerifier, issued) {
      const result = await workos.authenticateWithCode({ code, clientId, codeVerifier });
      const claims = await workos.verifyAccessToken(result.accessToken);
      const now = Math.floor(Date.now() / 1000);
      if (
        !claims ||
        !result.user.emailVerified ||
        result.impersonator ||
        claims.act ||
        claims.impersonator ||
        claims.sub !== result.user.id ||
        (c.HERSPACE_RESTRICTED_MEMBER !== undefined &&
          claims.sub !== c.HERSPACE_RESTRICTED_MEMBER) ||
        claims.client_id !== clientId ||
        claims.iss !== c.WORKOS_ISSUER ||
        claims.org_id !== organization ||
        result.organizationId !== organization ||
        !Number.isSafeInteger(claims.iat) ||
        !Number.isSafeInteger(claims.exp) ||
        claims.exp <= now ||
        claims.iat > now + 15 ||
        claims.auth_time < Math.floor(issued / 1000) ||
        claims.auth_time > claims.iat ||
        claims.auth_time > now + 15
      )
        throw new Error('Identity verification was declined.');
      return verifiedUser.parse({
        user: claims.sub,
        session: claims.sid,
        authenticated: claims.auth_time,
      });
    },
    async active({ user, session }) {
      if (c.HERSPACE_RESTRICTED_MEMBER && c.HERSPACE_RESTRICTED_MEMBER !== user) return false;
      const all = await (await workos.listSessions(user)).autoPagination();
      return all.some(
        (s) =>
          s.id === session &&
          s.userId === user &&
          s.organizationId === organization &&
          !s.impersonator &&
          s.status === 'active' &&
          !s.endedAt &&
          s.expiresAt.getTime() > Date.now(),
      );
    },
    async revoke(session) {
      await workos.revokeSession({ sessionId: session });
    },
  };
}
