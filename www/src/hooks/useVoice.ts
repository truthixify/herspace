import { useEffect, useRef, useState, type PointerEvent } from 'react';
import type { Turn } from '../api';
import { phone } from '../native/runtime';
import { foreground, interrupted, microphoneAvailable, Recording } from '../voice/recorder';
import type { Clip } from '../voice/clip';

type Phase = 'idle' | 'asking' | 'listening' | 'finishing' | 'speaking';
type Session = 'off' | 'ready' | 'paused';

export function useVoice(allowed: boolean, report: (message: string) => void) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [session, setSession] = useState<Session>('off');
  const [seconds, setSeconds] = useState(0);
  const [clip, store] = useState<Clip>();
  const [analyser, setAnalyser] = useState<AnalyserNode>();
  const context = useRef<AudioContext | null>(null);
  const playback = useRef<HTMLAudioElement | null>(null);
  const microphone = useRef<Recording | null>(null);
  const press = useRef<{ id: number; started: number } | null>(null);
  const unsent = useRef<Clip | undefined>(undefined);
  const submitting = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const error = useRef(report);
  error.current = report;

  function review(next?: Clip) {
    unsent.current = next;
    store(next);
  }
  function prepareAudio() {
    if (!window.AudioContext) return;
    try {
      const ctx = (context.current ??= new AudioContext());
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      return ctx;
    } catch {
      return;
    }
  }

  function stopPlayback() {
    const player = playback.current;
    playback.current = null;
    if (player) {
      player.pause();
      player.removeAttribute('src');
      player.load();
    }
    if (!microphone.current) {
      setPhase('idle');
      setAnalyser(undefined);
    }
  }

  async function play(turn: Turn) {
    if (
      !allowed ||
      session === 'paused' ||
      !turn.audioBase64 ||
      !turn.audioType ||
      microphone.current ||
      unsent.current ||
      !foreground()
    )
      return;
    stopPlayback();
    const audio = new Audio('data:' + turn.audioType + ';base64,' + turn.audioBase64);
    audio.disableRemotePlayback = true;
    playback.current = audio;
    const ctx = prepareAudio();
    let source: MediaElementAudioSourceNode | undefined;
    let node: AnalyserNode | undefined;
    const ended = () => {
      audio.onpause = audio.onended = audio.onerror = null;
      source?.disconnect();
      node?.disconnect();
      if (playback.current === audio) stopPlayback();
    };
    audio.onended = audio.onpause = ended;
    audio.onerror = () => {
      if (playback.current === audio) error.current('Tap Replay to listen to this reply.');
      ended();
    };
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
      if (playback.current === audio) error.current('Tap Replay to listen to this reply.');
      ended();
    }
  }

  function cancel() {
    press.current = null;
    microphone.current?.discard();
    microphone.current = null;
    review();
    setSeconds(0);
    stopPlayback();
  }

  function end(notice = false) {
    generation.current++;
    const pending = !!submitting.current;
    const input = !!microphone.current || !!unsent.current;
    submitting.current?.abort();
    submitting.current = null;
    setSession('off');
    cancel();
    if (pending)
      error.current(
        'Sending was interrupted. Check your conversation before sending a new message.',
      );
    else if (input && notice) error.current(interrupted);
  }

  useEffect(() => {
    if (!allowed) end(true);
  }, [allowed]);

  useEffect(() => {
    const interrupt = () => end(true);
    const hidden = () => {
      if (document.hidden) interrupt();
    };
    const pause = () => {
      // A system permission prompt can temporarily cover the app before a track exists.
      if (!microphone.current?.asking) interrupt();
    };
    const route = () => {
      if (!microphone.current?.asking) interrupt();
    };
    const modal = new MutationObserver(() => {
      if (document.querySelector('dialog[open]')) interrupt();
    });
    modal.observe(document.body, { attributes: true, subtree: true, attributeFilter: ['open'] });
    const abandoned = (e: globalThis.PointerEvent) => {
      if (press.current?.id === e.pointerId) cancel();
    };
    const abandon = (event: BeforeUnloadEvent) => {
      if (!phone.installed && unsent.current) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    // WebKit can retarget a release as the stop and cancel controls take focus.
    window.addEventListener('pointerup', pointerUp, true);
    window.addEventListener('beforeunload', abandon);
    window.addEventListener('pointercancel', abandoned, true);
    window.addEventListener('herspace-pause', pause);
    window.addEventListener('herspace-interruption', interrupt);
    window.addEventListener('pagehide', interrupt);
    document.addEventListener('visibilitychange', hidden);
    document.addEventListener('freeze', interrupt);
    navigator.mediaDevices?.addEventListener?.('devicechange', route);
    return () => {
      modal.disconnect();
      window.removeEventListener('pointerup', pointerUp, true);
      window.removeEventListener('beforeunload', abandon);
      window.removeEventListener('pointercancel', abandoned, true);
      window.removeEventListener('herspace-pause', pause);
      window.removeEventListener('herspace-interruption', interrupt);
      window.removeEventListener('pagehide', interrupt);
      document.removeEventListener('visibilitychange', hidden);
      document.removeEventListener('freeze', interrupt);
      navigator.mediaDevices?.removeEventListener?.('devicechange', route);
      generation.current++;
      submitting.current?.abort();
      submitting.current = null;
      unsent.current = undefined;
      microphone.current?.discard();
      microphone.current = null;
      playback.current?.pause();
      playback.current?.removeAttribute('src');
      playback.current = null;
      void context.current?.close();
      context.current = null;
    };
  }, []);

  const watching = phase === 'listening' || phase === 'finishing' || !!clip;
  useEffect(() => {
    if (!watching) return;
    let disposed = false;
    const interrupt = () => {
      if (!disposed && (microphone.current || unsent.current)) end(true);
    };
    const revoked = () => {
      if (access?.state !== 'granted') interrupt();
    };
    let access: PermissionStatus | undefined;
    void navigator.permissions
      ?.query({ name: 'microphone' })
      .then((status) => {
        if (disposed) return;
        access = status;
        if (access.state === 'denied') interrupt();
        else access.addEventListener('change', revoked);
      })
      .catch(() => undefined);
    let checking = false;
    const poll = phone.installed
      ? window.setInterval(async () => {
          if (checking) return;
          checking = true;
          if (!(await microphoneAvailable())) interrupt();
          checking = false;
        }, 1000)
      : undefined;
    return () => {
      disposed = true;
      clearInterval(poll);
      access?.removeEventListener('change', revoked);
    };
  }, [watching]);

  function finish(limit = false) {
    if (!microphone.current) return;
    setPhase('finishing');
    microphone.current.stop(limit);
  }

  function record() {
    if (!allowed || !foreground() || submitting.current) return;
    if (microphone.current) {
      finish();
      return;
    }
    review();
    report('');
    stopPlayback();
    setSeconds(0);
    setPhase('asking');
    const active = new Recording({
      listening: (node) => {
        setAnalyser(node);
        setPhase('listening');
      },
      elapsed: setSeconds,
      stopped: (result, reason) => {
        if (microphone.current !== active) return;
        microphone.current = null;
        setPhase('idle');
        setAnalyser(undefined);
        review(result);
        if (reason) {
          setSession('off');
          error.current(reason);
        }
      },
    });
    microphone.current = active;
    void active.start(prepareAudio());
  }
  function pointerDown(e: PointerEvent<HTMLButtonElement>) {
    if (!e.isPrimary || e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    press.current = microphone.current ? null : { id: e.pointerId, started: e.timeStamp };
    record();
  }
  function pointerUp(e: globalThis.PointerEvent) {
    const start = press.current;
    if (!start || start.id !== e.pointerId) return;
    press.current = null;
    if (e.timeStamp - start.started >= 350) finish();
  }
  async function submit(next: Clip, send: (file: Blob, signal: AbortSignal) => Promise<void>) {
    if (
      !allowed ||
      session === 'paused' ||
      next !== unsent.current ||
      submitting.current ||
      microphone.current
    )
      return;
    const request = (submitting.current = new AbortController());
    try {
      if (!(await microphoneAvailable())) return end(true);
      if (request.signal.aborted || next !== unsent.current) return;
      review();
      await send(next.file, request.signal);
    } finally {
      if (submitting.current === request) submitting.current = null;
    }
  }
  return {
    phase,
    analyser,
    prepareAudio,
    play,
    stopPlayback,
    cancel,
    clip,
    seconds,
    session,
    submit,
    fail: (previous: Clip, reason: string) => {
      if (unsent.current === previous) {
        end();
        error.current(reason);
      }
    },
    ticket: () => {
      const current = generation.current;
      return () => session !== 'paused' && current === generation.current && foreground();
    },
    edit: (previous: Clip, next: Clip) => {
      if (previous === unsent.current && foreground() && !submitting.current) review(next);
    },
    start: () => {
      if (allowed && foreground()) {
        setSession('ready');
        record();
      }
    },
    pause: () => {
      generation.current++;
      setSession('paused');
      if (microphone.current) finish();
      else stopPlayback();
    },
    resume: () => setSession('ready'),
    end: () => end(),
    record,
    controls: {
      onPointerDown: pointerDown,
      onLostPointerCapture: () => {
        if (press.current) cancel();
      },
      onClick: (e: { detail: number }) => {
        if (e.detail === 0) record();
      },
    },
  };
}
