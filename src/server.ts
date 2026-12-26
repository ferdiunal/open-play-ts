/** Match servers for Node: registration, heartbeat, tickets and results. Not for browsers: it holds the server key. */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Alarm, systemClock } from "./clock.js";
import { Diagnostics, type DiagnosticListener } from "./diagnostics.js";
import { Emitter } from "./emitter.js";
import { CrxError, ErrorKind, readErrorEnvelope } from "./error.js";
import type { IdempotencyKey } from "./ids.js";
import { parseJson, stringifyJson, type JsonValue } from "./json.js";
import { DEFAULT_RETRIES, withRetries } from "./match-caller.js";
import { createTicketVerifier, parseMatchSecret, type TicketVerifier } from "./match-ticket.js";
import {
  Answer, asCrxError, isBuildLabel, isInteger, isOneOf, isTokenText, isUuid, isWireKey, localError,
  MATCH_SESSION_STATES, MAX_MATCH_PLAYERS, operationHeaders, operationPath, resultFields, SERVER_OPERATIONS,
  type MatchOperation, type MatchResult, type MatchSessionState, type UnknownValue,
} from "./match-wire.js";
import { identify } from "./platform.js";
import type { RealtimeClock } from "./realtime.js";
import { abortable, readBody, rootUrl, type RequestOptions } from "./transport.js";

export { CrxError, ErrorKind } from "./error.js";
export type { JsonValue } from "./json.js";
export type { RequestOptions } from "./transport.js";
export type { RealtimeClock } from "./realtime.js";
export { DIAGNOSTIC_KINDS } from "./diagnostics.js";
export type { DiagnosticEvent, DiagnosticKind, DiagnosticListener } from "./diagnostics.js";
export { createTicketVerifier, parseMatchSecret, TICKET_FAILURES, verifyMatchTicket } from "./match-ticket.js";
export type { TicketClaims, TicketExpectation, TicketFailure, TicketVerdict, TicketVerifier, TicketVerifierOptions } from "./match-ticket.js";
export { MATCH_OUTCOMES, MATCH_SESSION_STATES, UNKNOWN_VALUE } from "./match-wire.js";
export type { MatchOutcome, MatchResult, MatchSessionState, PlayerReport, PlayerStats, TeamScore, UnknownValue } from "./match-wire.js";
export { SDK_VERSION } from "./platform.js";

/** Time between two heartbeats of a match server. */
export const SERVER_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2_097_152;
const DEFAULT_CAPACITY = 10;
const MAX_CAPACITY = 128;
const MAX_SCORE_BP = 10_000;
const MAX_EVIDENCE_BYTES = 2_048;
const CONFIG = "server_config";

/** What a match server is doing. */
export const SERVER_STATES = ["idle", "reserved", "busy", "draining"] as const;
export type ServerState = (typeof SERVER_STATES)[number];
/** Why a server gives up a match. */
export const SERVER_CANCEL_REASONS = ["server_not_ready", "no_show", "server_cancelled", "max_duration"] as const;
export type ServerCancelReason = (typeof SERVER_CANCEL_REASONS)[number];
/** Why a player is no longer in the match. */
export const LEAVE_REASONS = ["disconnected", "quit", "kicked", "afk"] as const;
export type LeaveReason = (typeof LEAVE_REASONS)[number];
/** What a server found suspicious. */
export const CHEAT_SIGNALS = ["speed", "teleport", "fire_rate", "impossible_hit", "aim_snap", "input_tamper", "other"] as const;
export type CheatSignal = (typeof CHEAT_SIGNALS)[number];
/** What happened to a reported signal. */
export const SIGNAL_OUTCOMES = ["created", "merged", "deduplicated"] as const;
export type SignalOutcome = (typeof SIGNAL_OUTCOMES)[number];

/** Who a match server is and where it listens. */
export interface MatchServerConfig {
  /** The API root: HTTPS, or HTTP on this machine. */
  readonly baseUrl: string;
  readonly environmentId: string;
  /** The server API key. Keep it out of the game and out of logs. */
  readonly serverKey: string;
  /** A UUID that stays the same when the server restarts, and is different for every server. */
  readonly serverId: string;
  /** A lower-case key such as `eu`. */
  readonly region: string;
  /** The version label of the game. */
  readonly build: string;
  /** How many players fit, 1 to 128. Default 10. */
  readonly capacity?: number;
  /** `host:port` for ENet clients and, optionally, the `wss://` address for WebSocket clients. */
  readonly endpoints: { readonly enet: string; readonly wss?: string };
}

