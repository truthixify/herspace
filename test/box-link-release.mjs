import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateServices } from './route-harness.mjs';
import { secret } from './identity-harness.mjs';
import { boxBroker } from './box-link-harness.mjs';
import { withPartners } from './partner-harness.mjs';
import { linkedBox } from '../src/provisioning/connections.ts';
async function browser(s, c) {
  const { body, status } = await c.send('box/status');
  assert.equal(status, 200);
  const started = await c.send('box/start', { body: { terms: body.terms } });
  assert.equal(started.status, 200);
  const open = '/api/box/open?ticket=' + started.body.ticket;
  const dest = await s.perform(open, { navigation: true });
  assert.equal(dest.status, 303);
  const url = new URL(dest.headers.location);
  assert.equal(url.origin, 'https://account.box.com');
  assert.equal(
    url.searchParams.get('redirect_uri'),
    s.config.HERSPACE_ACCESS_ORIGIN + '/api/box/callback',
  );
  assert.equal((await s.perform(open, { navigation: true })).status, 409);
  const cookie = dest.headers['set-cookie'][0].split(';')[0];
  const callback = '/api/box/callback?state=' + url.searchParams.get('state');
  const send = (q = '&code=' + secret(), value = cookie) =>
    s.perform(callback + q, { navigation: true, headers: { cookie: value } });
  return { send };
}
async function finish(s, c, deny = false) {
  const b = await browser(s, c);
  const response = await b.send(deny ? '&error=access_denied' : undefined);
  assert.equal(response.status, 303);
  const returned = new URL(response.headers.location);
  assert.equal(
    returned.origin,
    c.channel === 'web' ? s.config.HERSPACE_ACCESS_ORIGIN : s.config.HERSPACE_LINK_ORIGIN,
  );
  assert.match(returned.hash, /^#box-[\w-]{43}$/);
  return c.send('box/finish', { body: { reply: returned.hash.slice(5) } });
}

test('paired browser returns only to the starting device, confirms the account before admission and disconnects without a shared grant', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  const { web } = a,
    other = a.client('ios');
  const provider = await withPartners(s, a, []);
  assert.equal((await web.send('box/status')).body.type, 'unavailable');
  const { effects, terms } = await boxBroker(t, s);
  assert.equal((await s.perform('/api/box/status')).status, 401);
  assert.equal((await web.send('box/start', { body: { terms: '0'.repeat(64) } })).status, 409);
  const { send } = await browser(s, web);
  assert.equal((await send(undefined, '__Host-herspace_box=' + secret())).status, 409);
  const code = secret();
  const result = await send('&code=' + code);
  assert.equal(result.status, 303);
  assert.ok(!JSON.stringify(result).includes(code));
  assert.equal((await send()).status, 409);
  const reply = new URL(result.headers.location).hash.slice(5);
  assert.equal((await other.send('box/finish', { body: { reply } })).status, 409);
  const { body, status } = await web.send('box/finish', { body: { reply } });
  assert.equal(status, 200);
  assert.equal(body.account, effects.account);
  assert.equal(effects.connections[0].sprite_count, 0);
  assert.equal((await web.send('box/finish', { body: { reply } })).status, 409);
  const confirm = { body: { confirmation: body.confirmation } };
  assert.equal((await other.send('box/connect', confirm)).status, 409);
  assert.equal((await web.send('box/connect', confirm)).body.verified, true);
  assert.equal((await web.send('box/connect', confirm)).status, 409);
  const route = JSON.parse(linkedBox(s.ledger, a.row.job).route);
  assert.deepEqual(effects.connections[0].access_policy.sprite_labels, ['allocation=' + a.row.job]);
  assert.equal(route.account, body.account);
  assert.equal(route.review, terms.review);
  provider.write([route]);
  const policy = (await provider.decisions()).find((d) => d.purpose === 'box');
  assert.equal(policy.configured, true);
  assert.equal(policy.enabled, false);
  assert.equal((await provider.decide(policy)).status, 200);
  assert.equal((await other.send('box/disconnect', { body: {} })).body.verified, true);
  assert.equal(effects.connections[0].sprite_count, 0);
  const revoked = (await provider.decisions()).find((d) => d.purpose === 'box');
  assert.equal(revoked.configured, false);
  assert.equal(revoked.permission, 'withdrawn');
  assert.equal(revoked.enabled, false);
  assert.deepEqual(provider.requests(), []);
  const same = await finish(s, other);
  assert.equal(same.status, 200);
  assert.equal(
    (await other.send('box/connect', { body: { confirmation: same.body.confirmation } })).status,
    200,
  );
  assert.equal(linkedBox(s.ledger, a.row.job).version, 2);
  assert.equal((await provider.decisions()).find((d) => d.purpose === 'box').enabled, false);
  effects.account = '820022';
  assert.equal((await finish(s, other)).status, 409);
  assert.equal(effects.connections[1].sprite_count, 0);
  assert.equal(linkedBox(s.ledger, a.row.job).version, 2);
  const second = await s.account();
  effects.account = body.account;
  assert.equal((await finish(s, second.web)).status, 409);
  assert.equal(linkedBox(s.ledger, second.row.job), undefined);
});
test('cancelled, revoked, untrusted and uncertain Box handoffs leave no active receipt and no repeated exchange', async (t) => {
  const s = await privateServices(t),
    a = await s.account();
  const { web } = a;
  const { effects } = await boxBroker(t, s);
  assert.equal((await finish(s, web, true)).status, 409);
  assert.equal(effects.connections.length, 0);
  effects.wrongOrigin = true;
  const { terms } = (await web.send('box/status')).body;
  assert.equal((await web.send('box/start', { body: { terms } })).status, 503);
  effects.wrongOrigin = false;
  const device = a.client('android');
  const b = await browser(s, device);
  s.db
    .prepare('UPDATE managed_devices SET revoked=?,digest=NULL WHERE id=?')
    .run(Date.now(), device.id);
  assert.equal((await b.send()).status, 409);
  assert.equal(effects.connections.length, 0);
  const candidate = await finish(s, web);
  effects.loseReply = true;
  assert.equal(
    (await web.send('box/connect', { body: { confirmation: candidate.body.confirmation } })).status,
    503,
  );
  assert.equal(linkedBox(s.ledger, a.row.job).status, 'activating');
  assert.equal((await web.send('box/status')).body.pendingDisconnect, true);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM processor_inventory').get().n, 0);
  effects.loseReply = false;
  assert.equal((await web.send('box/disconnect', { body: {} })).status, 200);
  assert.equal(effects.connections[0].sprite_count, 0);
  assert.equal(effects.calls.filter((r) => r.endsWith('/callback')).length, 1);
});

test('a Fly-prefixed Box identity stays bound to the same numeric account across consent and inventory', async (t) => {
  const s = await privateServices(t);
  const a = await s.account();
  await withPartners(s, a, []);
  const { effects } = await boxBroker(t, s);
  effects.account = 'box_7310151';
  const { status, body } = await finish(s, a.web);
  assert.equal(status, 200);
  assert.equal(body.account, '7310151');
  assert.equal(effects.connections[0].sprite_count, 0);
  assert.equal(
    (await a.web.send('box/connect', { body: { confirmation: body.confirmation } })).status,
    200,
  );
  assert.equal(effects.connections[0].sprite_count, 1);
  effects.connections[0].provider_account_id = 'box_7310152';
  assert.equal((await a.web.send('box/disconnect', { body: {} })).status, 409);
  assert.equal(effects.connections[0].sprite_count, 1);
});
