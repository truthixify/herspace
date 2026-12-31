import { expect, it } from 'vitest';
import {
  playNativeReply,
  speechLevels,
  type ReplyBridge,
  type SpeechUpdate,
} from '../www/src/voice/nativeReply.js';

it('rejects silence, bad samples, inconsistent channels and replies over the time limit', () => {
  const silent = new Float32Array(1290);
  const right = silent.slice();
  right[1280] = -0.25;
  expect([...speechLevels([silent, right], 16000)]).toEqual([0, 0.5]);
  expect(() => speechLevels([silent], 16000)).toThrow();
  expect(() => speechLevels([new Float32Array([1, NaN])], 16000)).toThrow();
  expect(() => speechLevels([new Float32Array(1), right], 16000)).toThrow();
  expect(() => speechLevels([right], 0)).toThrow();
  expect(() => speechLevels([new Float32Array(16000 * 180 + 1).fill(0.01)], 16000)).toThrow();
});

function playback(override: Partial<ReplyBridge> = {}) {
  const controller = new AbortController();
  const source = Buffer.alloc(2 * 96 * 1024 + 53, 7);
  const levels = new Float32Array([0.5, 0.25]);
  const calls: string[] = [];
  let player: string | undefined;
  let listener: ((value: SpeechUpdate) => void) | undefined;
  let meter: { level: number } | undefined;
  let active = true;
  const bridge: ReplyBridge = {
    async speechPart({ id, offset, size, data }) {
      player ??= id;
      expect(id).toBe(player);
      expect(size).toBe(source.length);
      expect(Buffer.from(data, 'base64').equals(source.subarray(offset, offset + 96 * 1024))).toBe(
        true,
      );
      calls.push('chunk ' + offset);
    },
    async playReply({ id }) {
      expect(id).toBe(player);
      calls.push('play');
    },
    async stopReply() {
      calls.push('stop');
    },
    ...override,
  };
  const start = () =>
    playNativeReply(
      bridge,
      async (observe) => {
        listener = observe;
        return {
          async remove() {
            calls.push('remove');
          },
        };
      },
      () => active,
      source.toString('base64'),
      source.length,
      levels,
      controller.signal,
      (value) => {
        meter = value;
        calls.push('started');
      },
      () => calls.push('ended'),
      () => calls.push('failed'),
    );
  return {
    start,
    calls,
    controller,
    levels,
    update: (event: Partial<SpeechUpdate>) => listener?.({ id: player!, ...event }),
    meter: () => meter?.level,
    leave: () => {
      active = false;
    },
  };
}

it('only hands off ordered audio to the current player and stops on loss of foreground', async () => {
  const probe = playback();
  await probe.start();
  expect(probe.calls).toEqual(['chunk 0', 'chunk 98304', 'chunk 196608', 'play', 'started']);
  probe.update({ id: crypto.randomUUID(), failed: true, positionMs: 0 });
  expect(probe.meter()).toBe(0);
  probe.update({ positionMs: 95 });
  expect(probe.meter()).toBe(0.25);
  probe.leave();
  probe.update({ positionMs: 110 });
  expect(probe.meter()).toBe(0);
  expect([...probe.levels]).toEqual([0, 0]);
  probe.update({ failed: true });
  probe.controller.abort();
  expect(probe.calls.slice(5)).toEqual(['remove', 'stop', 'ended']);
});

it('does not start playback after withdrawal during an in-flight audio transfer', async () => {
  const writing = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const probe = playback({
    speechPart() {
      writing.resolve();
      return ready.promise;
    },
  });
  const operation = probe.start();
  await writing.promise;
  probe.controller.abort();
  ready.resolve();
  await expect(operation).rejects.toThrow();
  expect(probe.calls).toEqual(['remove', 'stop']);
});

it('releases the player once on decode failure and ignores stale completion', async () => {
  const probe = playback();
  await probe.start();
  probe.update({ failed: true });
  probe.update({ ended: true });
  expect(probe.calls.slice(5)).toEqual(['remove', 'stop', 'failed']);
});
