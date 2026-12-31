import { downloadBytes, documentType } from '../../../src/vault/documents.js';

type Destination = 'history-text' | 'history-json' | 'brief' | 'pdf' | 'text' | 'markdown';
export interface CopyBridge {
  beginCopy(request: {
    id: string;
    format: Destination;
    bytes: number;
    sha256: string;
  }): Promise<void>;
  appendCopy(request: { id: string; offset: number; data: string }): Promise<{ received: number }>;
  finishCopy(request: { id: string }): Promise<{ saved: boolean }>;
  discardCopy(request: { id: string }): Promise<void>;
}
export type CopyKind = 'brief' | 'report' | 'history-json' | 'history-text';

export function format(kind: CopyKind, name: string): Destination {
  if (kind !== 'report') return kind;
  switch (documentType(name)) {
    case 'application/pdf':
      return 'pdf';
    case 'text/plain':
      return 'text';
    case 'text/markdown':
      return 'markdown';
    default:
      throw new Error('Couldn’t verify the report format.');
  }
}

export async function digest(file: Blob | ArrayBuffer) {
  const bytes = file instanceof ArrayBuffer ? file : await file.arrayBuffer();
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(hash)].map((n) => n.toString(16).padStart(2, '0')).join('');
}

const block = 192 * 1024;
async function encode(slice: Blob) {
  const bytes = new Uint8Array(await slice.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export async function saveCopy(
  bridge: CopyBridge,
  file: Blob,
  type: Destination,
  signal: AbortSignal,
  current: () => boolean,
  verifiedHash?: string,
  id: string = crypto.randomUUID(),
) {
  if (!file.size || file.size > downloadBytes)
    throw new Error('Choose a nonempty file up to 64 MiB.');
  function check() {
    signal.throwIfAborted();
    if (!current()) throw new Error('Open your private space to save a file.');
  }
  check();
  const sha256 = verifiedHash ?? (await digest(file));
  check();
  const abort = () => {
    void bridge.discardCopy({ id }).catch(() => undefined);
  };
  try {
    await bridge.beginCopy({ id, format: type, bytes: file.size, sha256 });
    signal.addEventListener('abort', abort, { once: true });
    for (let offset = 0; offset < file.size; offset += block) {
      check();
      const piece = file.slice(offset, offset + block);
      const data = await encode(piece);
      check();
      const reply = await bridge.appendCopy({ id, offset, data });
      if (reply.received !== offset + piece.size) throw new Error();
    }
    check();
    const reply = await bridge.finishCopy({ id });
    if (typeof reply.saved !== 'boolean') throw new Error();
    return reply.saved
      ? 'Saved a copy to the location you chose.'
      : 'Save cancelled. No copy was confirmed.';
  } catch {
    await bridge.discardCopy({ id }).catch(() => undefined);
    throw new Error(
      'Couldn’t confirm the file. Check your chosen folder and available space before trying again.',
    );
  } finally {
    signal.removeEventListener('abort', abort);
  }
}
