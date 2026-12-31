import { monoWave, type Clip } from './clip.js';

export type InputLevel = { level: number };
export type CaptureEvent = { id: string; level?: number; limit?: boolean };
type Request = { id: string };

export type CaptureBridge = {
  beginRecording(request: Request): Promise<void>;
  endRecording(request: Request): Promise<{ frames: number; rate: number; limit: boolean }>;
  recordingPart(request: Request & { offset: number }): Promise<{ data: string }>;
  discardRecording(request: Request): Promise<void>;
};

export class NativeCapture {
  readonly id = crypto.randomUUID();
  readonly meter: InputLevel = { level: 0 };
  private active = true;
  private subscription?: { remove: () => Promise<void> };

  constructor(
    private bridge: CaptureBridge,
    private foreground: () => boolean,
  ) {}

  async start(
    listen: (observer: (event: CaptureEvent) => void) => Promise<{ remove: () => Promise<void> }>,
    limit: () => void,
  ) {
    const handle = await listen((event) => {
      if (!this.active || event.id !== this.id) return;
      if (event.limit) limit();
      else if (typeof event.level === 'number' && Number.isFinite(event.level))
        this.meter.level = Math.min(1, Math.max(0, event.level));
    });
    if (!this.active || !this.foreground()) {
      await handle.remove();
      throw new Error('Recording cancelled.');
    }
    this.subscription = handle;
    await this.bridge.beginRecording({ id: this.id });
    if (!this.active || !this.foreground()) {
      await this.bridge.discardRecording({ id: this.id });
      throw new Error('Recording interrupted.');
    }
  }

  discard() {
    if (!this.active) return;
    this.active = false;
    this.meter.level = 0;
    void this.subscription?.remove().catch(() => undefined);
    void this.bridge.discardRecording({ id: this.id }).catch(() => undefined);
  }

  async stop(): Promise<Clip> {
    const { id } = this;
    let bytes: Uint8Array<ArrayBuffer> | undefined;
    try {
      const { frames, rate, limit } = await this.bridge.endRecording({ id });
      if (!this.active || !this.foreground() || rate !== 16000 || typeof limit !== 'boolean')
        throw new Error('Recording interrupted.');
      bytes = new Uint8Array(monoWave(frames, rate));
      for (let offset = 0; offset < frames * 2;) {
        const { data } = await this.bridge.recordingPart({ id, offset });
        if (!this.active || !this.foreground() || typeof data !== 'string' || data.length > 131072)
          throw new Error('Recording interrupted.');
        const part = atob(data);
        if (!part.length || part.length % 2 || part.length > frames * 2 - offset)
          throw new Error('Incomplete recording.');
        for (let i = 0; i < part.length; i++) bytes[44 + offset + i] = part.charCodeAt(i);
        offset += part.length;
      }
      return { file: new Blob([bytes], { type: 'audio/wav' }), ms: (frames * 1000) / rate, limit };
    } finally {
      bytes?.fill(0);
      this.discard();
    }
  }
}
