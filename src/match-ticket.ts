import { parseJson } from "./json.js";
import { isUuid, parseI64 } from "./match-wire.js";

/** Why a ticket was refused. */
export const TICKET_FAILURES = [
  "malformed", "bad_mac", "bad_version", "wrong_environment", "wrong_server", "wrong_session", "expired", "replayed",
] as const;
export type TicketFailure = (typeof TICKET_FAILURES)[number];

/** What a ticket says about the player it admits. */
export interface TicketClaims {
  readonly environmentId: string;
  readonly sessionId: string;
  readonly playerId: string;
  readonly serverId: string;
  readonly team: string;
  readonly nonce: string;
  readonly expiresAtMs: bigint;
}

/** The result of checking a ticket. */
export type TicketVerdict =
  | { readonly ok: true; readonly claims: TicketClaims }
  | { readonly ok: false; readonly failure: TicketFailure };

/** What a ticket has to match. */
export interface TicketExpectation {
  /** The 32 bytes of `parseMatchSecret`. */
  readonly secret: Uint8Array;
  readonly serverId: string;
  readonly sessionId: string;
  /** Checked only when it is given. */
  readonly environmentId?: string;
  /** Unix time in milliseconds. */
  readonly nowMs: number;
}

const PREFIX = "opmt1";
const VERSION = "1";
const SECRET_BYTES = 32;
const MAC_BYTES = 32;
const NONCE_BYTES = 16;
const MAX_PAYLOAD_BYTES = 1_024;
const KEYS = ["v", "e", "m", "p", "s", "t", "n", "x"] as const;

const refused = (failure: TicketFailure): TicketVerdict => ({ ok: false, failure });

/** The bytes of a base64url text without padding; null when it is none or has more than one spelling. */
function decodeBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  if (btoa(binary).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_") !== text) return null;
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

/** The secret of a match from an assignment: 64 lower-case hex characters or base64url. Null when it is not 32 bytes. */
export function parseMatchSecret(text: string): Uint8Array<ArrayBuffer> | null {
  if (typeof text !== "string") return null;
  if (/^[0-9a-f]{64}$/.test(text)) return Uint8Array.from(text.match(/../g)!, (pair) => Number.parseInt(pair, 16));
  const bytes = decodeBase64Url(text);
  return bytes?.byteLength === SECRET_BYTES ? bytes : null;
}

function readPayload(bytes: Uint8Array): Readonly<Record<string, unknown>> | null {
  try {
    const value = parseJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), MAX_PAYLOAD_BYTES);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/**
 * Checks a match ticket without the network. It does not notice a ticket that is used twice: `createTicketVerifier` does.
 * The signature is compared in constant time.
 */
export async function verifyMatchTicket(ticket: string, expected: TicketExpectation): Promise<TicketVerdict> {
  const parts = typeof ticket === "string" ? ticket.split(".") : [];
  const [prefix, payloadText, macText] = parts;
  if (parts.length !== 3 || prefix !== PREFIX || !payloadText || !macText) return refused("malformed");
  const payload = decodeBase64Url(payloadText);
  const mac = decodeBase64Url(macText);
  if (payload === null || mac?.byteLength !== MAC_BYTES || expected.secret.byteLength === 0) return refused("malformed");
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(expected.secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify("HMAC", key, mac, new TextEncoder().encode(`${PREFIX}.${payloadText}`))) return refused("bad_mac");

  const fields = readPayload(payload);
  if (typeof fields?.v !== "string") return refused("malformed");
  if (fields.v !== VERSION) return refused("bad_version");
  if (Object.keys(fields).length !== KEYS.length || !KEYS.every((name) => typeof fields[name] === "string")) return refused("malformed");
  const { e, m, p, s, t, n, x } = fields as Readonly<Record<(typeof KEYS)[number], string>>;
  const expiresAtMs = parseI64(x);
  if (expiresAtMs === null || decodeBase64Url(n)?.byteLength !== NONCE_BYTES || ![e, m, p, s].every(isUuid) || t.length === 0) return refused("malformed");
  if (expected.environmentId !== undefined && e.toLowerCase() !== expected.environmentId.toLowerCase()) return refused("wrong_environment");
  if (s.toLowerCase() !== expected.serverId.toLowerCase()) return refused("wrong_server");
  if (m.toLowerCase() !== expected.sessionId.toLowerCase()) return refused("wrong_session");
  if (BigInt(Math.floor(expected.nowMs)) >= expiresAtMs) return refused("expired");
  return { ok: true, claims: { environmentId: e, sessionId: m, playerId: p, serverId: s, team: t, nonce: n, expiresAtMs } };
}

/** Checks the tickets of the matches a server holds, and admits each one once. */
export interface TicketVerifier {
  /** Starts to accept the tickets of a match. */
  beginSession(sessionId: string, secret: Uint8Array): void;
  /** Forgets the match and its secret. */
  endSession(sessionId: string): void;
  hasSession(sessionId: string): boolean;
  /** A ticket that was accepted before is `replayed`. */
  verify(ticket: string, sessionId: string): Promise<TicketVerdict>;
}

/** Options of `createTicketVerifier`. */
export interface TicketVerifierOptions {
  readonly serverId: string;
  /** Checked only when it is given. */
  readonly environmentId?: string;
  /** Unix time in milliseconds. Default: the clock of the machine. */
  readonly nowMs?: () => number;
}

interface VerifiedSession {
  readonly secret: Uint8Array;
  readonly seen: Set<string>;
}

class TicketVerifierImpl implements TicketVerifier {
  readonly #options: TicketVerifierOptions;
  readonly #sessions = new Map<string, VerifiedSession>();

  constructor(options: TicketVerifierOptions) { this.#options = options; }

  beginSession(sessionId: string, secret: Uint8Array): void { this.#sessions.set(sessionId.toLowerCase(), { secret: Uint8Array.from(secret), seen: new Set() }); }
  endSession(sessionId: string): void { this.#sessions.delete(sessionId.toLowerCase()); }
  hasSession(sessionId: string): boolean { return this.#sessions.has(sessionId.toLowerCase()); }

  async verify(ticket: string, sessionId: string): Promise<TicketVerdict> {
    const { serverId, environmentId, nowMs = Date.now } = this.#options;
    const session = this.#sessions.get(sessionId.toLowerCase());
    if (session === undefined) return refused("wrong_session");
    const verdict = await verifyMatchTicket(ticket, {
      secret: session.secret, serverId, sessionId, nowMs: nowMs(), ...(environmentId === undefined ? {} : { environmentId }),
    });
    if (!verdict.ok) return verdict;
    // The match may have ended meanwhile, and a second copy of the ticket may have been faster.
    if (this.#sessions.get(sessionId.toLowerCase()) !== session) return refused("wrong_session");
    if (session.seen.has(verdict.claims.nonce)) return refused("replayed");
    session.seen.add(verdict.claims.nonce);
    return verdict;
  }
}

/** Creates a ticket verifier. */
export function createTicketVerifier(options: TicketVerifierOptions): TicketVerifier { return new TicketVerifierImpl(options); }
