import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { pairFiles } from './brief-library.mjs';
import { boxAccount } from './box-harness.mjs';
import { planner } from './appointments-harness.mjs';
export async function destination(t, existing) {
  const v = existing ?? (await boxAccount(t));
  if (!existing) await v.choose();
  const { p, a, s, raw, apply, route, api, db } = v;
  const post = '/v1/gateway/box/' + route.connection + '/api/2.0/files/content';
  const disk = pairFiles(a.service.env.HERSPACE_DB_PATH);
  function configure(extra = {}) {
    raw.testPair = { account: route.account, post, api, ...extra };
    apply();
  }
  configure();
  const { post: brief, pick } = await planner(t, v);
  const keep = async (selection) => {
    const preview = await brief(
      selection ?? (await pick(null, [], undefined, ['How should I track changes?'])),
    );
    assert.equal(preview.status, 200, preview.body.error);
    const local = await brief(
      selection ?? (await pick(null, [], undefined, ['How should I track changes?'])),
      preview.body.previewId,
    );
    assert.equal(local.status, 200, local.body.error);
    return local.body;
  };
  const lookup = async (id) => {
    const r = await a.web.send('vault/records?id=' + id + '&includePdf=1');
    assert.equal(r.status, 200, r.body.error);
    return r.body;
  };
  const deliver = (file, approval = file.delivery?.offer?.approval, client = a.web) =>
    client.send('vault/visit-brief', {
      headers: approval ? { 'if-match': '"' + approval + '"' } : {},
      body: { saveToBox: true, previewId: file.record.id },
    });
  const writes = () => p.requests().filter((r) => r.path === post);
  async function remove(file) {
    const { id, revision } = file.record;
    const proof = await s.elevated(a, a.web, 'remove', randomUUID(), {
      type: 'entry',
      id,
      revision,
      cleanup: false,
    });
    return a.web.send('history/report/' + id, {
      method: 'DELETE',
      headers: { ...proof.headers, 'if-match': '"' + revision + '"' },
      body: { confirm: true, cleanup: false },
    });
  }
  return { ...v, keep, lookup, deliver, writes, remove, configure, post, disk, pick, db };
}