/** Options of `matchServerConfigFromEnvironment`. */
export interface MatchServerEnvironmentOptions {
  /** The variables. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Where the server id is kept when `CRX_SERVER_ID` is not set. Default: `.open-play/server_id` in the working directory. */
  readonly serverIdPath?: string;
}

/** Options of `createMatchServer`. */
export interface MatchServerOptions {
  readonly config: MatchServerConfig;
  /** Sends the requests, and sees the server key. Default: the `fetch` of Node. */
  readonly fetch?: typeof globalThis.fetch;
  /** Time limit of one attempt, 1 to 120000. Default 10000. */
  readonly timeoutMs?: number;
  /** Receives an event for every request and retry; never a key, a body, a ticket or an id. */
  readonly diagnostics?: DiagnosticListener;
  /** Time and timers, for tests. */
  readonly clock?: RealtimeClock;
  /** Unix time in milliseconds, for tests. */
  readonly nowMs?: () => number;
}

/** A player a match expects. */
export interface AssignedPlayer {
  readonly playerId: string;
  readonly team: number;
  readonly slot: number;
}

/** The match a server has to run. Its secret stays inside the SDK. */
export interface MatchAssignment {
  readonly sessionId: string;
  readonly mode: string;
  readonly map: string;
  readonly roster: readonly AssignedPlayer[];
  readonly deadlines: {
    /** Unix time by which `ready()` must be called. */
    readonly readyDeadlineMs: bigint;
    /** How long the players have to connect after that. */
    readonly connectWindowMs: bigint;
    /** The longest a match may take. */
    readonly maxDurationMs: bigint;
  };
}

/** A player whose ticket was accepted. */
export interface AdmittedPlayer extends AssignedPlayer {
  readonly displayName: string;
}

/** A suspicion about a player. */
export interface CheatReport {
  readonly playerId: string;
  readonly signal: CheatSignal;
  /** How sure the server is, 0 to 10000. */
  readonly scoreBp: number;
  /** What was measured; at most 2048 bytes as JSON. */
  readonly evidence?: Readonly<Record<string, JsonValue>>;
  /** The match it happened in. Default: the one the server runs. */
  readonly sessionId?: string;
}

/** What a match server reports. */
export type MatchServerEvent =
  /** A new match: load the map, then call `ready()`. */
  | { readonly type: "assignment_received"; readonly assignment: MatchAssignment }
  /** Open Play took the match back. */
  | { readonly type: "assignment_revoked"; readonly sessionId: string }
  /** Players were taken out of the running match: disconnect them. */
  | { readonly type: "players_removed"; readonly playerIds: readonly string[] }
  /** A heartbeat failed; the next one follows as usual. */
  | { readonly type: "heartbeat_failed"; readonly error: CrxError };

/**
 * A match server: it registers itself, asks for work with every heartbeat, admits the players by their tickets and reports the
 * result. A call that needs a match fails with `no_assignment` when there is none.
 */
