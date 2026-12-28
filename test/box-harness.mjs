import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { watchFile, unwatchFile, writeFileSync } from 'node:fs';
import { privateServices } from './route-harness.mjs';
import { withPartners, qualify } from './partner-harness.mjs';

export function library(route) {
  const api = '/v1/gateway/box/' + route.connection + '/2.0/';
  const meta = (id, name, parent) => ({
    id,
    name,
    type: 'folder',
    parent: { id: parent },
    item_status: 'active',
    owned_by: { id: route.account },
    has_collaborations: false,
    is_accessible_via_shared_link: false,
    shared_link: null,
  });
  const raw = {};
  const put = (name, body) => (raw[api + name] = { status: 200, body });
  const list = (id, entries) =>
    put('folders/' + id + '/items', { entries, total_count: entries.length });
  const root = meta('21', 'HerSpace', '0');
  const records = meta('22', 'Records', '21');
  const briefs = meta('23', 'VisitBriefs', '21');
  for (const f of [root, records, briefs]) put('folders/' + f.id, f);
  list('0', [root, meta('27', 'Other private items', '0')]);
  list('21', [records, briefs]);
  list('22', []);
  list('23', []);
  function document({
    text = 'Collected: 2026-06-08\nFerritin 28 ng/mL',
    id = '101',
    name = 'visit-note.txt',
    version = '1001',
  } = {}) {
    const bytes = Buffer.from(text);
    const file = {
      ...meta(id, name, '22'),
      type: 'file',
      size: bytes.length,
      modified_at: '2026-12-01T00:00:00Z',
      sha1: createHash('sha1').update(bytes).digest('hex'),
      file_version: { id: version },
    };
    put('files/' + id, file);
    const content = (raw[api + 'files/' + id + '/content?version=' + version] = {
      bytes: bytes.toString('base64'),
      status: 200,
    });
    return { file, content, bytes };
  }
  return { api, raw, put, list, root, records, briefs, document };
}
export async function boxAccount(t, access) {
  const s = access?.s ?? (await privateServices(t)),
    a = access?.a ?? (await s.account());
  const p = await withPartners(s, a);
  assert.equal((await qualify(s, [p.settings])).issues, 0);
  const consent = (await p.decisions()).find((c) => c.purpose === 'box');
  const route = p.roles.find((r) => r.role === 'box');
  const box = library(route);
  const apply = () => p.write(p.roles, box.raw);
  apply();
  const sync = () => a.web.send('vault/sync', { body: {} });
  const use = (view, patch = {}) =>
    a.web.send('vault/folders', {
      body: { action: 'use', revision: view.revision, ...view.folders, ...patch },
    });
  const choose = async (patch = {}) => {
    assert.equal((await p.decide(consent)).status, 200);
    const response = await sync();
    assert.equal(response.status, 200);
    assert.equal(response.body.selected, null);
    assert.equal(response.body.entries.length, 0);
    assert.ok(!JSON.stringify(response.body).includes('Other private items'));
    const result = await use(response.body, patch);
    assert.equal(result.status, 200);
    return result.body;
  };
  const load = (selection, client = a.web) => client.send('vault/import', { body: { selection } });
  const path = a.service.env.HERSPACE_DB_PATH;
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => db.close());
  function untilRequest(match) {
    const file = path + '.requests';
    return new Promise((resolve) => {
      const check = () => {
        if (p.requests().some(match)) {
          unwatchFile(file, check);
          resolve();
        }
      };
      watchFile(file, { interval: 20 }, check);
      check();
    });
  }
  return {
    s,
    a,
    db,
    route,
    p,
    consent,
    ...box,
    apply,
    sync,
    use,
    choose,
    load,
    untilRequest,
    untilDownload: () => untilRequest((r) => r.path.endsWith('/content')),
    proceed: () => writeFileSync(path + '.proceed', ''),
  };
}
