import type { clockView } from '../../src/storage/care.js';

export type CareTimer = ReturnType<typeof clockView>;

export class CareClock {
  private anchor?: { timer: CareTimer; at: number; elapsed: number };
  constructor(private read: () => number = () => performance.now()) {}
  observe(timer?: CareTimer) {
    if (!timer?.here || timer.state !== 'running') {
      this.anchor = undefined;
      return;
    }
    const elapsed = this.elapsed(timer);
    this.anchor = { timer, elapsed, at: this.read() };
  }
  elapsed(timer: CareTimer) {
    const prior = this.anchor;
    if (
      !prior ||
      prior.timer.id !== timer.id ||
      prior.timer.revision !== timer.revision ||
      !timer.here ||
      timer.state !== 'running'
    )
      return timer.elapsedMs;
    return Math.min(
      timer.durationMs,
      Math.max(timer.elapsedMs, prior.elapsed + Math.max(0, this.read() - prior.at)),
    );
  }
}
