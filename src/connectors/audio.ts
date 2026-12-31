export function matchesRecording(bytes: Uint8Array, type: string) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (start: number, text: string) =>
    data.subarray(start, start + text.length).equals(Buffer.from(text));
  if (type === 'audio/wav')
    return (
      data.length > 44 &&
      tag(0, 'RIFF') &&
      tag(8, 'WAVE') &&
      data.includes('fmt ') &&
      data.includes('data')
    );
  if (type === 'audio/mp4') return data.length > 24 && tag(4, 'ftyp') && data.includes('mdat');
  return (
    type === 'audio/webm' &&
    data.length > 16 &&
    data.readUInt32BE() === 0x1a45dfa3 &&
    data.subarray(4, 128).includes('webm')
  );
}

function audioOffset(data: Buffer) {
  let start = 0;
  if (data.subarray(0, 3).equals(Buffer.from('ID3'))) {
    if (data.length < 10) return data.length;
    const size = data.subarray(6, 10);
    if (size.some((x) => x > 127)) return data.length;
    start = 10 + size.reduce((total, next) => total * 128 + next, 0);
    if (data[5]! & 16) start += 10;
  }
  return start;
}
// Reject mislabeled payloads before delivering them to the device decoder.
export function hasSpeechFrames(data: Buffer) {
  const start = audioOffset(data);
  if (start + 24 > data.length) return false;
  const header = data.readUInt32BE(start);
  const rate = (header >>> 12) & 15;
  return (
    header >>> 21 === 2047 &&
    ((header >>> 19) & 3) !== 1 &&
    ((header >>> 17) & 3) === 1 &&
    ((header >>> 10) & 3) !== 3 &&
    rate > 0 &&
    rate < 15
  );
}
const highRate = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const lowRate = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const samples = [44100, 48000, 32000];
// Sum encoded Layer III frames. An incomplete stream has no measured duration.
export function speechMillis(data: Buffer) {
  let start = audioOffset(data),
    seconds = 0;
  while (start + 4 <= data.length) {
    if (data.length - start === 128 && data.toString('ascii', start, start + 3) === 'TAG') {
      start += 128;
      break;
    }
    const header = data.readUInt32BE(start);
    const version = (header >>> 19) & 3;
    const high = version === 3;
    const bitrate = (high ? highRate : lowRate)[(header >>> 12) & 15];
    const sampling = samples[(header >>> 10) & 3];
    if (
      header >>> 21 !== 2047 ||
      version === 1 ||
      ((header >>> 17) & 3) !== 1 ||
      !bitrate ||
      !sampling
    )
      return;
    const hz = sampling / (high ? 1 : version === 2 ? 2 : 4);
    start += Math.floor(((high ? 144000 : 72000) * bitrate) / hz) + ((header >>> 9) & 1);
    seconds += (high ? 1152 : 576) / hz;
  }
  if (start === data.length && seconds > 0) return Math.round(seconds * 1000);
}
