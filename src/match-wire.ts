import { CrxError, ErrorKind } from "./error.js";
import type { JsonValue } from "./json.js";
import { createPluginBinding, type PluginOperationDefinition } from "./plugin.js";

// ─── Values with a fixed set of names ───────────────────────────────────────

/** What a value becomes that this SDK does not know: a newer server may send one. */
export const UNKNOWN_VALUE = "unknown";
/** See `UNKNOWN_VALUE`. */
export type UnknownValue = typeof UNKNOWN_VALUE;

/** What the player is doing: nothing, in a party, in a queue, accepting a match, in a match or in a room. */
export const PLAYER_MATCH_STATES = ["idle", "in_party", "queued", "accepting", "in_match", "in_room"] as const;
export type PlayerMatchState = (typeof PLAYER_MATCH_STATES)[number];
/** The life of a match, from the accept window to its end. */
export const MATCH_SESSION_STATES = ["accepting", "allocating", "allocated", "ready", "live", "finished", "cancelled"] as const;
export type MatchSessionState = (typeof MATCH_SESSION_STATES)[number];
/** Which team won. */
export const MATCH_OUTCOMES = ["team0_win", "team1_win", "draw"] as const;
export type MatchOutcome = (typeof MATCH_OUTCOMES)[number];
/** How the match ended for the player. */
export const PLAYER_RESULTS = ["win", "loss", "draw", "abandoned"] as const;
export type PlayerResult = (typeof PLAYER_RESULTS)[number];
/** What happened to a reward. */
export const REWARD_STATUSES = ["none", "granted", "module_disabled", "refused", "no_character"] as const;
export type RewardStatus = (typeof REWARD_STATUSES)[number];
/** Why a player is reported. */
export const REPORT_CATEGORIES = ["cheating", "griefing", "abusive_chat", "afk", "other"] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];
/** The life of a room. */
export const ROOM_PHASES = ["lobby", "live", "finished", "closed"] as const;
export type RoomPhase = (typeof ROOM_PHASES)[number];
/** How well the bots of a room play. */
export const BOT_DIFFICULTIES = ["easy", "medium", "hard"] as const;
export type BotDifficulty = (typeof BOT_DIFFICULTIES)[number];

/** The value when it is one of the known names, else `unknown`. */
export function knownOr<Known extends string>(known: readonly Known[], value: unknown): Known | UnknownValue {
  return isOneOf(known, value) ? value : UNKNOWN_VALUE;
}

/** Whether a value is one of the known names. */
export function isOneOf<Known extends string>(known: readonly Known[], value: unknown): value is Known {
  return typeof value === "string" && (known as readonly string[]).includes(value);
}

// ─── The messages ───────────────────────────────────────────────────────────

export const MATCH_PLUGIN_ID = "match";
const SCHEMA_VERSION = 1;

/** One message of the plugin: its label in errors, its id on the wire and whether it only reads. */
export interface MatchOperation {
  readonly name: string;
  readonly message: string;
  readonly kind: "query" | "command";
}

const query = (name: string, message: string): MatchOperation => ({ name, message, kind: "query" });
const command = (name: string, message: string): MatchOperation => ({ name, message, kind: "command" });

/** The messages a player sends. */
export const PLAYER_OPERATIONS = {
  playerState: query("player_state", "match.player.state.get"),
  partyCreate: command("party_create", "match.party.create"),
  partyJoin: command("party_join", "match.party.join"),
  partyLeave: command("party_leave", "match.party.leave"),
  partyKick: command("party_kick", "match.party.kick"),
  queueJoin: command("queue_join", "match.queue.join"),
  queueLeave: command("queue_leave", "match.queue.leave"),
  accept: command("accept", "match.session.accept"),
  decline: command("decline", "match.session.decline"),
  sessionCurrent: query("session_current", "match.session.current.get"),
  ticketGet: query("ticket_get", "match.session.ticket.get"),
  historyList: query("history_list", "match.history.list"),
  ratingGet: query("rating_get", "match.rating.get"),
  ladderList: query("ladder_list", "match.ladder.list"),
  reportPlayer: command("report_player", "match.report.create"),
  roomList: query("room_list", "match.room.list"),
  roomCreate: command("room_create", "match.room.create"),
  roomJoin: command("room_join", "match.room.join"),
  roomQuickJoin: command("room_quick_join", "match.room.quick_join"),
  roomLeave: command("room_leave", "match.room.leave"),
  roomGet: query("room_get", "match.room.get"),
  roomHeartbeat: command("room_heartbeat", "match.room.heartbeat"),
  roomKick: command("room_kick", "match.room.kick"),
  roomFinish: command("room_finish", "match.room.finish"),
  roomClose: command("room_close", "match.room.close"),
} as const;

/** The messages a match server sends. */
export const SERVER_OPERATIONS = {
  register: command("server_register", "match.server.register"),
  deregister: command("server_deregister", "match.server.deregister"),
  heartbeat: command("server_heartbeat", "match.server.heartbeat"),
  ready: command("server_ready", "match.server.ready"),
  consume: command("session_consume", "match.session.consume"),
  start: command("session_start", "match.session.start"),
  cancel: command("session_cancel", "match.session.cancel"),
  playerLeft: command("player_left", "match.session.player_left"),
  submitResults: command("results_submit", "match.results.submit"),
  reportSignal: command("report_signal", "match.report.signal"),
} as const;

