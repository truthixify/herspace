import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { provisionSettings, FlyProvisioner } from '../src/provisioning/fly.ts';
import { advance } from '../src/provisioning/coordinator.ts';
import { ownerHarness } from './owner-harness.mjs';
import { secret } from './identity-harness.mjs';

export function provider(config, mode = {}) {
  const resources = new Map();
  const calls = [];
  let posts = 0;
  const fetch = async (value, init) => {
    const u = new URL(value);
    const method = init.method;
    const path = u.pathname.slice(3);
    assert.equal(init.redirect, 'error');
    assert.equal(u.origin, 'https://api.sprites.dev');
    assert.equal(init.headers['Sprites-Api-Version'], '2026-12-01');
    assert.equal(init.headers.Authorization, 'Bearer ' + config.SPRITES_PROVISION_TOKEN);
    const body = init.body && JSON.parse(init.body);
    assert.ok(!JSON.stringify(body ?? {}).includes(config.SPRITES_PROVISION_TOKEN));
    calls.push([method, path, body]);
    if (path === '/sprites' && method === 'GET')
      return Response.json({
        org: { name: mode.org ?? config.HERSPACE_SPRITES_ORG },
        sprites: [...resources.values()],
        has_more: false,
        next_continuation_token: null,
      });
    if (path === '/sprites' && method === 'POST') {
      posts++;
      if (mode.full) return new Response(null, { status: 429, headers: { 'retry-after': '60' } });
      if (mode.lost) throw new TypeError('connection lost');
      const { name } = body;
      const item = {
        name,
        ref: 'default/' + name,
        id: 'sprite-' + randomUUID(),
        organization: config.HERSPACE_SPRITES_ORG,
        url: 'https://' + name + '.sprites.app/',
        backend: 'sprites_2',
        labels: body.labels,
        config: body.config,
        status: 'cold',
        services: {
          http: { ...body.services.http, exposure: mode.exposure ?? 'authenticated', grants: [] },
        },
        url_settings: body.url_settings,
        policy: { rules: [] },
        spend_limit: { amount_cents: null, month_spend_cents: 0 },
      };
      if (resources.has(name)) return new Response(null, { status: 409 });
      resources.set(name, item);
      if (mode.interrupt) throw new TypeError('lost after create');
      if (mode.writeReceipt)
        return Response.json({ name, id: item.id, services: body.services }, { status: 201 });
      return Response.json(item, { status: 201 });
    }
    const [, kind, name, ...suffix] = path.split('/');
    const item = resources.get(name);
    if (!item) return new Response(null, { status: 404 });
    if (method === 'DELETE' && kind === 'sprites' && !suffix.length) {
      assert.equal(body, undefined);
      assert.ok(!item.automation?.enabled);
      if (!mode.keepDeleted) resources.delete(name);
      if (mode.lostDelete) throw new Error('Interrupted after deletion');
      return new Response(null, { status: 204 });
    }
    if (kind === 'usage')
      return Response.json({
        start: u.searchParams.get('start'),
        end: u.searchParams.get('end'),
        partial: !!mode.partial,
        usage: mode.usage ?? [],
      });
    if (suffix.join('/') === 'policy/network') {
      if (method === 'POST') item.policy = body;
      return Response.json(item.policy);
    }
    if (suffix.join('/') === 'services/http')
      return Response.json({
        data: { ...item.services.http, runtime: { running: true, ready: !mode.starting } },
      });
    if (suffix.join('/') === 'automations/herspace-prepare') {
      if (method === 'PUT') {
        item.automation = {
          id: randomUUID(),
          name: 'herspace-prepare',
          ...item.automation,
          ...body,
          next_run_at: body.enabled === false ? null : new Date(Date.now() + 600000).toISOString(),
        };
        if (mode.lostWake) {
          mode.lostWake = false;
          throw new TypeError('Response interrupted');
        }
      }
      if (!item.automation) return new Response(null, { status: 404 });
      return Response.json({ data: item.automation });
    }
    if (suffix.join('/') === 'exec') {
      const report = mode.execute
        ? await mode.execute(item, body)
        : {
            owner: body.env.HERSPACE_OWNER_ID,
            environment: body.env.HERSPACE_ENVIRONMENT_ID,
            schema: mode.schema ?? 30,
            update: body.env.HERSPACE_OWNER_UPDATE?.split('@sha256:')[1],
            private: true,
            empty: !mode.seed,
            ready: body.argv.at(-1) === '--check-service',
          };
      return new Response(
        JSON.stringify({ type: 'exec_status' }) +
          '\n' +
          JSON.stringify({ type: 'exec', exit_status: 0, stdout: JSON.stringify(report) }) +
          '\n',
      );
    }
    if (method === 'PUT') {
      if (body.spend_limit) item.spend_limit.amount_cents = body.spend_limit.amount_cents;
      if (body.services) item.services.http = { ...body.services.http, exposure: 'authenticated' };
      if (mode.writeReceipt) {
        assert.equal(init.headers.Accept, 'application/x-ndjson');
        const receipt = { name, type: 'sprite', id: mode.changedId ? randomUUID() : item.id };
        if (body.services && mode.extraGrant) item.services.http.grants = ['unexpected'];
        if (body.spend_limit && mode.ignoredCap) item.spend_limit.amount_cents = null;
        return new Response(
          JSON.stringify({ type: 'progress' }) + '\n' + JSON.stringify(receipt) + '\n',
        );
      }
    }
    return Response.json(item);
  };
  return {
    fly: new FlyProvisioner(config, fetch),
    resources,
    calls,
    get posts() {
      return posts;
    },
  };
}

