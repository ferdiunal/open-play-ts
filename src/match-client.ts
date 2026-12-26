import { Alarm, systemClock } from "./clock.js";
import { Emitter } from "./emitter.js";
import { CrxError, ErrorKind } from "./error.js";
import type { JsonValue } from "./json.js";
import { MatchCaller, type MatchPlayer } from "./match-caller.js";
import {
  Answer, asCrxError, characters, cursorText, isOneOf, isTokenText, isUuid, localError,
  MATCH_OUTCOMES, MATCH_SESSION_STATES, PLAYER_MATCH_STATES, PLAYER_OPERATIONS, PLAYER_RESULTS, REPORT_CATEGORIES, REWARD_STATUSES,
  type MatchOperation, type MatchOutcome, type MatchSessionState, type PlayerMatchState, type PlayerResult, type PlayerStats,
  type ReportCategory, type RewardStatus, type TeamScore, type UnknownValue,
} from "./match-wire.js";
import type { RealtimeClock } from "./realtime.js";
import type { RequestOptions } from "./transport.js";

/** Time between two looks at the player's state while a match client polls. */
export const MATCH_POLL_INTERVAL_MS = 2_000;
const MAX_MODE_CHARACTERS = 32;
const MAX_PARTY_CODE_CHARACTERS = 16;
const MAX_NOTE_CHARACTERS = 280;

/** Options of `createMatchClient`. */
export interface MatchClientOptions {
  /** The player client whose player plays. */
  readonly player: MatchPlayer;
  /** Time between two looks at the player's state, 500 to 60000. Default 2000. */
  readonly pollIntervalMs?: number;
  /** Time and timers, for tests. */
  readonly clock?: RealtimeClock;
}

/** The party the player is in. */
export interface MatchParty {
  readonly partyId: string;
  /** The code others join with. */
  readonly code: string;
  readonly leaderId: string;
  readonly mode: string;
  readonly capacity: number;
  readonly members: readonly string[];
}

/** The player's place in the queue. */
export interface MatchQueue {
  readonly mode: string;
  readonly region: string;
  readonly enqueuedAtMs: bigint;
  /** How long the player waits already. */
  readonly waitMs: bigint;
  /** How many players wait together with this one. */
  readonly players: number;
}

/** The match the player is accepting or in. */
export interface MatchSessionSummary {
  readonly sessionId: string;
  readonly state: MatchSessionState | UnknownValue;
  readonly mode: string;
  readonly map: string;
  readonly acceptDeadlineMs: bigint;
  readonly accepted: boolean;
  readonly acceptedCount: number;
  readonly playerCount: number;
}

/** One look at what the player is doing. Times are those of the server (Unix time in milliseconds). */
export interface MatchSnapshot {
  readonly state: PlayerMatchState | UnknownValue;
  readonly party: MatchParty | null;
  readonly queue: MatchQueue | null;
  readonly session: MatchSessionSummary | null;
  /** The room the player holds a seat in, while `state` is `in_room`. */
  readonly roomId: string | null;
  /** Until when the player may not queue because of a missed or declined match; 0 when free. */
  readonly penaltyUntilMs: bigint;
  /** Until when the player is banned from competitive play; 0 when free. */
  readonly banUntilMs: bigint;
  readonly serverNowMs: bigint;
}

/** What a match client reports. */
export type MatchEvent =
  /** The state, the match, its state or the room is another than before; `previous` is null for the first look. */
  | { readonly type: "state_changed"; readonly previous: MatchSnapshot | null; readonly current: MatchSnapshot }
  /** A match wants to be accepted. Once per match. */
  | { readonly type: "match_found"; readonly current: MatchSnapshot }
  /** The match server is ready: fetch the ticket and connect. Once per match. */
  | { readonly type: "match_ready"; readonly current: MatchSnapshot }
  /** The player is no longer queued or accepting, and has no match. */
  | { readonly type: "queue_stopped"; readonly current: MatchSnapshot }
  /** A look failed. The polling goes on unless the player is signed out. */
  | { readonly type: "poll_failed"; readonly error: CrxError };

/** Where a match server listens. */
export interface MatchEndpoint {
  /** `host:port` for ENet, or an empty text. */
  readonly enet: string;
  /** `wss://` address for WebSocket clients, or null. */
  readonly wss: string | null;
}

