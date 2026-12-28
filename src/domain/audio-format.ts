export const audioLimit = 10 * 1024 * 1024;
export const captureLimitMs = 120000;

export function recordingType(type: string) {
  const base = type.split(';')[0]!.trim().toLowerCase();
  if (base === 'audio/m4a' || base === 'audio/x-m4a') return 'audio/mp4';
  if (base === 'audio/x-wav') return 'audio/wav';
  if (['audio/webm', 'audio/mp4', 'audio/wav', 'audio/ogg', 'audio/mpeg'].includes(base))
    return base;
}

export function recorderFormat(platform: string, supports: (type: string) => boolean) {
  const mp4 = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4'];
  const webm = ['audio/webm;codecs=opus', 'audio/webm'];
  return [...(platform === 'ios' ? [...mp4, ...webm] : [...webm, ...mp4]), 'audio/wav'].find(
    supports,
  );
}