export async function provisionOwner(t, s, subject, options = {}) {
  const reserved = s.ledger.lookup(subject);
  assert.equal(reserved.status, 'reserved');
  const service = await ownerHarness(t, { ...reserved, access: s.access, schedule: s.schedule });
  assert.equal(existsSync(service.env.HERSPACE_DB_PATH), false);
  const config = provisionSettings({
    HERSPACE_ACCESS_DB_PATH: s.config.HERSPACE_ACCESS_DB_PATH,
    HERSPACE_AUTHORITY_PUBLIC_KEY: s.access.publicKey,
    HERSPACE_SCHEDULER_PUBLIC_KEY: s.schedule.publicKey,
    HERSPACE_SPRITES_ORG: s.settings.HERSPACE_SPRITES_ORG,
    HERSPACE_OWNER_IMAGE: s.settings.HERSPACE_OWNER_IMAGE,
    SPRITES_PROVISION_TOKEN: secret(),
    HERSPACE_SPRITE_MONTHLY_CENTS: '100',
  });
  const commands = [];
  let offered;
  const transport = provider(config, {
    ...options,
    execute: async (item, body) => {
      const arg = body.argv.at(-1);
      commands.push(arg);
      assert.ok(['--provision', '--check-service'].includes(arg));
      const { PORT, HERSPACE_DB_PATH, HERSPACE_BIND_HOST, ...identity } = body.env;
      assert.deepEqual(
        [PORT, HERSPACE_DB_PATH, HERSPACE_BIND_HOST],
        ['8080', '/data/herspace.db', '0.0.0.0'],
      );
      for (const [k, v] of Object.entries({
        ...service.env,
        PORT,
        HERSPACE_DB_PATH,
        HERSPACE_BIND_HOST,
      }))
        assert.equal(body.env[k], v);
      assert.equal(identity.HERSPACE_WAKE_ALLOCATION, reserved.job);
      assert.equal(identity.HERSPACE_WAKE_RESERVE_CENTS, String(reserved.reserved));
      offered = body.env;
      Object.assign(service.env, identity);
      if (arg === '--check-service') {
        await service.start();
        s.targets.set(new URL(item.url).origin, service);
      }
      const result = service.run([arg]);
      assert.equal(result.status, 0);
      const report = JSON.parse(result.stdout);
      assert.equal(report.empty, true);
      return report;
    },
  });
  const row = await advance(s.ledger, transport.fly);
  assert.deepEqual(commands, ['--provision', '--check-service']);
  assert.equal(row.status, 'ready');
  assert.equal(transport.resources.size, 1);
  const scheduled = transport.resources.get(row.name).automation;
  assert.equal(scheduled.enabled, true);
  const argv = scheduled.action.argv;
  assert.deepEqual(argv.slice(-3), [
    '/usr/local/bin/node',
    '/opt/herspace/owner.js',
    '--scheduled',
  ]);
  assert.deepEqual(
    argv.slice(1, -3).sort(),
    Object.entries(offered)
      .map(([k, v]) => k + '=' + v)
      .sort(),
  );
  async function coldWake() {
    await service.stop();
    const before = Date.now();
    const wake = service.run([argv.at(-1)]);
    assert.equal(wake.status, 0);
    const db = new DatabaseSync(service.env.HERSPACE_DB_PATH, { readOnly: true });
    try {
      const result = db.prepare('SELECT * FROM wake_runs ORDER BY observed DESC LIMIT 1').get();
      assert.ok(
        result.scheduled <= result.observed &&
          result.observed >= before &&
          result.finished >= result.observed,
      );
      const prepared = db
        .prepare(
          "SELECT COUNT(*) AS n FROM preparations WHERE run=? AND status='prepared' AND destination='private-reminders' AND due<=? AND expires>? AND provider_budget_cents=0",
        )
        .get(result.id, result.finished, result.observed).n;
      assert.equal(result.prepared, prepared);
      assert.equal(result.state, prepared > 0 ? 'prepared' : 'idle');
      assert.equal(
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM preparations WHERE destination<>'private-reminders' OR provider_budget_cents<>0",
          )
          .get().n,
        0,
      );
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally {
      db.close();
    }
    await service.start();
  }
  return { row, service, coldWake, transport };
}
