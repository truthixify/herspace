import { createHash } from 'node:crypto';
import { z } from 'zod';

export const auditAction = z.enum(['resource.created', 'resource.saved']);
export const auditRegion = (env: NodeJS.ProcessEnv) =>
  z
    .string()
    .regex(/^[a-z]{3}$/)
    .safeParse(env.SPRITE_REGION ?? env.FLY_REGION).data;
export const inventoryLife = 180000;
const reviewedCopy = z
  .string()
  .trim()
  .min(1)
  .max(800)
  .regex(/^[^\x00-\x1f\x7f]+$/);
const instant = z.iso.datetime({ offset: true });
const connection = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const boxTerms = z.strictObject({
  origin: z
    .url()
    .refine((value) => /^https:\/\/[a-z0-9.-]+$/.test(value) && new URL(value).origin === value),
  clientId: z.string().regex(/^[A-Za-z0-9_-]{8,160}$/),
  review: z.uuid(),
  approvedAt: instant,
  expiresAt: instant,
  retention: reviewedCopy,
  removal: reviewedCopy,
});
export type BoxTerms = z.infer<typeof boxTerms>;
const common = {
  connection,
  connectionUpdated: instant,
  review: z.uuid(),
  version: z.int().positive(),
  approvedAt: instant,
  expiresAt: instant,
  retention: reviewedCopy,
  removal: reviewedCopy,
};
export const reviewedRoute = z
  .discriminatedUnion('role', [
    z.strictObject({ ...common, role: z.literal('box'), account: z.string().regex(/^\d{1,32}$/) }),
    z.strictObject({
      ...common,
      role: z.literal('deepgram'),
      speech: z.string().regex(/^aura-[a-z0-9-]{1,70}$/),
    }),
    z.strictObject({
      ...common,
      role: z.literal('pinecone'),
      index: z.string().regex(/^[a-z0-9][a-z0-9-]{0,44}$/),
      kind: z.enum(['vectors', 'documents']),
    }),
    z.strictObject({
      ...common,
      role: z.literal('llm'),
      provider: z.enum(['openrouter', 'openai', 'anthropic', 'google-gemini']),
      model: z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,98}(?:\/[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,98})?$/),
      downstream: z
        .string()
        .regex(/^[a-z0-9][a-z0-9-]{0,74}(?:\/[a-z0-9][a-z0-9-]{0,74})?$/)
        .optional(),
    }),
    z.strictObject({
      ...common,
      role: z.literal('workos'),
      actions: z
        .array(auditAction)
        .min(1)
        .max(2)
        .refine((entries) => new Set(entries).size === entries.length),
      organization: z.string().regex(/^org_[A-Za-z0-9]{1,96}$/),
    }),
  ])
  .refine(
    (route) =>
      route.role !== 'llm' ||
      (route.provider === 'openrouter'
        ? !!route.downstream &&
          route.model.includes('/') &&
          !route.downstream.includes('/') &&
          !route.model.includes(':') &&
          !/^(?:openrouter|auto)\//i.test(route.model)
        : !route.downstream && !route.model.includes('/') && !route.model.includes(':')),
  );
export type ReviewedRoute = z.infer<typeof reviewedRoute>;
export const assignment = z
  .strictObject({
    owner: z.uuid(),
    environment: z.uuid(),
    job: z.uuid(),
    sprite: z.string().min(1).max(128),
    roles: z.array(reviewedRoute).max(5),
  })
  .refine(
    (v) =>
      new Set(v.roles.map((r) => r.role)).size === v.roles.length &&
      new Set(v.roles.map((r) => r.connection)).size === v.roles.length,
  );
export const scopeReceipt = z
  .strictObject({
    assignment,
    observed: z.int().positive(),
    until: z.int().positive(),
    sequence: z.int().positive(),
  })
  .refine(
    (v) =>
      v.until > v.observed &&
      v.until <= v.observed + inventoryLife &&
      v.assignment.roles.every(
        (r) => Date.parse(r.approvedAt) <= v.observed && Date.parse(r.expiresAt) >= v.until,
      ),
  );
export type ScopeReceipt = z.infer<typeof scopeReceipt>;
export const stamp = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function connectorKey(r: ReviewedRoute) {
  return r.role === 'workos' ? 'custom_api' : r.role === 'llm' ? r.provider : r.role;
}
export function recipient(r: ReviewedRoute) {
  switch (r.role) {
    case 'workos':
      return 'WorkOS Audit Logs';
    case 'deepgram':
      return 'Deepgram';
    case 'box':
      return 'Box';
    case 'pinecone':
      return 'Pinecone';
    case 'llm':
      return (
        {
          openai: 'OpenAI',
          anthropic: 'Anthropic',
          'google-gemini': 'Google Gemini',
          openrouter: 'OpenRouter',
        }[r.provider] + (r.downstream ? ' via ' + r.downstream : '')
      );
  }
}
export function routeDetails(r: ReviewedRoute) {
  switch (r.role) {
    case 'workos':
      return r.actions
        .map((a) => (a === 'resource.created' ? 'Creating a document' : 'Saving a document'))
        .join(' · ');
    case 'deepgram':
      return 'nova-3 · ' + r.speech;
    case 'box':
      return 'Personal account ending ' + r.account.slice(-4) + ' · root_readwrite';
    case 'pinecone':
      return r.kind === 'vectors'
        ? 'Private namespace · llama-text-embed-v2'
        : 'Private namespace · document search';
    case 'llm':
      return r.model;
  }
}
export function endpoints(r: ReviewedRoute, environment: string) {
  switch (r.role) {
    case 'workos':
      return ['/audit_logs/events'];
    case 'box':
      return ['/2.0/folders', '/2.0/folders/*', '/2.0/files/*', '/api/2.0/files/content'];
    case 'deepgram':
      return ['/v1/listen', '/v1/speak'];
    case 'pinecone': {
      const index = '/indexes/' + r.index;
      return r.kind === 'documents'
        ? ['upsert', 'fetch', 'search', 'delete'].map(
            (s) => index + '/namespaces/user:' + environment + '/documents/' + s,
          )
        : [
            '/embed',
            index + '/vectors/upsert',
            index + '/vectors/fetch',
            index + '/vectors/delete',
            index + '/query',
          ];
    }
    case 'llm':
      return [
        {
          openrouter: '/api/v1/chat/completions',
          openai: '/v1/chat/completions',
          anthropic: '/v1/messages',
          'google-gemini': '/v1beta/models/' + r.model + ':generateContent',
        }[r.provider],
      ];
  }
}
