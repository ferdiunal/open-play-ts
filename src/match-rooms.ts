import { Alarm, systemClock } from "./clock.js";
import { Emitter } from "./emitter.js";
import { CrxError, ErrorKind } from "./error.js";
import type { JsonValue } from "./json.js";
import { DEFAULT_RETRIES, MatchCaller, type MatchPlayer } from "./match-caller.js";
import {
  Answer, asCrxError, BOT_DIFFICULTIES, characters, cursorText, isBuildLabel, isInteger, isOneOf, isUuid, isWireKey, localError,
  PLAYER_OPERATIONS, resultFields, ROOM_PHASES, uniqueIds,
  type BotDifficulty, type MatchOperation, type MatchResult, type RoomPhase, type UnknownValue,
} from "./match-wire.js";
import type { RealtimeClock } from "./realtime.js";
import type { RequestOptions } from "./transport.js";

/** Time between two heartbeats of the host. Open Play closes a room whose host is silent for 30 seconds. */
export const ROOM_HEARTBEAT_INTERVAL_MS = 5_000;
/** Shortest time between two extra heartbeats. */
export const ROOM_HEARTBEAT_NOW_MIN_INTERVAL_MS = 3_000;
/** Time between two looks of the seat watch. */
export const ROOM_SEAT_WATCH_INTERVAL_MS = 10_000;

const MAX_NAME_CHARACTERS = 32;
const MIN_PASSWORD_CHARACTERS = 4;
const MAX_PASSWORD_CHARACTERS = 32;
const MAX_BOTS = 9;
const MAX_FREE_SEATS = 10;
const MAX_REMEMBERED_ROOMS = 8;
/** The phases a host may report; the others are the server's. */
const HOST_PHASES = ["lobby", "live"] as const;
/** Refusals after which a heartbeat can never succeed again. */
const GONE_REASONS: readonly string[] = ["room_closed", "room_not_found", "not_host"];
/** Refusals of a seat look that say the room is gone. */
const ROOM_GONE_REASONS: readonly string[] = ["room_closed", "room_not_found"];

/** Options of `createRoomClient`. */
export interface RoomClientOptions {
  /** The player client whose player hosts or joins. */
  readonly player: MatchPlayer;
  /** Time and timers, for tests. */
  readonly clock?: RealtimeClock;
}

/** Which rooms a list shows. */
export interface RoomListFilter {
  /** The `nextBefore` of the page before. */
  readonly before?: bigint | string;
  /** The version label of the game. A room with a label is only listed to those who send the same one, and one without a label only to those who send none. */
  readonly build?: string;
  readonly mode?: string;
  readonly map?: string;
  /** At least this many free seats, 1 to 10. */
  readonly freeSeats?: number;
  /** Only rooms without a password. */
  readonly withoutPassword?: boolean;
}

/** A new room. */
export interface RoomCreateInput {
  /** 1 to 32 characters. */
  readonly name: string;
  /** A map and a mode of the plugin's settings. */
  readonly map: string;
  readonly mode: string;
  /** 0 to 9. Default 0. */
  readonly bots?: number;
  /** Default `medium`. */
  readonly botDifficulty?: BotDifficulty;
  /** 4 to 32 characters; leave it out for an open room. */
  readonly password?: string;
  /** The version label of the game (1 to 40 letters, digits, `.`, `_` or `-`): only players with the same one see and enter the room. */
  readonly build?: string;
  /** Seats the leader's whole party, or nobody. */
  readonly withParty?: boolean;
}

/** How a player joins a room. */
export interface RoomJoinInput {
  /** Needed for a room that has one. */
  readonly password?: string;
  /** The version label of the game; the server refuses another one than the room's (`room_build_mismatch`). */
  readonly build?: string;
  /** Seats the leader's whole party, or nobody. */
  readonly withParty?: boolean;
}

/** What a room has to be for a quick join. */
export interface RoomQuickJoinInput {
  readonly mode?: string;
  readonly map?: string;
  readonly build?: string;
  readonly withParty?: boolean;
}