/** The admission of a player to a match server. Hand `ticket` to the server; do not log it. */
export interface MatchTicket {
  readonly ticket: string;
  readonly endpoint: MatchEndpoint;
  readonly expiresAtMs: bigint;
}

/** One player of the current match. */
export interface MatchRosterEntry {
  readonly playerId: string;
  readonly displayName: string;
  readonly team: number;
  readonly slot: number;
  readonly connected: boolean;
}

/** The match the player is in, with everybody in it. */
export interface CurrentMatch {
  readonly sessionId: string;
  readonly state: MatchSessionState | UnknownValue;
  readonly mode: string;
  readonly map: string;
  readonly team: number;
  readonly slot: number;
  readonly acceptDeadlineMs: bigint;
  readonly connectDeadlineMs: bigint | null;
  readonly startedAtMs: bigint | null;
  readonly roster: readonly MatchRosterEntry[];
  readonly server: MatchEndpoint | null;
}

/** The answer to accepting or declining a match. */
export interface MatchAcceptance {
  readonly state: MatchSessionState | UnknownValue;
  readonly acceptedCount: number;
  readonly playerCount: number;
}

/** The answer to joining the queue. */
export interface MatchQueueEntry {
  readonly mode: string;
  readonly region: string;
  readonly enqueuedAtMs: bigint;
  readonly players: number;
}

/** What a player earned with a match. */
export interface MatchReward {
  readonly currency: string;
  readonly amountMinor: bigint;
  readonly xp: bigint;
  readonly wallet: RewardStatus | UnknownValue;
  readonly xpStatus: RewardStatus | UnknownValue;
}

/** One finished match of the player. */
export interface MatchHistoryItem {
  readonly sessionId: string;
  readonly mode: string;
  readonly map: string;
  readonly season: string;
  readonly endedAtMs: bigint;
  readonly durationMs: bigint;
  readonly team: number;
  readonly outcome: MatchOutcome | UnknownValue;
  readonly result: PlayerResult | UnknownValue;
  readonly stats: PlayerStats;
  readonly teams: readonly TeamScore[];
  readonly rated: boolean;
  readonly ratingBefore: bigint;
  readonly ratingDelta: bigint;
  readonly ratingAfter: bigint;
  readonly reward: MatchReward | null;
}

/** A page of finished matches, newest first. */
export interface MatchHistoryPage {
  readonly items: readonly MatchHistoryItem[];
  /** Pass it as `before` for the next page; null on the last one. */
  readonly nextBefore: bigint | null;
  readonly serverNowMs: bigint;
}

/** The player's rating in a mode. */
export interface MatchRating {
  readonly mode: string;
  readonly season: string;
  readonly rated: boolean;
  readonly rating: bigint;
  readonly matches: bigint;
  readonly wins: bigint;
  readonly draws: bigint;
  readonly losses: bigint;
}

/** One place of the ladder. */
export interface MatchLadderEntry {
  readonly rank: number;
  readonly playerId: string;
  readonly displayName: string;
  readonly rating: bigint;
  readonly matches: bigint;
  readonly wins: bigint;
}

/** The best players of a mode. */
export interface MatchLadder {
  readonly mode: string;
  readonly season: string;
  readonly rated: boolean;
  readonly entries: readonly MatchLadderEntry[];
  readonly serverNowMs: bigint;
}

/** A report about another player of the same match. */
export interface PlayerReportInput {
  readonly sessionId: string;
  readonly targetPlayerId: string;
  readonly category: ReportCategory;
  /** At most 280 characters. */
  readonly note?: string;
}

/**
 * Matchmaking of the signed-in player: parties, the queue, accepting a match, the ticket for its server, and history.
 *
 * A call that can pass on a second try is repeated by itself. A command whose answer is lost fails with `UnknownOutcome`;
 * sending it again is safe. The reason of a refusal is in `error.reason`.
 */
