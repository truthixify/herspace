import {
  audioLimit,
  captureLimitMs,
  recorderFormat,
  recordingType,
} from '../../../src/domain/audio-format';
import { phone, nativeDevice } from '../native/runtime';
import { delivery } from '../native/phoneEffects';
import { supportedClip, type Clip } from './clip';
import { NativeCapture, type InputLevel } from './nativeCapture';

export const interrupted = 'Recording interrupted and discarded.';
const unsupported = 'No supported recording format is available. Type a message instead.';
const unavailable = 'Microphone unavailable. Allow microphone access or send a text message.';

export function foreground() {
  return !document.hidden && !phone.suspended && !document.querySelector('dialog[open]');
}

export async function microphoneAvailable(before = false) {
  if (!foreground()) return false;
  if (!phone.installed) return true;
  const ready = await nativeDevice.voiceReady({ before }).catch(() => null);
  return !!ready?.allowed && foreground();
}

export type SignalMeter = AnalyserNode | InputLevel;
type Observer = {
  listening: (meter?: SignalMeter) => void;
  elapsed: (seconds: number) => void;
  stopped: (clip?: Clip, error?: string) => void;
};

export class Recording {
  private native?: NativeCapture;
  private stream?: MediaStream;
  private recorder?: MediaRecorder;
  private source?: MediaStreamAudioSourceNode;
  private meter?: AnalyserNode;
  private readonly parts: Blob[] = [];
  private bytes = 0;
  private started?: number;
  private duration?: number;
  private limit = false;
  private timer?: number;
  private deadline?: number;
  private finishing?: number;
  private closed = false;
  constructor(private readonly observer: Observer) {}
  get asking() {
    return this.started === undefined && !this.closed;
  }
  get ending() {
    return this.duration !== undefined;
  }

  private release() {
    clearInterval(this.timer);
    clearTimeout(this.deadline);
    this.source?.disconnect();
    this.meter?.disconnect();
    this.source = undefined;
    this.meter = undefined;
    for (const track of this.stream?.getTracks() ?? []) {
      track.onended = track.onmute = null;
      track.stop();
    }
    this.stream = undefined;
  }

  discard() {
    this.closed = true;
    this.native?.discard();
    this.native = undefined;
    const recorder = this.recorder;
    this.recorder = undefined;
    if (recorder) {
      recorder.ondataavailable = recorder.onstop = recorder.onerror = null;
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          /* Releasing the tracks also stops a detached input. */
        }
      }
    }
    clearTimeout(this.finishing);
    this.parts.length = 0;
    this.release();
  }

  private done(clip?: Clip, error?: string) {
    if (this.closed) return;
    this.discard();
    this.observer.stopped(clip, error);
  }

  private listen(meter?: SignalMeter) {
    clearTimeout(this.deadline);
    this.started = performance.now();
    this.timer = window.setInterval(() => {
      if (this.started === undefined || this.closed || this.ending) return;
      if (!foreground()) return this.done(undefined, interrupted);
      this.observer.elapsed(Math.floor((performance.now() - this.started) / 1000));
    }, 250);
    this.deadline = window.setTimeout(() => this.stop(true), captureLimitMs);
    this.observer.listening(meter);
    delivery.cue('start');
  }

  async start(ctx?: AudioContext) {
    if (!foreground()) return this.done(undefined, interrupted);
    // A permission request can stay pending even after the user has returned to typing.
    this.deadline = window.setTimeout(
      () => this.done(undefined, 'Microphone didn’t start. Try again or type your message.'),
      30000,
    );
    if (phone.installed) {
      const ready = await nativeDevice.voiceReady({ before: true }).catch(() => null);
      if (this.closed) return;
      if (!foreground() || !ready?.allowed) return this.done(undefined, unavailable);
      if (ready.capture) {
        const input = (this.native = new NativeCapture(nativeDevice, foreground));
        try {
          await input.start(
            (listener) => nativeDevice.addListener('recordingUpdate', listener),
            () => this.stop(true),
          );
          if (!this.closed) this.listen(input.meter);
        } catch {
          this.done(undefined, unavailable);
        }
        return;
      }
    }
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
      return this.done(
        undefined,
        'Microphone recording needs a supported browser on HTTPS or localhost. You can type instead.',
      );
    try {
      const mimeType = recorderFormat(phone.platform, (type) =>
        MediaRecorder.isTypeSupported(type),
      );
      if (!mimeType) return this.done(undefined, unsupported);
      if (this.closed) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (this.closed) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      this.stream = stream;
      for (const track of stream.getAudioTracks()) {
        track.onended = track.onmute = () => this.done(undefined, interrupted);
      }
      if (
        !(await microphoneAvailable()) ||
        !stream.active ||
        !stream
          .getAudioTracks()
          .some((track) => track.readyState === 'live' && track.enabled && !track.muted)
      )
        return this.done(undefined, unavailable);
      if (this.closed) return;
      if (ctx) {
        this.meter = ctx.createAnalyser();
        this.source = ctx.createMediaStreamSource(stream);
        this.source.connect(this.meter);
      }
      const recorder = (this.recorder = new MediaRecorder(stream, { mimeType }));
      recorder.ondataavailable = (event) => {
        if (this.closed || !event.data.size) return;
        this.bytes += event.data.size;
        if (this.bytes >= audioLimit)
          return this.done(
            undefined,
            'That recording is too large. Try a shorter message under 10 MiB.',
          );
        this.parts.push(event.data);
      };
      recorder.onerror = () =>
        this.done(
          undefined,
          'Recording stopped unexpectedly. Please try again or type your message.',
        );
      recorder.onstop = () => {
        if (this.closed) return;
        const type = recordingType(recorder.mimeType || this.parts[0]?.type || mimeType);
        if (this.duration === undefined || !foreground()) return this.done(undefined, interrupted);
        if (!type) return this.done(undefined, unsupported);
        if (!this.bytes || !this.duration)
          return this.done(
            undefined,
            'I couldn’t hear anything. Try holding the microphone longer.',
          );
        const file = new Blob(this.parts, { type });
        if (!supportedClip(file)) return this.done(undefined, unsupported);
        this.done({ file, ms: this.duration, limit: this.limit });
      };
      recorder.start(500);
      this.listen(this.meter);
    } catch {
      this.done(undefined, unavailable);
    }
  }
  stop(limit = false) {
    if (this.closed || this.ending) return;
    if (this.started === undefined) return this.done();
    if (!foreground() || (!this.native && this.recorder?.state !== 'recording'))
      return this.done(undefined, interrupted);
    this.duration = limit
      ? captureLimitMs
      : Math.min(captureLimitMs, performance.now() - this.started);
    this.limit = limit;
    this.finishing = window.setTimeout(
      () => this.done(undefined, 'Recording could not be finalized. It has been discarded.'),
      4000,
    );
    try {
      if (this.native) {
        void this.native
          .stop()
          .then((clip) => {
            if (!foreground()) return this.done(undefined, interrupted);
            this.done({ ...clip, limit: this.limit || clip.limit });
          })
          .catch(() => this.done(undefined, interrupted));
      } else this.recorder!.stop();
      this.release();
      delivery.cue('stop');
    } catch {
      this.done(undefined, interrupted);
    }
  }
}
