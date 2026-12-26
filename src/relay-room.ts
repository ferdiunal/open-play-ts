import { Alarm, systemClock } from "./clock.js";
import { Emitter } from "./emitter.js";
import { CrxError, ErrorKind } from "./error.js";
import type { JsonValue } from "./json.js";
import type { RoomSeatKeeper } from "./match-rooms.js";
import { asCrxError, isUuid, localError, uniqueIds } from "./match-wire.js";
import type { PlayerClient } from "./player.js";
import { createPluginBinding, type PluginCommandMap, type PluginMessageDescriptor, type PluginQueryMap, type TypedPluginModule } from "./plugin.js";
import type { RealtimeClock, RealtimeSubscription } from "./realtime.js";

/** Longest body of one message, in bytes of UTF-8. */
export const RELAY_MAX_BODY_BYTES = 3_072;
/** How long a player may say nothing before it is reported as silent. */
export const RELAY_SILENCE_MS = 6_000;
const JOIN_TIMEOUT_MS = 10_000;
const SILENCE_CHECK_MS = 500;
const UNSEATED_REPORT_INTERVAL_MS = 1_000;
const MAX_UNSEATED_SENDERS = 64;
const MAX_PENDING_INPUTS = 8;
const JOIN = "relay_join";
const PUBLISH = "relay_publish";

interface RelayInput { readonly body: string }
type RelayChannel = TypedPluginModule<RelayInput, JsonValue, never, never, "relay", "relay.channel"> & {
  readonly input: PluginMessageDescriptor<RelayInput, "relay", "relay.channel">;
  readonly state: PluginMessageDescriptor<JsonValue, "relay", "relay.channel">;
};

/**
 * The relay channel. The state is opaque JSON here: a sender can publish something that is no text, and that must be
 * ignored instead of ending the connection. The hash only marks this binding; it is not sent.
 */
const RELAY_CHANNEL = createPluginBinding<PluginQueryMap, PluginCommandMap, { readonly channel: RelayChannel }>({
  pluginId: "relay",
  version: "1.0.0",
  schemaSha256: "0".repeat(64),
  protocolVersion: 1,
  codecProfile: "plugin-v1-decimal-int64",
  schemas: {
    Input: { type: "object", properties: { body: { type: "string", minLength: 1, maxLength: RELAY_MAX_BODY_BYTES } }, required: ["body"], additionalProperties: false },
    State: { "x-crx-json-value": true },
  },
  queries: {},
  commands: {},
  modules: {
    channel: {
      moduleId: "relay.channel", authorityMode: "server_authoritative", deliveryClass: "ephemeral_snapshot", interestPolicy: "authorized_scene",
      sequencePolicy: "latest", stateTtlMs: 30_000,
      input: { messageType: "relay.channel.publish", schema: "Input", schemaVersion: 1, delivery: "strict_input", maxBytes: 4_096, ratePerSecond: 40, burst: 80 },
      state: { messageType: "relay.channel.state", schema: "State", schemaVersion: 1, delivery: "latest_state", maxBytes: 4_096, ratePerSecond: 40, burst: 80 },
      events: {}, signals: {},
    },
  },
}).modules.channel;

/** Options of `createRelayRoom`. */
export interface RelayRoomOptions {
  /** The player client whose player plays. */
  readonly player: Pick<PlayerClient, "session" | "realtime">;
  /** Time and timers, for tests. */
  readonly clock?: RealtimeClock;
}

/** Which room to join: the answer of `RoomClient.join()` fits as it is. */
export interface RelayRoomTarget {
  readonly hostSceneId: string;
  readonly guestSceneId: string;
  readonly hostPlayerId: string;
  /** Who holds a seat. The host always does. */
  readonly seats?: Iterable<string | { readonly playerId: string }>;
}

/** What a relay room reports. */
export type RelayRoomEvent =
  /** The host published its state. */
  | { readonly type: "host_state"; readonly body: string }
  /** A player with a seat published its input. */
  | { readonly type: "guest_input"; readonly playerId: string; readonly body: string }
  /** A player whose seat is not known yet published: ask for the seats with `RoomClient.heartbeatNow()`. At most once a second per player. */
  | { readonly type: "unseated_input"; readonly playerId: string }
  /** A player said nothing for 6 seconds. Once, until it is heard again. The host hears about its guests, a guest about the host. */
  | { readonly type: "peer_silent"; readonly playerId: string }
  /** The room ended without `leave()`: the server closed it or the session changed. */
  | { readonly type: "room_lost"; readonly reason: string; readonly error: CrxError };