export interface MatchServer {
  readonly serverId: string;
  readonly state: ServerState;
  /** Whether the server is registered and its heartbeat runs. */
  readonly registered: boolean;
  /** The match of the server, or null. */
  readonly assignment: MatchAssignment | null;
  /** Listens to the events; the returned function stops it. */
  subscribe(listener: (event: MatchServerEvent) => void): () => void;
  /** Registers the server and starts its heartbeat, one every 5 seconds. */
  register(options?: RequestOptions): Promise<void>;
  /** Takes the server out of the list and stops its heartbeat. */
  deregister(options?: RequestOptions): Promise<void>;
  /** Sends a heartbeat now. */
  heartbeatNow(options?: RequestOptions): Promise<void>;
  /** Tells how many players are connected; the next heartbeat reports it. */
  setPlayers(count: number): void;
  /** Counts simulation steps that took too long; the next heartbeat reports the sum. */
  noteTickOverrun(count?: number): void;
  /** Takes no new match any more, for example before a shutdown. */
  setDraining(): void;
  /** The map is loaded and players may connect. Returns by when they have to. */
  ready(options?: RequestOptions): Promise<{ readonly state: MatchSessionState | UnknownValue; readonly connectDeadlineMs: bigint }>;
  /** Checks a ticket here first and then with Open Play. A refusal names its reason, for example `expired` or `replayed`. */
  consumeTicket(ticket: string, options?: RequestOptions): Promise<AdmittedPlayer>;
  /** Everybody is in: the match begins. */
  startMatch(options?: RequestOptions): Promise<{ readonly state: MatchSessionState | UnknownValue; readonly startedAtMs: bigint }>;
  /** Gives up the match. Default: `server_cancelled`. */
  cancelMatch(reason?: ServerCancelReason, options?: RequestOptions): Promise<void>;
  /** A player is gone. Default: `disconnected`. */
  playerLeft(playerId: string, reason?: LeaveReason, options?: RequestOptions): Promise<void>;
  /** Reports the result and frees the server for the next match. */
  submitResults(result: MatchResult, options?: RequestOptions): Promise<void>;
  /** Reports a suspicion. It never punishes a player by itself. */
  reportSignal(report: CheatReport, options?: RequestOptions): Promise<{ readonly reportId: string; readonly outcome: SignalOutcome | UnknownValue; readonly count: number }>;
  /** Forgets the match without telling Open Play. */
  clearAssignment(): void;
  /** Stops the heartbeat and forgets the match. It does not deregister. */
  dispose(): void;
}

// ─── The configuration ──────────────────────────────────────────────────────

function readServerId(path: string): string {
  try {
    const stored = readFileSync(path, "utf8").trim().toLowerCase();
    if (isUuid(stored)) return stored;
  } catch { /* The first start. */ }
  const created = randomUUID();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, created);
  } catch { /* A read-only disk: the server has another id after a restart. */ }
  return created;
}

function isRoot(url: string): boolean {
  try { rootUrl(url); return true; } catch { return false; }
}

/** Keeps the server key out of `console.log` and `JSON.stringify`. */
function hideKey(config: MatchServerConfig): MatchServerConfig {
  const shown = (): Omit<MatchServerConfig, "serverKey"> => {
    const { serverKey: _hidden, ...rest } = config;
    return rest;
  };
  return Object.defineProperties(config, {
    toJSON: { value: shown },
    [Symbol.for("nodejs.util.inspect.custom")]: { value: shown },
  });
}

/**
 * Reads the configuration from `CRX_API_URL`, `CRX_ENVIRONMENT_ID`, `CRX_SERVER_KEY`, `CRX_REGION`, `CRX_BUILD`,
 * `CRX_ENDPOINT_ENET` and, optionally, `CRX_ENDPOINT_WSS`, `CRX_CAPACITY` and `CRX_SERVER_ID`. The reason of the error names
 * every variable that is missing or wrong, separated by `:`, and never a value.
 */
export function matchServerConfigFromEnvironment(options: MatchServerEnvironmentOptions = {}): MatchServerConfig {
  const env = options.env ?? process.env;
  const problems: string[] = [];
  const read = (name: string, valid: (value: string) => boolean, optional = false): string => {
    const value = env[name] ?? "";
    if (!(optional && value === "") && !valid(value)) problems.push(name);
    return value;
  };
  const baseUrl = read("CRX_API_URL", isRoot);
  const environmentId = read("CRX_ENVIRONMENT_ID", isUuid).toLowerCase();
  const serverKey = read("CRX_SERVER_KEY", (value) => isTokenText(value, 4_096));
  const region = read("CRX_REGION", isWireKey);
  const build = read("CRX_BUILD", isBuildLabel);
  const enet = read("CRX_ENDPOINT_ENET", (value) => isTokenText(value, 256));
  const wss = read("CRX_ENDPOINT_WSS", (value) => isTokenText(value, 200), true);
  const capacity = read("CRX_CAPACITY", (value) => /^[0-9]{1,3}$/.test(value) && isInteger(Number(value), 1, MAX_CAPACITY), true);
  const givenId = read("CRX_SERVER_ID", isUuid, true).toLowerCase();
  if (problems.length > 0) throw localError(CONFIG, problems.join(":"), ErrorKind.Configuration);
  return hideKey({
    baseUrl, environmentId, serverKey, region, build,
    serverId: givenId === "" ? readServerId(resolve(options.serverIdPath ?? ".open-play/server_id")) : givenId,
    capacity: capacity === "" ? DEFAULT_CAPACITY : Number(capacity),
    endpoints: { enet, ...(wss === "" ? {} : { wss }) },
  });
}

