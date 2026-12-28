import { foreground } from './recorder';

export async function playSpeech(
  context: AudioContext | undefined,
  contentType: string,
  encoded: string,
  signal: AbortSignal,
  started: (analyser?: AnalyserNode) => void,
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
  if (!context || contentType !== 'audio/mpeg' || encoded.length > 5600000)
    throw new Error('Playback unavailable.');
  const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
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