/** One room of a list. */
export interface RoomSummary {
  readonly roomId: string;
  readonly name: string;
  readonly map: string;
  readonly mode: string;
  readonly seatCount: number;
  readonly capacity: number;
  readonly bots: number;
  readonly botDifficulty: BotDifficulty | UnknownValue;
  readonly hasPassword: boolean;
  readonly hostPlayerId: string;
  readonly hostDisplayName: string;
  readonly phase: RoomPhase | UnknownValue;
  readonly createdAtMs: bigint;
}

/** A page of rooms, newest first. */
export interface RoomPage {
  readonly rooms: readonly RoomSummary[];
  /** Pass it as `before` for the next page; null on the last one. */
  readonly nextBefore: bigint | null;
}

/** A player who holds a seat. */
export interface RoomSeat {
  readonly playerId: string;
  readonly displayName: string;
  readonly joinedAtMs: bigint;
}

/** Who holds a seat, and how new that is. */
export interface RoomSeats {
  readonly seats: readonly RoomSeat[];
  /** Grows with every change of the seats; null when the server does not say. */
  readonly seatRev: bigint | null;
}

/** The room and its two relay scenes: hand them to `RelayRoom.join`. */
export interface RoomScenes {
  readonly roomId: string;
  readonly hostSceneId: string;
  readonly guestSceneId: string;
}

/** A room the player joined. */
export interface JoinedRoom extends RoomScenes, RoomSeats {
  readonly hostPlayerId: string;
}

/** The answer to a quick join that may create: the player hosts the room when `created` is true. */
export type QuickRoom = ({ readonly created: true } & RoomScenes) | ({ readonly created: false } & JoinedRoom);

/** A room as a player with a seat in it sees it. */
export interface RoomDetail extends RoomSeats {
  readonly room: RoomSummary;
  readonly hostSceneId: string;
  readonly guestSceneId: string;
}

/** What the heartbeat needs of a relay room. */
export interface RoomSeatKeeper {
  /** Whether the relay room is joined. */
  readonly hasRoom: boolean;
  /** The players who hold a seat and are not silent. */
  activeSeats(): readonly string[];
  /** Tells the relay room who holds a seat. */
  setSeats(playerIds: Iterable<string>): void;
}

/** How the host keeps a room alive. */
export interface RoomHeartbeatOptions {
  /** The phase of the match, asked before every beat. */
  readonly phase: () => (typeof HOST_PHASES)[number];
  /**
   * The players the host still sees, asked before every beat. A beat can only take seats away, so name everybody who stays.
   * Leave it out when `relay` is given: then these are the seats of the relay room without its silent players.
   */
  readonly seats?: () => Iterable<string>;
  /** The relay room of the match. It is told who holds a seat after every beat. */
  readonly relay?: RoomSeatKeeper;
}

/** What a room client reports. */
export type RoomEvent =
  /** Other players hold a seat than after the beat before (or this is the first answer). */
  | { readonly type: "seats_changed"; readonly seats: readonly RoomSeat[] }
  /** A beat was not sent or was refused. The heartbeat has stopped when the room is gone or another player's. */
  | { readonly type: "heartbeat_failed"; readonly error: CrxError }
  /** The seat watch found that the player holds no seat any more, and stopped. Join again or leave. */
  | { readonly type: "seat_lost"; readonly roomId: string }
  /** The seat watch found that the room is gone, and stopped. */
  | { readonly type: "room_lost"; readonly roomId: string; readonly reason: string };

/**
 * Rooms: matches without a match server, run by the game of the player who created the room (the host).
 *
 * The match itself travels over the two relay scenes of the room (`createRelayRoom`). Values that can never be right are
 * refused before the network with a `Contract` error; the reason of any refusal is in `error.reason`, for example
 * `room_full`, `wrong_password`, `room_build_mismatch` or `no_open_room`.
 */
