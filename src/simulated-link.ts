// The idea comes from Mirror's `LatencySimulation` (MIT). See THIRD-PARTY-NOTICES.md.
import { systemClock } from "./clock.js";
import { CrxError, ErrorKind } from "./error.js";
import type { RealtimeClock, RealtimeWebSocket, RealtimeWebSocketFactory } from "./realtime.js";

/** How bad the simulated line is. The same limits hold in every Open Play SDK. */
export interface SimulatedLinkSettings {
  /** Delay of every message in each direction, 0 to 2000. Default 0. */
  readonly latencyMs?: number;
  /** Random extra delay, 0 to 1000. Default 0. */
  readonly jitterMs?: number;
  /** How many of 100 messages are lost once and sent again by the transport, 0 to 50. Default 0. */
  readonly lossPercent?: number;
  /** Extra delay of a message that was lost once, 0 to 5000. Default 200. */
  readonly retransmitMs?: number;
  /** Makes the random values repeatable, 0 to 2^53 - 1. */
  readonly seed?: number;
}

/** Options of `createSimulatedLink`. */
export interface SimulatedLinkOptions {
  /** Must be `true`: a line is only made worse where the game says so. Leave the whole call out of a release. */
  readonly allowSimulatedLink: true;
  /** How bad the line is. */
  readonly link: SimulatedLinkSettings;
  /** The real sockets. Default: the `WebSocket` of the platform. */
  readonly webSocket?: RealtimeWebSocketFactory;
  /** Time and timers, for tests. */
  readonly clock?: RealtimeClock;
}

const LIMITS: Readonly<Record<keyof SimulatedLinkSettings, { readonly max: number; readonly fallback: number | null; readonly label: string }>> = {
  latencyMs: { max: 2_000, fallback: 0, label: "latency_ms" },
  jitterMs: { max: 1_000, fallback: 0, label: "jitter_ms" },
  lossPercent: { max: 50, fallback: 0, label: "loss_percent" },
  retransmitMs: { max: 5_000, fallback: 200, label: "retransmit_ms" },
  seed: { max: Number.MAX_SAFE_INTEGER, fallback: null, label: "seed" },
};
const OPEN = 1;

function refused(reason: string): CrxError {
  return new CrxError(ErrorKind.Configuration, null, 0, { reason });
}

interface Line {
  readonly latencyMs: number;
  readonly jitterMs: number;
  readonly lossPercent: number;
  readonly retransmitMs: number;
  readonly random: () => number;
}

function readSettings(raw: unknown): Line {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw refused("simulate_link_invalid");
  const given = raw as Record<string, unknown>;
  for (const key of Object.keys(given)) if (!Object.hasOwn(LIMITS, key)) throw refused("simulate_link_option_unknown");
  const read = (key: keyof SimulatedLinkSettings): number | null => {
    const limit = LIMITS[key];
    const value = given[key];
    if (value === undefined) return limit.fallback;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > limit.max) throw refused(`simulate_link_${limit.label}_out_of_range`);
    return value;
  };
  const seed = read("seed");
  return {
    latencyMs: read("latencyMs") ?? 0,
    jitterMs: read("jitterMs") ?? 0,
    lossPercent: read("lossPercent") ?? 0,
    retransmitMs: read("retransmitMs") ?? 0,
    random: seed === null ? Math.random : seededRandom(seed),
  };
}

/** A small repeatable generator (mulberry32) of values in [0, 1). */
function seededRandom(seed: number): () => number {
  let state = (seed ^ Math.floor(seed / 2 ** 32)) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** One direction of the line: everything arrives late, in the order it was sent. */
class DelayedQueue<Message> {
  readonly #line: Line;
  readonly #clock: RealtimeClock;
  readonly #deliver: (message: Message) => void;
  readonly #waiting: { readonly due: number; readonly message: Message }[] = [];
  #timer: { readonly handle: unknown } | undefined;

  constructor(line: Line, clock: RealtimeClock, deliver: (message: Message) => void) {
    this.#line = line;
    this.#clock = clock;
    this.#deliver = deliver;
  }

  add(message: Message): void {
    const line = this.#line;
    let due = this.#clock.now() + line.latencyMs;
    if (line.jitterMs > 0) due += Math.floor(line.random() * (line.jitterMs + 1));
    if (line.lossPercent > 0 && line.random() * 100 < line.lossPercent) due += line.retransmitMs;
    this.#waiting.push({ due: Math.max(due, this.#waiting.at(-1)?.due ?? 0), message });
    this.#flush();
  }

  clear(): void {
    this.#waiting.length = 0;
    if (this.#timer !== undefined) this.#clock.clearTimeout(this.#timer.handle);
    this.#timer = undefined;
  }

  #flush(): void {
    while (this.#waiting.length > 0 && this.#waiting[0]!.due <= this.#clock.now()) this.#deliver(this.#waiting.shift()!.message);
    const next = this.#waiting[0];
    if (next === undefined || this.#timer !== undefined) return;
    this.#timer = { handle: this.#clock.setTimeout(() => { this.#timer = undefined; this.#flush(); }, Math.max(1, Math.ceil(next.due - this.#clock.now()))) };
  }
}

/** A socket whose messages take the bad line. Opening and closing are not delayed; closing loses what is on its way. */
class SimulatedSocket implements RealtimeWebSocket {
  readonly #inner: RealtimeWebSocket;
  readonly #outbound: DelayedQueue<string>;
  readonly #inbound: DelayedQueue<unknown>;
  onopen: RealtimeWebSocket["onopen"] = null;
  onmessage: RealtimeWebSocket["onmessage"] = null;
  onerror: RealtimeWebSocket["onerror"] = null;
  onclose: RealtimeWebSocket["onclose"] = null;

  constructor(inner: RealtimeWebSocket, line: Line, clock: RealtimeClock) {
    this.#inner = inner;
    this.#outbound = new DelayedQueue(line, clock, (data) => { if (inner.readyState === OPEN) inner.send(data); });
    this.#inbound = new DelayedQueue<unknown>(line, clock, (event) => this.onmessage?.(event as never));
    inner.onopen = (event) => this.onopen?.(event);
    inner.onmessage = (event) => this.#inbound.add(event);
    inner.onerror = (event) => this.onerror?.(event);
    inner.onclose = (event) => {
      this.#clear();
      this.onclose?.(event);
    };
  }

  get readyState(): number { return this.#inner.readyState; }
  get bufferedAmount(): number { return this.#inner.bufferedAmount; }

  send(data: string): void {
    // A socket that is not open refuses at once, as a real one does.
    if (this.#inner.readyState !== OPEN) this.#inner.send(data);
    else this.#outbound.add(data);
  }

  close(code?: number, reason?: string): void {
    this.#clear();
    this.#inner.close(code, reason);
  }

  #clear(): void {
    this.#outbound.clear();
    this.#inbound.clear();
  }
}

/**
 * Makes the line of a realtime client bad on purpose, to try a game under delay and loss. Pass the result as
 * `realtime.webSocket` of `createPlayerClient`. The order of the messages never changes: the connection is one stream.
 */
export function createSimulatedLink(options: SimulatedLinkOptions): RealtimeWebSocketFactory {
  if ((options as { readonly allowSimulatedLink?: unknown } | undefined)?.allowSimulatedLink !== true) throw refused("simulate_link_not_allowed");
  const line = readSettings(options.link);
  const clock = options.clock ?? systemClock();
  const open = options.webSocket ?? ((url, protocols) => new globalThis.WebSocket(url, [...protocols]) as unknown as RealtimeWebSocket);
  return (url, protocols) => new SimulatedSocket(open(url, protocols), line, clock);
}
