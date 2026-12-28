import { fingerprint } from '../storage/preparation.js';
import { readServiceJson } from './response.js';
import { z } from 'zod';
import { type SpritesConnectorClient, requireSuccess } from './gateway.js';

const memoryKind = z.enum([
  'symptom_episode',
  'relief_outcome',
  'lab_finding',
  'pregnancy_note',
  'conversation_summary',
]);
type MemoryKind = z.infer<typeof memoryKind>;
type Metadata = { recordedDate: string; [key: string]: string | number | boolean };
export type Memory = {
  profileId: string;
  document?: boolean;
  id: string;
  kind: MemoryKind;
  text: string;
  metadata: Metadata;
};
export type MemoryCitation = {
  id: string;
  kind: MemoryKind;
  recordedDate: string;
  snippet: string;
  score: number;
};
type Recall = { profileId: string; queryText: string; topK?: number; filterKind?: MemoryKind };

const fields = z.object({
  kind: memoryKind,
  text: z.string(),
  recordedDate: z.iso.date(),
  revision: z.int().positive().optional(),
  proof: z.string().optional(),
  purpose: z.string().optional(),
  representation: z.int().optional(),
});
const documents = z.object({
  namespace: z.string().optional(),
  matches: z.array(fields.extend({ _id: z.string(), _score: z.number() })),
});
const vectors = z.object({
  namespace: z.string().optional(),
  matches: z.array(z.object({ id: z.string(), score: z.number(), metadata: fields })),
});

function namespaceFor(profileId: string) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(profileId)) throw new Error('Invalid profile identifier');
  return 'user:' + profileId;
}

function similarity(a: string, b: string) {
  const tokenize = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu)
        ?.filter((w) => w.length > 2) ?? [],
    );
  const x = tokenize(a),
    y = tokenize(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared / Math.sqrt(Math.max(1, x.size * y.size));
}

export class PineconeMemoryClient {
  private writes = new Map<string, Promise<void>>();
  get routing() {
    return fingerprint(
      this.ownerNamespace,
      this.gateway.config.HERSPACE_PINECONE_CONN_ID,
      this.gateway.config.HERSPACE_PINECONE_INDEX,
      this.gateway.config.HERSPACE_PINECONE_INDEX_KIND,
    );
  }
  private local = globalThis.__HERSPACE_DEV__ ? new Map<string, Map<string, Memory>>() : undefined;
  constructor(
    private gateway: SpritesConnectorClient,
    private readonly ownerNamespace?: string,
  ) {}
  get preview() {
    return this.gateway.preview;
  }
  private namespace(profileId: string) {
    if (!globalThis.__HERSPACE_DEV__ && (profileId !== 'owner' || !this.ownerNamespace))
      throw new Error('A verified owner is required.');
    return namespaceFor(this.ownerNamespace ?? profileId);
  }
  private get prefix() {
    return '/indexes/' + this.gateway.config.HERSPACE_PINECONE_INDEX;
  }
  private get useVectors() {
    return this.gateway.config.HERSPACE_PINECONE_INDEX_KIND === 'vectors';
  }

  private async post(
    path: string,
    data: object,
    preview?: () => Response,
    beforeSend?: () => void,
  ) {
    return requireSuccess(
      'pinecone',
      await this.gateway.request({
        provider: 'pinecone',
        method: 'POST',
        path,
        beforeSend,
        body: JSON.stringify(data),
        headers: {
          'X-Pinecone-Api-Version': this.useVectors ? '2025-10' : '2026-10',
          'Content-Type': 'application/json',
        },
        preview,
      }),
    );
  }