export interface RoomClient {
  /** The room the heartbeat runs for, or null. */
  readonly heartbeatRoomId: string | null;
  /** The seats of the latest answer to the heartbeat. */
  readonly seats: readonly RoomSeat[];
  /** The seat revision the next beat reports as seen, or null. */
  readonly seatRev: bigint | null;
  /** The room the seat watch runs for, or null. */
  readonly watchedRoomId: string | null;
  /** Listens to the events; the returned function stops it. */
  subscribe(listener: (event: RoomEvent) => void): () => void;
  /** Lists open rooms, at most 20 a page. */
  list(filter?: RoomListFilter, options?: RequestOptions): Promise<RoomPage>;
  /** Creates a room with the player as its host. Join its scenes and start the heartbeat right away. */
  create(input: RoomCreateInput, options?: RequestOptions): Promise<RoomScenes>;
  /** Takes a seat. Joining a room the player holds a seat in already succeeds again. */
  join(roomId: string, input?: RoomJoinInput, options?: RequestOptions): Promise<JoinedRoom>;
  /** Takes a seat in the fullest open room that fits; `no_open_room` when there is none. */
  quickJoin(input?: RoomQuickJoinInput, options?: RequestOptions): Promise<JoinedRoom>;
  /** Joins a room that fits the mode, the map and the version of the input, or creates it when there is none. */
  quickJoinOrCreate(input: RoomCreateInput, options?: RequestOptions): Promise<QuickRoom>;
  /** Gives up the player's seat. A host who leaves closes the room. */
  leave(roomId: string, options?: RequestOptions): Promise<void>;
  /** Reads a room the player holds a seat in. */
  get(roomId: string, options?: RequestOptions): Promise<RoomDetail>;
  /** Removes a player (host only). */
  kick(roomId: string, playerId: string, options?: RequestOptions): Promise<void>;
  /** Reports the result (host only) and ends the room; the answer is the id of the match in the history. Safe to repeat. */
  finish(roomId: string, result: MatchResult, options?: RequestOptions): Promise<string>;
  /** Closes the room without a result (host only). */
  close(roomId: string, options?: RequestOptions): Promise<void>;
  /** Starts the host's heartbeat: one beat now, then one every 5 seconds. It replaces a running one. */
  startHeartbeat(roomId: string, options: RoomHeartbeatOptions): void;
  stopHeartbeat(): void;
  /**
   * Sends an extra beat, to tell the room at once that the match went live or to learn who just joined. It may be called as
   * often as the game likes: a beat that would be too many fails with a `Backpressure` error and is not sent.
   */
  heartbeatNow(): Promise<RoomSeats>;
  /** Looks every 10 seconds whether the player still holds a seat, and reports once when not. For guests. */
  startSeatWatch(roomId: string, options?: { readonly playerId?: string }): void;
  stopSeatWatch(): void;
  /** Stops the timers and forgets the listeners. The room stays: leave or close it first. */
  dispose(): void;
}

function readSeats(answer: Answer): RoomSeats {
  return {
    seats: answer.list("seats", (seat) => ({ playerId: seat.id("playerId"), displayName: seat.text("displayName"), joinedAtMs: seat.i64("joinedAtMs") })),
    seatRev: answer.optionalI64("seatRev"),
  };
}

function readSummary(part: Answer): RoomSummary {
  return {
    roomId: part.id("roomId"), name: part.text("name"), map: part.text("map"), mode: part.text("mode"),
    seatCount: part.count("seatCount"), capacity: part.count("capacity"), bots: part.count("bots"),
    botDifficulty: part.one("botDifficulty", BOT_DIFFICULTIES), hasPassword: part.flag("hasPassword"),
    hostPlayerId: part.id("hostPlayerId"), hostDisplayName: part.text("hostDisplayName"),
    phase: part.one("phase", ROOM_PHASES), createdAtMs: part.i64("createdAtMs"),
  };
}

function readJoined(answer: Answer, roomId: string): JoinedRoom {
  return {
    roomId, hostSceneId: answer.id("hostSceneId"), guestSceneId: answer.id("guestSceneId"), hostPlayerId: answer.id("hostPlayerId"), ...readSeats(answer),
  };
}

