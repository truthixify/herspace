import type { InputLevel } from './nativeCapture.js';

type SpeechPart = { id: string; data: string; offset: number; size: number };
export type SpeechUpdate = { id: string; positionMs?: number; ended?: boolean; failed?: boolean };
export type ReplyBridge = {
  speechPart(part: SpeechPart): Promise<void>;
  playReply(request: { id: string }): Promise<void>;
  stopReply(request: { id: string }): Promise<void>;
};
type Listener = (event: SpeechUpdate) => void;
const interval = 80;

export function speechLevels(channels: Float32Array[], rate: number) {
  const frames = channels[0]?.length;
  if (
    !frames ||
    !Number.isFinite(rate) ||
    rate <= 0 ||
    frames / rate > 180 ||
    channels.some((channel) => channel.length !== frames)
  )
    throw new Error('Playback unavailable.');
  const levels = new Float32Array(Math.ceil((frames * 1000) / (rate * interval)));
  let audible = false;
  for (let index = 0; index < levels.length; index++) {
    const from = Math.floor((index * rate * interval) / 1000);
    const to = Math.min(frames, Math.floor(((index + 1) * rate * interval) / 1000));
    let peak = 0;
    for (const channel of channels) {
      for (let at = from; at < to; at++) peak = Math.max(peak, Math.abs(channel[at]!));
    }
    if (!Number.isFinite(peak)) throw new Error('Playback unavailable.');
    if (peak > 0.001) audible = true;
    levels[index] = Math.min(1, Math.sqrt(peak));
  }
  if (!audible) throw new Error('No audible reply.');
  return levels;
}

export async function playNativeReply(
  bridge: ReplyBridge,
  listen: (observer: Listener) => Promise<{ remove: () => Promise<void> }>,
  foreground: () => boolean,
  encoded: string,
  size: number,
  levels: Float32Array,
  signal: AbortSignal,
  started: (meter: InputLevel) => void,
  ended: () => void,
  failed: () => void,
) {
  signal.throwIfAborted();
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > 4 * 1024 * 1024 ||
    encoded.length !== Math.ceil(size / 3) * 4 ||
    !foreground()
  )
    throw new Error('Playback unavailable.');
  const id = crypto.randomUUID();
  const meter = { level: 0 };
  let finished = false;
  let handle: { remove: () => Promise<void> } | undefined;
  const stop = () => {
    if (finished) return;
    finished = true;
    signal.removeEventListener('abort', stop);
    levels.fill(0);
    meter.level = 0;
    void handle?.remove().catch(() => undefined);
    void bridge.stopReply({ id }).catch(() => undefined);
  };
  const onUpdate = (value: SpeechUpdate) => {
    if (value.id !== id || finished) return;
    if (!foreground() || value.ended || value.failed) {
      stop();
      if (value.failed) failed();
      else ended();
    } else if (typeof value.positionMs === 'number') {
      meter.level = levels[Math.floor(value.positionMs / interval)] ?? 0;
    }
  };
  try {
    handle = await listen(onUpdate);
    signal.throwIfAborted();
    signal.addEventListener('abort', stop, { once: true });
    for (let index = 0; index < encoded.length; index += 131072) {
      if (finished || !foreground()) throw new Error('Playback interrupted.');
      const data = encoded.slice(index, index + 131072);
      await bridge.speechPart({ id, offset: (index * 3) / 4, size, data });
    }
    if (finished || !foreground()) throw new Error('Playback interrupted.');
    await bridge.playReply({ id });
    if (!finished && foreground()) started(meter);
    else if (!finished) throw new Error('Playback interrupted.');
  } catch (error) {
    stop();
    throw error;
  }
}
