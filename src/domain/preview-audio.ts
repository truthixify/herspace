export function previewSilence() {
  const samples = 2400;
  const pcm = new Uint8Array(44 + samples * 2);
  const wav = new DataView(pcm.buffer);
  const encoder = new TextEncoder();
  pcm.set(encoder.encode('RIFF'));
  wav.setUint32(4, pcm.length - 8, true);
  pcm.set(encoder.encode('WAVEfmt '), 8);
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, 8000, true);
  wav.setUint32(28, 16000, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  pcm.set(encoder.encode('data'), 36);
  wav.setUint32(40, samples * 2, true);
  return pcm;
}
