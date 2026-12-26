// Adapted from Mirror's `SnapshotInterpolation` and `NetworkClient_TimeInterpolation` (MIT). See THIRD-PARTY-NOTICES.md.
// Two rules differ on purpose: the clock never goes back, and a burst of states moves it once.
import { CrxError, ErrorKind } from "./error.js";
import { createSmoothing, type Smoothing } from "./smoothing.js";

/** The clock runs this much faster while it is too far behind. */
const CATCHUP_SPEED = 0.02;
/** The clock runs this much slower while it is too close to the newest state. */
const SLOWDOWN_SPEED = 0.04;
/** It changes its speed when it is off by more than this many send intervals. */
const DRIFT_INTERVALS = 1;
/** The difference is averaged over this long. */
const DRIFT_WINDOW_MS = 1_000;
/** The unevenness of the arrivals is measured over this long. */
const DELIVERY_WINDOW_MS = 2_000;
/** A state farther than this from where the clock stands belongs to another clock: start over. */
const RESTART_MS = 1_000;

/** How a net clock follows its sender. */
export interface NetClockOptions {
  /** How often the sender publishes, in milliseconds. */
  readonly intervalMs: number;
  /** How many send intervals the buffer holds on top of the one that is drawn. Default 1. */
  readonly tolerance?: number;
  /** The smallest buffer. Default two send intervals. */
  readonly minBufferMs?: number;
  /** The largest buffer. Default fifteen send intervals. */
  readonly maxBufferMs?: number;
}

/**
 * The time to draw a remote player at: a little behind the newest state, so that there are states on both sides to
 * blend. It moves on evenly, waits when the line stalls and never goes back. All times are milliseconds.
 */
export interface NetClock {
  /**
   * Notes that a state stamped `remoteMs` (the sender's clock) arrived at `localMs` (the caller's clock).
   * Returns `false` for a state that is not newer than the newest one.
   */
  observe(remoteMs: number, localMs: number): boolean;
  /** Moves the clock by `dtMs` of the caller's time. Call it once a frame, also when nothing arrived. Returns `renderMs`. */
  advance(dtMs: number): number;
  /** The sender's time to draw at, 0 before the first state. */
  readonly renderMs: number;
  /** The time stamp of the newest state, 0 before the first one. */
  readonly newestMs: number;
  /** How far behind the newest state the clock wants to be. */
  readonly bufferMs: number;
  /** How uneven the arrivals are. */
  readonly jitterMs: number;
  /** How far the clock is from where it wants to be, averaged: positive when it is too far behind. */
  readonly driftMs: number;
  /** The speed the clock runs at: 1 is normal, 0 while it waits. */
  readonly speed: number;
  /** True once a state has arrived. */
  readonly started: boolean;
  /** How often the clock had to wait so far. */
  readonly waits: number;
  /** How often the clock skipped forward so far. */
  readonly skips: number;
  /** How often the sender's clock started again so far. */
  readonly restarts: number;
  /** Forgets everything except the counters. */
  reset(): void;
}

class InterpolationClock implements NetClock {
  readonly #intervalMs: number;
  readonly #tolerance: number;
  readonly #minBufferMs: number;
  readonly #maxBufferMs: number;
  readonly #drift: Smoothing;
  readonly #delivery: Smoothing;
  #render = 0;
  #newest = 0;
  #arrivedAt = 0;
  #speed = 1;
  #started = false;
  #justStarted = false;
  #waiting = false;
  #fresh = false;
  #waits = 0;
  #skips = 0;
  #restarts = 0;

  constructor(options: NetClockOptions) {
    this.#intervalMs = Math.max(1, options.intervalMs);
    this.#tolerance = options.tolerance ?? 1;
    const min = options.minBufferMs ?? 0;
    const max = options.maxBufferMs ?? 0;
    this.#minBufferMs = min > 0 ? min : 2 * this.#intervalMs;
    this.#maxBufferMs = Math.max(this.#minBufferMs, max > 0 ? max : 15 * this.#intervalMs);
    this.#drift = createSmoothing(Math.round(DRIFT_WINDOW_MS / this.#intervalMs));
    this.#delivery = createSmoothing(Math.round(DELIVERY_WINDOW_MS / this.#intervalMs));
  }

