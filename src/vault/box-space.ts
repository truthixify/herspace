import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { safeLabel } from './documents.js';
import { stamp } from '../connectors/assignment.js';
import { requireSuccess, type SpritesConnectorClient } from '../connectors/gateway.js';
import { HTTPError } from '../server/http.js';
import { excludedBox, unconfirmedBoxBytes, unconfirmedBoxName } from '../storage/history.js';

const id = z.string().regex(/^[1-9]\d{0,31}$/);
const item = z.object({ id: z.string(), type: z.string(), name: z.string().min(1) });
const privateEntry = item.extend({
  id,
  owned_by: z.object({ id }),
  parent: z.object({ id: z.string().regex(/^\d{1,32}$/) }),
  item_status: z.literal('active'),
  has_collaborations: z.literal(false),
  is_accessible_via_shared_link: z.literal(false),
  shared_link: z.null(),
});
const folder = privateEntry.extend({ type: z.literal('folder') });
const file = privateEntry.extend({
  type: z.literal('file'),
  name: z
    .string()
    .min(1)
    .max(255)
    .refine(safeLabel)
    .regex(/^[^\\/\x00-\x1f\x7f]+$/),
  size: z.int().nonnegative(),
  modified_at: z.iso.datetime({ offset: true }),
  file_version: z.object({ id }),
  sha1: z.string().regex(/^[a-f0-9]{40}$/i),
});
export type VerifiedFile = z.infer<typeof file>;
const fields =
  'id,name,type,parent,owned_by,item_status,shared_link,is_accessible_via_shared_link,has_collaborations';
const fileFields = fields + ',size,modified_at,file_version,sha1';
const page = z.object({
  entries: z.array(z.unknown()).max(1000),
  next_marker: z.string().min(1).max(2048).nullish(),
  total_count: z.int().nonnegative().optional(),
});
const location = z.object({
  root: id,
  records: id.nullable(),
  briefs: id.nullable(),
  revision: z.uuid(),
});
export type Location = z.infer<typeof location>;
const topic = z.enum(['records', 'briefs']);
type Topic = z.infer<typeof topic>;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const choice = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('create'),
    revision: hash,
    folders: z.array(topic).min(1).max(2),
  }),
  z.strictObject({
    action: z.literal('use'),
    revision: hash,
    root: id,
    records: id.nullable(),
    briefs: id.nullable(),
  }),
]);
const changed = () =>
  new HTTPError(
    409,
    'The Box folder or file changed. Review the current selection before continuing.',
  );
const wrong = () =>
  new HTTPError(
    403,
    'Box could not confirm private ownership. Use your original account and unshared HerSpace folders.',
  );
const unavailable = () =>
  new HTTPError(
    502,
    'Box did not confirm the listing. Try again or reconnect the original account.',
  );