  private async embed(text: string, input_type: 'passage' | 'query') {
    const reply = await this.post(
      '/embed',
      {
        model: 'llama-text-embed-v2',
        parameters: { input_type, dimension: 1024, truncate: 'NONE' },
        inputs: [{ text }],
      },
      globalThis.__HERSPACE_DEV__
        ? () => {
            const bins = Array<number>(128).fill(0);
            for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
              const slot = [...word].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % bins.length, 0);
              bins[slot] = (bins[slot] ?? 0) + 1;
            }
            return Response.json({ data: [{ values: bins }] });
          }
        : undefined,
    );
    return z
      .object({
        data: z
          .array(
            z.object({
              values: z
                .array(z.number())
                .length(this.preview ? 128 : 1024)
                .refine((d) => this.preview || d.some((v) => v !== 0)),
            }),
          )
          .length(1),
      })
      .parse(await readServiceJson(reply, 512 * 1024)).data[0]!.values;
  }
  async upsertMemory(memory: Memory, beforeSend?: () => void) {
    const task =
      memory.document && this.gateway.consent
        ? this.gateway.consent.withDocument('document-memory', () =>
            this.upsert(memory, beforeSend),
          )
        : this.upsert(memory, beforeSend);
    this.writes.set(memory.id, task);
    try {
      await task;
    } finally {
      if (this.writes.get(memory.id) === task) this.writes.delete(memory.id);
    }
  }
  private async upsert(memory: Memory, beforeSend?: () => void) {
    this.gateway.consent?.require('memory');
    if (memory.document) this.gateway.consent?.require('document-memory');
    const namespace = this.namespace(memory.profileId);
    const metadata = { ...memory.metadata, kind: memory.kind, text: memory.text };
    fields.parse(metadata);
    const preview = globalThis.__HERSPACE_DEV__
      ? () => {
          const entries = this.local!.get(namespace) ?? new Map<string, Memory>();
          entries.set(memory.id, memory);
          this.local!.set(namespace, entries);
          return Response.json(this.useVectors ? { upsertedCount: 1 } : { upserted_count: 1 });
        }
      : undefined;
    let response: Response;
    if (this.useVectors) {
      response = await this.post(
        this.prefix + '/vectors/upsert',
        {
          namespace,
          vectors: [{ id: memory.id, values: await this.embed(memory.text, 'passage'), metadata }],
        },
        preview,
        beforeSend,
      );
    } else {
      response = await this.post(
        this.prefix + '/namespaces/' + namespace + '/documents/upsert',
        { documents: [{ ...metadata, _id: memory.id }] },
        preview,
        beforeSend,
      );
    }
    const ack = await readServiceJson(response, 65536);
    if (this.useVectors) z.object({ upsertedCount: z.literal(1) }).parse(ack);
    else z.object({ upserted_count: z.literal(1) }).parse(ack);
    if (globalThis.__HERSPACE_DEV__ && this.preview)
      this.gateway.consent?.remember(
        memory.id,
        memory.document,
        Number(memory.metadata.revision ?? 1),
      );
  }
  async removeAuthorizedSources(
    gateway: SpritesConnectorClient,
    environment: string,
    ids: string[],
  ) {
    if (
      this.ownerNamespace !== environment ||
      gateway.config !== this.gateway.config ||
      !ids.length
    )
      throw new Error('Check the cleanup binding.');
    const route = this.routing;
    await Promise.allSettled(ids.flatMap((id) => this.writes.get(id) ?? []));
    const verify = () => {
      if (this.routing !== route) throw new Error('The memory destination changed.');
    };
    verify();
    const namespace = namespaceFor(environment);
    const entries = globalThis.__HERSPACE_DEV__ ? this.local!.get(namespace) : undefined;
    const headers = {
      'X-Pinecone-Api-Version': this.useVectors ? '2025-10' : '2026-10',
      'Content-Type': 'application/json',
    };
    const prefix =
      this.prefix + (this.useVectors ? '/vectors' : '/namespaces/' + namespace + '/documents');
    for (let start = 0; start < ids.length; start += 50) {
      const batch = ids.slice(start, start + 50);
      const response = requireSuccess(
        'pinecone',
        await gateway.request({
          provider: 'pinecone',
          method: 'POST',
          path: prefix + '/delete',
          beforeSend: verify,
          headers,
          body: JSON.stringify(this.useVectors ? { namespace, ids: batch } : { ids: batch }),
          ...(globalThis.__HERSPACE_DEV__
            ? {
                preview: () => {
                  for (const id of batch) entries?.delete(id);
                  return Response.json({});
                },
              }
            : {}),
        }),
      );
      const sequence = response.headers.get('x-pinecone-request-lsn');
      await response.body?.cancel();
      if (response.status !== 200 && response.status !== 204) return 'blocked' as const;
      const query = new URLSearchParams({ namespace });
      for (const id of batch) query.append('ids', id);
      for (let pass = 0; pass < 2; pass++) {
        const check = requireSuccess(
          'pinecone',
          await gateway.request({
            provider: 'pinecone',
            method: this.useVectors ? 'GET' : 'POST',
            headers,
            path: prefix + '/fetch' + (this.useVectors ? '?' + query : ''),
            beforeSend: verify,
            body: this.useVectors
              ? undefined
              : JSON.stringify({ ids: batch, include_fields: ['revision'] }),
            ...(globalThis.__HERSPACE_DEV__
              ? {
                  preview: () => {
                    const remaining = Object.fromEntries(
                      batch.filter((id) => entries?.has(id)).map((id) => [id, {}]),
                    );
                    return Response.json({ namespace, documents: remaining, vectors: remaining });
                  },
                }
              : {}),
          }),
        );
        const result = z
          .object({
            namespace: z.literal(namespace),
            documents: z.record(z.string(), z.unknown()).optional(),
            vectors: z.record(z.string(), z.unknown()).optional(),
          })
          .parse(await readServiceJson(check, 512 * 1024));
        verify();
        const indexed = check.headers.get('x-pinecone-max-indexed-lsn');
        if (
          sequence &&
          indexed &&
          (!/^\d{1,25}$/.test(sequence) ||
            !/^\d{1,25}$/.test(indexed) ||
            BigInt(indexed) < BigInt(sequence))
        )
          return 'blocked' as const;
        const remaining = this.useVectors ? result.vectors : result.documents;
        if (!remaining || Object.keys(remaining).length) return 'blocked' as const;
      }
    }
    return globalThis.__HERSPACE_DEV__ && gateway.preview
      ? ('simulated-removed' as const)
      : ('verified-removed' as const);
  }

  async hasRevision(expected: Memory) {
    this.gateway.consent?.require('memory');
    const { id, profileId } = expected;
    const namespace = this.namespace(profileId);
    const included = { ...expected.metadata, kind: expected.kind, text: expected.text };
    const response = this.useVectors
      ? requireSuccess(
          'pinecone',
          await this.gateway.request({
            provider: 'pinecone',
            method: 'GET',
            path: this.prefix + '/vectors/fetch?' + new URLSearchParams({ ids: id, namespace }),
            headers: { 'X-Pinecone-Api-Version': '2025-10' },
          }),
        )
      : await this.post(this.prefix + '/namespaces/' + namespace + '/documents/fetch', {
          ids: [id],
          include_fields: Object.keys(included),
        });
    const json = await readServiceJson(response, 512 * 1024);
    const scope = z.object({ namespace: z.literal(namespace) });
    const item = z.record(z.string(), z.unknown());
    const results = this.useVectors
      ? scope
          .extend({
            vectors: z.record(z.string(), z.object({ id: z.string().optional(), metadata: item })),
          })
          .parse(json).vectors
      : scope.extend({ documents: z.record(z.string(), item) }).parse(json).documents;
    if (!Object.keys(results).length) return false;
    if (Object.keys(results).length !== 1 || !Object.hasOwn(results, id))
      throw new Error('Unexpected record.');
    const raw = results[id]!;
    const content = item.parse(this.useVectors ? raw.metadata : raw);
    if (
      (this.useVectors && raw.id !== undefined && raw.id !== id) ||
      ('_id' in content && content._id !== id) ||
      Object.entries(included).some(([key, value]) => content[key] !== value)
    )
      throw new Error('Memory content does not match this revision.');
    return true;
  }
  async recallMemories({
    profileId,
    queryText,
    topK = 5,
    filterKind,
  }: Recall): Promise<MemoryCitation[]> {
    if (this.gateway.consent && !this.gateway.consent.allows('memory')) return [];
    const namespace = this.namespace(profileId);
    z.int().min(1).max(50).parse(topK);
    const filter = filterKind ? { kind: { $eq: filterKind } } : undefined;
    const preview = globalThis.__HERSPACE_DEV__
      ? () => {
          const entries = [...(this.local!.get(namespace)?.values() ?? [])].filter(
            (m) => !filterKind || m.kind === filterKind,
          );
          const matches = entries
            .map((m) => ({
              _id: m.id,
              kind: m.kind,
              text: m.text,
              recordedDate: m.metadata.recordedDate,
              revision: m.metadata.revision,
              _score: similarity(m.text, queryText),
            }))
            .sort((a, b) => b._score - a._score || b.recordedDate.localeCompare(a.recordedDate))
            .slice(0, topK);
          return Response.json({
            namespace,
            matches: this.useVectors
              ? matches.map((m) => ({ id: m._id, score: m._score, metadata: m }))
              : matches,
          });
        }
      : undefined;
    const result = this.useVectors
      ? await this.searchVectors(namespace, queryText, topK, filter, preview)
      : documents.parse(
          await readServiceJson(
            await this.post(
              this.prefix + '/namespaces/' + namespace + '/documents/search',
              {
                score_by: [{ type: 'embed', fields: ['text'], query: queryText }],
                top_k: topK,
                filter,
                include_fields: [
                  'text',
                  'kind',
                  'recordedDate',
                  'revision',
                  'proof',
                  'purpose',
                  'representation',
                ],
              },
              preview,
            ),
            2 * 1024 * 1024,
          ),
        );
    if (
      (!globalThis.__HERSPACE_DEV__ || result.namespace !== undefined) &&
      result.namespace !== namespace
    )
      throw new Error('Memory namespace mismatch');
    return result.matches
      .flatMap((row) => {
        if (!this.gateway.consent) return [row];
        if (globalThis.__HERSPACE_DEV__ && this.preview)
          return this.gateway.consent.canRecall(row._id, false, row.revision ?? 1) ? [row] : [];
        const source = this.gateway.consent.resolveMemory(row);
        return source ? [{ ...row, _id: source }] : [];
      })
      .filter((row) => !filterKind || row.kind === filterKind)
      .sort((a, b) => b._score - a._score)
      .slice(0, topK)
      .map((row) => ({
        id: row._id,
        kind: row.kind,
        recordedDate: row.recordedDate,
        snippet: this.gateway.consent && !this.preview ? '' : row.text.slice(0, 240),
        score: row._score,
      }));
  }
  private async searchVectors(
    namespace: string,
    text: string,
    topK: number,
    filter: object | undefined,
    preview?: () => Response,
  ) {
    const response = await this.post(
      this.prefix + '/query',
      { namespace, vector: await this.embed(text, 'query'), topK, filter, includeMetadata: true },
      preview,
    );
    const result = vectors.parse(await readServiceJson(response, 2 * 1024 * 1024));
    return {
      namespace: result.namespace,
      matches: result.matches.map((row) => ({ ...row.metadata, _score: row.score, _id: row.id })),
    };
  }
}