export interface MatchClient {
  /** The latest look at the player's state, or null. */
  readonly snapshot: MatchSnapshot | null;
  /** Whether the client looks at the player's state by itself. */
  readonly polling: boolean;
  /** Listens to the events; the returned function stops it. */
  subscribe(listener: (event: MatchEvent) => void): () => void;
  /** Starts looking at the player's state, now or after one interval. It ends by itself when there is nothing to wait for. */
  startPolling(options?: { readonly afterInterval?: boolean }): void;
  stopPolling(): void;
  /** Looks at the player's state once and reports what changed. */
  poll(options?: RequestOptions): Promise<MatchSnapshot>;
  /** Creates a party and starts polling. */
  partyCreate(mode?: string, options?: RequestOptions): Promise<MatchParty | null>;
  /** Joins a party by its code and starts polling. */
  partyJoin(code: string, options?: RequestOptions): Promise<MatchParty | null>;
  partyLeave(options?: RequestOptions): Promise<void>;
  /** Removes a member (leader only). */
  partyKick(playerId: string, options?: RequestOptions): Promise<MatchParty | null>;
  /** Joins the queue of a mode, with the whole party of a leader, and starts polling. */
  queueJoin(mode: string, regions?: readonly string[], options?: RequestOptions): Promise<MatchQueueEntry>;
  queueLeave(options?: RequestOptions): Promise<void>;
  accept(sessionId: string, options?: RequestOptions): Promise<MatchAcceptance>;
  decline(sessionId: string, options?: RequestOptions): Promise<MatchAcceptance>;
  /** The match the player is in, or null. */
  sessionCurrent(options?: RequestOptions): Promise<CurrentMatch | null>;
  /** The admission to the server of a match that is ready. */
  ticketGet(sessionId: string, options?: RequestOptions): Promise<MatchTicket>;
  /** The finished matches of the player; `before` is the `nextBefore` of the page before. */
  historyList(before?: bigint | string, options?: RequestOptions): Promise<MatchHistoryPage>;
  ratingGet(mode: string, options?: RequestOptions): Promise<MatchRating>;
  ladderList(mode: string, options?: RequestOptions): Promise<MatchLadder>;
  /** Reports a player of a match; the answer is the id of the report. */
  reportPlayer(input: PlayerReportInput, options?: RequestOptions): Promise<string>;
  /** Stops the polling and forgets the listeners. The player client stays open. */
  dispose(): void;
}

function readParty(part: Answer): MatchParty {
  return {
    partyId: part.id("partyId"), code: part.text("code"), leaderId: part.id("leaderId"), mode: part.text("mode"),
    capacity: part.count("capacity"), members: part.ids("members"),
  };
}

function readEndpoint(part: Answer): MatchEndpoint {
  const wss = part.text("wss");
  return { enet: part.text("enet"), wss: wss.length === 0 ? null : wss };
}

function readSnapshot(answer: Answer): MatchSnapshot {
  const state = answer.one("state", PLAYER_MATCH_STATES);
  return {
    state,
    party: answer.part("party", readParty),
    queue: answer.part("queue", (part) => ({
      mode: part.text("mode"), region: part.text("region"), enqueuedAtMs: part.i64("enqueuedAtMs"), waitMs: part.i64("waitMs"), players: part.count("players"),
    })),
    session: answer.part("session", (part) => ({
      sessionId: part.id("sessionId"), state: part.one("state", MATCH_SESSION_STATES), mode: part.text("mode"), map: part.text("map"),
      acceptDeadlineMs: part.i64("acceptDeadlineMs"), accepted: part.flag("accepted"), acceptedCount: part.count("acceptedCount"), playerCount: part.count("playerCount"),
    })),
    roomId: state === "in_room" ? answer.optionalId("roomId") : null,
    penaltyUntilMs: answer.i64("penaltyUntilMs"),
    banUntilMs: answer.i64("banUntilMs"),
    serverNowMs: answer.i64("serverNowMs"),
  };
}

function readCurrentMatch(part: Answer): CurrentMatch {
  return {
    sessionId: part.id("sessionId"), state: part.one("state", MATCH_SESSION_STATES), mode: part.text("mode"), map: part.text("map"),
    team: part.count("team"), slot: part.count("slot"),
    acceptDeadlineMs: part.i64("acceptDeadlineMs"), connectDeadlineMs: part.optionalI64("connectDeadlineMs"), startedAtMs: part.optionalI64("startedAtMs"),
    roster: part.list("roster", (entry) => ({
      playerId: entry.id("playerId"), displayName: entry.text("displayName"), team: entry.count("team"), slot: entry.count("slot"), connected: entry.flag("connected"),
    })),
    server: part.part("server", readEndpoint),
  };
}

