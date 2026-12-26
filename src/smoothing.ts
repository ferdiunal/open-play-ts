// Adapted from Mirror's `ExponentialMovingAverage` (MIT). See THIRD-PARTY-NOTICES.md.

/** An exponential moving average with its standard deviation. It keeps no list of values. */
export interface Smoothing {
  /** The average so far, 0 before the first value. */
  readonly value: number;
  /** The variance of the values around the average. */
  readonly variance: number;
  /** How far the values usually are from the average, in their own unit. */
  readonly deviation: number;
  /** How many values were added since the last `reset()`. */
  readonly count: number;
  /** Adds one value. The first one is the average; a value that is not finite is ignored. */
  add(value: number): void;
  /** Forgets every value. */
  reset(): void;
}

class ExponentialSmoothing implements Smoothing {
  readonly #alpha: number;
  #value = 0;
  #variance = 0;
  #count = 0;

  constructor(samples: number) {
    this.#alpha = 2 / (Math.max(1, samples) + 1);
  }

  get value(): number { return this.#value; }
  get variance(): number { return this.#variance; }
  get deviation(): number { return Math.sqrt(this.#variance); }
  get count(): number { return this.#count; }

  add(value: number): void {
    if (!Number.isFinite(value)) return;
    this.#count += 1;
    if (this.#count === 1) {
      this.#value = value;
      this.#variance = 0;
      return;
    }
    const delta = value - this.#value;
    this.#value += this.#alpha * delta;
    this.#variance = (1 - this.#alpha) * (this.#variance + this.#alpha * delta * delta);
  }

  reset(): void {
    this.#value = 0;
    this.#variance = 0;
    this.#count = 0;
  }
}

/** Creates an average over about the last `samples` values (at least 1). */
export function createSmoothing(samples: number): Smoothing {
  return new ExponentialSmoothing(Number.isFinite(samples) ? samples : 1);
}