/** The configuration as it is used, or an error whose reason names the fields that are wrong. */
function checkConfig(config: MatchServerConfig): Required<MatchServerConfig> {
  const { baseUrl, environmentId, serverKey, serverId, region, build, capacity = DEFAULT_CAPACITY, endpoints } = config;
  const checks: Readonly<Record<string, boolean>> = {
    baseUrl: isRoot(baseUrl), environmentId: isUuid(environmentId), serverKey: isTokenText(serverKey, 4_096), serverId: isUuid(serverId),
    region: isWireKey(region), build: isBuildLabel(build), capacity: isInteger(capacity, 1, MAX_CAPACITY),
    endpoints: isTokenText(endpoints?.enet, 256) && (endpoints.wss === undefined || isTokenText(endpoints.wss, 200)),
  };
  const problems = Object.keys(checks).filter((name) => !checks[name]);
  if (problems.length > 0) throw localError(CONFIG, problems.join(":"), ErrorKind.Configuration);
  return {
    baseUrl: rootUrl(baseUrl), environmentId: environmentId.toLowerCase(), serverKey, serverId: serverId.toLowerCase(), region, build, capacity,
    endpoints: { enet: endpoints.enet, ...(endpoints.wss === undefined ? {} : { wss: endpoints.wss }) },
  };
}

// ─── The requests ───────────────────────────────────────────────────────────

/** Sends the messages of a match server with its key. */
class ServerCaller {
  readonly #config: Required<MatchServerConfig>;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #diagnostics: Diagnostics;
  readonly #clock: RealtimeClock;

  constructor(config: Required<MatchServerConfig>, options: MatchServerOptions, clock: RealtimeClock) {
    this.#config = config;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#timeoutMs = this.#limit(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    this.#diagnostics = new Diagnostics(options.diagnostics);
    this.#clock = clock;
  }

  async call(operation: MatchOperation, payload: Readonly<Record<string, JsonValue>>, options: RequestOptions = {}, retries = DEFAULT_RETRIES): Promise<Answer> {
    const timeoutMs = this.#limit(options.timeoutMs ?? this.#timeoutMs);
    const answer = await withRetries(operation, this.#clock, options.signal, options.maxRetries ?? retries,
      (attempt, key) => this.#send(operation, stringifyJson(payload), key!, attempt, timeoutMs, options.signal));
    return new Answer(answer, operation.name);
  }

  #limit(value: number): number {
    if (!isInteger(value, 1, 120_000)) throw new CrxError(ErrorKind.Configuration);
    return value;
  }

