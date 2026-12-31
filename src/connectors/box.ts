import type { DatabaseSync } from 'node:sqlite';
import { boxJson, BoxSpace } from '../vault/box-space.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { uploadBytes, downloadBytes as maxDownload, sectionBytes } from '../vault/documents.js';
import { GatewayError, requireSuccess, type SpritesConnectorClient } from './gateway.js';
import { boxUploadPath } from './assignment.js';
import { sampleRecordPdf } from '../vault/pdf.js';

export const maxBoxUpload = uploadBytes;

const item = z.object({
  id: z.string().regex(/^\d+$/),
  name: z.string(),
  type: z.string(),
  modified_at: z.string().optional(),
});
type Item = z.infer<typeof item>;
type Upload = { folderId: string; filename: string; bytes: Uint8Array; contentType: string };

export class FileLimitError extends Error {}

class PreviewBox {
  private entries = new Map<string, Item[]>([
    ['0', [{ id: '1', name: 'HerSpace', type: 'folder' }]],
    [
      '1',
      [
        { id: '2', name: 'Records', type: 'folder' },
        { id: '3', name: 'VisitBriefs', type: 'folder' },
      ],
    ],
    ['2', []],
    ['3', []],
  ]);
  private files = new Map<string, Uint8Array>();
  constructor(private sample: 'lab' | 'ultrasound') {
    this.entries.get('2')!.push({
      id: '11',
      name: sample === 'lab' ? 'November blood panel.pdf' : 'Week 16 ultrasound.pdf',
      type: 'file',
    });
  }
  list(id: string) {
    return Response.json({ entries: this.entries.get(id) ?? [] });
  }
  async download(id: string) {
    const data = id === '11' ? await sampleRecordPdf(this.sample) : this.files.get(id);
    return data ? new Response(new Uint8Array(data)) : new Response(null, { status: 404 });
  }
  upload(input: Upload) {
    const digest = createHash('sha256')
      .update(input.folderId)
      .update(input.filename)
      .update(input.bytes)
      .digest();
    const id = '1' + digest.readBigUInt64BE().toString();
    const entry = { id, type: 'file', name: input.filename };
    if (!this.files.has(id)) this.entries.get(input.folderId)!.push(entry);
    this.files.set(entry.id, input.bytes);
    return Response.json({ entries: [entry] }, { status: 201 });
  }
}

function boxId(value: string) {
  if (!/^\d+$/.test(value)) throw new Error('Invalid Box ID');
  return value;
}

