import { expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { digest, format, saveCopy, type CopyBridge } from '../www/src/native/privateCopy.js';

function recorder(saved = true) {
  const calls: string[] = [];
  let active: Parameters<CopyBridge['beginCopy']>[0] | undefined;
  const blocks: Buffer[] = [];
  const port: CopyBridge = {
    async beginCopy(request) {
      calls.push('begin');
      active = request;
    },
    async appendCopy(request) {
      expect(request.id).toEqual(active?.id);
      calls.push('append');
      expect(request.offset).toEqual(Buffer.concat(blocks).length);
      expect(request.data.length).toBeLessThanOrEqual(256 * 1024);
      blocks.push(Buffer.from(request.data, 'base64'));
      return { received: Buffer.concat(blocks).length };
    },
    async finishCopy(request) {
      expect(request.id).toEqual(active?.id);
      calls.push('finish');
      return { saved };
    },
    async discardCopy(request) {
      expect(request.id).toEqual(active?.id);
      calls.push('discard');
    },
  };
  return { port, calls, blocks, request: () => active };
}

it('binds a private transfer to exact bytes and passes only a file category across the bridge', async () => {
  const { port, calls, blocks, request } = recorder();
  const data = randomBytes(2 * 192 * 1024 + 1);
  const file = new Blob([data]);
  const name = 'private document.markdown';
  expect(format('report', name)).toBe('markdown');
  expect(format('report', 'REPORT.PDF')).toBe('pdf');
  expect(format('report', 'document.txt')).toBe('text');
  expect(() => format('report', '../file.txt')).toThrow();
  const saved = await saveCopy(
    port,
    file,
    format('report', name),
    new AbortController().signal,
    () => true,
  );
  expect(saved).toContain('Saved a copy');
  expect(calls).toEqual(['begin', 'append', 'append', 'append', 'finish']);
  expect(request()).toEqual({
    id: expect.stringMatching(/^[a-f0-9-]{36}$/),
    bytes: data.length,
    format: 'markdown',
    sha256: await digest(file),
  });
  expect(Buffer.concat(blocks).equals(data)).toBe(true);
});

it('does not claim a document exists after cancelling the picker', async () => {
  const { port, calls } = recorder(false);
  const result = await saveCopy(
    port,
    new Blob(['a']),
    'brief',
    new AbortController().signal,
    () => true,
  );
  expect(result).toContain('cancelled');
  expect(calls).toEqual(['begin', 'append', 'finish']);
});

it('does not offer empty, unverified, signed-out or interrupted copies', async () => {
  for (const scenario of [
    'empty',
    'locked',
    'truncated',
    'storage',
    'changed',
    'left',
    'cancel',
    'malformed',
  ]) {
    const { port, calls } = recorder();
    let open = scenario !== 'locked';
    const control = new AbortController();
    const append = port.appendCopy;
    port.appendCopy = async (input) => {
      const status = await append(input);
      if (scenario === 'left') throw new Error('out of scope');
      if (scenario === 'changed') open = false;
      if (scenario === 'cancel') control.abort();
      if (scenario === 'storage') throw new Error('disk full');
      return scenario === 'truncated' ? { received: status.received - 1 } : status;
    };
    if (scenario === 'malformed') port.finishCopy = async () => JSON.parse('{}');
    await expect(
      saveCopy(
        port,
        new Blob([scenario === 'empty' ? '' : 'x']),
        'history-text',
        control.signal,
        () => open,
      ),
    ).rejects.toThrow();
    expect(calls).not.toContain('finish');
    if (scenario === 'empty' || scenario === 'locked') expect(calls).toEqual([]);
    else expect(calls.at(-1)).toBe('discard');
  }
});
