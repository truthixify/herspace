import { audioLimit, captureLimitMs, recordingType } from '../../../src/domain/audio-format.js';

export type Clip = { file: Blob; ms: number; limit?: boolean; edited?: boolean };

export function recordingTime(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

export function supportedClip(blob: Blob) {
  const type = recordingType(blob.type);
  return (
    blob.size > 0 &&
    blob.size < audioLimit &&
    (type === 'audio/webm' || type === 'audio/mp4' || type === 'audio/wav')
  );
}

export function encodeSelection(
  channels: Float32Array[],
  rate: number,
  start: number,
  end: number,
) {
  const first = Math.round(start * rate);
  const last = Math.round(end * rate);
  if (
    !Number.isInteger(rate) ||
    rate < 8000 ||
    rate > 48000 ||
    !channels.length ||
    channels.length > 2 ||
    !Number.isFinite(first) ||
    !Number.isFinite(last) ||
    first < 0 ||
    last <= first ||
    last > (rate * captureLimitMs) / 1000 ||
    channels.some((data) => last > data.length)
  )
    throw new Error('Choose a shorter start and end within this recording.');
  const buffer = monoWave(last - first, rate);
  const writer = new DataView(buffer);
  const [left, right] = channels;
  for (let index = first; index < last; index++) {
    const value = right ? (left![index]! + right[index]!) / 2 : left![index]!;
    const scaled = Math.round(Math.max(-1, Math.min(1, value)) * (value < 0 ? 32768 : 32767));
    writer.setInt16(44 + (index - first) * 2, scaled, true);
  }
  return buffer;
}

export function monoWave(frames: number, rate: number) {
  if (
    !Number.isSafeInteger(frames) ||
    frames < 1 ||
    !Number.isInteger(rate) ||
    rate < 8000 ||
    rate > 48000 ||
    frames > (rate * captureLimitMs) / 1000
  )
    throw new Error('Invalid recording length.');
  const bytes = 2 * frames;
  if (bytes + 44 >= audioLimit)
    throw new Error('This clip is too large. Choose a shorter message.');
  const buffer = new ArrayBuffer(44 + bytes);
  const writer = new DataView(buffer);
  const put = (at: number, tag: string) => {
    for (let index = 0; index < tag.length; index++)
      writer.setUint8(at + index, tag.charCodeAt(index));
  };
  put(0, 'RIFF');
  writer.setUint32(4, bytes + 36, true);
  put(8, 'WAVEfmt ');
  writer.setUint32(16, 16, true);
  writer.setUint16(20, 1, true);
  writer.setUint16(22, 1, true);
  writer.setUint32(24, rate, true);
  writer.setUint32(28, rate * 2, true);
  writer.setUint16(32, 2, true);
  writer.setUint16(34, 16, true);
  put(36, 'data');
  writer.setUint32(40, bytes, true);
  return buffer;
}