/** The path of a message below the API root. */
export function operationPath(operation: MatchOperation): string {
  return `/v1/plugins/${MATCH_PLUGIN_ID}/${operation.kind === "query" ? "queries" : "commands"}/${operation.message}.input`;
}

/** The headers that name a message. */
export function operationHeaders(operation: MatchOperation): Record<string, string> {
  return { "x-crx-schema-version": String(SCHEMA_VERSION), "x-crx-message-type": `${operation.message}.input` };
}

function definitionOf(operation: MatchOperation): PluginOperationDefinition {
  const shared = {
    name: operation.name, kind: operation.kind, path: operationPath(operation), method: "POST", schemaVersion: SCHEMA_VERSION,
    requestSchema: "Payload", responseSchema: "Payload", success: 200, access: "player", journal: "none",
    requestMessageType: `${operation.message}.input`, responseMessageType: `${operation.message}.output`,
  } as const;
  return operation.kind === "query"
    ? { ...shared, retry: "read", idempotencyRequired: false }
    : { ...shared, retry: "same-key-command", idempotencyRequired: true, receiptRetentionSeconds: 86_400 };
}

/** The operations of the player by their label, as the binding wants them. */
function definitionsOf(kind: MatchOperation["kind"]): Record<string, PluginOperationDefinition> {
  return Object.fromEntries(Object.values(PLAYER_OPERATIONS).filter((operation) => operation.kind === kind)
    .map((operation) => [operation.name, definitionOf(operation)]));
}

/**
 * The binding of the player messages. Payloads and answers are opaque JSON here: this SDK builds and reads them by hand,
 * so that an older server never sees a field it does not know and a newer one can add fields to its answers. The hash
 * below only marks this binding; it is not sent and says nothing about the schema of the server.
 */
export const MATCH_BINDING = createPluginBinding({
  pluginId: MATCH_PLUGIN_ID,
  version: "1.2.0",
  schemaSha256: "0".repeat(64),
  protocolVersion: 1,
  codecProfile: "plugin-v1-decimal-int64",
  schemas: { Payload: { "x-crx-json-value": true } },
  queries: definitionsOf("query"),
  commands: definitionsOf("command"),
  modules: {},
});

// ─── Checks before the network ──────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WIRE_KEY = /^[a-z][a-z0-9_]{0,31}$/;
const BUILD_LABEL = /^[0-9A-Za-z._-]{1,40}$/;
const I64_TEXT = /^(?:0|-?[1-9][0-9]{0,18})$/;
const MAX_I64 = 9_223_372_036_854_775_807n;
const MIN_I64 = -9_223_372_036_854_775_808n;
export const MAX_RESULT_DURATION_MS = 86_400_000;
export const MAX_MATCH_PLAYERS = 10;
const TEAMS_PER_MATCH = 2;

export function isUuid(value: unknown): value is string { return typeof value === "string" && UUID.test(value); }
/** A key of the plugin's settings: a mode, a map or a region. */
export function isWireKey(value: unknown): value is string { return typeof value === "string" && WIRE_KEY.test(value); }
export function isBuildLabel(value: unknown): value is string { return typeof value === "string" && BUILD_LABEL.test(value); }
/** Visible ASCII without spaces. */
export function isTokenText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && /^[\x21-\x7e]+$/.test(value);
}
export function isInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}
/** The length of a text as the server counts it: a character outside the basic plane is one. */
export function characters(text: string): number { return [...text].length; }

/** An error found before or without an answer of the server. */
export function localError(operation: string, reason: string, kind: ErrorKind = ErrorKind.Contract): CrxError {
  return new CrxError(kind, null, 0, { operation, reason });
}

/** Any thrown value as an error of this SDK. */
export function asCrxError(error: unknown, operation: string): CrxError {
  return error instanceof CrxError ? error : new CrxError(ErrorKind.Contract, null, 0, { operation });
}

/** The value of a decimal text when it is a 64-bit integer in its shortest form, else null. */
export function parseI64(text: unknown): bigint | null {
  if (typeof text !== "string" || !I64_TEXT.test(text)) return null;
  const value = BigInt(text);
  return value >= MIN_I64 && value <= MAX_I64 ? value : null;
}

/** The cursor of a list as text; undefined when none was given. */
export function cursorText(value: bigint | string | undefined, operation: string): string | undefined {
  if (value === undefined) return undefined;
  const text = typeof value === "bigint" ? value.toString() : value;
  if (parseI64(text) === null) throw localError(operation, "invalid_cursor");
  return text;
}

// ─── The result of a match ──────────────────────────────────────────────────

/** The score of one team. */
export interface TeamScore {
  /** 0 or 1. */
  readonly team: number;
  readonly score: number;
}

/** What a player did in a match. */
export interface PlayerStats {
  readonly kills: number;
  readonly deaths: number;
  readonly assists: number;
  readonly score: number;
}