const names = { records: 'Records', briefs: 'VisitBriefs' };
export async function boxJson(response: Response) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403)
      throw new HTTPError(403, 'Box needs permission. Reconnect the original account in Vault.');
    if (response.status === 404) throw changed();
    requireSuccess('box', response);
  }
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 4 * 1024 * 1024) throw unavailable();
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch (error) {
    if (error instanceof HTTPError) throw error;
    throw unavailable();
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
export class BoxSpace {
  constructor(
    private gateway: SpritesConnectorClient,
    private db: DatabaseSync,
  ) {}
  identity() {
    const identity = this.gateway.consent?.boxAccount();
    if (!identity) throw wrong();
    return identity;
  }
  location() {
    const { account, grant } = this.identity();
    const row = this.db
      .prepare("SELECT * FROM box_locations WHERE profile_id='owner' AND account=? AND grant_id=?")
      .get(account, grant);
    return row ? location.parse(row) : null;
  }
  check(snapshot: Location) {
    if (this.location()?.revision !== snapshot.revision) throw changed();
  }
  private async get(path: string) {
    return boxJson(
      await this.gateway.request({ provider: 'box', method: 'GET', path: '/2.0/' + path }),
    );
  }
  private async *entries(folderId: string, documents = false) {
    const seen = new Set<string>(),
      ids = new Set<string>();
    let marker: string | undefined;
    do {
      const query = new URLSearchParams({
        usemarker: 'true',
        limit: '200',
        fields: documents ? fileFields : 'id,name,type',
      });
      if (marker) query.set('marker', marker);
      const result = page.safeParse(await this.get('folders/' + folderId + '/items?' + query));
      if (!result.success) throw unavailable();
      const rows = result.data;
      for (const raw of rows.entries) {
        const parsed = item.safeParse(raw);
        if (!parsed.success || ids.has(parsed.data.id)) throw changed();
        ids.add(parsed.data.id);
        yield { row: parsed.data, raw };
      }
      marker = rows.next_marker ?? undefined;
      if (marker && (seen.has(marker) || !rows.entries.length || seen.size >= 500))
        throw unavailable();
      if (!marker && rows.total_count !== undefined && rows.total_count > ids.size)
        throw unavailable();
      if (marker) seen.add(marker);
    } while (marker);
  }
  async privateFolder(folderId: string, parent: string, name: string) {
    const value = folder.safeParse(
      await this.get('folders/' + id.parse(folderId) + '?fields=' + fields),
    );
    if (
      !value.success ||
      value.data.id !== folderId ||
      value.data.name !== name ||
      value.data.parent.id !== parent ||
      value.data.owned_by.id !== this.identity().account
    )
      throw wrong();
    return folderId;
  }
  private async find(parent: string, name: string) {
    let current: string | null = null;
    for await (const { row } of this.entries(parent)) {
      if (row.name.toLowerCase() !== name.toLowerCase()) continue;
      if (row.name !== name || row.type !== 'folder' || current || !id.safeParse(row.id).success)
        throw wrong();
      current = row.id;
    }
    return current ? this.privateFolder(current, parent, name) : null;
  }
  private async create(parent: string, name: string) {
    const response = await this.gateway.request({
      provider: 'box',
      method: 'POST',
      path: '/2.0/folders',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, parent: { id: parent } }),
    });
    if (response.status === 409) {
      await response.body?.cancel();
      throw changed();
    }
    const created = item.safeParse(await boxJson(response));
    if (
      !created.success ||
      created.data.type !== 'folder' ||
      created.data.name !== name ||
      !id.safeParse(created.data.id).success
    )
      throw changed();
    return this.privateFolder(created.data.id, parent, name);
  }
  async discover() {
    const identity = this.identity();
    const saved = this.location();
    const root = await this.find('0', 'HerSpace');
    const records = root ? await this.find(root, names.records) : null;
    const briefs = root ? await this.find(root, names.briefs) : null;
    const folders = { root, records, briefs };
    if (this.location()?.revision !== saved?.revision) throw changed();
    const valid =
      saved &&
      saved.root === root &&
      (!saved.records || saved.records === records) &&
      (!saved.briefs || saved.briefs === briefs);
    return {
      account: identity.account,
      folders,
      selected: valid ? saved : null,
      changed: !!saved && !valid,
      revision: stamp([identity, folders, saved]),
    };
  }
  async choose(input: unknown) {
    const selection = choice.parse(input);
    const info = await this.discover();
    if (info.revision !== selection.revision) throw changed();
    if (selection.action === 'create') {
      const root = info.folders.root ?? (await this.create('0', 'HerSpace'));
      for (const role of new Set(selection.folders)) {
        if (info.folders[role]) continue;
        await this.privateFolder(root, '0', 'HerSpace');
        await this.create(root, names[role]);
      }
      return this.discover();
    }
    const { root, records, briefs } = selection;
    if (
      root !== info.folders.root ||
      (!records && !briefs) ||
      (records && records !== info.folders.records) ||
      (briefs && briefs !== info.folders.briefs)
    )
      throw changed();
    const { account, grant } = this.identity();
    const revision = randomUUID();
    this.db
      .prepare(
        `INSERT INTO box_locations VALUES('owner',?,?,?,?,?,?,?) ON CONFLICT(profile_id) DO UPDATE SET
     account=excluded.account,grant_id=excluded.grant_id,revision=excluded.revision,root=excluded.root,
     records=excluded.records,briefs=excluded.briefs,checked_at=excluded.checked_at`,
      )
      .run(account, grant, revision, root, records, briefs, new Date().toISOString());
    const selected = { root, records, briefs, revision };
    return {
      ...info,
      selected,
      changed: false,
      revision: stamp([this.identity(), info.folders, selected]),
    };
  }
  async verify(role: Topic, original?: Location) {
    const selected = this.location();
    if (!selected || !selected[role])
      throw new HTTPError(409, 'Choose your private ' + names[role] + ' folder in Vault first.');
    if (original && selected.revision !== original.revision) throw changed();
    await this.privateFolder(selected.root, '0', 'HerSpace');
    const destination = await this.privateFolder(selected[role], selected.root, names[role]);
    this.check(selected);
    return { selected, destination };
  }
  private removed(file: VerifiedFile) {
    const { account } = this.identity();
    return (
      excludedBox(this.db, 'owner', unconfirmedBoxBytes(account, file.sha1, file.size)) ||
      excludedBox(this.db, 'owner', unconfirmedBoxName(account, file.name))
    );
  }
  async list(role: Topic, snapshot: Location, reserved: readonly string[] = []) {
    const { destination } = await this.verify(role, snapshot);
    const { account } = this.identity();
    const files: VerifiedFile[] = [];
    const unavailable: string[] = [];
    for await (const { row, raw } of this.entries(destination, true)) {
      const match = reserved.some(
        (name) => row.name.normalize('NFC').toLowerCase() === name.normalize('NFC').toLowerCase(),
      );
      if (
        row.type !== 'file' ||
        !id.safeParse(row.id).success ||
        excludedBox(this.db, 'owner', row.id)
      ) {
        if (match) throw changed();
        continue;
      }
      const f = file.safeParse(raw);
      if (!f.success || f.data.owned_by.id !== account || f.data.parent.id !== destination) {
        if (match) throw changed();
        unavailable.push(row.id);
        continue;
      }
      if (this.removed(f.data)) {
        if (match) throw changed();
        continue;
      }
      files.push(f.data);
    }
    this.check(snapshot);
    return { files, unavailable };
  }
  async confirm(role: Topic, snapshot: Location, expected: VerifiedFile) {
    const actual = await this.inspect(role, snapshot, expected.id);
    if (stamp(actual) !== stamp(expected)) throw changed();
    return actual;
  }
  async inspect(role: Topic, snapshot: Location, fileId: string) {
    const { destination } = await this.verify(role, snapshot);
    const result = file.safeParse(
      await this.get('files/' + id.parse(fileId) + '?fields=' + fileFields),
    );
    this.check(snapshot);
    if (
      !result.success ||
      result.data.owned_by.id !== this.identity().account ||
      result.data.parent.id !== destination ||
      result.data.id !== fileId ||
      excludedBox(this.db, 'owner', fileId) ||
      this.removed(result.data)
    )
      throw wrong();
    return result.data;
  }
}
