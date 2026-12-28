import { recorderFormat, recordingType } from '../../../src/domain/audio-format';
import { phone } from '../native/runtime';
import { delivery } from '../native/phoneEffects';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { Turn } from '../api';

const audioLimit = 10 * 1024 * 1024;
interface Capture {
  stream?: MediaStream;
  recorder?: MediaRecorder;
  requested?: boolean;
  timeout?: number;
  source?: MediaStreamAudioSourceNode;
}

function release(capture: Capture) {
  clearTimeout(capture.timeout);
  if (capture.recorder?.state === 'recording') capture.recorder.stop();
  capture.source?.disconnect();
  capture.stream?.getTracks().forEach((track) => track.stop());
}

export function useVoice(
  review: (audio: Blob | undefined) => void,
  report: (message: string) => void,
) {
  const [phase, setPhase] = useState<'idle' | 'asking' | 'listening' | 'speaking'>('idle');
  const [analyser, setAnalyser] = useState<AnalyserNode>();
  const context = useRef<AudioContext | null>(null);
  const playback = useRef<HTMLAudioElement | null>(null);
  const microphone = useRef<Capture | null>(null);
  const press = useRef<number | null>(null);

  useEffect(() => {
    const interrupt = () => {
      if (microphone.current) {
        finish(true);
        report('Recording interrupted and discarded.');
      }
      review(undefined);
      stopPlayback();
    };
    const hidden = () => {
      if (document.hidden) interrupt();
    };
    const pause = () => {
      if (!microphone.current || microphone.current.recorder) interrupt();
    };
    window.addEventListener('herspace-pause', pause);
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('herspace-interruption', interrupt);
    window.addEventListener('pagehide', interrupt);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('herspace-pause', pause);
      window.removeEventListener('pagehide', interrupt);
      window.removeEventListener('herspace-interruption', interrupt);
      if (microphone.current) release(microphone.current);
      microphone.current = null;
      playback.current?.pause();
      playback.current = null;
      void context.current?.close();
      context.current = null;
    };
  }, []);

  function prepareAudio() {
    if (!('AudioContext' in window)) return;
    try {
      const ctx = (context.current ??= new AudioContext());
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      return ctx;
    } catch {
      return;
    }
  }

  function stopPlayback() {
    playback.current?.pause();
    playback.current = null;
    setPhase('idle');
    setAnalyser(undefined);
  }
  async function play(turn: Turn) {
    if (!turn.audioBase64 || !turn.audioType || microphone.current) return;
    stopPlayback();
    const audio = new Audio('data:' + turn.audioType + ';base64,' + turn.audioBase64);
    playback.current = audio;
    const ctx = prepareAudio();
    let source: MediaElementAudioSourceNode | undefined;
    let node: AnalyserNode | undefined;
    const ended = () => {
      source?.disconnect();
      node?.disconnect();
      if (playback.current === audio) stopPlayback();
    };
    audio.onended = ended;
    audio.onpause = ended;
    try {
      if (ctx?.state === 'running') {
        source = ctx.createMediaElementSource(audio);
        node = ctx.createAnalyser();
        source.connect(node);
        node.connect(ctx.destination);
        setAnalyser(node);
      }
      await audio.play();
      if (playback.current === audio) setPhase('speaking');
    } catch {
      if (playback.current === audio) report('Tap Replay to listen to this reply.');
      ended();
    }
  }

  function finish(cancel = false) {
    const active = microphone.current;
    if (!active) return;
    if (active.recorder?.state === 'recording') delivery.cue('stop');
    active.requested = !cancel;
    if (cancel || !active.recorder) microphone.current = null;
    release(active);
    setPhase('idle');
    setAnalyser(undefined);
  }

  async function record() {
    if (document.hidden) return;
    if (microphone.current) {
      finish();
      return;
    }
    report('');
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
      report(
        'Microphone recording needs a supported browser on HTTPS or localhost. You can type instead.',
      );
      return;
    }
    stopPlayback();
    const active: Capture = {};
    microphone.current = active;
    setPhase('asking');
    const ctx = prepareAudio();
    try {
      active.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (microphone.current !== active) {
        release(active);
        return;
      }
      if (ctx) {
        const node = ctx.createAnalyser();
        active.source = ctx.createMediaStreamSource(active.stream);
        active.source.connect(node);
        setAnalyser(node);
      }
      const mimeType = recorderFormat(phone.platform, (type) =>
        MediaRecorder.isTypeSupported(type),
      );
      if (!mimeType) {
        finish(true);
        report('No supported recording format is available. Type a message instead.');
        return;
      }
      const recorder = (active.recorder = new MediaRecorder(
        active.stream,
        mimeType ? { mimeType } : {},
      ));
      for (const track of active.stream.getAudioTracks()) {
        track.onended = track.onmute = () => {
          if (microphone.current !== active || active.requested) return;
          finish(true);
          report('Recording interrupted and discarded.');
        };
      }
      const chunks: Blob[] = [];
      let length = 0;
      recorder.ondataavailable = (event) => {
        if (microphone.current !== active) return;
        length += event.data.size;
        if (length >= audioLimit) {
          finish(true);
          report('That recording is too large. Try a shorter message.');
        } else chunks.push(event.data);
      };
      recorder.onerror = () => {
        if (microphone.current === active) {
          finish(true);
          report('Recording stopped unexpectedly. Please try again or type your message.');
        }
      };
      recorder.onstop = () => {
        if (microphone.current !== active) return;
        microphone.current = null;
        release(active);
        setPhase('idle');
        setAnalyser(undefined);
        const type = recordingType(recorder.mimeType || chunks[0]?.type || mimeType);
        if (!active.requested || document.hidden) report('Recording interrupted and discarded.');
        else if (!type) report('This recording format is unavailable. Type a message instead.');
        else if (length) review(new Blob(chunks, { type }));
        else report('I couldn’t hear anything. Try holding the microphone longer.');
      };
      recorder.start(500);
      active.timeout = window.setTimeout(() => finish(), 120000);
      setPhase('listening');
      delivery.cue('start');
    } catch {
      if (microphone.current === active) {
        finish(true);
        report('Microphone unavailable. Allow microphone access or send a text message.');
      }
    }
  }

  function pointerDown(e: PointerEvent<HTMLButtonElement>) {
    if (!e.isPrimary || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    press.current = microphone.current ? null : e.timeStamp;
    void record();
  }
  function pointerUp(e: PointerEvent<HTMLButtonElement>) {
    if (!e.isPrimary) return;
    if (press.current !== null && e.timeStamp - press.current >= 350) finish();
    press.current = null;
  }
  return {
    phase,
    analyser,
    prepareAudio,
    play,
    stopPlayback,
    cancel: () => finish(true),
    controls: {
      onPointerDown: pointerDown,
      onPointerUp: pointerUp,
      onPointerCancel: () => finish(true),
      onClick: (e: { detail: number }) => {
        if (e.detail === 0) void record();
      },
    },
  };
}