/** One player of a result. */
export interface PlayerReport {
  readonly playerId: string;
  /** 0 or 1. */
  readonly team: number;
  readonly stats: PlayerStats;
}

/** The result of a match: exactly two teams, and one report for each player. */
export interface MatchResult {
  readonly outcome: MatchOutcome;
  /** How long the match took, 0 to 24 hours. */
  readonly durationMs: number;
  readonly teams: readonly TeamScore[];
  readonly players: readonly PlayerReport[];
}

/** The fields of a result as they are sent, or an `invalid_result` error for one that can never be right. */
export function resultFields(result: MatchResult, maxPlayers: number, operation: string): Record<string, JsonValue> {
  const refuse = (): CrxError => localError(operation, "invalid_result");
  const count = (value: unknown): number => {
    if (!isInteger(value, 0, 4_294_967_295)) throw refuse();
    return value;
  };
  try {
    const { outcome, durationMs, teams, players } = result;
    if (!isOneOf(MATCH_OUTCOMES, outcome) || !isInteger(durationMs, 0, MAX_RESULT_DURATION_MS)) throw refuse();
    if (teams.length !== TEAMS_PER_MATCH || players.length < 1 || players.length > maxPlayers) throw refuse();
    return {
      outcome,
      durationMs: String(durationMs),
      teams: teams.map(({ team, score }) => ({ team: count(team), score: count(score) })),
      players: players.map(({ playerId, team, stats }) => {
        if (!isUuid(playerId)) throw refuse();
        return {
          playerId, team: count(team),
          stats: { kills: count(stats.kills), deaths: count(stats.deaths), assists: count(stats.assists), score: count(stats.score) },
        };
      }),
    };
  } catch {
    throw refuse();
  }
}

// ─── Reading answers ────────────────────────────────────────────────────────

/**
 * Reads the fields of an answer. A field that must be there and is not makes the answer unusable (`bad_answer`), and so does
 * a 64-bit integer that is none (`bad_int64`). Other missing fields have a neutral value, and unknown fields are ignored.
 */
export class Answer {
  readonly #fields: Readonly<Record<string, unknown>>;
  readonly #operation: string;

  constructor(value: unknown, operation: string) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw localError(operation, "unexpected_answer");
    this.#fields = value as Record<string, unknown>;
    this.#operation = operation;
  }

  /** A UUID that must be there, in lower case. */
  id(name: string): string {
    const value = this.#fields[name];
    if (!isUuid(value)) throw localError(this.#operation, "bad_answer");
    return value.toLowerCase();
  }

  /** A text that must be there. */
  required(name: string): string {
    const value = this.text(name);
    if (value.length === 0) throw localError(this.#operation, "bad_answer");
    return value;
  }

  /** A UUID in lower case, or null. */
  optionalId(name: string): string | null {
    const value = this.#fields[name];
    return isUuid(value) ? value.toLowerCase() : null;
  }

  text(name: string): string {
    const value = this.#fields[name];
    return typeof value === "string" ? value : "";
  }

  flag(name: string): boolean { return this.#fields[name] === true; }

  /** A small number. */
  count(name: string): number {
    const value = this.#fields[name];
    if (value === undefined) return 0;
    const number = typeof value === "bigint" ? Number(value) : value;
    if (typeof number !== "number" || !Number.isSafeInteger(number)) throw localError(this.#operation, "bad_answer");
    return number;
  }

  /** A 64-bit integer, or null when it is missing. */
  optionalI64(name: string): bigint | null {
    const value = this.#fields[name];
    if (value === undefined || value === null) return null;
    const parsed = typeof value === "bigint" ? value : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : parseI64(value);
    if (parsed === null) throw localError(this.#operation, "bad_int64");
    return parsed;
  }

  i64(name: string): bigint { return this.optionalI64(name) ?? 0n; }

  one<Known extends string>(name: string, known: readonly Known[]): Known | UnknownValue { return knownOr(known, this.#fields[name]); }

  /** An object inside the answer, or null. */
  part<Value>(name: string, read: (part: Answer) => Value): Value | null {
    const value = this.#fields[name];
    return value === undefined || value === null ? null : read(new Answer(value, this.#operation));
  }

  /** An object that must be there. */
  requiredPart<Value>(name: string, read: (part: Answer) => Value): Value {
    const value = this.part(name, read);
    if (value === null) throw localError(this.#operation, "bad_answer");
    return value;
  }

  /** The objects of a list; empty when it is missing. */
  list<Value>(name: string, read: (part: Answer) => Value): readonly Value[] {
    return this.#items(name).map((item) => read(new Answer(item, this.#operation)));
  }

  /** The valid ids of a list, in lower case, each once. */
  ids(name: string): readonly string[] { return uniqueIds(this.#items(name)); }

  #items(name: string): readonly unknown[] {
    const value = this.#fields[name];
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw localError(this.#operation, "bad_answer");
    return value;
  }
}

/** The valid ids of a list, in lower case, each once. */
export function uniqueIds(values: Iterable<unknown>): readonly string[] {
  const ids = new Set<string>();
  for (const value of values) if (isUuid(value)) ids.add(value.toLowerCase());
  return [...ids];
}
