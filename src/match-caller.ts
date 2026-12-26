import { pause } from "./clock.js";
import type { AttemptOptions } from "./diagnostics.js";
import { CrxError, ErrorKind } from "./error.js";
import { newIdempotencyKey, type IdempotencyKey } from "./ids.js";
import type { JsonValue } from "./json.js";
import { asCrxError, isInteger, localError, MATCH_BINDING, type MatchOperation } from "./match-wire.js";
import type { PlayerClient, SessionState } from "./player.js";
import type { BoundPlugin, PluginCommandMap, PluginModuleMap, PluginQueryMap } from "./plugin.js";
import type { RealtimeClock } from "./realtime.js";
import type { RequestOptions } from "./transport.js";

/** What the match clients need of a player client. */
export type MatchPlayer = Pick<PlayerClient, "session" | "plugin">;

/** How often a call is repeated by itself after a failure that can pass. */
export const DEFAULT_RETRIES = 2;
const MAX_RETRIES = 5;
const BACKOFF_MS = 200;
const MAX_BACKOFF_MS = 2_000;
const RETRYABLE_STATUS: readonly number[] = [408, 500, 502, 503, 504];
const IN_FLIGHT_CODE = "idempotency_in_flight";

/** Whether the session is about to be usable again, so that a call may wait for it. */
function isChanging(state: SessionState): boolean { return state.status === "authenticating" || state.status === "refreshing"; }

/** Whether a failure can pass by itself. */
function isRetryable(error: CrxError): boolean {
  return error.kind === ErrorKind.Network || error.kind === ErrorKind.Timeout ||
    (error.status !== null && RETRYABLE_STATUS.includes(error.status)) || error.code === IN_FLIGHT_CODE;
}

/** The time before the next attempt. */
function backoffMs(attempt: number): number { return Math.min(BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS); }

/**
 * The failure a caller sees after the last attempt. A command whose answer was lost may have been applied: its outcome is
 * unknown, and `reference` holds the key it was sent with.
 */
function finalError(error: CrxError, operation: MatchOperation, attempts: number, key: string | null): CrxError {
  const lost = key !== null && (error.kind === ErrorKind.Network || error.kind === ErrorKind.Timeout);
  return new CrxError(lost ? ErrorKind.UnknownOutcome : error.kind, error.status, attempts, {
    code: error.code, reason: error.reason, operation: operation.name, deliveryState: error.deliveryState ?? null,
    reference: lost ? key : error.reference,
  });
}

/** Sends one message, and again with the same key as long as the failure can pass and a repeat is left. */
export async function withRetries(
  operation: MatchOperation,
  clock: RealtimeClock,
  signal: AbortSignal | undefined,
  retries: number,
  send: (attempt: number, key: IdempotencyKey | null) => Promise<JsonValue>,
): Promise<JsonValue> {
  if (!isInteger(retries, 0, MAX_RETRIES)) throw new CrxError(ErrorKind.Configuration, null, 0, { operation: operation.name });
  const key = operation.kind === "command" ? newIdempotencyKey() : null;
  for (let attempt = 1; ; attempt++) {
    let failure: CrxError;
    try {
      return await send(attempt, key);
    } catch (error: unknown) {
      failure = asCrxError(error, operation.name);
    }
    if (attempt > retries || !isRetryable(failure)) throw finalError(failure, operation, attempt, key);
    await pause(clock, backoffMs(attempt), signal, () => cancelled(operation));
  }
}

function cancelled(operation: MatchOperation): CrxError { return new CrxError(ErrorKind.Cancelled, null, 0, { operation: operation.name }); }

/** Sends the match messages of the signed-in player, repeats what may be repeated and follows the session. */
export class MatchCaller {
  readonly #player: MatchPlayer;
  readonly #clock: RealtimeClock;
  #bound: { readonly generation: bigint; readonly plugin: BoundPlugin<PluginQueryMap, PluginCommandMap, PluginModuleMap> } | undefined;

  constructor(player: MatchPlayer, clock: RealtimeClock) {
    if (typeof player?.plugin !== "function" || typeof player.session?.subscribe !== "function") throw new CrxError(ErrorKind.Configuration);
    this.#player = player;
    this.#clock = clock;
  }

  /** The signed-in player, or null. */
  get playerId(): string | null {
    const state = this.#player.session.state;
    return state.status === "authenticated" ? state.playerId.toLowerCase() : null;
  }

  /** Whether the session is changing at the moment: a timer had better wait. */
  get busy(): boolean { return isChanging(this.#player.session.state); }

  /** Sends one message and returns the raw answer. */
  call(operation: MatchOperation, payload: Readonly<Record<string, JsonValue>>, options: RequestOptions = {}, retries = DEFAULT_RETRIES): Promise<JsonValue> {
    return withRetries(operation, this.#clock, options.signal, options.maxRetries ?? retries, async (attempt, key) => {
      const plugin = await this.#plugin(operation, options.signal);
      const sent: RequestOptions & AttemptOptions = { ...options, attempt };
      if (key === null) return await plugin.queries[operation.name]!(payload, sent) as JsonValue;
      // A handle that was refused stays refused, so every attempt has its own; the key makes them one command.
      const handle = await plugin.commands[operation.name]!.prepare(payload, { idempotencyKey: key });
      return await handle.send(sent) as JsonValue;
    });
  }

  /** Lets the bound plugin go. */
  dispose(): void {
    this.#bound?.plugin.dispose();
    this.#bound = undefined;
  }

  async #plugin(operation: MatchOperation, signal: AbortSignal | undefined): Promise<BoundPlugin<PluginQueryMap, PluginCommandMap, PluginModuleMap>> {
    if (this.busy) await this.#settled(operation, signal);
    const state = this.#player.session.state;
    if (state.status !== "authenticated") throw localError(operation.name, "not_signed_in", ErrorKind.Auth);
    if (this.#bound?.generation !== state.generation) {
      this.dispose();
      this.#bound = { generation: state.generation, plugin: this.#player.plugin(MATCH_BINDING) };
    }
    return this.#bound!.plugin;
  }

  /** Waits until a sign-in or a refresh that is under way is over. */
  #settled(operation: MatchOperation, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (error?: CrxError): void => {
        unsubscribe();
        signal?.removeEventListener("abort", stop);
        if (error === undefined) resolve(); else reject(error);
      };
      const stop = (): void => finish(cancelled(operation));
      let unsubscribe = (): void => undefined;
      unsubscribe = this.#player.session.subscribe((state) => { if (!isChanging(state)) finish(); });
      if (signal?.aborted) stop();
      else signal?.addEventListener("abort", stop, { once: true });
      if (!this.busy) finish();
    });
  }
}