  async #send(operation: MatchOperation, body: string, key: IdempotencyKey, attempt: number, timeoutMs: number, signal: AbortSignal | undefined): Promise<JsonValue> {
    const controller = new AbortController();
    let interruption: ErrorKind = ErrorKind.Cancelled;
    const cancel = (): void => controller.abort();
    if (signal?.aborted) throw new CrxError(interruption);
    signal?.addEventListener("abort", cancel, { once: true });
    const deadline = new Alarm(this.#clock, () => { interruption = ErrorKind.Timeout; controller.abort(); });
    deadline.set(this.#clock.now() + timeoutMs);
    const path = operationPath(operation);
    const trace = this.#diagnostics.request("POST", path, attempt);
    let failure: CrxError | null = null;
    try {
      const response = await this.#open(path, operation, body, key, controller.signal);
      trace.answered(response);
      return await this.#read(response, controller.signal);
    } catch (error: unknown) {
      failure = controller.signal.aborted ? new CrxError(interruption) : asCrxError(error, operation.name);
      throw failure;
    } finally {
      deadline.clear();
      signal?.removeEventListener("abort", cancel);
      trace.end(failure);
    }
  }

  async #open(path: string, operation: MatchOperation, body: string, key: IdempotencyKey, signal: AbortSignal): Promise<Response> {
    const headers = identify(new Headers({
      Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${this.#config.serverKey}`,
      "x-crx-env": this.#config.environmentId, "Idempotency-Key": key, ...operationHeaders(operation),
    }));
    try {
      return await abortable(this.#fetch(this.#config.baseUrl + path, {
        method: "POST", headers, body, redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal,
      }), signal);
    } catch { throw new CrxError(ErrorKind.Network); }
  }

  async #read(response: Response, signal: AbortSignal): Promise<JsonValue> {
    const { status } = response;
    if (!response.ok) {
      const kind = status === 401 || status === 403 ? ErrorKind.Auth : ErrorKind.Http;
      const told = await readErrorEnvelope(response, signal);
      // Whoever answers with the key must not bring it into an error or a log.
      const echoed = [told.code, told.reason].some((text) => text?.includes(this.#config.serverKey) === true);
      throw new CrxError(kind, status, 0, echoed ? {} : told);
    }
    try {
      if (response.redirected || status !== 200) throw new Error();
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new Error();
      return parseJson(await readBody(response, MAX_RESPONSE_BYTES, signal), MAX_RESPONSE_BYTES);
    } catch { throw new CrxError(ErrorKind.Contract, status, 0, { reason: "unexpected_answer" }); }
  }
}

// ─── The server ─────────────────────────────────────────────────────────────

function readAssignment(part: Answer): { readonly assignment: MatchAssignment; readonly secret: Uint8Array } {
  const secret = parseMatchSecret(part.text("matchSecret"));
  const sessionId = part.optionalId("sessionId");
  if (secret === null || sessionId === null) throw localError(SERVER_OPERATIONS.heartbeat.name, "bad_assignment");
  return {
    secret,
    assignment: {
      sessionId, mode: part.text("mode"), map: part.text("map"),
      roster: part.list("roster", (player) => ({ playerId: player.id("playerId"), team: player.count("team"), slot: player.count("slot") })),
      deadlines: part.part("deadlines", (limits) => ({
        readyDeadlineMs: limits.i64("readyDeadlineMs"), connectWindowMs: limits.i64("connectWindowMs"), maxDurationMs: limits.i64("maxDurationMs"),
      })) ?? { readyDeadlineMs: 0n, connectWindowMs: 0n, maxDurationMs: 0n },
    },
  };
}

class MatchServerImpl implements MatchServer {
  readonly #config: Required<MatchServerConfig>;
  readonly #clock: RealtimeClock;
  readonly #caller: ServerCaller;
  readonly #verifier: TicketVerifier;
  readonly #events = new Emitter<MatchServerEvent>();
  readonly #alarm: Alarm;
  #state: ServerState = "idle";
  #registered = false;
  #assignment: MatchAssignment | null = null;
  /** The matches that ended while a heartbeat was on its way: its answer may still name them. */
  readonly #endedMeanwhile = new Set<string>();
  #beatsInFlight = 0;
  #players = 0;
  #tickOverruns = 0;
  #disposed = false;

  constructor(options: MatchServerOptions) {
    this.#config = checkConfig(options.config);
    this.#clock = options.clock ?? systemClock();
    this.#caller = new ServerCaller(this.#config, options, this.#clock);
    this.#verifier = createTicketVerifier({
      serverId: this.#config.serverId, environmentId: this.#config.environmentId, ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    });
    this.#alarm = new Alarm(this.#clock, () => void this.#regularBeat());
  }

