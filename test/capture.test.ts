import { expect, it } from 'vitest';
import {
  NativeCapture,
  type CaptureBridge,
  type CaptureEvent,
} from '../www/src/voice/nativeCapture.js';

function input(override: Partial<CaptureBridge> = {}) {
  const bytes = Buffer.from([9, 100, 3, 9, 22, 30]);
  const calls: string[] = [];
  let observe: ((event: CaptureEvent) => void) | undefined;
  let foreground = true;
  const bridge: CaptureBridge = {
    async beginRecording({ id }) {
      calls.push('begin ' + id);
    },
    async endRecording({ id }) {
      calls.push('end ' + id);
      return { frames: 3, rate: 16000, limit: false };
    },
    async recordingPart({ id, offset }) {
      calls.push('read ' + id + ' ' + offset);
      return { data: bytes.subarray(offset, offset + 4).toString('base64') };
    },
    async discardRecording({ id }) {
      calls.push('discard ' + id);
    },
    ...override,
  };
  const capture = new NativeCapture(bridge, () => foreground);
  const start = () =>
    capture.start(
      async (listener) => {
        observe = listener;
        return {
          async remove() {
            calls.push('unsubscribe');
          },
        };
      },
      () => calls.push('stop'),
    );
  return {
    bytes,
    calls,
    capture,
    start,
    observe: (event: CaptureEvent) => observe?.(event),
    leave: () => {
      foreground = false;
    },
  };
}

it('assembles a bounded unsent WAV from only this foreground turn, then clears the native input', async () => {
  const { capture, calls, start, observe, bytes } = input();
  const { id } = capture;
  await start();
  observe({ id: crypto.randomUUID(), level: 1, limit: true });
  expect(capture.meter.level).toBe(0);
  observe({ id, level: 0.37 });
  expect(capture.meter.level).toBe(0.37);
  observe({ id, limit: true });
  const result = await capture.stop();
  const clip = Buffer.from(await result.file.arrayBuffer());
  expect(clip.readUInt32LE(24)).toBe(16000);
  expect(clip.readUInt32LE(40)).toBe(bytes.length);
  expect(clip.subarray(44)).toEqual(bytes);
  expect(result.file.type).toBe('audio/wav');
  expect(calls).toEqual([
    'begin ' + id,
    'stop',
    'end ' + id,
    'read ' + id + ' 0',
    'read ' + id + ' 4',
    'unsubscribe',
    'discard ' + id,
  ]);
  observe({ id, level: 1, limit: true });
  expect(capture.meter.level).toBe(0);
  expect(calls.at(-1)).toBe('discard ' + id);
});

it('discards incomplete, oversized and invalid native replies without returning a partial clip', async () => {
  for (const invalid of [
    { frames: 0, rate: 16000 },
    { frames: 1920001, rate: 16000 },
    { frames: 1.5, rate: 16000 },
    { frames: 14, rate: 44100 },
  ]) {
    const { capture, calls, start } = input({
      async endRecording() {
        return { ...invalid, limit: false };
      },
    });
    await start();
    await expect(capture.stop()).rejects.toThrow();
    expect(calls.some((call) => call.startsWith('read'))).toBe(false);
    expect(calls.at(-1)).toBe('discard ' + capture.id);
  }
  for (const data of ['', '!!!', 'AQ==', 'A'.repeat(12), 'A'.repeat(131076)]) {
    const { capture, calls, start } = input({
      async recordingPart() {
        return { data };
      },
    });
    await start();
    await expect(capture.stop()).rejects.toThrow();
    expect(calls.at(-1)).toBe('discard ' + capture.id);
  }
});

it('rejects permission and sample results that arrive after closing the screen', async () => {
  const pending = Promise.withResolvers<void>();
  const began = Promise.withResolvers<void>();
  const first = input({
    beginRecording() {
      began.resolve();
      return pending.promise;
    },
  });
  const starting = first.start();
  await began.promise;
  first.capture.discard();
  pending.resolve();
  await expect(starting).rejects.toThrow();
  expect(first.calls.at(-1)).toBe('discard ' + first.capture.id);
  const reading = Promise.withResolvers<void>();
  const payload = Promise.withResolvers<{ data: string }>();
  const second = input({
    recordingPart() {
      reading.resolve();
      return payload.promise;
    },
  });
  await second.start();
  const stopping = second.capture.stop();
  await reading.promise;
  second.leave();
  payload.resolve({ data: second.bytes.toString('base64') });
  await expect(stopping).rejects.toThrow();
  expect(second.calls.at(-1)).toBe('discard ' + second.capture.id);
});