/**
 * The two channels a match without a server travels over: the host publishes its state to everybody, and every player
 * publishes its input to everybody. The bodies are texts of the game; the newest one of a player replaces the older ones.
 *
 * A lost connection is taken up again by the realtime client. A new sign-in or `session.refresh()` ends the room.
 */
export interface RelayRoom extends RoomSeatKeeper {
  /** Whether both channels are open at the moment. */
  readonly joined: boolean;
  /** Whether the player is the host. */
  readonly isHost: boolean;
  readonly hostPlayerId: string | null;
  /** How many bodies were not sent. */
  readonly droppedBodies: number;
  /** Why the latest body was not sent, or null. */
  readonly lastError: CrxError | null;
  /** Listens to the events; the returned function stops it. */
  subscribe(listener: (event: RelayRoomEvent) => void): () => void;
  /** Joins both channels or none, and connects before when it has to. */
  join(room: RelayRoomTarget, options?: { readonly signal?: AbortSignal }): Promise<void>;
  /** Leaves both channels. */
  leave(): void;
  /** Publishes the state of the match (host only). Returns whether it was sent; `lastError` says why not. */
  publishState(body: string): boolean;
  /** Publishes the player's input. Returns whether it was sent; `lastError` says why not. */
  publishInput(body: string): boolean;
  /** Everybody who holds a seat. */
  seats(): readonly string[];
  /** The players with a seat who went silent. */
  silentSeats(): readonly string[];
  /** Leaves the room and forgets the listeners. The player client stays open. */
  dispose(): void;
}

/** One stay in a room. What still comes back for an earlier one is ignored. */
interface Stay {
  readonly selfId: string;
  readonly hostId: string;
  /** Ends the join with an error; without an effect once it is over. */
  readonly fail: (error: CrxError) => void;
  joining: boolean;
  host: RealtimeSubscription<RelayChannel> | null;
  guest: RealtimeSubscription<RelayChannel> | null;
  seats: ReadonlySet<string>;
  /** When each player was heard last. */
  readonly heardAtMs: Map<string, number>;
  readonly silent: Set<string>;
  /** When each player without a seat was reported last. */
  readonly unseatedAtMs: Map<string, number>;
}

/** The text a player published, or null when it is none. */
function bodyOf(state: JsonValue): string | null {
  if (state === null || typeof state !== "object" || Array.isArray(state)) return null;
  const body = (state as { readonly body?: unknown }).body;
  return typeof body === "string" && body.length > 0 ? body : null;
}

function giveBack(subscription: RealtimeSubscription<RelayChannel> | null): void {
  void subscription?.leave().catch(() => undefined);
}

class RelayRoomImpl implements RelayRoom {
  readonly #player: RelayRoomOptions["player"];
  readonly #clock: RealtimeClock;
  readonly #events = new Emitter<RelayRoomEvent>();
  readonly #alarm: Alarm;
  #stay: Stay | null = null;
  #droppedBodies = 0;
  #lastError: CrxError | null = null;
  #disposed = false;

  constructor(options: RelayRoomOptions) {
    if (typeof options.player?.realtime?.join !== "function") throw new CrxError(ErrorKind.Configuration);
    this.#player = options.player;
    this.#clock = options.clock ?? systemClock();
    this.#alarm = new Alarm(this.#clock, () => this.#checkSilence());
  }

