import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
export function indexed(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : [];
}

export function indexResponse(path, setup, url, options) {
  const store = setup.file;
  const body = options.body ? JSON.parse(options.body) : {};
  const records = indexed(store);
  const save = (values) => {
    const next = store + '.' + process.pid + '.writing';
    writeFileSync(next, JSON.stringify(values), { mode: 0o600 });
    renameSync(next, store);
  };
  const vectors = setup.kind === 'vectors';
  const namespace = vectors
    ? (body.namespace ?? url.searchParams.get('namespace'))
    : url.pathname.split('/namespaces/')[1]?.split('/')[0];
  const group = records.filter((r) => r.namespace === namespace);
  const responseScope = setup.mismatch ? 'user:another-owner' : namespace;
  const end = url.pathname.split('/').at(-1);
  if (end === 'embed') {
    if (setup.embedFailure) return Response.json({}, { status: setup.embedFailure });
    return Response.json({
      data: [
        { values: Array.from({ length: setup.dimension ?? 1024 }, (_, i) => (i === 1 ? 0.75 : 0)) },
      ],
    });
  }
  if (!namespace) throw new Error('Missing test namespace');
  if (end === 'upsert') {
    if (setup.refused) return Response.json({}, { status: setup.refused });
    const item = vectors ? body.vectors[0] : body.documents[0];
    const id = vectors ? item.id : item._id;
    const fields = vectors ? item.metadata : item;
    const remaining = records.filter((r) => r.namespace !== namespace || r.id !== id);
    save([...remaining, { id, namespace, fields }]);
    if (setup.lost) throw new Error('Reply lost after isolated commit');
    const count = setup.count ?? 1;
    return Response.json(vectors ? { upsertedCount: count } : { upserted_count: count });
  }
  if (end === 'fetch') {
    if (setup.fetchFailure) return Response.json({}, { status: setup.fetchFailure });
    const ids = vectors ? url.searchParams.getAll('ids') : body.ids;
    const values = {};
    for (const item of group) {
      if (!ids.includes(item.id) || setup.hidden) continue;
      const contents = { ...item.fields, ...setup.patch };
      const selected = vectors
        ? contents
        : Object.fromEntries(
            Object.entries(contents).filter(([k]) => body.include_fields.includes(k)),
          );
      values[item.id] = vectors ? { id: item.id, metadata: selected } : selected;
    }
    return Response.json({ namespace: responseScope, [vectors ? 'vectors' : 'documents']: values });
  }
  if (end === 'delete') {
    if (!setup.keep)
      save(records.filter((r) => r.namespace !== namespace || !body.ids.includes(r.id)));
    return Response.json({});
  }
  if (end === 'query' || end === 'search') {
    if (setup.searchFailure) return Response.json({}, { status: setup.searchFailure });
    const found =
      setup.matches ??
      (vectors && body.id
        ? group
            .filter(
              (row) =>
                row.id === body.id && row.fields.proof === body.filter?.proof?.$eq && !setup.hidden,
            )
            .map((row) => ({ ...row, fields: { ...row.fields, ...setup.patch } }))
        : group);
    const matches = found.map(({ id, fields, score = 0.9 }) =>
      vectors ? { id, score, metadata: fields } : { ...fields, _id: id, _score: score },
    );
    return Response.json({ namespace: responseScope, matches });
  }
  throw new Error('Unexpected isolated memory operation.');
}
