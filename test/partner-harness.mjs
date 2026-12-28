import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { connectorKey, endpoints } from '../src/connectors/assignment.ts';
import { checkConnections, manifest } from '../src/provisioning/connections.ts';
export function rolesFor(s) {
  const base = () => ({
    review: randomUUID(),
    connection: 'conn_' + randomUUID(),
    version: 1,
    connectionUpdated: new Date(Date.now() - 30000).toISOString(),
    approvedAt: new Date(Date.now() - 10000).toISOString(),
    expiresAt: new Date(Date.now() + 24 * 3600000).toISOString(),
    retention: 'Isolated test retention.',
    removal: 'Isolated test removal.',
  });
  return [
    { ...base(), role: 'deepgram', speech: 'aura-2-thalia-en' },
    { ...base(), role: 'box', account: '8120303' },
    { ...base(), role: 'llm', provider: 'openai', model: 'isolated-model' },
    { ...base(), role: 'pinecone', index: 'private-index', kind: 'documents' },
    {
      ...base(),
      role: 'workos',
      actions: ['resource.created', 'resource.saved'],
      organization: s.config.WORKOS_ORG_ID,
    },
  ];
}
export function grants(row, roles) {
  const { environment, owner, sprite, job } = row;
  return { environment, owner, sprite, job, roles };
}
export function directoryFor(a) {
  return a.roles.map((r) => ({
    id: r.connection,
    provider: connectorKey(r),
    sprite_count: 1,
    updated_at: r.connectionUpdated,
    connection_type: r.role === 'box' ? 'oauth' : 'api_key',
    provider_account_id: r.account ?? null,
    provider_info: r.role === 'workos' ? { base_api_url: 'https://api.workos.com' } : {},
    scopes: r.role === 'box' ? 'root_readwrite' : null,
    access_policy: {
      sprite_labels: ['allocation=' + a.job],
      allowed_endpoints: endpoints(r, a.environment),
    },
  }));
}
export async function qualify(s, assignments, connections = assignments.flatMap(directoryFor)) {
  const organization = s.settings.HERSPACE_SPRITES_ORG;
  const review = manifest.parse({ organization, assignments });
  const fly = {
    config: { HERSPACE_SPRITES_ORG: organization },
    connections: async () => ({ connections }),
    checkOrg: async (row) => {
      if (row.organization !== organization) throw new Error('Check organization');
    },
    find: async (row) => ({ id: row.sprite, labels: ['herspace-owner', 'allocation=' + row.job] }),
  };
  return checkConnections(s.ledger, fly, review);
}
export async function withPartners(s, a, roles = rolesFor(s)) {
  const file = a.service.env.HERSPACE_DB_PATH;
  s.config.routes.auditOrganization = s.config.WORKOS_ORG_ID;
  const settings = grants(a.row, roles);
  const write = (enabled = settings.roles, replies = {}, restricted = []) => {
    const connections = enabled.map((r) => ({
      id: r.connection,
      provider: connectorKey(r),
      gateway_base_url: 'http://sprite.internal/v1/gateway/' + connectorKey(r) + '/' + r.connection,
    }));
    writeFileSync(
      file + '.next-routes',
      JSON.stringify({ list: { connections, restricted }, replies }),
      { mode: 0o600 },
    );
    renameSync(file + '.next-routes', file + '.routes');
  };
  const requests = () =>
    existsSync(file + '.requests')
      ? readFileSync(file + '.requests', 'utf8')
          .trim()
          .split('\n')
          .map((r) => JSON.parse(r))
      : [];
  const decisions = async () => (await a.web.send('consents')).body.consents;
  const decide = (item, granted = true) =>
    a.web.send('consents/' + item.purpose, {
      method: 'PUT',
      body: { version: item.version, approval: item.approval, granted },
    });
  write();
  await a.service.stop();
  a.service.env.SPRITE_REGION = 'ord';
  a.service.env.NODE_OPTIONS =
    '--import=' + new URL('./partner-transport.mjs', import.meta.url).href;
  await a.service.start();
  return { settings, write, requests, decide, decisions, roles };
}
