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
export type DeviceCheck = {
  paired: boolean;
  providerUntil?: number;
  verifiedAt?: number;
  revoked?: boolean;
};
export interface HostedIdentity {
  authorize(input: { state: string; verifier: string }): string;
  exchange(code: string, verifier: string, issued: number): Promise<VerifiedUser>;
  active(identity: VerifiedUser, device?: DeviceCheck, checking?: boolean): Promise<boolean>;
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
  return hostedIdentity(c, sdk.userManagement, sdk.events);
}
type Methods = Pick<
  WorkOS['userManagement'],
  | 'getAuthorizationUrl'
  | 'authenticateWithCode'
  | 'authenticateWithOrganizationSelection'
  | 'verifyAccessToken'
  | 'listSessions'
  | 'listOrganizationMemberships'
  | 'revokeSession'
>;
export function hostedIdentity(
  c: Settings,
  workos: Methods,
  events?: Pick<WorkOS['events'], 'listEvents'>,
): HostedIdentity {
  const clientId = c.WORKOS_CLIENT_ID;
  const organization = c.WORKOS_ORG_ID;
  const redirectUri = c.HERSPACE_ACCESS_ORIGIN + '/api/identity/callback';
  async function member(user: string) {
    const { data } = await workos.listOrganizationMemberships({
      userId: user,
      organizationId: organization,
      statuses: ['active'],
    });
    return data.some(
      (membership) =>
        membership.userId === user &&
        membership.organizationId === organization &&
        membership.status === 'active',
    );
  }
  // WorkOS can omit ended sessions from the active list. An absence alone is never
  // evidence of natural expiry. Cover the interval since the last live confirmation.
  async function endedNaturally(identity: VerifiedUser, proof: DeviceCheck, now: number) {
    const day = 86400000;
    let start = (proof.verifiedAt ?? identity.authenticated * 1000) - 300000;
    let until = proof.providerUntil;
    if (until && until > now) return false;
    if (!events || start > now || start < now - 89 * day)
      throw new Error('The session history could not be confirmed.');
    while (start < now) {
      const end = Math.min(now, start + 29 * day);
      let after: string | undefined;
      const cursors = new Set<string>();
      const kinds = until
        ? (['session.revoked'] as const)
        : (['session.created', 'session.revoked'] as const);
      do {
        const page = await events.listEvents({
          events: [...kinds],
          organizationId: organization,
          rangeStart: new Date(start).toISOString(),
          rangeEnd: new Date(end).toISOString(),
          limit: 100,
          after,
        });
        for (const event of page.data) {
          if (event.event !== 'session.created' && event.event !== 'session.revoked')
            throw new Error('Unexpected session history.');
          const session = event.data;
          if (session.id !== identity.session) continue;
          if (event.event === 'session.revoked') {
            proof.revoked = true;
            return false;
          }
          if (
            session.userId !== identity.user ||
            session.organizationId !== organization ||
            session.impersonator ||
            session.status !== 'active' ||
            session.endedAt
          )
            return false;
          until = session.expiresAt.getTime();
        }
        after = page.listMetadata.after ?? undefined;
        if (after) {
          if (cursors.has(after)) throw new Error('Incomplete session history.');
          cursors.add(after);
        }
      } while (after);
      start = end;
    }
    if (!until || !Number.isSafeInteger(until) || until <= identity.authenticated * 1000)
      throw new Error('The original session could not be verified.');
    proof.providerUntil = until;
    return until <= now;
  }
  type Authentication = Awaited<ReturnType<Methods['authenticateWithCode']>>;
  async function exchange(code: string, codeVerifier: string, issued: number) {
    let result: Authentication;
    try {
      result = await workos.authenticateWithCode({ code, clientId, codeVerifier });
    } catch (error) {
      const selection = z
        .object({
          rawData: z.object({
            code: z.literal('organization_selection_required'),
            pending_authentication_token: z.string().min(1),
            user: z.object({ id: verifiedUser.shape.user }),
            organizations: z.array(z.object({ id: z.string() })),
          }),
        })
        .safeParse(error);
      if (!selection.success) throw new Error('HerSpace sign-in could not be confirmed.');
      const pending = selection.data.rawData;
      if (
        !pending.organizations.some((org) => org.id === organization) ||
        (c.HERSPACE_RESTRICTED_MEMBER &&
          pending.user.id !== c.HERSPACE_RESTRICTED_MEMBER &&
          !c.HERSPACE_STAGING_MEMBERS?.includes(pending.user.id))
      )
        throw new Error('HerSpace sign-in could not be confirmed.');
      result = await workos.authenticateWithOrganizationSelection({
        clientId,
        organizationId: organization,
        pendingAuthenticationToken: pending.pending_authentication_token,
      });
      if (result.user.id !== pending.user.id)
        throw new Error('HerSpace sign-in could not be confirmed.');
    }
    const claims = await workos.verifyAccessToken(result.accessToken);
    const now = Math.floor(Date.now() / 1000);
    if (
      !claims ||
      !result.authenticationMethod ||
      !['MagicAuth', 'Password', 'GoogleOAuth'].includes(result.authenticationMethod) ||
      !result.user.emailVerified ||
      result.impersonator ||
      claims.act ||
      claims.impersonator ||
      claims.sub !== result.user.id ||
      (c.HERSPACE_RESTRICTED_MEMBER !== undefined &&
        claims.sub !== c.HERSPACE_RESTRICTED_MEMBER &&
        !c.HERSPACE_STAGING_MEMBERS?.includes(result.user.id)) ||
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
  }
  return {
    authorize({ state, verifier }) {
      return workos.getAuthorizationUrl({
        provider: 'authkit',
        organizationId: organization,
        screenHint: 'sign-in',
        state,
        clientId,
        redirectUri,
        maxAge: 0,
        codeChallenge: challenge(verifier),
        codeChallengeMethod: 'S256',
      });
    },
    exchange,
    async active(identity, device, checking = false) {
      const { user, session } = identity;
      if (
        c.HERSPACE_RESTRICTED_MEMBER &&
        c.HERSPACE_RESTRICTED_MEMBER !== user &&
        !(checking && !device && c.HERSPACE_STAGING_MEMBERS?.includes(user))
      )
        return false;
      const checked = Date.now();
      const all = await (await workos.listSessions(user)).autoPagination();
      const records = all.filter((s) => s.id === session);
      if (records.length > 1) return false;
      const current = records[0];
      if (current) {
        if (current.status === 'revoked' && device?.paired && current.userId === user) {
          device.revoked = true;
          return false;
        }
        const until = current.expiresAt.getTime();
        if (
          current.userId !== user ||
          current.impersonator ||
          (current.organizationId != null && current.organizationId !== organization) ||
          !Number.isSafeInteger(until) ||
          until <= identity.authenticated * 1000
        )
          return false;
        const active = current.status === 'active' && !current.endedAt && until > Date.now();
        const elapsed =
          device?.paired &&
          current.status === 'expired' &&
          until <= checked &&
          (!current.endedAt || current.endedAt.getTime() >= until);
        if (!active && !elapsed) return false;
        if (!(await member(user)) || (active && until <= Date.now())) return false;
        if (device && current.organizationId === organization) {
          device.providerUntil = until;
          device.verifiedAt = checked;
        }
        return true;
      }
      if (!device?.paired || !(await endedNaturally(identity, device, checked))) return false;
      if (!(await member(user))) return false;
      device.verifiedAt = checked;
      return true;
    },
    async revoke(session) {
      await workos.revokeSession({ sessionId: session });
    },
  };
}
