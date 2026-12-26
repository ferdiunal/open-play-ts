import type { RealtimeClock } from "./realtime.js";
import { monotonicMs } from "./platform.js";

/** The time and the timers of the machine. The time only says how long something took: it is not a date. */
export function systemClock(): RealtimeClock {
  return {
    now: monotonicMs,
    setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

/** Waits, or rejects as soon as the signal is aborted. */
export function pause(clock: RealtimeClock, delayMs: number, signal: AbortSignal | undefined, aborted: () => Error): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(aborted()); return; }
    const stop = (): void => { clock.clearTimeout(timer); reject(aborted()); };
    const timer = clock.setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, delayMs);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** One timer that can be moved: setting it again replaces the time it was set to. */
export class Alarm {
  readonly #clock: RealtimeClock;
  readonly #ring: () => void;
  #timer: { readonly handle: unknown } | undefined;

  constructor(clock: RealtimeClock, ring: () => void) {
    this.#clock = clock;
    this.#ring = ring;
  }

  /** Rings at a time of the clock, or as soon as possible when it has passed. */
  set(atMs: number): void {
    this.clear();
    this.#timer = { handle: this.#clock.setTimeout(() => { this.#timer = undefined; this.#ring(); }, Math.max(0, atMs - this.#clock.now())) };
  }

  clear(): void {
    if (this.#timer !== undefined) this.#clock.clearTimeout(this.#timer.handle);
    this.#timer = undefined;
  }
}