export class BoxVaultClient {
  private local?: PreviewBox;
  readonly space?: BoxSpace;
  constructor(
    private gateway: SpritesConnectorClient,
    sample: 'lab' | 'ultrasound' = 'lab',
    db?: DatabaseSync,
  ) {
    if (!globalThis.__HERSPACE_DEV__) {
      if (!db) throw new Error('Private storage is required.');
      this.space = new BoxSpace(gateway, db);
    }
    if (globalThis.__HERSPACE_DEV__ && gateway.preview) this.local = new PreviewBox(sample);
  }
  private async items(folderId: string) {
    const entries: Item[] = [];
    let total = 0;
    do {
      const offset = entries.length;
      const path = `/2.0/folders/${boxId(folderId)}/items` + (offset ? `?offset=${offset}` : '');
      const response = requireSuccess(
        'box',
        await this.gateway.request({
          provider: 'box',
          path,
          method: 'GET',
          ...(globalThis.__HERSPACE_DEV__ ? { preview: () => this.local!.list(folderId) } : {}),
        }),
      );
      const page = z
        .object({ entries: z.array(item), total_count: z.number().optional() })
        .parse(await response.json());
      entries.push(...page.entries);
      total = page.total_count ?? entries.length;
      if (!page.entries.length) break;
    } while (entries.length < total);
    return entries;
  }
  private async folder(parent: string, name: string) {
    const found = (await this.items(parent)).find(
      (row) => row.type === 'folder' && row.name === name,
    );
    if (found) return found.id;
    const response = await this.gateway.request({
      provider: 'box',
      path: '/2.0/folders',
      method: 'POST',
      body: JSON.stringify({ name, parent: { id: parent } }),
      headers: { 'Content-Type': 'application/json' },
    });
    if (response.status === 409) {
      const concurrent = (await this.items(parent)).find(
        (row) => row.type === 'folder' && row.name === name,
      );
      if (concurrent) return concurrent.id;
    }
    return item.parse(await requireSuccess('box', response).json()).id;
  }
  async folderFor(role: 'records' | 'briefs') {
    if (this.space) return (await this.space.verify(role)).destination;
    if (!globalThis.__HERSPACE_DEV__) throw new Error('Check the approved folder.');
    return (await this.ensureFolderStructure())[role];
  }
  async ensureFolderStructure() {
    if (!globalThis.__HERSPACE_DEV__) throw new Error('Choose a private folder first.');
    const root = await this.folder('0', 'HerSpace');
    return {
      records: await this.folder(root, 'Records'),
      briefs: await this.folder(root, 'VisitBriefs'),
    };
  }
  async listRecords(folderId: string) {
    return (await this.items(folderId)).filter(
      (row) => row.type === 'file' && /\.(pdf|md|txt)$/i.test(row.name),
    );
  }
  async downloadFile(fileId: string, version?: string, part?: { offset: number; total: number }) {
    const start = part?.offset ?? 0;
    const cap = part?.total ?? maxDownload;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(cap) ||
      start < 0 ||
      start >= cap ||
      cap > maxDownload
    )
      throw new FileLimitError('Box downloads cannot exceed 64 MiB.');
    const end = Math.min(start + sectionBytes, cap) - 1;
    const range = !!part && cap > sectionBytes;
    const response = await this.gateway.request({
      provider: 'box',
      method: 'GET',
      path:
        '/2.0/files/' + boxId(fileId) + '/content' + (version ? '?version=' + boxId(version) : ''),
      ...(range ? { headers: { range: 'bytes=' + start + '-' + end } } : {}),
      ...(globalThis.__HERSPACE_DEV__ ? { preview: () => this.local!.download(fileId) } : {}),
    });
    const interrupted = () => new GatewayError('box', 502);
    const reader = response.body?.getReader();
    try {
      requireSuccess('box', response);
      if (!reader) throw interrupted();
      const declared = response.headers.get('content-length');
      if (Number(declared) > maxDownload)
        throw new FileLimitError('Box downloads cannot exceed 64 MiB.');
      // Fetch decodes the stream, but Content-Length still measures the encoded response.
      const encoding = response.headers.get('content-encoding')?.trim().toLowerCase() ?? 'identity';
      const compressed = ['gzip', 'deflate', 'br'].includes(encoding);
      if (!compressed && encoding !== 'identity') throw interrupted();
      const contentRange = response.headers.get('content-range');
      if (response.status === 206) {
        if (!range || contentRange !== 'bytes ' + start + '-' + end + '/' + cap)
          throw interrupted();
      } else if (response.status !== 200 || start !== 0 || contentRange !== null)
        throw interrupted();
      const limit = response.status === 206 ? end - start + 1 : cap;
      if (
        declared !== null &&
        (!/^\d+$/.test(declared) ||
          !Number(declared) ||
          (!compressed && (Number(declared) > limit || (part && Number(declared) !== limit))))
      )
        throw interrupted();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxDownload) throw new FileLimitError('Box downloads cannot exceed 64 MiB.');
        if (size > limit) throw interrupted();
        chunks.push(value);
      }
      if (
        !size ||
        (part && size !== limit) ||
        (!compressed && declared !== null && size !== Number(declared))
      )
        throw interrupted();
      return Buffer.concat(chunks, size);
    } catch (error) {
      if (error instanceof GatewayError || error instanceof FileLimitError) throw error;
      throw interrupted();
    } finally {
      await reader?.cancel().catch(() => undefined);
    }
  }
  async uploadFile(input: Upload, beforeSend?: () => void) {
    const error = new FileLimitError(
      'Box uploads cannot exceed 50 MiB including multipart headers.',
    );
    if (input.bytes.length >= maxBoxUpload) throw error;
    if (!input.filename.trim() || input.filename.length > 255 || /[\\/\r\n]/.test(input.filename))
      throw new Error('Invalid filename');
    const form = new FormData();
    form.append(
      'attributes',
      JSON.stringify({ name: input.filename, parent: { id: boxId(input.folderId) } }),
    );
    form.append(
      'file',
      new Blob([new Uint8Array(input.bytes)], { type: input.contentType }),
      input.filename,
    );
    // Box counts the complete multipart envelope, including its boundary.
    const encoded = new Response(form);
    const body = await encoded.arrayBuffer();
    if (body.byteLength > maxBoxUpload) throw error;
    const response = requireSuccess(
      'box',
      await this.gateway.request({
        provider: 'box',
        method: 'POST',
        path: boxUploadPath,
        beforeSend,
        body,
        headers: { 'content-type': encoded.headers.get('content-type')! },
        ...(globalThis.__HERSPACE_DEV__ ? { preview: () => this.local!.upload(input) } : {}),
      }),
    );
    return z.object({ entries: z.array(item).length(1) }).parse(await boxJson(response))
      .entries[0]!;
  }
  async verifyDeleteProtection(probeFileId = '0') {
    // Zero can identify the Box root folder but never a medical file.
    if (probeFileId !== '0') throw new Error('Only the non-file sentinel is allowed');
    const response = await this.gateway.request({
      provider: 'box',
      method: 'DELETE',
      path: '/2.0/files/0',
      ...(globalThis.__HERSPACE_DEV__
        ? { preview: () => new Response(null, { status: 403 }) }
        : {}),
    });
    const blocked = response.status === 403 || response.status === 405;
    return {
      blocked,
      status: response.status,
      verified: blocked && !this.gateway.preview,
      outcome:
        globalThis.__HERSPACE_DEV__ && this.gateway.preview
          ? 'preview_mock'
          : blocked
            ? 'blocked_by_gateway'
            : 'unconfirmed',
    };
  }
}
