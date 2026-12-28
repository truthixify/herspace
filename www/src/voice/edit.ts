import { captureLimitMs } from '../../../src/domain/audio-format';
import { type Clip, supportedClip, encodeSelection } from './clip';

export async function trimRecording(
  clip: Clip,
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<Clip> {
  if (
    !supportedClip(clip.file) ||
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end <= start ||
    end > Math.ceil(clip.ms / 100) / 10
  )
    throw new Error('Choose a start and end within your recording.');
  if (!window.OfflineAudioContext)
    throw new Error('Editing audio is unavailable here. Record again or type instead.');
  const decoding = new OfflineAudioContext(1, 1, 16000);
  const compressed = await clip.file.arrayBuffer();
  signal.throwIfAborted();
  const decoded = await decoding.decodeAudioData(compressed);
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, idx) =>
    decoded.getChannelData(idx),
  );
  try {
    signal.throwIfAborted();
    const through = Math.min(end, decoded.duration, captureLimitMs / 1000);
    const bytes = encodeSelection(channels, decoded.sampleRate, start, through);
    try {
      return {
        file: new Blob([bytes], { type: 'audio/wav' }),
        ms: ((bytes.byteLength - 44) * 500) / decoded.sampleRate,
        edited: true,
      };
    } finally {
      new Uint8Array(bytes).fill(0);
    }
  } finally {
    for (const channel of channels) channel.fill(0);
  }
}