  get renderMs(): number { return this.#render; }
  get newestMs(): number { return this.#newest; }
  get jitterMs(): number { return this.#delivery.deviation; }
  get bufferMs(): number {
    return Math.min(this.#maxBufferMs, Math.max(this.#minBufferMs, this.#intervalMs * (1 + this.#tolerance) + this.jitterMs));
  }
  get driftMs(): number { return this.#drift.count === 0 ? 0 : this.#drift.value - this.bufferMs; }
  get speed(): number { return this.#waiting ? 0 : this.#speed; }
  get started(): boolean { return this.#started; }
  get waits(): number { return this.#waits; }
  get skips(): number { return this.#skips; }
  get restarts(): number { return this.#restarts; }

  observe(remoteMs: number, localMs: number): boolean {
    // The stamp comes from another player: a broken one must not stop the clock for good.
    if (!Number.isFinite(remoteMs) || !Number.isFinite(localMs)) return false;
    if (this.#started && remoteMs <= this.#newest && this.#newest - remoteMs <= RESTART_MS) return false;
    if (!this.#started || Math.abs(remoteMs - this.#render) > RESTART_MS + this.bufferMs) {
      this.#restart(remoteMs, localMs);
      return true;
    }
    if (localMs > this.#arrivedAt) {
      this.#delivery.add(localMs - this.#arrivedAt);
      this.#arrivedAt = localMs;
    }
    this.#newest = remoteMs;
    this.#fresh = true;
    return true;
  }

  advance(dtMs: number): number {
    if (!this.#started) return 0;
    if (this.#justStarted) {
      // The time of this frame passed before the first state came.
      this.#justStarted = false;
      return this.#render;
    }
    if (this.#waiting && this.#newest - this.#render >= this.bufferMs * 0.5) {
      this.#waiting = false;
      this.#drift.reset();
    }
    if (!this.#waiting && dtMs > 0 && Number.isFinite(dtMs)) this.#render += dtMs * this.#speed;
    if (this.#fresh) {
      this.#fresh = false;
      this.#adjust();
    }
    return this.#render;
  }

  reset(): void {
    this.#started = false;
    this.#justStarted = false;
    this.#render = 0;
    this.#newest = 0;
    this.#speed = 1;
    this.#fresh = false;
    this.#waiting = false;
    this.#drift.reset();
    this.#delivery.reset();
  }

  /** Starts at a state. What is known about the line stays: it is still the same line. */
  #restart(remoteMs: number, localMs: number): void {
    if (this.#started) this.#restarts += 1;
    this.#started = true;
    this.#justStarted = true;
    this.#newest = remoteMs;
    this.#arrivedAt = localMs;
    this.#render = remoteMs - this.bufferMs;
    this.#speed = 1;
    this.#fresh = false;
    this.#waiting = false;
    this.#drift.reset();
  }

  /** Works out the speed after a frame that brought a state. */
  #adjust(): void {
    const buffer = this.bufferMs;
    let behind = this.#newest - this.#render;
    if (behind < 0) {
      if (!this.#waiting) {
        this.#waiting = true;
        this.#waits += 1;
      }
      return;
    }
    if (this.#waiting) return;
    if (behind > 2 * buffer) {
      this.#render = this.#newest - 2 * buffer;
      behind = 2 * buffer;
      this.#skips += 1;
      this.#drift.reset();
    }
    this.#drift.add(behind);
    const off = this.#drift.value - buffer;
    const threshold = DRIFT_INTERVALS * this.#intervalMs;
    this.#speed = off > threshold ? 1 + CATCHUP_SPEED : off < -threshold ? 1 - SLOWDOWN_SPEED : 1;
  }
}

/** Creates the clock that says which moment of a sender's time to draw. */
export function createNetClock(options: NetClockOptions): NetClock {
  for (const value of [options.intervalMs, options.tolerance ?? 1, options.minBufferMs ?? 0, options.maxBufferMs ?? 0]) {
    if (!Number.isFinite(value) || value < 0) throw new CrxError(ErrorKind.Configuration, null, 0, { reason: "net_clock_invalid" });
  }
  return new InterpolationClock(options);
}