function isRoomName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && characters(value) <= MAX_NAME_CHARACTERS && !/[\u0000-\u001f\u007f]/.test(value);
}

/** The password as it is sent: nothing for an open room. */
function passwordField(password: unknown, operation: MatchOperation): { readonly password?: string } {
  if (password === undefined || password === "") return {};
  if (typeof password !== "string" || characters(password) < MIN_PASSWORD_CHARACTERS || characters(password) > MAX_PASSWORD_CHARACTERS) {
    throw localError(operation.name, "invalid_password");
  }
  return { password };
}

/** The fields about versions and parties. Only what the game set is sent: an older server does not know them. */
function choiceFields(input: RoomQuickJoinInput, operation: MatchOperation): Record<string, JsonValue> {
  const fields: Record<string, JsonValue> = {};
  if (input.build !== undefined) {
    if (!isBuildLabel(input.build)) throw localError(operation.name, "invalid_build");
    fields.build = input.build;
  }
  for (const name of ["mode", "map"] as const) {
    if (input[name] === undefined) continue;
    if (!isWireKey(input[name])) throw localError(operation.name, `invalid_${name}`);
    fields[name] = input[name];
  }
  if (readFlag(input.withParty, operation)) fields.withParty = true;
  return fields;
}

function readFlag(value: unknown, operation: MatchOperation): boolean {
  if (value !== undefined && typeof value !== "boolean") throw localError(operation.name, "invalid_option");
  return value === true;
}

function isRefusal(error: CrxError, reasons: readonly string[]): boolean {
  return error.status === 422 && error.reason !== null && reasons.includes(error.reason);
}

/** The heartbeat of one room. A new one replaces it, and what still comes back for the old one is ignored. */
interface Heartbeat {
  readonly roomId: string;
  readonly phase: RoomHeartbeatOptions["phase"];
  readonly seats: RoomHeartbeatOptions["seats"];
  readonly relay: RoomSeatKeeper | undefined;
  nextBeatMs: number;
  inFlight: boolean;
  /** Calls on their way that may end the room: no beat is started meanwhile. */
  holds: number;
  /** When the latest extra beat was sent. */
  extraAtMs: number | null;
  /** The server answered 429: no extra beats until the next regular one. */
  backingOff: boolean;
  /** Who held a seat after the latest answer, to tell a change. */
  knownIds: string | null;
}

/** The seat watch of one room. */
interface SeatWatch {
  readonly roomId: string;
  readonly playerId: string | null;
}

class RoomClientImpl implements RoomClient {
  readonly #caller: MatchCaller;
  readonly #clock: RealtimeClock;
  readonly #events = new Emitter<RoomEvent>();
  readonly #seatRevs = new Map<string, bigint>();
  readonly #beatAlarm: Alarm;
  readonly #watchAlarm: Alarm;
  #heartbeat: Heartbeat | null = null;
  #watch: SeatWatch | null = null;
  #seats: readonly RoomSeat[] = [];
  #disposed = false;

  constructor(options: RoomClientOptions) {
    this.#clock = options.clock ?? systemClock();
    this.#caller = new MatchCaller(options.player, this.#clock);
    this.#beatAlarm = new Alarm(this.#clock, () => this.#regularBeat());
    this.#watchAlarm = new Alarm(this.#clock, () => void this.#lookAtSeat());
  }

