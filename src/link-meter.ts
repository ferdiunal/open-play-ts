// The quality steps are adapted from Mirror's `ConnectionQuality` (MIT). See THIRD-PARTY-NOTICES.md.
import { createSmoothing } from "./smoothing.js";

/** How a line feels in a fast game. `estimating` means that there are too few measurements yet. */
export const LINK_QUALITIES = ["estimating", "poor", "fair", "good", "excellent"] as const;
/** One of `LINK_QUALITIES`. */
export type LinkQuality = typeof LINK_QUALITIES[number];

/** How many round trips the average covers. */
const RTT_SAMPLES = 20;
/** Fewer measurements than this say nothing about the quality. */
const MIN_SAMPLES = 5;
/** The traffic of a second is counted over a window of this length. */
const TRAFFIC_WINDOW_MS = 1_000;
/** The longest round trip and the largest variation of each quality, best first. */
const LIMITS: readonly { readonly quality: LinkQuality; readonly rttMs: number; readonly jitterMs: number }[] = [
  { quality: "excellent", rttMs: 100, jitterMs: 30 },
  { quality: "good", rttMs: 200, jitterMs: 60 },
  { quality: "fair", rttMs: 400, jitterMs: 120 },
];

/** Messages and bytes in both directions. */
export interface LinkTraffic {
  /** Messages sent. */
  readonly sentMessages: number;
  /** Bytes sent. */
  readonly sentBytes: number;
  /** Messages received. */
  readonly receivedMessages: number;
  /** Bytes received. */
  readonly receivedBytes: number;
}

/** What is known about a line. Read it whenever you draw. */
export interface LinkStatus {
  /** The averaged round trip in milliseconds, 0 before the first measurement. */
  readonly rttMs: number;
  /** How much the round trip varies, in milliseconds. */
  readonly jitterMs: number;
  /** How many round trips were measured since the line was opened. */
  readonly samples: number;
  /** The quality of the line. */
  readonly quality: LinkQuality;
  /** The traffic so far. */
  readonly total: LinkTraffic;
  /** The traffic of the last whole second. */
  readonly perSecond: LinkTraffic;
}

/** A link status that the owner feeds. */
export interface LinkMeter extends LinkStatus {
  /** Notes one measured round trip. A negative one is ignored. */
  sample(rttMs: number): void;
  /** Counts one message that was sent. */
  countSent(bytes: number): void;
  /** Counts one message that was received. */
  countReceived(bytes: number): void;
  /** Moves the traffic window. Only needed for a meter without its own `now`. */
  tick(nowMs: number): void;
  /** Forgets the round trips, for a new line. The traffic counters stay. */
  reset(): void;
}

/** Options of a link meter. */
export interface LinkMeterOptions {
  /** A clock in milliseconds. With it the meter moves its traffic window by itself; without it call `tick()`. */
  readonly now?: () => number;
}

const NO_TRAFFIC: LinkTraffic = Object.freeze({ sentMessages: 0, sentBytes: 0, receivedMessages: 0, receivedBytes: 0 });

/** The quality of a line with this round trip and this variation. */
export function linkQualityOf(rttMs: number, jitterMs: number): LinkQuality {
  return LIMITS.find((limit) => rttMs <= limit.rttMs && jitterMs <= limit.jitterMs)?.quality ?? "poor";
}

class SmoothedLinkMeter implements LinkMeter {
  readonly #now: (() => number) | null;
  readonly #rtt = createSmoothing(RTT_SAMPLES);
  #total: LinkTraffic = NO_TRAFFIC;
  #perSecond: LinkTraffic = NO_TRAFFIC;
  #window: { readonly at: number; readonly total: LinkTraffic } | null = null;

  constructor(options: LinkMeterOptions) {
    this.#now = options.now ?? null;
  }

  get rttMs(): number { return this.#rtt.value; }
  get jitterMs(): number { return this.#rtt.deviation; }
  get samples(): number { return this.#rtt.count; }
  get quality(): LinkQuality { return this.#rtt.count < MIN_SAMPLES ? "estimating" : linkQualityOf(this.rttMs, this.jitterMs); }
  get total(): LinkTraffic { return this.#total; }
  get perSecond(): LinkTraffic { this.#catchUp(); return this.#perSecond; }

  sample(rttMs: number): void {
    if (rttMs >= 0) this.#rtt.add(rttMs);
  }

  countSent(bytes: number): void {
    this.#catchUp();
    this.#total = Object.freeze({ ...this.#total, sentMessages: this.#total.sentMessages + 1, sentBytes: this.#total.sentBytes + bytes });
  }

  countReceived(bytes: number): void {
    this.#catchUp();
    this.#total = Object.freeze({ ...this.#total, receivedMessages: this.#total.receivedMessages + 1, receivedBytes: this.#total.receivedBytes + bytes });
  }

  tick(nowMs: number): void {
    if (this.#window === null) {
      this.#window = { at: nowMs, total: this.#total };
      return;
    }
    const passed = nowMs - this.#window.at;
    if (passed < TRAFFIC_WINDOW_MS) return;
    const start = this.#window.total;
    const rate = (key: keyof LinkTraffic): number => Math.round((this.#total[key] - start[key]) * 1_000 / passed);
    this.#perSecond = Object.freeze({
      sentMessages: rate("sentMessages"), sentBytes: rate("sentBytes"),
      receivedMessages: rate("receivedMessages"), receivedBytes: rate("receivedBytes"),
    });
    this.#window = { at: nowMs, total: this.#total };
  }

  reset(): void { this.#rtt.reset(); }

  #catchUp(): void {
    if (this.#now !== null) this.tick(this.#now());
  }
}

/** Creates a link meter. */
export function createLinkMeter(options: LinkMeterOptions = {}): LinkMeter {
  return new SmoothedLinkMeter(options);
}
