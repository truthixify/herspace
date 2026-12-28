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

// Reject mislabeled payloads before delivering them to the device decoder.
export function hasSpeechFrames(data: Buffer) {
  let start = 0;
  if (data.subarray(0, 3).equals(Buffer.from('ID3'))) {
    if (data.length < 10) return false;
    const size = data.subarray(6, 10);
    if (size.some((x) => x > 127)) return false;
    start = 10 + size.reduce((total, next) => total * 128 + next, 0);
    if (data[5]! & 16) start += 10;
  }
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