  get heartbeatRoomId(): string | null { return this.#heartbeat?.roomId ?? null; }
  get seats(): readonly RoomSeat[] { return this.#seats; }
  get seatRev(): bigint | null { return this.#heartbeat === null ? null : this.#seatRevs.get(this.#heartbeat.roomId) ?? null; }
  get watchedRoomId(): string | null { return this.#watch?.roomId ?? null; }
  subscribe(listener: (event: RoomEvent) => void): () => void { return this.#events.subscribe(listener); }

  async list(filter: RoomListFilter = {}, options: RequestOptions = {}): Promise<RoomPage> {
    const operation = PLAYER_OPERATIONS.roomList;
    const before = cursorText(filter.before === "" ? undefined : filter.before, operation.name);
    const payload = choiceFields({
      ...(filter.build === undefined ? {} : { build: filter.build }), ...(filter.mode === undefined ? {} : { mode: filter.mode }),
      ...(filter.map === undefined ? {} : { map: filter.map }),
    }, operation);
    if (before !== undefined) payload.before = before;
    if (filter.freeSeats !== undefined) {
      if (!isInteger(filter.freeSeats, 1, MAX_FREE_SEATS)) throw localError(operation.name, "invalid_free_seats");
      payload.freeSeats = filter.freeSeats;
    }
    if (readFlag(filter.withoutPassword, operation)) payload.withoutPassword = true;
    const answer = await this.#call(operation, payload, options);
    return { rooms: answer.list("rooms", readSummary), nextBefore: answer.optionalI64("nextBefore") };
  }

  async create(input: RoomCreateInput, options: RequestOptions = {}): Promise<RoomScenes> {
    const operation = PLAYER_OPERATIONS.roomCreate;
    const { name, map, mode, bots = 0, botDifficulty = "medium" } = input;
    if (!isRoomName(name)) throw localError(operation.name, "invalid_room_name");
    if (!isWireKey(map)) throw localError(operation.name, "invalid_map");
    if (!isWireKey(mode)) throw localError(operation.name, "invalid_mode");
    if (!isInteger(bots, 0, MAX_BOTS)) throw localError(operation.name, "invalid_bots");
    if (!isOneOf(BOT_DIFFICULTIES, botDifficulty)) throw localError(operation.name, "invalid_bot_difficulty");
    const payload = { name, bots, botDifficulty, ...passwordField(input.password, operation), ...choiceFields(input, operation) };
    try {
      const answer = await this.#call(operation, payload, options);
      return { roomId: answer.id("roomId"), hostSceneId: answer.id("hostSceneId"), guestSceneId: answer.id("guestSceneId") };
    } catch (error: unknown) {
      if (!(error instanceof CrxError) || error.code !== "scene_target_unavailable") throw error;
      throw new CrxError(error.kind, error.status, error.attempts, {
        code: error.code, operation: operation.name, reason: "relay_unavailable", deliveryState: error.deliveryState ?? null, reference: error.reference,
      });
    }
  }

  async join(roomId: string, input: RoomJoinInput = {}, options: RequestOptions = {}): Promise<JoinedRoom> {
    const operation = PLAYER_OPERATIONS.roomJoin;
    const id = this.#roomId(roomId, operation);
    const payload = {
      roomId, ...passwordField(input.password, operation),
      ...choiceFields({ ...(input.build === undefined ? {} : { build: input.build }), ...(input.withParty === undefined ? {} : { withParty: input.withParty }) }, operation),
    };
    const joined = readJoined(await this.#call(operation, payload, options), id);
    this.#noteSeats(id, joined);
    return joined;
  }

  async quickJoin(input: RoomQuickJoinInput = {}, options: RequestOptions = {}): Promise<JoinedRoom> {
    const operation = PLAYER_OPERATIONS.roomQuickJoin;
    const answer = await this.#call(operation, choiceFields(input, operation), options);
    const joined = readJoined(answer, answer.id("roomId"));
    this.#noteSeats(joined.roomId, joined);
    return joined;
  }

  async quickJoinOrCreate(input: RoomCreateInput, options: RequestOptions = {}): Promise<QuickRoom> {
    try {
      return { created: false, ...await this.quickJoin(input, options) };
    } catch (error: unknown) {
      if (!(error instanceof CrxError) || error.reason !== "no_open_room") throw error;
    }
    return { created: true, ...await this.create(input, options) };
  }

  async leave(roomId: string, options: RequestOptions = {}): Promise<void> {
    const id = this.#roomId(roomId, PLAYER_OPERATIONS.roomLeave);
    if (this.#watch?.roomId === id) this.stopSeatWatch();
    await this.#callForRoom(PLAYER_OPERATIONS.roomLeave, id, { roomId }, options);
  }

  async get(roomId: string, options: RequestOptions = {}): Promise<RoomDetail> {
    const id = this.#roomId(roomId, PLAYER_OPERATIONS.roomGet);
    const detail = await this.#read(roomId, options, DEFAULT_RETRIES);
    this.#noteSeats(id, detail);
    return detail;
  }

  async kick(roomId: string, playerId: string, options: RequestOptions = {}): Promise<void> {
    const operation = PLAYER_OPERATIONS.roomKick;
    this.#roomId(roomId, operation);
    if (!isUuid(playerId)) throw localError(operation.name, "invalid_player_id");
    await this.#call(operation, { roomId, playerId }, options);
  }

  async finish(roomId: string, result: MatchResult, options: RequestOptions = {}): Promise<string> {
    const operation = PLAYER_OPERATIONS.roomFinish;
    const id = this.#roomId(roomId, operation);
    const answer = await this.#callForRoom(operation, id, { roomId, ...resultFields(result, Number.POSITIVE_INFINITY, operation.name) }, options);
    return answer.id("sessionId");
  }

  async close(roomId: string, options: RequestOptions = {}): Promise<void> {
    const id = this.#roomId(roomId, PLAYER_OPERATIONS.roomClose);
    await this.#callForRoom(PLAYER_OPERATIONS.roomClose, id, { roomId }, options);
  }

  // ─── The heartbeat ────────────────────────────────────────────────────────

  startHeartbeat(roomId: string, options: RoomHeartbeatOptions): void {
    const operation = PLAYER_OPERATIONS.roomHeartbeat;
    if (this.#disposed) throw new CrxError(ErrorKind.Disposed, null, 0, { operation: operation.name });
    const id = this.#roomId(roomId, operation);
    const { phase, seats, relay } = options;
    if (typeof phase !== "function" || (typeof seats !== "function" && typeof relay?.activeSeats !== "function")) throw localError(operation.name, "invalid_argument");
    this.stopHeartbeat();
    this.#heartbeat = {
      roomId: id, phase, seats, relay, nextBeatMs: this.#clock.now(), inFlight: false, holds: 0, extraAtMs: null, backingOff: false, knownIds: null,
    };
    this.#scheduleBeat();
  }

  stopHeartbeat(): void {
    this.#heartbeat = null;
    this.#seats = [];
    this.#beatAlarm.clear();
  }

  async heartbeatNow(): Promise<RoomSeats> {
    const heartbeat = this.#heartbeat;
    const refuse = (reason: string, kind: ErrorKind = ErrorKind.Backpressure): CrxError => localError(PLAYER_OPERATIONS.roomHeartbeat.name, reason, kind);
    if (heartbeat === null) throw refuse("not_heartbeating", ErrorKind.Contract);
    if (heartbeat.inFlight) throw refuse("heartbeat_in_flight");
    if (heartbeat.holds > 0) throw refuse("room_busy");
    if (heartbeat.backingOff) throw refuse("heartbeat_backing_off");
    const now = this.#clock.now();
    if (heartbeat.extraAtMs !== null && now - heartbeat.extraAtMs < ROOM_HEARTBEAT_NOW_MIN_INTERVAL_MS) throw refuse("heartbeat_throttled");
    heartbeat.extraAtMs = now;
    return this.#beat(heartbeat);
  }

  #scheduleBeat(): void {
    const heartbeat = this.#heartbeat;
    if (heartbeat !== null && !heartbeat.inFlight && heartbeat.holds === 0) this.#beatAlarm.set(heartbeat.nextBeatMs);
    else this.#beatAlarm.clear();
  }

  #regularBeat(): void {
    const heartbeat = this.#heartbeat;
    if (heartbeat === null) return;
    // The regular beat is the retry of a beat the server pushed back on.
    heartbeat.backingOff = false;
    // The failure was reported as an event.
    void this.#beat(heartbeat).catch(() => undefined);
  }

  async #beat(heartbeat: Heartbeat): Promise<RoomSeats> {
    heartbeat.inFlight = true;
    heartbeat.nextBeatMs = this.#clock.now() + ROOM_HEARTBEAT_INTERVAL_MS;
    this.#beatAlarm.clear();
    try {
      const answer = readSeats(await this.#call(PLAYER_OPERATIONS.roomHeartbeat, this.#beatPayload(heartbeat), {}, 0));
      if (this.#heartbeat === heartbeat && this.#accept(heartbeat.roomId, answer.seatRev)) this.#applySeats(heartbeat, answer.seats);
      return answer;
    } catch (error: unknown) {
      const failure = asCrxError(error, PLAYER_OPERATIONS.roomHeartbeat.name);
      if (this.#heartbeat === heartbeat) {
        if (failure.status === 429) heartbeat.backingOff = true;
        if (isRefusal(failure, GONE_REASONS)) this.stopHeartbeat();
        this.#events.emit({ type: "heartbeat_failed", error: failure });
      }
      throw failure;
    } finally {
      heartbeat.inFlight = false;
      if (this.#heartbeat === heartbeat) this.#scheduleBeat();
    }
  }

  #beatPayload(heartbeat: Heartbeat): Record<string, JsonValue> {
    const refuse = (reason: string): CrxError => localError(PLAYER_OPERATIONS.roomHeartbeat.name, reason);
    let phase: unknown;
    try { phase = heartbeat.phase(); } catch { throw refuse("invalid_phase"); }
    if (!isOneOf(HOST_PHASES, phase)) throw refuse("invalid_phase");
    let seats: readonly string[];
    try { seats = uniqueIds(this.#visibleSeats(heartbeat)); } catch { throw refuse("invalid_seats"); }
    const seen = this.#seatRevs.get(heartbeat.roomId);
    return { roomId: heartbeat.roomId, phase, seats, ...(seen === undefined ? {} : { seenSeatRev: seen.toString() }) };
  }

  /** A host who lost the relay room sees nobody; the seats of the latest answer keep the guests while the game decides. */
  #visibleSeats({ seats, relay }: Heartbeat): Iterable<string> {
    if (seats !== undefined) return seats();
    return relay!.hasRoom ? relay!.activeSeats() : this.#seats.map((seat) => seat.playerId);
  }

  /**
   * Whether an answer about the seats of a room is current. Answers can overtake each other: one with an older revision than
   * was seen already must not bring back a player who left.
   */
  #accept(roomId: string, seatRev: bigint | null): boolean {
    if (seatRev === null || seatRev < 0n) return true;
    const known = this.#seatRevs.get(roomId);
    if (known !== undefined && seatRev < known) return false;
    if (known === undefined && this.#seatRevs.size >= MAX_REMEMBERED_ROOMS) {
      const oldest = [...this.#seatRevs.keys()].find((id) => id !== this.#heartbeat?.roomId);
      if (oldest !== undefined) this.#seatRevs.delete(oldest);
    }
    this.#seatRevs.set(roomId, seatRev);
    return true;
  }

  /** The next beat reports the revision of this answer as seen, so the relay room must know its seats as well. */
  #noteSeats(roomId: string, { seats, seatRev }: RoomSeats): void {
    if (this.#accept(roomId, seatRev) && this.#heartbeat?.roomId === roomId) this.#applySeats(this.#heartbeat, seats);
  }

  #applySeats(heartbeat: Heartbeat, seats: readonly RoomSeat[]): void {
    const ids = uniqueIds(seats.map((seat) => seat.playerId));
    this.#seats = seats;
    heartbeat.relay?.setSeats(ids);
    const known = [...ids].sort().join(" ");
    if (known === heartbeat.knownIds) return;
    heartbeat.knownIds = known;
    this.#events.emit({ type: "seats_changed", seats });
  }

  // ─── The seat watch ───────────────────────────────────────────────────────

  startSeatWatch(roomId: string, options: { readonly playerId?: string } = {}): void {
    const operation = PLAYER_OPERATIONS.roomGet;
    if (this.#disposed) throw new CrxError(ErrorKind.Disposed, null, 0, { operation: operation.name });
    const id = this.#roomId(roomId, operation);
    if (options.playerId !== undefined && !isUuid(options.playerId)) throw localError(operation.name, "invalid_player_id");
    this.#watch = { roomId: id, playerId: options.playerId?.toLowerCase() ?? null };
    this.#watchAlarm.set(this.#clock.now() + ROOM_SEAT_WATCH_INTERVAL_MS);
  }

  stopSeatWatch(): void {
    this.#watch = null;
    this.#watchAlarm.clear();
  }

  async #lookAtSeat(): Promise<void> {
    const watch = this.#watch;
    if (watch === null) return;
    const nextLookMs = this.#clock.now() + ROOM_SEAT_WATCH_INTERVAL_MS;
    let lost: RoomEvent | null = null;
    try {
      const detail = await this.#read(watch.roomId, {}, 0);
      const playerId = watch.playerId ?? this.#caller.playerId;
      if (detail.room.phase === "closed" || detail.room.phase === "finished") lost = { type: "room_lost", roomId: watch.roomId, reason: "room_closed" };
      else if (playerId !== null && !detail.seats.some((seat) => seat.playerId === playerId)) lost = { type: "seat_lost", roomId: watch.roomId };
    } catch (error: unknown) {
      const failure = asCrxError(error, PLAYER_OPERATIONS.roomGet.name);
      if (isRefusal(failure, ["not_seated"])) lost = { type: "seat_lost", roomId: watch.roomId };
      else if (isRefusal(failure, ROOM_GONE_REASONS)) lost = { type: "room_lost", roomId: watch.roomId, reason: failure.reason! };
      // Anything else can pass: the next look decides.
    }
    if (this.#watch !== watch) return;
    if (lost === null) { this.#watchAlarm.set(nextLookMs); return; }
    this.stopSeatWatch();
    this.#events.emit(lost);
  }

  // ─── Calls ────────────────────────────────────────────────────────────────

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.stopHeartbeat();
    this.stopSeatWatch();
    this.#events.clear();
    this.#caller.dispose();
  }

  #roomId(value: unknown, operation: MatchOperation): string {
    if (!isUuid(value)) throw localError(operation.name, "invalid_room_id");
    return value.toLowerCase();
  }

  async #read(roomId: string, options: RequestOptions, retries: number): Promise<RoomDetail> {
    const answer = await this.#call(PLAYER_OPERATIONS.roomGet, { roomId }, options, retries);
    return { room: answer.requiredPart("room", readSummary), hostSceneId: answer.id("hostSceneId"), guestSceneId: answer.id("guestSceneId"), ...readSeats(answer) };
  }

  /** A call that may end the room: no beat overtakes it, and the heartbeat ends when it worked or the room is gone. */
  async #callForRoom(operation: MatchOperation, roomId: string, payload: Readonly<Record<string, JsonValue>>, options: RequestOptions): Promise<Answer> {
    const heartbeat = this.#heartbeat?.roomId === roomId ? this.#heartbeat : null;
    if (heartbeat === null) return this.#call(operation, payload, options);
    heartbeat.holds += 1;
    this.#scheduleBeat();
    let over = false;
    try {
      const answer = await this.#call(operation, payload, options);
      over = true;
      return answer;
    } catch (error: unknown) {
      over = error instanceof CrxError && isRefusal(error, GONE_REASONS);
      throw error;
    } finally {
      heartbeat.holds -= 1;
      if (this.#heartbeat === heartbeat) {
        if (over) this.stopHeartbeat();
        else this.#scheduleBeat();
      }
    }
  }

  async #call(operation: MatchOperation, payload: Readonly<Record<string, JsonValue>>, options: RequestOptions, retries = DEFAULT_RETRIES): Promise<Answer> {
    if (this.#disposed) throw new CrxError(ErrorKind.Disposed, null, 0, { operation: operation.name });
    return new Answer(await this.#caller.call(operation, payload, options, retries), operation.name);
  }
}

/** Creates the room client of a player. */
export function createRoomClient(options: RoomClientOptions): RoomClient { return new RoomClientImpl(options); }