  get serverId(): string { return this.#config.serverId; }
  get state(): ServerState { return this.#state; }
  get registered(): boolean { return this.#registered; }
  get assignment(): MatchAssignment | null { return this.#assignment; }
  subscribe(listener: (event: MatchServerEvent) => void): () => void { return this.#events.subscribe(listener); }

  async register(options: RequestOptions = {}): Promise<void> {
    const { serverId, region, build, capacity, endpoints } = this.#config;
    await this.#call(SERVER_OPERATIONS.register, { serverId, region, build, capacity, endpoints: { ...endpoints } }, options);
    if (this.#disposed) return;
    this.#registered = true;
    this.#alarm.set(this.#clock.now() + SERVER_HEARTBEAT_INTERVAL_MS);
  }

  async deregister(options: RequestOptions = {}): Promise<void> {
    await this.#call(SERVER_OPERATIONS.deregister, { serverId: this.serverId }, options);
    this.#registered = false;
    this.#alarm.clear();
    this.#state = "idle";
  }

  async heartbeatNow(options: RequestOptions = {}): Promise<void> {
    const operation = SERVER_OPERATIONS.heartbeat;
    const held = this.#assignment?.sessionId ?? null;
    this.#beatsInFlight += 1;
    try {
      const answer = await this.#call(operation, {
        serverId: this.serverId, state: this.#state, players: this.#players, tickOverruns: String(this.#tickOverruns), ...(held === null ? {} : { sessionId: held }),
      }, { ...options, maxRetries: options.maxRetries ?? 0 });
      if (!this.#disposed) this.#applyBeat(answer, held);
    } catch (error: unknown) {
      const failure = asCrxError(error, operation.name);
      this.#events.emit({ type: "heartbeat_failed", error: failure });
      throw failure;
    } finally {
      this.#beatsInFlight -= 1;
      if (this.#beatsInFlight === 0) this.#endedMeanwhile.clear();
    }
  }

  setPlayers(count: number): void {
    if (!isInteger(count, 0, 4_294_967_295)) throw localError(SERVER_OPERATIONS.heartbeat.name, "invalid_players");
    this.#players = count;
  }

  noteTickOverrun(count = 1): void { this.#tickOverruns += isInteger(count, 0, Number.MAX_SAFE_INTEGER - this.#tickOverruns) ? count : 0; }
  setDraining(): void { this.#state = "draining"; }

  async ready(options: RequestOptions = {}): ReturnType<MatchServer["ready"]> {
    const answer = await this.#callForMatch(SERVER_OPERATIONS.ready, {}, options);
    return { state: answer.one("state", MATCH_SESSION_STATES), connectDeadlineMs: answer.i64("connectDeadlineMs") };
  }

  async consumeTicket(ticket: string, options: RequestOptions = {}): Promise<AdmittedPlayer> {
    const operation = SERVER_OPERATIONS.consume;
    const verdict = await this.#verifier.verify(ticket, this.#sessionId(operation));
    if (!verdict.ok) throw localError(operation.name, verdict.failure);
    const answer = await this.#callForMatch(operation, { ticket }, options);
    const playerId = answer.id("playerId");
    if (playerId !== verdict.claims.playerId.toLowerCase()) throw localError(operation.name, "player_mismatch");
    return { playerId, team: answer.count("team"), slot: answer.count("slot"), displayName: answer.text("displayName") };
  }

  async startMatch(options: RequestOptions = {}): ReturnType<MatchServer["startMatch"]> {
    const sessionId = this.#sessionId(SERVER_OPERATIONS.start);
    const answer = await this.#callForMatch(SERVER_OPERATIONS.start, {}, options);
    if (this.#assignment?.sessionId === sessionId && this.#state !== "draining") this.#state = "busy";
    return { state: answer.one("state", MATCH_SESSION_STATES), startedAtMs: answer.i64("startedAtMs") };
  }

  async cancelMatch(reason: ServerCancelReason = "server_cancelled", options: RequestOptions = {}): Promise<void> {
    const operation = SERVER_OPERATIONS.cancel;
    const sessionId = this.#sessionId(operation);
    if (!isOneOf(SERVER_CANCEL_REASONS, reason)) throw localError(operation.name, "invalid_cancel_reason");
    await this.#callForMatch(operation, { reason }, options);
    this.#end(sessionId);
  }

  async playerLeft(playerId: string, reason: LeaveReason = "disconnected", options: RequestOptions = {}): Promise<void> {
    const operation = SERVER_OPERATIONS.playerLeft;
    this.#sessionId(operation);
    if (!isUuid(playerId)) throw localError(operation.name, "invalid_player_id");
    if (!isOneOf(LEAVE_REASONS, reason)) throw localError(operation.name, "invalid_leave_reason");
    await this.#callForMatch(operation, { playerId, reason }, options);
  }

  async submitResults(result: MatchResult, options: RequestOptions = {}): Promise<void> {
    const operation = SERVER_OPERATIONS.submitResults;
    const sessionId = this.#sessionId(operation);
    await this.#callForMatch(operation, resultFields(result, MAX_MATCH_PLAYERS, operation.name), options);
    this.#end(sessionId);
  }

  async reportSignal(report: CheatReport, options: RequestOptions = {}): ReturnType<MatchServer["reportSignal"]> {
    const operation = SERVER_OPERATIONS.reportSignal;
    const { playerId, signal, scoreBp, evidence = {}, sessionId = this.#sessionId(operation) } = report;
    if (!isUuid(sessionId)) throw localError(operation.name, "invalid_session_id");
    if (!isUuid(playerId) || !isOneOf(CHEAT_SIGNALS, signal) || !isInteger(scoreBp, 0, MAX_SCORE_BP)) throw localError(operation.name, "invalid_signal");
    let encoded: string;
    try { encoded = stringifyJson(evidence); } catch { throw localError(operation.name, "invalid_evidence"); }
    if (Buffer.byteLength(encoded) > MAX_EVIDENCE_BYTES) throw localError(operation.name, "evidence_too_large");
    const answer = await this.#call(operation, { serverId: this.serverId, sessionId, playerId, signal, scoreBp, evidence: encoded }, options);
    return { reportId: answer.required("reportId"), outcome: answer.one("outcome", SIGNAL_OUTCOMES), count: answer.count("count") };
  }

  clearAssignment(): void { if (this.#assignment !== null) this.#end(this.#assignment.sessionId); }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#registered = false;
    this.#alarm.clear();
    this.clearAssignment();
    this.#events.clear();
  }

  async #regularBeat(): Promise<void> {
    const nextBeatMs = this.#clock.now() + SERVER_HEARTBEAT_INTERVAL_MS;
    // The failure was reported as an event.
    await this.heartbeatNow().catch(() => undefined);
    if (this.#registered) this.#alarm.set(nextBeatMs);
  }

  #applyBeat(answer: Answer, held: string | null): void {
    const revoked = answer.optionalId("revokedSessionId");
    if (revoked !== null && revoked === this.#assignment?.sessionId && revoked === held) {
      this.#end(revoked);
      this.#events.emit({ type: "assignment_revoked", sessionId: revoked });
    }
    const fresh = answer.part("assignment", readAssignment);
    if (fresh !== null && fresh.assignment.sessionId !== this.#assignment?.sessionId && !this.#endedMeanwhile.has(fresh.assignment.sessionId)) {
      this.clearAssignment();
      this.#assignment = fresh.assignment;
      this.#verifier.beginSession(fresh.assignment.sessionId, fresh.secret);
      // The server stays `idle` until the match starts: Open Play has reserved it already.
      this.#events.emit({ type: "assignment_received", assignment: fresh.assignment });
    }
    const playerIds = answer.ids("removedPlayerIds");
    if (playerIds.length > 0 && this.#assignment !== null) this.#events.emit({ type: "players_removed", playerIds });
  }

  #end(sessionId: string): void {
    if (this.#beatsInFlight > 0) this.#endedMeanwhile.add(sessionId);
    this.#verifier.endSession(sessionId);
    if (this.#assignment?.sessionId !== sessionId) return;
    this.#assignment = null;
    if (this.#state !== "draining") this.#state = "idle";
  }

  #sessionId(operation: MatchOperation): string {
    if (this.#assignment === null) throw localError(operation.name, "no_assignment");
    return this.#assignment.sessionId;
  }

  #callForMatch(operation: MatchOperation, payload: Readonly<Record<string, JsonValue>>, options: RequestOptions): Promise<Answer> {
    return this.#call(operation, { serverId: this.serverId, sessionId: this.#sessionId(operation), ...payload }, options);
  }

  async #call(operation: MatchOperation, payload: Readonly<Record<string, JsonValue>>, options: RequestOptions): Promise<Answer> {
    if (this.#disposed) throw new CrxError(ErrorKind.Disposed, null, 0, { operation: operation.name });
    return this.#caller.call(operation, payload, options);
  }
}

/** Creates a match server. Call `register()` to start it. */
export function createMatchServer(options: MatchServerOptions): MatchServer { return new MatchServerImpl(options); }
