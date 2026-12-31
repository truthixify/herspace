import { foreground, type SignalMeter } from './recorder';
import { nativeDevice, phone } from '../native/runtime';
import { playNativeReply, speechLevels } from './nativeReply';

export async function playSpeech(
  context: AudioContext | undefined,
  contentType: string,
  encoded: string,
  signal: AbortSignal,
  started: (analyser?: SignalMeter) => void,
  ended: () => void,
  failed: () => void,
) {
  if (__HERSPACE_DEV__ && contentType === 'audio/wav') {
    const preview = new Audio('data:audio/wav;base64,' + encoded);
    preview.disableRemotePlayback = true;
    signal.addEventListener(
      'abort',
      () => {
        preview.onpause = preview.onended = preview.onerror = null;
        preview.pause();
        preview.removeAttribute('src');
        preview.load();
      },
      { once: true },
    );
    preview.onended = preview.onpause = ended;
    preview.onerror = failed;
    await preview.play();
    if (!signal.aborted) started();
    return;
  }
  if (contentType !== 'audio/mpeg' || encoded.length > 5600000)
    throw new Error('Playback unavailable.');
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  if (phone.installed) {
    const size = bytes.byteLength;
    const decoder = new OfflineAudioContext(1, 1, 16000);
    const decoded = await decoder.decodeAudioData(bytes.buffer);
    signal.throwIfAborted();
    const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) =>
      decoded.getChannelData(i),
    );
    let levels: Float32Array;
    try {
      levels = speechLevels(channels, decoded.sampleRate);
    } finally {
      for (const channel of channels) channel.fill(0);
    }
    return playNativeReply(
      nativeDevice,
      (listener) => nativeDevice.addListener('speechUpdate', listener),
      foreground,
      encoded,
      size,
      levels,
      signal,
      started,
      ended,
      failed,
    );
  }
  if (!context) throw new Error('Playback unavailable.');
  const buffer = await context.decodeAudioData(bytes.buffer);
  signal.throwIfAborted();
  if (
    !buffer.duration ||
    !Number.isFinite(buffer.duration) ||
    buffer.duration > 180 ||
    !Array.from({ length: buffer.numberOfChannels }, (_, i) => i).some((index) =>
      buffer.getChannelData(index).some((value) => Math.abs(value) > 0.001),
    )
  )
    throw new Error('No audible reply.');
  if (context.state !== 'running' || !foreground()) throw new Error('Playback interrupted.');
  const source = context.createBufferSource();
  const analyser = context.createAnalyser();
  const interrupted = () => {
    if (context.state !== 'running') ended();
  };
  source.buffer = buffer;
  source.connect(analyser);
  analyser.connect(context.destination);
  source.onended = ended;
  context.addEventListener('statechange', interrupted);
  signal.addEventListener(
    'abort',
    () => {
      context.removeEventListener('statechange', interrupted);
      source.onended = null;
      source.disconnect();
      analyser.disconnect();
      if (source.buffer) source.stop();
    },
    { once: true },
  );
  source.start();
  started(analyser);
}
