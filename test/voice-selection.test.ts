import { expect, it } from 'vitest';
import { audioLimit, captureLimitMs, recorderFormat } from '../src/domain/audio-format.js';
import { encodeSelection, supportedClip, recordingTime } from '../www/src/voice/clip.js';

it('trims an exact interval to a little-endian mono WAV, including both input channels and bounded samples', () => {
  const rate = 16000;
  const first = new Float32Array([0.6, 1, 0, 1, -3, 0.3]);
  const second = new Float32Array([0.6, -1, 1, 1, -1, 0.3]);
  const wav = encodeSelection([first, second], rate, 1 / rate, 5 / rate);
  const file = Buffer.from(wav);
  expect(file.byteLength).toBe(52);
  expect(file.toString('ascii', 0, 4)).toBe('RIFF');
  expect(file.readUInt32LE(4)).toBe(file.byteLength - 8);
  expect(file.toString('ascii', 8, 16)).toBe('WAVEfmt ');
  expect(file.readUInt32LE(16)).toBe(16);
  expect(file.readUInt16LE(20)).toBe(1);
  expect(file.readUInt16LE(22)).toBe(1);
  expect(file.readUInt32LE(24)).toBe(rate);
  expect(file.readUInt32LE(28)).toBe(rate * 2);
  expect(file.readUInt16LE(32)).toBe(2);
  expect(file.readUInt16LE(34)).toBe(16);
  expect(file.toString('ascii', 36, 40)).toBe('data');
  expect(file.readUInt32LE(40)).toBe(8);
  expect([44, 46, 48, 50].map((offset) => file.readInt16LE(offset))).toEqual([
    0, 16384, 32767, -32768,
  ]);
  expect(first[1]).toBe(1);
});
it('limits the decoded and encoded selections without a partial file or a fabricated sample', () => {
  const source = new Float32Array(8000);
  for (const [start, end] of [
    [0, 0],
    [-1, 1],
    [0, 1.0002],
    [0, NaN],
    [1, 0.8],
    [Infinity, 1],
  ] as const)
    expect(() => encodeSelection([source], 8000, start, end)).toThrow();
  for (const rate of [0, 7000, 16000.5, 96000])
    expect(() => encodeSelection([source], rate, 0, 0.03)).toThrow();
  expect(() => encodeSelection([], 8000, 0, 1)).toThrow();
  expect(() => encodeSelection([source, new Float32Array(1)], 8000, 0, 1)).toThrow();
  expect(() => encodeSelection([new Float32Array(48000 * 120)], 48000, 0, 120)).toThrow(/large/);
  const raw = encodeSelection([new Float32Array(16000 * 120)], 16000, 0, 120);
  expect(raw.byteLength).toBe(3840044);
  expect(supportedClip(new Blob([raw], { type: 'audio/wav' }))).toBe(true);
});
it('the selected MIME type, strict file limit and elapsed display match the foreground contract', () => {
  expect(recorderFormat('web', (type) => type === 'audio/wav')).toBe('audio/wav');
  expect(recorderFormat('web', (type) => type.startsWith('audio/ogg'))).toBeUndefined();
  for (const type of [
    'audio/mp4',
    'audio/webm;codecs=opus',
    'audio/wav',
    'audio/m4a',
    'audio/x-m4a',
  ])
    expect(supportedClip(new Blob(['voice'], { type }))).toBe(true);
  for (const type of ['video/mp4', 'audio/ogg', 'text/plain', 'audio/mpeg'])
    expect(supportedClip(new Blob(['voice'], { type }))).toBe(false);
  const sized = (bytes: number) => new Blob([new ArrayBuffer(bytes)], { type: 'audio/wav' });
  expect(supportedClip(sized(0))).toBe(false);
  expect(supportedClip(sized(audioLimit - 1))).toBe(true);
  expect(supportedClip(sized(audioLimit))).toBe(false);
  expect(recordingTime(0)).toBe('0:00');
  expect(recordingTime(59999)).toBe('0:59');
  expect(recordingTime(60000)).toBe('1:00');
  expect(recordingTime(captureLimitMs)).toBe('2:00');
});
