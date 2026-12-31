import { z } from 'zod';
import type { PersonalGate, ProviderTerms } from '../access/sessions.js';
import { spriteGateway, type Config } from '../config.js';
import {
  auditRegion,
  connectorKey,
  endpoints,
  recipient,
  reviewedUse,
  routeDetails,
  scopeReceipt,
  stamp,
  type ReviewedRoute,
  type ScopeReceipt,
} from '../connectors/assignment.js';
import type { Binding } from './store.js';
import { HTTPError } from '../server/http.js';

const denied = () => new HTTPError(403, 'This connection is unavailable. Check Account & privacy.');
const active = z.object({
  id: z.string().optional(),
  connection_id: z.string().optional(),
  provider: z.string().optional(),
  gateway_base_url: z.string().optional(),
  needs_reauth: z.boolean().optional(),
  access: z.string().optional(),
});
const localList = z.object({ connections: z.array(active) });
export async function gatewayConnections(transport: typeof fetch = fetch) {
  const response = await transport(spriteGateway + '/list', {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(4000),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw denied();
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 1048576) throw denied();
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const list = localList.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const found = new Map<string, string>();
  for (const c of list.connections) {
    const match = c.gateway_base_url?.match(
      /^http:\/\/sprite\.internal\/v1\/gateway\/([\w-]+)\/([\w-]+)\/?$/,
    );
    const id = c.connection_id ?? c.id ?? match?.[2];
    const provider = c.provider ?? match?.[1];
    if (
      !id ||
      !provider ||
      (c.connection_id && c.id && c.connection_id !== c.id) ||
      (c.gateway_base_url && (!match || match[1] !== provider || match[2] !== id)) ||
      found.has(id)
    )
      throw denied();
    if (!c.needs_reauth) found.set(id, provider);
  }
  return found;
}

const control = z.strictObject({ receipt: scopeReceipt.nullable() });
type Providers = NonNullable<PersonalGate['providers']>;
function term(receipt: ScopeReceipt, r: ReviewedRoute): ProviderTerms {
  return {
    environment: receipt.assignment.environment,
    connection: r.connection,
    retention: r.retention,
    removal: r.removal,
    version: r.version,
    account: r.role === 'box' ? r.account : undefined,
    recipient: recipient(r),
    actions: r.role === 'workos' ? r.actions : undefined,
    detail: routeDetails(r),
    commitment: stamp([receipt.assignment.job, receipt.assignment.sprite, r]),
    reviewedUse: reviewedUse(receipt.assignment, r),
    checkedAt: new Date(receipt.observed).toISOString(),
    until: receipt.until,
  };
}
function configure(config: Config, roles: ReviewedRoute[], owner: string) {
  const voice = roles.find((r) => r.role === 'deepgram');
  const model = roles.find((r) => r.role === 'llm');
  const memory = roles.find((r) => r.role === 'pinecone');
  const audit = roles.find((r) => r.role === 'workos');
  config.HERSPACE_BOX_CONN_ID = roles.find((r) => r.role === 'box')?.connection;
  config.HERSPACE_DEEPGRAM_CONN_ID = voice?.connection;
  if (voice) config.HERSPACE_DEEPGRAM_TTS_MODEL = voice.speech;
  config.HERSPACE_PINECONE_CONN_ID = memory?.connection;
  if (memory) {
    config.HERSPACE_PINECONE_INDEX = memory.index;
    config.HERSPACE_PINECONE_INDEX_KIND = memory.kind;
    config.HERSPACE_PINECONE_DOCUMENT_FIELD = memory.textField ?? 'text';
  }
  config.HERSPACE_LLM_CONN_ID = model?.connection;
  config.HERSPACE_LLM_MODEL = model?.model;
  config.HERSPACE_LLM_DOWNSTREAM = model?.downstream;
  if (model) config.HERSPACE_LLM_PROVIDER = model.provider;
  config.HERSPACE_WORKOS_CONN_ID = audit?.connection;
  config.HERSPACE_WORKOS_ORG_ID = audit?.organization;
  config.HERSPACE_WORKOS_USER_ID = audit ? stamp(['audit', owner, audit.organization]) : undefined;
}
export class OwnerProviders {
  private receipt?: ScopeReceipt;
  private terms: Providers = {};
  private retryAt = 0;
  private last = 0;
  private applying: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  onChange?: () => void;
  private revision() {
    return stamp(
      Object.entries(this.providers).map(([role, policy]) => [
        role,
        policy?.commitment,
        policy?.gatewayProvider,
      ]),
    );
  }
  constructor(
    private binding: Binding,
    private config: Config,
    private transport: typeof fetch = fetch,
  ) {
    configure(config, [], binding.owner);
  }
  get providers() {
    return this.receipt && this.receipt.until > Date.now() ? this.terms : {};
  }
  get current() {
    return !this.waiting &&
      this.receipt &&
      this.receipt.until > Date.now() &&
      (!this.retryAt || this.retryAt > Date.now())
      ? stamp(this.receipt)
      : undefined;
  }
  async cleanup(receipt: ScopeReceipt, sealed: () => boolean) {
    const current = this.receipt;
    if (current && current.sequence === receipt.sequence) {
      const only = {
        ...current,
        assignment: {
          ...current.assignment,
          roles: current.assignment.roles.filter((r) => r.role === 'pinecone'),
        },
      };
      if (stamp(only) !== stamp(receipt)) throw denied();
      await this.apply({ receipt: current }, sealed);
    } else await this.apply({ receipt }, sealed);
    if (!sealed() || !this.providers.pinecone) throw denied();
  }
  apply(input: unknown, active: () => boolean) {
    this.waiting++;
    const work = this.applying
      .then(async () => {
        const prior = this.revision();
        const next = await this.refresh(input, active);
        if (prior !== this.revision()) this.onChange?.();
        return next;
      })
      .finally(() => {
        this.waiting--;
      });
    this.applying = work.catch(() => undefined);
    return work;
  }
  private async refresh(input: unknown, active: () => boolean) {
    const { receipt } = control.parse(input);
    if (!active()) throw denied();
    if (!receipt) {
      this.receipt = undefined;
      this.terms = {};
      configure(this.config, [], this.binding.owner);
      return null;
    }
    const a = receipt.assignment;
    if (
      a.owner !== this.binding.owner ||
      a.environment !== this.binding.environment ||
      (process.env.SPRITE_ID && a.sprite !== process.env.SPRITE_ID) ||
      receipt.sequence < this.last ||
      receipt.observed > Date.now() + 5000 ||
      receipt.until <= Date.now() ||
      (receipt.sequence === this.last && stamp(receipt) !== stamp(this.receipt)) ||
      this.config.HERSPACE_GATEWAY_BASE_URL !== spriteGateway
    )
      throw denied();
    if (
      this.receipt &&
      stamp(this.receipt) === stamp(receipt) &&
      (!this.retryAt || this.retryAt > Date.now())
    )
      return stamp(receipt);
    this.last = receipt.sequence;
    for (const key of Object.keys(this.terms) as ReviewedRoute['role'][]) {
      const next = a.roles.find((r) => r.role === key);
      if (!next || term(receipt, next).commitment !== this.terms[key]?.commitment)
        delete this.terms[key];
    }
    this.retryAt = 0;
    const approved: ReviewedRoute[] = [];
    const terms: Providers = {};
    if (a.roles.length) {
      const list = await gatewayConnections(this.transport).catch(() => undefined);
      if (!active() || receipt.until <= Date.now()) throw denied();
      if (list) {
        for (const route of a.roles) {
          const gatewayProvider = list.get(route.connection);
          if (
            gatewayProvider === connectorKey(route, gatewayProvider) &&
            (route.role !== 'workos' || auditRegion(process.env))
          ) {
            approved.push(route);
            terms[route.role] = { ...term(receipt, route), gatewayProvider };
          }
        }
      }
      if (approved.length !== a.roles.length) this.retryAt = Date.now() + 15000;
    }
    this.receipt = receipt;
    configure(this.config, approved, a.owner);
    this.terms = terms;
    return stamp(receipt);
  }
  async check(role: ReviewedRoute['role'], provider: string, connection: string, path: string) {
    const review = this.receipt;
    const r = review?.assignment.roles.find((r) => r.role === role);
    const approved = this.providers[role];
    if (
      !review ||
      !approved ||
      !r ||
      approved.gatewayProvider !== provider ||
      connectorKey(r, provider) !== provider ||
      r.connection !== connection ||
      !endpoints(r, this.binding.environment).some((p) =>
        p.endsWith('*') ? path.startsWith(p.slice(0, -1)) : path === p,
      )
    )
      throw denied();
    const list = await gatewayConnections(this.transport).catch(() => undefined);
    if (list?.get(connection) !== provider) {
      if (this.receipt === review) {
        delete this.terms[role];
        this.onChange?.();
        this.retryAt = Date.now() + 15000;
      }
      throw denied();
    }
    const recheck = () => {
      if (
        this.providers[role]?.gatewayProvider !== provider ||
        this.providers[role]?.commitment !== approved.commitment
      )
        throw denied();
    };
    recheck();
    return recheck;
  }
}