  get hasRoom(): boolean { return this.#stay !== null && !this.#stay.joining; }
  get joined(): boolean { return this.hasRoom && this.#stay!.host!.state === "live" && this.#stay!.guest!.state === "live"; }
  get isHost(): boolean { return this.#stay !== null && this.#stay.selfId === this.#stay.hostId; }
  get hostPlayerId(): string | null { return this.#stay?.hostId ?? null; }
  get droppedBodies(): number { return this.#droppedBodies; }
  get lastError(): CrxError | null { return this.#lastError; }
  subscribe(listener: (event: RelayRoomEvent) => void): () => void { return this.#events.subscribe(listener); }

  async join(room: RelayRoomTarget, options: { readonly signal?: AbortSignal } = {}): Promise<void> {
    if (this.#disposed) throw new CrxError(ErrorKind.Disposed, null, 0, { operation: JOIN });
    const { hostSceneId, guestSceneId, hostPlayerId } = room;
    const seats = [...room.seats ?? []].map((seat) => typeof seat === "string" ? seat : seat?.playerId);
    if (!isUuid(hostSceneId) || !isUuid(guestSceneId) || hostSceneId.toLowerCase() === guestSceneId.toLowerCase() || !isUuid(hostPlayerId) || !seats.every(isUuid)) {
      throw localError(JOIN, "invalid_argument");
    }
    if (this.#stay !== null) throw localError(JOIN, "already_joined");
    const session = this.#player.session.state;
    if (session.status !== "authenticated") throw localError(JOIN, "not_signed_in", ErrorKind.Auth);
    const cancelled = (reason?: string): CrxError => new CrxError(ErrorKind.Cancelled, null, 0, { operation: JOIN, ...(reason === undefined ? {} : { reason }) });
    if (options.signal?.aborted) throw cancelled();

    let fail: (error: CrxError) => void = () => undefined;
    const failed = new Promise<never>((_, reject) => { fail = reject; });
    const hostId = hostPlayerId.toLowerCase();
    const stay: Stay = {
      selfId: session.playerId.toLowerCase(), hostId, fail, joining: true, host: null, guest: null,
      seats: new Set([...uniqueIds(seats), hostId]), heardAtMs: new Map(), silent: new Set(), unseatedAtMs: new Map(),
    };
    this.#stay = stay;
    const abort = (): void => fail(cancelled());
    options.signal?.addEventListener("abort", abort, { once: true });
    const deadline = new Alarm(this.#clock, () => fail(localError(JOIN, "request_timeout", ErrorKind.Timeout)));
    deadline.set(this.#clock.now() + JOIN_TIMEOUT_MS);
    try {
      await Promise.race([this.#open(stay, hostSceneId, guestSceneId), failed]);
      stay.joining = false;
      this.#restartTimers(stay);
      this.#alarm.set(this.#clock.now() + SILENCE_CHECK_MS);
    } catch (error: unknown) {
      if (this.#stay === stay) this.#end();
      throw this.#joinError(asCrxError(error, JOIN));
    } finally {
      deadline.clear();
      options.signal?.removeEventListener("abort", abort);
    }
  }

  leave(): void {
    const stay = this.#stay;
    if (stay === null) return;
    this.#end();
    stay.fail(new CrxError(ErrorKind.Cancelled, null, 0, { operation: JOIN, reason: "left" }));
  }

  publishState(body: string): boolean {
    if (this.#stay?.host == null) return this.#drop(localError(PUBLISH, "not_joined"));
    if (!this.isHost) return this.#drop(localError(PUBLISH, "not_host"));
    return this.#publish(this.#stay.host, body);
  }

  publishInput(body: string): boolean {
    if (this.#stay?.guest == null) return this.#drop(localError(PUBLISH, "not_joined"));
    return this.#publish(this.#stay.guest, body);
  }

  setSeats(playerIds: Iterable<string>): void {
    const stay = this.#stay;
    if (stay === null) return;
    const next = new Set([...uniqueIds(playerIds), stay.hostId]);
    const now = this.#clock.now();
    for (const id of next) if (!stay.seats.has(id)) stay.heardAtMs.set(id, now);
    for (const id of stay.seats) {
      if (next.has(id)) continue;
      stay.heardAtMs.delete(id);
      stay.silent.delete(id);
    }
    stay.seats = next;
  }

  seats(): readonly string[] { return [...this.#stay?.seats ?? []]; }
  activeSeats(): readonly string[] { return this.seats().filter((id) => !this.#stay!.silent.has(id)); }
  silentSeats(): readonly string[] { return [...this.#stay?.silent ?? []]; }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.leave();
    this.#events.clear();
  }

  async #open(stay: Stay, hostSceneId: string, guestSceneId: string): Promise<void> {
    await this.#player.realtime.connect();
    if (this.#stay !== stay) return;
    await Promise.all([this.#joinScene(stay, "host", hostSceneId), this.#joinScene(stay, "guest", guestSceneId)]);
  }

  async #joinScene(stay: Stay, scene: "host" | "guest", sceneId: string): Promise<void> {
    const subscription = await this.#player.realtime.join(RELAY_CHANNEL, { kind: "Scene", sceneId }, {
      // An empty scene sends nothing: waiting for a state would wait for a player who waits as well.
      awaitSnapshot: false,
      maxPendingInputs: MAX_PENDING_INPUTS,
      onState: (state, meta) => this.#receive(stay, scene, meta.snapshot?.resourceId ?? "", bodyOf(state)),
      onLost: (error) => this.#lost(stay, error),
    });
    // The join was given up while this channel opened.
    if (this.#stay !== stay) giveBack(subscription);
    else stay[scene] = subscription;
  }

  #joinError(error: CrxError): CrxError {
    const full = error.kind === ErrorKind.Backpressure && error.reason === "capacity_exceeded";
    return new CrxError(full ? ErrorKind.Realtime : error.kind, error.status, error.attempts, {
      code: error.code, operation: JOIN, reason: full ? "room_unavailable" : error.reason,
    });
  }

  #end(): void {
    const stay = this.#stay;
    this.#stay = null;
    this.#alarm.clear();
    giveBack(stay?.host ?? null);
    giveBack(stay?.guest ?? null);
  }

  #lost(stay: Stay, error: CrxError): void {
    if (this.#stay !== stay) return;
    if (stay.joining) { stay.fail(error); return; }
    this.#end();
    this.#events.emit({ type: "room_lost", reason: error.reason ?? error.kind, error });
  }

  #publish(channel: RealtimeSubscription<RelayChannel>, body: string): boolean {
    if (typeof body !== "string" || body.length === 0) return this.#drop(localError(PUBLISH, "empty_body"));
    // Half of a surrogate pair has no form in UTF-8.
    if (/\p{Surrogate}/u.test(body)) return this.#drop(localError(PUBLISH, "invalid_body"));
    if (new TextEncoder().encode(body).byteLength > RELAY_MAX_BODY_BYTES) return this.#drop(localError(PUBLISH, "body_too_large"));
    const error = channel.input.trySend({ body });
    return error === null ? true : this.#drop(error);
  }

  #drop(error: CrxError): false {
    this.#droppedBodies += 1;
    this.#lastError = error;
    return false;
  }

  #receive(stay: Stay, scene: "host" | "guest", resourceId: string, body: string | null): void {
    const sender = resourceId.toLowerCase();
    if (this.#stay !== stay || body === null || sender === stay.selfId) return;
    if (scene === "host") {
      // Only the host may say how the match stands.
      if (sender !== stay.hostId) return;
      this.#hear(stay, sender);
      this.#events.emit({ type: "host_state", body });
      return;
    }
    if (!stay.seats.has(sender)) { this.#reportUnseated(stay, sender); return; }
    this.#hear(stay, sender);
    this.#events.emit({ type: "guest_input", playerId: sender, body });
  }

  #hear(stay: Stay, playerId: string): void {
    stay.heardAtMs.set(playerId, this.#clock.now());
    stay.silent.delete(playerId);
  }

  #reportUnseated(stay: Stay, playerId: string): void {
    const now = this.#clock.now();
    const reportedAtMs = stay.unseatedAtMs.get(playerId);
    if (reportedAtMs !== undefined && now - reportedAtMs < UNSEATED_REPORT_INTERVAL_MS) return;
    if (stay.unseatedAtMs.size >= MAX_UNSEATED_SENDERS) stay.unseatedAtMs.clear();
    stay.unseatedAtMs.set(playerId, now);
    this.#events.emit({ type: "unseated_input", playerId });
  }

  /** The players whose silence matters: the guests for the host, the host for a guest. */
  #watched(stay: Stay): readonly string[] {
    return stay.selfId === stay.hostId ? [...stay.seats].filter((id) => id !== stay.selfId) : [stay.hostId];
  }

  #restartTimers(stay: Stay): void {
    const now = this.#clock.now();
    for (const id of this.#watched(stay)) if (!stay.silent.has(id)) stay.heardAtMs.set(id, now);
  }

  #checkSilence(): void {
    const stay = this.#stay;
    if (stay === null) return;
    // While the player's own line is down nobody else can be blamed for the silence.
    if (!this.joined) this.#restartTimers(stay);
    const now = this.#clock.now();
    let next = now + SILENCE_CHECK_MS;
    for (const id of this.#watched(stay)) {
      if (stay.silent.has(id)) continue;
      const due = (stay.heardAtMs.get(id) ?? now) + RELAY_SILENCE_MS;
      if (due > now) { next = Math.min(next, due); continue; }
      stay.silent.add(id);
      this.#events.emit({ type: "peer_silent", playerId: id });
      // A listener may leave the room.
      if (this.#stay !== stay) return;
    }
    this.#alarm.set(next);
  }
}

/** Creates the relay room of a player. It can be joined again after it was left. */
export function createRelayRoom(options: RelayRoomOptions): RelayRoom { return new RelayRoomImpl(options); }
