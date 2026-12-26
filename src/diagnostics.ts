import { CrxError, ErrorKind } from "./error.js";
import { monotonicMs } from "./platform.js";

/** What a diagnostic event is about. */
export const DIAGNOSTIC_KINDS = ["request", "retry", "deprecated", "realtime_state", "frame_sent", "frame_received", "realtime_closed"] as const;
/** One of `DIAGNOSTIC_KINDS`. */
export type DiagnosticKind = typeof DIAGNOSTIC_KINDS[number];

/**
 * One thing the SDK did. An event never carries a token, a body, a password, a query string or the id of a player, a
 * room or a scene: `operation` is the method and the path with every id replaced by `{id}`.
 */
export type DiagnosticEvent =
  /** An HTTP request ended. `status` is null without an answer; `code` is the server's error code, or the SDK's error kind. */
  | { readonly kind: "request"; readonly operation: string; readonly status: number | null; readonly durationMs: number; readonly attempt: number; readonly code: string | null }
  /** The same request is sent again; `attempt` is the number of the new attempt. */
  | { readonly kind: "retry"; readonly operation: string; readonly attempt: number }
  /** The server marked this operation as deprecated. Reported once for each operation. */
  | { readonly kind: "deprecated"; readonly operation: string }
  /** The realtime client moved to another state. */
  | { readonly kind: "realtime_state"; readonly from: string; readonly to: string; readonly reason: string | null }
  /** A realtime frame was sent. `frame` is its type. */
  | { readonly kind: "frame_sent"; readonly frame: string; readonly bytes: number }
  /** A realtime frame arrived. `frame` is its type, `invalid` for one that cannot be read. */
  | { readonly kind: "frame_received"; readonly frame: string; readonly bytes: number }
  /** The realtime connection was closed. */
  | { readonly kind: "realtime_closed"; readonly closeCode: number | null; readonly reason: string | null };

/** Receives every diagnostic event. An error it throws is ignored. */
export type DiagnosticListener = (event: DiagnosticEvent) => void;

/** The number of an attempt, carried next to the request options inside the SDK. */
export interface AttemptOptions {
  /** 1 for the first attempt. */
  readonly attempt?: number;
}

const UUID = /[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}/gi;
/** Route words and message ids are lower case and short; ids, codes and tokens hold capitals, start with a digit or are long. */
const ROUTE_PART = /^[a-z][a-z0-9]{0,23}(?:[._-][a-z][a-z0-9]{0,23})*$/;
const ID_PLACEHOLDER = "{id}";

/** True for a path part that is written in the API, not a value of a game or a player. */
function isRoutePart(part: string): boolean {
  return part === "" || (ROUTE_PART.test(part) && part.search(UUID) < 0 && !part.split(/[._-]/).some((word) => word.length >= 16 && /[0-9]/.test(word)));
}

/** The method and the path of a request without its query and without any id. */
export function operationLabel(method: string, path: string): string {
  const plain = path.split(/[?#]/, 1)[0] ?? "";
  return `${method} ${plain.split("/").map((part) => isRoutePart(part) ? part : ID_PLACEHOLDER).join("/")}`;
}

/** Close reasons and error codes come from the server: only short plain text is passed on, without ids. */
function safeReason(reason: string | null | undefined): string | null {
  if (typeof reason !== "string") return null;
  const text = reason.replace(UUID, ID_PLACEHOLDER);
  return /^[A-Za-z0-9 ._:{}-]{1,64}$/.test(text) ? text : null;
}

/** Follows one HTTP request; `end` reports it once. */
export interface RequestTrace {
  /** The answer arrived. */
  answered(response: Response): void;
  /** The request is over; `error` is null when it worked. */
  end(error: unknown): void;
}

const SILENT_TRACE: RequestTrace = Object.freeze({ answered: () => undefined, end: () => undefined });

/** Builds the events and hands them to the listener of the game. */
export class Diagnostics {
  readonly #listener: DiagnosticListener | null;
  readonly #deprecated = new Set<string>();

  /** `listener` is what the game gave, or nothing. */
  constructor(listener: DiagnosticListener | undefined) {
    if (listener !== undefined && typeof listener !== "function") throw new CrxError(ErrorKind.Configuration, null, 0, { reason: "diagnostics" });
    this.#listener = listener ?? null;
  }

  /** Starts to follow a request. Attempt 2 and later are reported as a retry too. */
  request(method: string, path: string, attempt = 1): RequestTrace {
    if (this.#listener === null) return SILENT_TRACE;
    const operation = operationLabel(method, path);
    const startedAt = monotonicMs();
    if (attempt > 1) this.#emit({ kind: "retry", operation, attempt });
    let status: number | null = null;
    let ended = false;
    return {
      answered: (response) => {
        status = response.status || null;
        if (response.headers.has("deprecation") && !this.#deprecated.has(operation)) {
          this.#deprecated.add(operation);
          this.#emit({ kind: "deprecated", operation });
        }
      },
      end: (error) => {
        if (ended) return;
        ended = true;
        const code = error === null ? null : error instanceof CrxError ? safeReason(error.code) ?? error.kind : ErrorKind.Contract;
        this.#emit({ kind: "request", operation, status, durationMs: Math.max(0, Math.round(monotonicMs() - startedAt)), attempt, code });
      },
    };
  }

  /** The realtime client moved from one state to another. */
  realtimeState(from: string, to: string, reason: string | null): void {
    if (this.#listener !== null) this.#emit({ kind: "realtime_state", from, to, reason: safeReason(reason) });
  }

  /** A realtime frame was sent. */
  frameSent(frame: string, bytes: number): void {
    if (this.#listener !== null) this.#emit({ kind: "frame_sent", frame, bytes });
  }

  /** A realtime frame arrived. */
  frameReceived(frame: string, bytes: number): void {
    if (this.#listener !== null) this.#emit({ kind: "frame_received", frame, bytes });
  }

  /** The realtime connection was closed. */
  realtimeClosed(closeCode: number | null, reason: string | null): void {
    if (this.#listener !== null) this.#emit({ kind: "realtime_closed", closeCode, reason: safeReason(reason) });
  }

  #emit(event: DiagnosticEvent): void {
    try { this.#listener?.(Object.freeze(event)); } catch { /* A listener never affects the SDK. */ }
  }
}
