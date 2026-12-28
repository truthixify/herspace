import { randomUUID } from 'node:crypto';
import { BoxLink } from '../src/provisioning/box-link.ts';
import { manifest } from '../src/provisioning/connections.ts';
import { serveLinks } from '../src/provisioning/box-worker.ts';
import { FlyProvisioner } from '../src/provisioning/fly.ts';
import assert from 'node:assert/strict';

export async function boxBroker(t, s) {
  const terms = {
    clientId: 'test_client_123',
    origin: s.config.HERSPACE_ACCESS_ORIGIN,
    review: randomUUID(),
    retention: 'Isolated connection only.',
    removal: 'Use the test account controls.',
    approvedAt: new Date(Date.now() - 5000).toISOString(),
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const config = {
    ...s.settings,
    keyId: s.config.routes.keyId,
    SPRITES_PROVISION_TOKEN: randomUUID(),
  };
  const effects = { connections: [], calls: [], account: '7111555' };
  const fly = new FlyProvisioner(config, async (address, opts) => {
    const path = new URL(address).pathname;
    effects.calls.push(path);
    assert.equal(new URL(address).origin, 'https://api.sprites.dev');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.headers.Authorization, 'Bearer ' + config.SPRITES_PROVISION_TOKEN);
    if (path === '/v1/oauth/connections')
      return Response.json({ connections: effects.connections });
    const data = JSON.parse(opts.body);
    if (path === '/v1/oauth/box/authorize') {
      assert.equal(data.scopes, 'root_readwrite');
      const q = new URLSearchParams({
        state: data.state,
        scope: data.scopes,
        redirect_uri: data.redirect_uri,
        client_id: terms.clientId,
        response_type: 'code',
      });
      return Response.json({
        authorize_url:
          (effects.wrongOrigin ? 'https://example.invalid' : 'https://account.box.com') +
          '/api/oauth2/authorize?' +
          q,
        state: data.state,
      });
    }
    if (path === '/v1/oauth/box/callback') {
      assert.deepEqual(data.access_policy, {});
      const prior = effects.connections.find((c) => c.provider_account_id === effects.account);
      const current = prior ?? {
        id: 'conn_' + randomUUID(),
        provider: 'box',
        connection_type: 'oauth',
        provider_account_id: effects.account,
        scopes: 'root_readwrite',
        updated_at: new Date().toISOString(),
        provider_info: {},
        sprite_count: 0,
        access_policy: {},
      };
      if (!prior) effects.connections.push(current);
      return Response.json({ connection: current }, { status: 201 });
    }
    const c = effects.connections.find((c) => path === '/v1/oauth/connections/' + c.id);
    assert.equal(opts.method, 'PATCH');
    assert.ok(c);
    c.access_policy = data.access_policy;
    c.sprite_count = c.access_policy.sprite_labels ? 1 : 0;
    c.updated_at = new Date().toISOString();
    if (effects.loseReply) throw Error('lost response');
    return Response.json({ connection: c });
  });
  fly.checkOrg = async (row) => assert.equal(row.organization, config.HERSPACE_SPRITES_ORG);
  fly.find = async (row) => ({ id: row.sprite, labels: ['allocation=' + row.job] });
  const read = () =>
    manifest.parse({ organization: config.HERSPACE_SPRITES_ORG, assignments: [], box: terms });
  const link = new BoxLink(s.ledger, fly, read);
  const server = await serveLinks(s.config.HERSPACE_ACCESS_DB_PATH, link);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  s.config.HERSPACE_BOX_LINK = 'enabled';
  return { terms, read, fly, effects };
}
