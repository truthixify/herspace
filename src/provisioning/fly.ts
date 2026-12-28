import { wakeName, cadenceMinutes, timeoutSeconds } from '../personal/cadence.js';
import { serviceOrigin, authorityId, organization, pinnedImage } from './destination.js';
import { z } from 'zod';
import type { Allocation } from './ledger.js';

const settings = z.object({
  HERSPACE_ACCESS_DB_PATH: z.string().min(1),
  HERSPACE_PROCESSOR_MANIFEST: z.string().min(1).optional(),
  HERSPACE_SPRITES_ORG: organization,
  HERSPACE_OWNER_IMAGE: pinnedImage,
  HERSPACE_AUTHORITY_PUBLIC_KEY: z.string().regex(/^[a-zA-Z0-9_-]{59}$/),
  HERSPACE_SCHEDULER_PUBLIC_KEY: z.string().regex(/^[a-zA-Z0-9_-]{59}$/),
  SPRITES_PROVISION_TOKEN: z.string().regex(/^\S+$/),
  HERSPACE_IMAGE_AUTH: z
    .string()
    .regex(/^[a-zA-Z0-9+/]+=*$/)
    .optional(),
  HERSPACE_SPRITE_MONTHLY_CENTS: z.coerce.number().int().positive().max(100000000).optional(),
});
export function provisionSettings(env: NodeJS.ProcessEnv) {
  const result = settings.safeParse(env);
  if (
    !result.success ||
    Object.keys(env).some((k) =>
      /^(WORKOS_|HERSPACE_ACCESS_(?!DB_PATH)|HERSPACE_(?:AUTHORITY|SCHEDULER)_PRIVATE)/.test(k),
    ) ||
    env.SPRITE_ID ||
    env.SPRITE_NAME ||
    env.SPRITES_ROUTE_TOKEN ||
    env.HERSPACE_SURFACE
  )
    throw new Error(
      'Use isolated provisioning credentials, a pinned image and the public authority key.',
    );
  const input = result.data;
  const access = input.HERSPACE_AUTHORITY_PUBLIC_KEY;
  const scheduler = input.HERSPACE_SCHEDULER_PUBLIC_KEY;
  return { ...input, keyId: authorityId(access, scheduler) };
}
export type ProvisionSettings = ReturnType<typeof provisionSettings>;
export class ProvisionError extends Error {
  constructor(
    readonly reason: string,
    readonly delay = 0,
    readonly hold = false,
  ) {
    super('Allocation requires reconciliation.');
  }
}
const deny = (reason: string) => new ProvisionError(reason, 0, true);
const access = z.object({ auth: z.literal('sprite'), private_access: z.literal('admins') });
const service = z.object({
  exposure: z.literal('authenticated'),
  endpoint: z.object({ protocol: z.literal('http'), port: z.literal(8080) }),
  grants: z.array(z.unknown()).max(0).optional(),
  process: z
    .object({
      argv: z.array(z.string()).nullable().optional(),
      env: z.record(z.string(), z.string()).nullable().optional(),
      shell: z.string().nullable().optional(),
    })
    .nullish(),
});
const status = z.object({
  name: z.string(),
  id: z.string().min(1),
  organization: z.string(),
  backend: z.literal('sprites_2'),
  ref: z.string(),
  labels: z.array(z.string()),
  url: z.url(),
  url_settings: access,
  config: z.object({ image_url: z.string(), ephemeral_disk: z.literal(false).optional() }),
  status: z.enum(['cold', 'warm', 'running', 'suspended', 'deleting', 'error']),
  services: z.strictObject({ http: service }),
  spend_limit: z
    .object({
      amount_cents: z.int().nullish(),
      reached: z.boolean().optional(),
      month_spend_cents: z.int().nullish(),
      spend_estimated_at: z.string().nullish(),
    })
    .optional(),
});
const policy = z.object({
  rules: z.array(z.strictObject({ domain: z.literal('*'), action: z.literal('deny') })).length(1),
});
const bucket = z.object({
  sprite_ref: z.string().optional(),
  last_recorded_at: z.iso.datetime().nullable(),
  cpu_time_sec: z.number().nonnegative(),
  reserved_memory_byte_sec: z.number().nonnegative(),
  storage_byte_sec: z.number().nonnegative(),
  hot_storage_byte_sec: z.number().nonnegative(),
  network_ingress_bytes: z.number().nonnegative(),
  network_egress_bytes: z.number().nonnegative(),
});
const usage = z.object({
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  partial: z.boolean(),
  usage: z.array(bucket),
});
const execution = z.object({
  type: z.literal('exec'),
  exit_status: z.literal(0),
  truncated: z.literal(false).optional(),
  lossy: z.literal(false).optional(),
  stdout: z.string().max(2048),
});
const runtime = z.object({
  data: service.extend({ runtime: z.object({ ready: z.literal(true), running: z.literal(true) }) }),
});
type Sprite = z.infer<typeof status>;
const version = '2026-12-01';
const path = (a: Allocation) => '/sprites/' + encodeURIComponent(a.name);
const labels = (a: Allocation) => ['herspace-owner', 'allocation=' + a.job];
const privacy = { auth: 'sprite', private_access: 'admins' };
const ownerProgram = '/opt/herspace/owner.js';
const endpoint = { port: 8080, protocol: 'http' };
const environment = (a: Allocation, c: ProvisionSettings) => ({
  HERSPACE_SURFACE: 'personal',
  HERSPACE_DEMO_MODE: 'false',
  HERSPACE_CONNECTOR_MODE: 'live',
  HERSPACE_DB_PATH: '/data/herspace.db',
  HERSPACE_OWNER_ID: a.owner,
  HERSPACE_ENVIRONMENT_ID: a.environment,
  HERSPACE_AUTHORITY_PUBLIC_KEY: c.HERSPACE_AUTHORITY_PUBLIC_KEY,
  HERSPACE_SCHEDULER_PUBLIC_KEY: c.HERSPACE_SCHEDULER_PUBLIC_KEY,
  HERSPACE_SERVICE_END: new Date(a.end).toISOString(),
  HERSPACE_SPRITE_REF: a.name,
  HERSPACE_BIND_HOST: '0.0.0.0',
  PORT: '8080',
});
const wakeEnvironment = (a: Allocation, c: ProvisionSettings) => ({
  ...environment(a, c),
  HERSPACE_WAKE_ALLOCATION: a.job,
  HERSPACE_WAKE_RESERVE_CENTS: String(a.reserved),
});
const wakeRoute = (a: Allocation) => path(a) + '/automations/' + wakeName;
const time = z.iso.datetime({ offset: true }).nullish();
const scheduleResponse = z.object({
  data: z.object({
    id: z.string().min(1).max(128),
    name: z.literal(wakeName),
    enabled: z.boolean(),
    when: z.object({
      type: z.literal('cron'),
      timezone: z.literal('UTC'),
      expression: z.literal('*/' + cadenceMinutes + ' * * * *'),
    }),
    action: z.object({
      type: z.literal('exec'),
      after: z.literal('sleep_if_woken'),
      timeout: z.literal(timeoutSeconds),
      argv: z.array(z.string()),
    }),
    next_run_at: time,
    last_scheduled_at: time,
    last_triggered_at: time,
    last_finished_at: time,
    last_exit_code: z.int().nullish(),
    last_error: z.string().nullish(),
    last_skipped_at: time,
  }),
});
function wakeSpec(a: Allocation, c: ProvisionSettings) {
  const config = wakeEnvironment(a, c);
  const argv = [
    '/usr/bin/env',
    ...Object.entries(config).map(([key, value]) => key + '=' + value),
    '/usr/local/bin/node',
    ownerProgram,
    '--scheduled',
  ];
  return {
    enabled: true,
    when: { type: 'cron', timezone: 'UTC', expression: '*/' + cadenceMinutes + ' * * * *' },
    action: { type: 'exec', after: 'sleep_if_woken', timeout: timeoutSeconds, argv },
  };
}
function inspectWake(a: Allocation, c: ProvisionSettings, result: unknown) {
  const checked = scheduleResponse.safeParse(result);
  if (
    !checked.success ||
    JSON.stringify(checked.data.data.action.argv) !== JSON.stringify(wakeSpec(a, c).action.argv)
  )
    throw deny('unexpected_wake');
  const w = checked.data.data;
  return {
    id: w.id,
    enabled: w.enabled,
    next: w.next_run_at ?? null,
    scheduled: w.last_scheduled_at ?? null,
    triggered: w.last_triggered_at ?? null,
    finished: w.last_finished_at ?? null,
    exit: w.last_exit_code ?? null,
    failed: !!w.last_error || !!w.last_exit_code,
    skipped: w.last_skipped_at ?? null,
    checked: Date.now(),
  };
}
export type WakeObservation = ReturnType<typeof inspectWake>;
const processFor = (a: Allocation, c: ProvisionSettings) => ({
  argv: ['node', ownerProgram],
  cwd: '/opt/herspace',
  env: environment(a, c),
});
export function privateOrigin(address: string) {
  const origin = serviceOrigin(address);
  if (!origin) throw deny('private_url');
  return origin;
}
async function bounded(res: Response) {
  if (!res.body) throw new ProvisionError('empty_response');
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 1024 * 1024) throw new ProvisionError('large_response');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString('utf8');
}
export class FlyProvisioner {
  constructor(
    readonly config: ProvisionSettings,
    private transport: typeof fetch = fetch,
  ) {}
  private async request(route: string, method = 'GET', body?: object, ndjson = false) {
    const res = await this.transport('https://api.sprites.dev/v1' + route, {
      method,
      headers: {
        Authorization: 'Bearer ' + this.config.SPRITES_PROVISION_TOKEN,
        'Sprites-Api-Version': version,
        Accept: ndjson ? 'application/x-ndjson' : 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(method === 'GET' ? 10000 : 40000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      if (method === 'GET' && res.status === 404) return null;
      if (res.status === 429) {
        const wait = Number(res.headers.get('retry-after'));
        throw new ProvisionError(
          'provider_capacity',
          Number.isFinite(wait) && wait > 0 ? Math.min(wait * 1000, 86400000) : 60000,
        );
      }
      if (res.status === 401 || res.status === 403)
        throw new ProvisionError('provision_permission');
      if (res.status === 409) throw new ProvisionError('reconcile_conflict');
      if ([400, 422].includes(res.status)) throw new ProvisionError('configuration_rejected');
      throw new ProvisionError('provider_unavailable');
    }
    const raw = await bounded(res);
    if (ndjson)
      return raw
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    return JSON.parse(raw) as unknown;
  }
  async authorizeBox(state: string, redirect: string) {
    return this.request('/oauth/box/authorize', 'POST', {
      redirect_uri: redirect,
      state,
      scopes: 'root_readwrite',
    });
  }
  async exchangeBox(state: string, redirect: string, code: string) {
    return this.request('/oauth/box/callback', 'POST', {
      redirect_uri: redirect,
      state,
      code,
      access_policy: {},
    });
  }
  async boxAccess(
    id: string,
    policy: { sprite_labels: string[]; allowed_endpoints: string[] } | Record<string, never>,
  ) {
    if (!/^[\w-]{1,128}$/.test(id)) throw deny('unverified_connector');
    return this.request('/oauth/connections/' + id, 'PATCH', { access_policy: policy });
  }
  async connections() {
    return await this.request('/oauth/connections');
  }
  async inventory() {
    const list = z.object({
      org: z.object({ name: z.literal(this.config.HERSPACE_SPRITES_ORG) }),
      sprites: z.array(z.object({ name: z.string(), id: z.string(), labels: z.array(z.string()) })),
      has_more: z.boolean(),
      next_continuation_token: z.string().nullish(),
    });
    const found = new Map<string, string>();
    const tokens = new Set<string>();
    let cursor = '';
    do {
      const params = new URLSearchParams({ prefix: 'hs-', max_results: '25' });
      if (cursor) params.set('continuation_token', cursor);
      const page = list.parse(await this.request('/sprites?' + params));
      for (const item of page.sprites) {
        if (!item.labels.includes('herspace-owner')) continue;
        if (found.has(item.name)) throw new ProvisionError('inventory_changed');
        found.set(item.name, item.id);
      }
      if (!page.has_more) break;
      if (!page.next_continuation_token || tokens.has(page.next_continuation_token))
        throw new ProvisionError('inventory_incomplete');
      cursor = page.next_continuation_token;
      tokens.add(cursor);
    } while (cursor);
    return found;
  }
  async checkOrg(row: Allocation) {
    const result = z
      .object({ org: z.object({ name: z.string() }) })
      .parse(
        await this.request('/sprites?prefix=' + encodeURIComponent(row.name) + '&max_results=1'),
      );
    if (
      result.org.name !== this.config.HERSPACE_SPRITES_ORG ||
      row.organization !== result.org.name ||
      this.config.HERSPACE_OWNER_IMAGE !== row.image ||
      row.key_id !== this.config.keyId
    )
      throw deny('deployment_changed');
  }
  private validate(row: Allocation, value: unknown) {
    const found = status.safeParse(value);
    if (!found.success) throw deny('unconfirmed_isolation');
    const s = found.data;
    if (
      s.name !== row.name ||
      s.organization !== row.organization ||
      s.ref !== 'default/' + row.name ||
      s.config.image_url !== row.image ||
      !labels(row).every((label) => s.labels.includes(label)) ||
      (row.sprite && s.id !== row.sprite) ||
      (row.url && row.url !== privateOrigin(s.url))
    )
      throw deny('resource_changed');
    privateOrigin(s.url);
    if (s.status === 'deleting' || s.status === 'error')
      throw new ProvisionError('resource_not_ready');
    if (s.spend_limit?.reached) throw deny('spend_limit');
    return s;
  }
  async find(row: Allocation) {
    const item = await this.request(path(row));
    return item === null ? undefined : this.validate(row, item);
  }
  async create(row: Allocation) {
    const item = await this.request('/sprites', 'POST', {
      name: row.name,
      start: false,
      labels: labels(row),
      url_settings: privacy,
      config: {
        image_url: row.image,
        image_auth: this.config.HERSPACE_IMAGE_AUTH,
        ephemeral_disk: false,
        max_cpus: 1,
        max_ram_gb: 1,
        auto_idle: 'suspend',
        init: 'none',
      },
      services: { http: { endpoint, desired_state: 'stopped' } },
    });
    return this.validate(row, item);
  }
  async recordUsage(row: Allocation, sprite: Sprite) {
    // A bucket ending in the most recent five minutes is incomplete by definition.
    const end = new Date(Math.floor(Date.now() / 60000) * 60000 - 6 * 60000);
    const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
    if (end.getTime() === start.getTime()) start.setUTCDate(0);
    const query = new URLSearchParams({ start: start.toISOString(), end: end.toISOString() });
    const result = usage.parse(
      await this.request('/usage/' + encodeURIComponent(row.name) + '?' + query),
    );
    if (
      Date.parse(result.start) !== start.getTime() ||
      Date.parse(result.end) !== end.getTime() ||
      result.usage.some((b) => b.sprite_ref && b.sprite_ref !== sprite.ref)
    )
      throw deny('usage_mismatch');
    return {
      period: result.start,
      partial: result.partial,
      cents: sprite.spend_limit?.month_spend_cents ?? null,
      last:
        result.usage
          .map((b) => b.last_recorded_at)
          .filter((v) => v !== null)
          .sort()
          .at(-1) ?? null,
      data: { ...result, estimateAt: sprite.spend_limit?.spend_estimated_at ?? null },
    };
  }
  async secure(row: Allocation, sprite: Sprite) {
    const cap = this.config.HERSPACE_SPRITE_MONTHLY_CENTS;
    if (cap && cap > row.reserved) throw deny('budget_mismatch');
    if (cap && sprite.spend_limit?.amount_cents !== cap) {
      const changed = this.validate(
        row,
        await this.request(path(row), 'PUT', { spend_limit: { amount_cents: cap } }),
      );
      if (changed.spend_limit?.amount_cents !== cap) throw deny('policy_mismatch');
    }
    const url = path(row) + '/policy/network';
    if (!policy.safeParse(await this.request(url)).success) {
      await this.request(url, 'POST', { rules: [{ domain: '*', action: 'deny' }] });
      if (!policy.safeParse(await this.request(url)).success) throw deny('policy_mismatch');
    }
  }
  async wake(row: Allocation) {
    const value = await this.request(wakeRoute(row));
    return value === null ? undefined : inspectWake(row, this.config, value);
  }
  async registerWake(row: Allocation, check: () => void) {
    const found = await this.wake(row);
    if (found && !found.enabled) throw deny('wake_paused');
    check();
    const registered =
      found ??
      inspectWake(
        row,
        this.config,
        await this.request(wakeRoute(row), 'PUT', wakeSpec(row, this.config)),
      );
    const readback = await this.wake(row);
    if (
      !readback ||
      registered.id !== readback.id ||
      !readback.enabled ||
      !readback.next ||
      Date.parse(readback.next) < Date.now() - 60000 ||
      Date.parse(readback.next) > Date.now() + (cadenceMinutes + 1) * 60000
    )
      throw new ProvisionError('wake_unconfirmed', 60000);
    return readback;
  }
  async pauseWake(row: Allocation, id: string | null) {
    const found = await this.wake(row);
    if (!found) return;
    if (id !== null && found.id !== id) throw deny('wake_identity_changed');
    if (found.enabled)
      inspectWake(row, this.config, await this.request(wakeRoute(row), 'PUT', { enabled: false }));
    const checked = await this.wake(row);
    if (checked && (checked.id !== found.id || checked.enabled || checked.next))
      throw new ProvisionError('wake_pause_unconfirmed', 60000);
    return checked;
  }
  private async command(row: Allocation, argument: string) {
    const data = await this.request(
      path(row) + '/exec',
      'POST',
      {
        argv: ['node', ownerProgram, argument],
        env: wakeEnvironment(row, this.config),
        stream: false,
        max_output_bytes: 2048,
        timeout_ms: 20000,
      },
      true,
    );
    if (!Array.isArray(data) || !data.length) throw new ProvisionError('missing_report');
    const event = execution.parse(data.at(-1));
    const report = z
      .strictObject({
        owner: z.literal(row.owner),
        environment: z.literal(row.environment),
        schema: z.int().positive(),
        private: z.literal(true),
        empty: z.literal(true),
        ready: z.boolean(),
      })
      .parse(JSON.parse(event.stdout));
    if (report.ready !== (argument === '--check-service'))
      throw new ProvisionError('service_not_ready');
    return report;
  }
  async install(row: Allocation) {
    return await this.command(row, '--provision');
  }
  private matches(row: Allocation, svc: z.infer<typeof service>) {
    const required = processFor(row, this.config);
    return (
      svc.process &&
      !svc.process.shell &&
      JSON.stringify(svc.process.argv) === JSON.stringify(required.argv) &&
      Object.entries(required.env).every(([k, v]) => svc.process?.env?.[k] === v)
    );
  }
  async register(row: Allocation, sprite: Sprite) {
    const current = sprite.services.http;
    if (current.process && !this.matches(row, current)) throw deny('unexpected_service');
    if (!current.process) {
      this.validate(
        row,
        await this.request(path(row), 'PUT', {
          services: {
            http: {
              endpoint,
              desired_state: 'running',
              restart: 'always',
              process: processFor(row, this.config),
            },
          },
        }),
      );
    }
    const checked = runtime.safeParse(await this.request(path(row) + '/services/http'));
    if (!checked.success) throw new ProvisionError('service_starting');
    if (!this.matches(row, checked.data.data)) throw deny('unexpected_service');
    return await this.command(row, '--check-service');
  }
}