function readHistoryItem(part: Answer): MatchHistoryItem {
  return {
    sessionId: part.id("sessionId"), mode: part.text("mode"), map: part.text("map"), season: part.text("season"),
    endedAtMs: part.i64("endedAtMs"), durationMs: part.i64("durationMs"), team: part.count("team"),
    outcome: part.one("outcome", MATCH_OUTCOMES), result: part.one("result", PLAYER_RESULTS),
    stats: part.part("stats", (stats) => ({
      kills: stats.count("kills"), deaths: stats.count("deaths"), assists: stats.count("assists"), score: stats.count("score"),
    })) ?? { kills: 0, deaths: 0, assists: 0, score: 0 },
    teams: part.list("teams", (team) => ({ team: team.count("team"), score: team.count("score") })),
    rated: part.flag("rated"), ratingBefore: part.i64("ratingBefore"), ratingDelta: part.i64("ratingDelta"), ratingAfter: part.i64("ratingAfter"),
    reward: part.part("reward", (reward) => ({
      currency: reward.text("currency"), amountMinor: reward.i64("amountMinor"), xp: reward.i64("xp"),
      wallet: reward.one("wallet", REWARD_STATUSES), xpStatus: reward.one("xpStatus", REWARD_STATUSES),
    })),
  };
}

function readAcceptance(answer: Answer): MatchAcceptance {
  return { state: answer.one("state", MATCH_SESSION_STATES), acceptedCount: answer.count("acceptedCount"), playerCount: answer.count("playerCount") };
}

/** What has to differ between two looks to be a change. */
function stateKey(snapshot: MatchSnapshot): string {
  return [snapshot.state, snapshot.session?.sessionId, snapshot.session?.state, snapshot.roomId].join("|");
}

function isReady(snapshot: MatchSnapshot): boolean { return snapshot.session?.state === "ready" || snapshot.session?.state === "live"; }

/** Whether there is nothing left to wait for. */
function isResting(snapshot: MatchSnapshot): boolean {
  const session = snapshot.session?.state;
  return snapshot.state === "idle" || isReady(snapshot) || session === "finished" || session === "cancelled";
}

class MatchClientImpl implements MatchClient {
  readonly #caller: MatchCaller;
  readonly #clock: RealtimeClock;
  readonly #intervalMs: number;
  readonly #events = new Emitter<MatchEvent>();
  #snapshot: MatchSnapshot | null = null;
  #snapshotOf: string | null = null;
  #polling = false;
  readonly #alarm: Alarm;
  #inFlight = false;
  #nextPollMs = 0;
  #disposed = false;

  constructor(options: MatchClientOptions) {
    const interval = options.pollIntervalMs ?? MATCH_POLL_INTERVAL_MS;
    if (!Number.isSafeInteger(interval) || interval < 500 || interval > 60_000) throw new CrxError(ErrorKind.Configuration);
    this.#intervalMs = interval;
    this.#clock = options.clock ?? systemClock();
    this.#caller = new MatchCaller(options.player, this.#clock);
    this.#alarm = new Alarm(this.#clock, () => void this.#look());
  }

