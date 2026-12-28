import { createHash } from 'node:crypto';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';

export function pairFiles(path) {
  const file = path + '.test-vault';
  return {
    read: () => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []),
    write: (items) => writeFileSync(file, JSON.stringify(items), { mode: 0o600 }),
  };
}
export async function briefResponse(path, config, url, document, multipart) {
  const store = pairFiles(path);
  const items = store.read();
  if (url.pathname === config.post && document instanceof File) {
    const { name, parent } = JSON.parse(multipart.get('attributes'));
    if (parent.id !== '23' || document.name !== name)
      throw new Error('Unexpected folder or filename');
    if (items.some((i) => i.file.name.toLowerCase() === name.toLowerCase()))
      return Response.json({}, { status: 409 });
    const pdf = name.endsWith('.pdf');
    if (config.rejectMarkdown && !pdf) return Response.json({}, { status: 503 });
    const bytes = Buffer.from(await document.arrayBuffer());
    const id = String(301 + items.length);
    const file = {
      id,
      type: 'file',
      item_status: 'active',
      has_collaborations: false,
      shared_link: null,
      is_accessible_via_shared_link: false,
      owned_by: { id: config.account },
      parent,
      name,
      size: bytes.length,
      modified_at: new Date().toISOString(),
      file_version: { id: id + '1' },
      sha1: createHash('sha1').update(bytes).digest('hex'),
    };
    store.write([...items, { file, body: bytes.toString('base64'), mime: document.type }]);
    if (config.lose === (pdf ? 'pdf' : 'markdown'))
      throw new Error('Response interrupted after upload');
    return Response.json({ entries: [file] }, { status: 201 });
  }
  if (url.pathname === config.api + 'folders/23/items') {
    const entries = items.map((item) => item.file);
    return Response.json({ entries, total_count: entries.length });
  }
  for (const item of items) {
    const base = config.api + 'files/' + item.file.id;
    if (url.pathname === base) return Response.json(item.file);
    if (url.pathname === base + '/content') {
      if (url.searchParams.get('version') !== item.file.file_version.id)
        return Response.json({}, { status: 409 });
      const content = Buffer.from(item.body, 'base64');
      if (config.corrupt && item.file.name.endsWith(config.corrupt)) content[0] ^= 1;
      return new Response(content, {
        status: 200,
        headers: { 'content-length': String(content.length) },
      });
    }
  }
}
