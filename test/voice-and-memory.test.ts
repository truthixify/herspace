import { it, expect, describe, beforeEach, afterEach, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/storage/db.js';
import { repositories } from '../src/storage/repositories.js';
import { SpritesConnectorClient } from '../src/connectors/gateway.js';
import { DeepgramVoiceClient, audioLimit } from '../src/connectors/deepgram.js';
import { PineconeMemoryClient, type Memory } from '../src/connectors/pinecone.js';
import { liveSettings } from './fixtures.js';

let db: ReturnType<typeof openDatabase>;
beforeEach(() => {
  db = openDatabase(':memory:');
});
afterEach(() => db.close());

describe('voice', () => {
  it('rejects empty, non-audio and 10 MiB or larger inputs before transport', async () => {
    const transport = vi.fn<typeof fetch>();
    const voice = new DeepgramVoiceClient(
      new SpritesConnectorClient(loadConfig(liveSettings), db, transport),
    );
    for (const size of [0, audioLimit, audioLimit + 1])
      await expect(
        voice.transcribeAudio({ bytes: new Uint8Array(size), mimeType: 'audio/mp4' }),
      ).rejects.toThrow('under 10 MiB');
    await expect(
      voice.transcribeAudio({ bytes: new Uint8Array(2), mimeType: 'text/plain' }),
    ).rejects.toThrow('format');
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(['audio/m4a', 'audio/x-m4a', 'audio/mp4;codecs=mp4a.40.2'])(
    'keeps the original %s bytes with MP4 framing',
    async (mimeType) => {
      const bytes = Buffer.from('00000018667479704d344120000000004d34412069736f6d', 'hex');
      const transport = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json({
          metadata: { duration: 1 },
          results: {
            channels: [{ alternatives: [{ transcript: 'Fictional test', confidence: 1 }] }],
          },
        }),
      );
      const voice = new DeepgramVoiceClient(
        new SpritesConnectorClient(loadConfig(liveSettings), db, transport),
      );
      await voice.transcribeAudio({ bytes, mimeType });
      const options = transport.mock.calls[0]![1]!;
      expect(new Headers(options.headers).get('content-type')).toBe('audio/mp4');
      expect(options.body).toEqual(new Uint8Array(bytes));
    },
  );
  it('posts original bytes, extracts transcript metadata and uses buffered speech', async () => {
    const audio = Buffer.from('private clip');
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          metadata: { duration: 1.3 },
          results: {
            channels: [{ alternatives: [{ transcript: 'private transcript', confidence: 0.97 }] }],
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array(audio), { headers: { 'Content-Type': 'audio/mpeg' } }),
      );
    const voice = new DeepgramVoiceClient(
      new SpritesConnectorClient(loadConfig(liveSettings), db, transport),
    );
    const base = 'http://sprite.internal/v1/gateway/deepgram/voice-example';
    expect(
      await voice.transcribeAudio({
        bytes: audio,
        mimeType: 'audio/webm;codecs=opus',
        previewTranscript: 'ignore me',
      }),
    ).toEqual({ transcript: 'private transcript', durationSeconds: 1.3, confidence: 0.97 });
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe(base + '/v1/listen?model=nova-3&smart_format=true&punctuate=true');
    expect(init?.method).toBe('POST');
    expect(init?.body).toEqual(new Uint8Array(audio));
    expect(new Headers(init?.headers).get('content-type')).toBe('audio/webm');
    const speech = await voice.synthesizeSpeech({ text: 'private'.repeat(100) });
    expect(speech).toEqual({ audioBytes: audio, contentType: 'audio/mpeg' });
    expect(transport.mock.calls[1]![0]).toBe(base + '/v1/speak?model=aura-2-thalia-en');
    expect(JSON.parse(String(transport.mock.calls[1]![1]?.body)).text).toHaveLength(600);
    const traces = repositories(db).traces.list();
    expect(traces.map((t) => t.provider)).toEqual(['deepgram', 'deepgram']);
    expect(JSON.stringify(traces)).not.toContain('private');
  });
  it('marks preview calls and returns an explicit sample transcript and valid WAV', async () => {
    const voice = new DeepgramVoiceClient(new SpritesConnectorClient(loadConfig({}), db));
    expect(
      await voice.transcribeAudio({
        bytes: Buffer.from('sample'),
        mimeType: 'audio/wav',
        previewTranscript: 'Testing',
      }),
    ).toEqual({ transcript: 'Testing', confidence: 0, durationSeconds: 0 });
    const { contentType, audioBytes } = await voice.synthesizeSpeech({ text: 'Hello' });
    expect(contentType).toBe('audio/wav');
    expect(audioBytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(audioBytes.toString('ascii', 8, 12)).toBe('WAVE');
    expect(audioBytes.readUInt32LE(40)).toBe(audioBytes.length - 44);
    expect(
      repositories(db)
        .traces.list()
        .every((t) => t.outcome === 'preview_mock'),
    ).toBe(true);
  });
});

const memory: Memory = {
  profileId: 'amara',
  id: 'heat',
  kind: 'relief_outcome',
  metadata: { recordedDate: '2026-10-14', pain_before: 7, pain_after: 3 },
  text: 'A warm wrap helped with lower back cramps',
};
describe('memory', () => {
  it.each(['documents', 'vectors'])(
    'isolates replayable %s memories, filters, updates and ranks by relevance',
    async (kind) => {
      const client = new PineconeMemoryClient(
        new SpritesConnectorClient(loadConfig({ HERSPACE_PINECONE_INDEX_KIND: kind }), db),
      );
      await client.upsertMemory(memory);
      await client.upsertMemory({
        ...memory,
        id: 'other',
        kind: 'symptom_episode',
        text: 'Afternoon fatigue',
      });
      await client.upsertMemory({
        ...memory,
        profileId: 'nadia',
        text: 'Private prenatal appointment',
        kind: 'pregnancy_note',
      });
      const query = { profileId: 'amara', queryText: 'what helped my cramps?' };
      const result = await client.recallMemories(query);
      expect(result.map((m) => m.id)).toEqual(['heat', 'other']);
      expect(result[0]!.score).toBeGreaterThan(result[1]!.score);
      expect(JSON.stringify(result)).not.toContain('prenatal');
      expect(await client.recallMemories({ ...query, profileId: 'nadia' })).toEqual([
        expect.objectContaining({ kind: 'pregnancy_note' }),
      ]);
      expect(await client.recallMemories({ ...query, filterKind: 'symptom_episode' })).toHaveLength(
        1,
      );
      await client.upsertMemory({ ...memory, text: 'Stretching helped my cramps' });
      expect((await client.recallMemories({ ...query, topK: 1 }))[0]?.snippet).toBe(
        'Stretching helped my cramps',
      );
    },
  );
  it('uses the embedded document schema and rejects a wrong response namespace', async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ upserted_count: 1 }))
      .mockResolvedValueOnce(
        Response.json({
          namespace: 'user:amara',
          matches: [
            { _id: 'heat', _score: 0.9, ...memory.metadata, text: memory.text, kind: memory.kind },
          ],
        }),
      )
      .mockResolvedValueOnce(Response.json({ namespace: 'user:nadia', matches: [] }));
    const client = new PineconeMemoryClient(
      new SpritesConnectorClient(loadConfig(liveSettings), db, transport),
    );
    await client.upsertMemory(memory);
    const query = { profileId: 'amara', queryText: 'my cramps' };
    expect((await client.recallMemories(query))[0]).toEqual({
      id: 'heat',
      score: 0.9,
      snippet: memory.text,
      kind: memory.kind,
      recordedDate: '2026-10-14',
    });
    await expect(client.recallMemories(query)).rejects.toThrow('namespace mismatch');
    for (const [url, init] of transport.mock.calls) {
      expect(String(url)).toContain('/indexes/herspace-memory/namespaces/user:amara/documents/');
      expect(new Headers(init?.headers).get('X-Pinecone-Api-Version')).toBe('2026-10');
    }
    expect(JSON.parse(String(transport.mock.calls[0]![1]?.body)).documents[0]).toMatchObject({
      _id: 'heat',
      kind: 'relief_outcome',
      pain_after: 3,
    });
    expect(JSON.parse(String(transport.mock.calls[1]![1]?.body)).score_by[0]).toEqual({
      type: 'embed',
      fields: ['text'],
      query: 'my cramps',
    });
  });
  it('uses the reviewed document field for writing, confirming and finding the same revision', async () => {
    const namespace = 'user:amara';
    const stored = {
      _id: memory.id,
      chunk_text: memory.text,
      ...memory.metadata,
      kind: memory.kind,
    };
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ upserted_count: 1 }))
      .mockResolvedValueOnce(Response.json({ namespace, documents: { [memory.id]: stored } }))
      .mockResolvedValueOnce(Response.json({ namespace, matches: [{ ...stored, _score: 0.83 }] }))
      .mockResolvedValueOnce(
        Response.json({
          namespace,
          documents: { [memory.id]: { ...stored, chunk_text: 'Changed', text: memory.text } },
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          namespace,
          matches: [{ ...stored, _score: 1, chunk_text: undefined, text: memory.text }],
        }),
      );
    const config = loadConfig({ ...liveSettings, HERSPACE_PINECONE_DOCUMENT_FIELD: 'chunk_text' });
    const client = new PineconeMemoryClient(new SpritesConnectorClient(config, db, transport));
    const query = { profileId: memory.profileId, queryText: 'What helped?' };
    await client.upsertMemory(memory);
    await expect(client.hasRevision(memory, { accepted: true })).resolves.toBe(true);
    await expect(client.recallMemories(query)).resolves.toMatchObject([
      { id: memory.id, snippet: memory.text },
    ]);
    await expect(client.hasRevision(memory, { accepted: true })).rejects.toThrow();
    await expect(client.recallMemories(query)).rejects.toThrow();
    const bodies = transport.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies[0]).toEqual({ documents: [stored] });
    expect(bodies[2].score_by).toEqual([
      { type: 'embed', fields: ['chunk_text'], query: query.queryText },
    ]);
    for (const read of bodies.slice(1)) {
      expect(read.include_fields).toContain('chunk_text');
      expect(read.include_fields).not.toContain('text');
    }
    for (const [url, init] of transport.mock.calls) {
      expect(String(url)).toContain('/indexes/herspace-memory/namespaces/user:amara/documents/');
      expect(new Headers(init?.headers).get('X-Pinecone-Api-Version')).toBe('2026-10');
    }
    expect(client.routing).not.toEqual(
      new PineconeMemoryClient(new SpritesConnectorClient(loadConfig(liveSettings), db)).routing,
    );
  });
  it('embeds through Pinecone for standard vector indexes', async () => {
    const transport = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith('/embed')
        ? Response.json({ data: [{ values: [0.4, 0.1, ...Array<number>(1022).fill(0)] }] })
        : String(url).endsWith('/vectors/upsert')
          ? Response.json({ upsertedCount: 1 })
          : Response.json({ matches: [] }),
    );
    const client = new PineconeMemoryClient(
      new SpritesConnectorClient(
        loadConfig({ ...liveSettings, HERSPACE_PINECONE_INDEX_KIND: 'vectors' }),
        db,
        transport,
      ),
    );
    await client.upsertMemory(memory);
    await client.recallMemories({ profileId: 'amara', queryText: 'back' });
    expect(transport.mock.calls.map(([url]) => String(url).split('pinecone-example')[1])).toEqual([
      '/embed',
      '/indexes/herspace-memory/vectors/upsert',
      '/embed',
      '/indexes/herspace-memory/query',
    ]);
    const init = transport.mock.calls[3]![1];
    expect(new Headers(init?.headers).get('X-Pinecone-Api-Version')).toBe('2025-10');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      namespace: 'user:amara',
      vector: [0.4, 0.1, ...Array<number>(1022).fill(0)],
    });
  });
});