  get snapshot(): MatchSnapshot | null { return this.#snapshotOf === this.#caller.playerId ? this.#snapshot : null; }
  get polling(): boolean { return this.#polling; }
  subscribe(listener: (event: MatchEvent) => void): () => void { return this.#events.subscribe(listener); }

  startPolling(options: { readonly afterInterval?: boolean } = {}): void {
    if (this.#disposed) return;
    this.#polling = true;
    this.#nextPollMs = this.#clock.now() + (options.afterInterval === true ? this.#intervalMs : 0);
    this.#schedule();
  }

  stopPolling(): void {
    this.#polling = false;
    this.#schedule();
  }

  async poll(options: RequestOptions = {}): Promise<MatchSnapshot> {
    const playerId = this.#caller.playerId;
    let current: MatchSnapshot;
    try {
      current = readSnapshot(await this.#call(PLAYER_OPERATIONS.playerState, {}, options));
    } catch (error: unknown) {
      const failure = asCrxError(error, PLAYER_OPERATIONS.playerState.name);
      if (failure.kind === ErrorKind.Auth) this.stopPolling();
      if (!this.#disposed) this.#events.emit({ type: "poll_failed", error: failure });
      throw failure;
    }
    const previous = this.#snapshotOf === playerId ? this.#snapshot : null;
    this.#snapshot = current;
    this.#snapshotOf = playerId ?? this.#caller.playerId;
    // Stopped before the events, so that a listener may start the polling again.
    if (isResting(current)) this.stopPolling();
    if (!this.#disposed) this.#announce(previous, current);
    return current;
  }

  async partyCreate(mode = "", options: RequestOptions = {}): Promise<MatchParty | null> {
    const operation = PLAYER_OPERATIONS.partyCreate;
    if (typeof mode !== "string" || characters(mode) > MAX_MODE_CHARACTERS) throw localError(operation.name, "invalid_mode");
    const answer = await this.#call(operation, mode.length === 0 ? {} : { mode }, options);
    this.startPolling();
    return answer.part("party", readParty);
  }

  async partyJoin(code: string, options: RequestOptions = {}): Promise<MatchParty | null> {
    const operation = PLAYER_OPERATIONS.partyJoin;
    if (!isTokenText(code, MAX_PARTY_CODE_CHARACTERS)) throw localError(operation.name, "invalid_code");
    const answer = await this.#call(operation, { code }, options);
    this.startPolling();
    return answer.part("party", readParty);
  }

  async partyLeave(options: RequestOptions = {}): Promise<void> { await this.#call(PLAYER_OPERATIONS.partyLeave, {}, options); }

  async partyKick(playerId: string, options: RequestOptions = {}): Promise<MatchParty | null> {
    const operation = PLAYER_OPERATIONS.partyKick;
    if (!isUuid(playerId)) throw localError(operation.name, "invalid_player_id");
    return (await this.#call(operation, { playerId }, options)).part("party", readParty);
  }

  async queueJoin(mode: string, regions: readonly string[] = [], options: RequestOptions = {}): Promise<MatchQueueEntry> {
    const operation = PLAYER_OPERATIONS.queueJoin;
    this.#checkMode(mode, operation);
    const answer = await this.#call(operation, { mode, ...(regions.length === 0 ? {} : { regions: [...regions] }) }, options);
    this.startPolling({ afterInterval: true });
    return { mode: answer.text("mode"), region: answer.text("region"), enqueuedAtMs: answer.i64("enqueuedAtMs"), players: answer.count("players") };
  }

  async queueLeave(options: RequestOptions = {}): Promise<void> { await this.#call(PLAYER_OPERATIONS.queueLeave, {}, options); }

  async accept(sessionId: string, options: RequestOptions = {}): Promise<MatchAcceptance> {
    return readAcceptance(await this.#callForSession(PLAYER_OPERATIONS.accept, sessionId, options));
  }

  async decline(sessionId: string, options: RequestOptions = {}): Promise<MatchAcceptance> {
    return readAcceptance(await this.#callForSession(PLAYER_OPERATIONS.decline, sessionId, options));
  }

  async sessionCurrent(options: RequestOptions = {}): Promise<CurrentMatch | null> {
    return (await this.#call(PLAYER_OPERATIONS.sessionCurrent, {}, options)).part("session", readCurrentMatch);
  }

  async ticketGet(sessionId: string, options: RequestOptions = {}): Promise<MatchTicket> {
    const operation = PLAYER_OPERATIONS.ticketGet;
    const answer = await this.#callForSession(operation, sessionId, options);
    const ticket = answer.text("ticket");
    if (ticket.length === 0) throw localError(operation.name, "no_ticket");
    return { ticket, endpoint: answer.part("endpoint", readEndpoint) ?? { enet: "", wss: null }, expiresAtMs: answer.i64("expiresAtMs") };
  }

  async historyList(before?: bigint | string, options: RequestOptions = {}): Promise<MatchHistoryPage> {
    const operation = PLAYER_OPERATIONS.historyList;
    const cursor = cursorText(before, operation.name);
    const answer = await this.#call(operation, cursor === undefined ? {} : { before: cursor }, options);
    return { items: answer.list("items", readHistoryItem), nextBefore: answer.optionalI64("nextBefore"), serverNowMs: answer.i64("serverNowMs") };
  }

  async ratingGet(mode: string, options: RequestOptions = {}): Promise<MatchRating> {
    const operation = PLAYER_OPERATIONS.ratingGet;
    this.#checkMode(mode, operation);
    const answer = await this.#call(operation, { mode }, options);
    return {
      mode: answer.text("mode"), season: answer.text("season"), rated: answer.flag("rated"), rating: answer.i64("rating"),
      matches: answer.i64("matches"), wins: answer.i64("wins"), draws: answer.i64("draws"), losses: answer.i64("losses"),
    };
  }

  async ladderList(mode: string, options: RequestOptions = {}): Promise<MatchLadder> {
    const operation = PLAYER_OPERATIONS.ladderList;
    this.#checkMode(mode, operation);
    const answer = await this.#call(operation, { mode }, options);
    return {
      mode: answer.text("mode"), season: answer.text("season"), rated: answer.flag("rated"), serverNowMs: answer.i64("serverNowMs"),
      entries: answer.list("entries", (entry) => ({
        rank: entry.count("rank"), playerId: entry.id("playerId"), displayName: entry.text("displayName"),
        rating: entry.i64("rating"), matches: entry.i64("matches"), wins: entry.i64("wins"),
      })),
    };
  }

  async reportPlayer(input: PlayerReportInput, options: RequestOptions = {}): Promise<string> {
    const operation = PLAYER_OPERATIONS.reportPlayer;
    const { sessionId, targetPlayerId, category, note = "" } = input;
    if (!isUuid(sessionId) || !isUuid(targetPlayerId)) throw localError(operation.name, "invalid_id");
    if (typeof note !== "string" || characters(note) > MAX_NOTE_CHARACTERS || !isOneOf(REPORT_CATEGORIES, category)) throw localError(operation.name, "invalid_report");
    return (await this.#call(operation, { sessionId, targetPlayerId, category, ...(note.length === 0 ? {} : { note }) }, options)).required("reportId");
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.stopPolling();
    this.#events.clear();
    this.#caller.dispose();
  }

  #checkMode(mode: unknown, operation: MatchOperation): void {
    if (typeof mode !== "string" || mode.length === 0 || characters(mode) > MAX_MODE_CHARACTERS) throw localError(operation.name, "invalid_mode");
  }

  #callForSession(operation: MatchOperation, sessionId: string, options: RequestOptions): Promise<Answer> {
    if (!isUuid(sessionId)) throw localError(operation.name, "invalid_session_id");
    return this.#call(operation, { sessionId }, options);
  }

  async #call(operation: MatchOperation, payload: Readonly<Record<string, JsonValue>>, options: RequestOptions): Promise<Answer> {
    if (this.#disposed) throw new CrxError(ErrorKind.Disposed, null, 0, { operation: operation.name });
    return new Answer(await this.#caller.call(operation, payload, options), operation.name);
  }

  #announce(previous: MatchSnapshot | null, current: MatchSnapshot): void {
    const sameMatch = previous !== null && previous.session?.sessionId === current.session?.sessionId;
    if (previous === null || stateKey(previous) !== stateKey(current)) this.#events.emit({ type: "state_changed", previous, current });
    if (current.state === "accepting" && !(sameMatch && previous.state === "accepting")) this.#events.emit({ type: "match_found", current });
    if (isReady(current) && !(sameMatch && isReady(previous))) this.#events.emit({ type: "match_ready", current });
    if ((previous?.state === "queued" || previous?.state === "accepting") && current.state === "idle") this.#events.emit({ type: "queue_stopped", current });
  }

  /** No timer while a look is on its way. */
  #schedule(): void {
    if (this.#polling && !this.#inFlight) this.#alarm.set(this.#nextPollMs);
    else this.#alarm.clear();
  }

  async #look(): Promise<void> {
    this.#inFlight = true;
    this.#nextPollMs = this.#clock.now() + this.#intervalMs;
    // The failure was reported as an event.
    await this.poll().catch(() => undefined);
    this.#inFlight = false;
    this.#schedule();
  }
}

/** Creates the matchmaking client of a player. */
export function createMatchClient(options: MatchClientOptions): MatchClient { return new MatchClientImpl(options); }
