/** The version of this package. */
export const SDK_VERSION = "0.2.0";

/** Globals that only a page or a browser worker has. */
const BROWSER_GLOBALS = ["document", "window", "WorkerGlobalScope", "importScripts"] as const;

/**
 * The `User-Agent` of the SDK, or `null` in a browser.
 *
 * A browser must keep its own: another value there would need a CORS answer that older servers do not give.
 */
export function sdkUserAgent(): string | null {
  return BROWSER_GLOBALS.some((name) => name in globalThis) ? null : `OpenPlay-TypeScript/${SDK_VERSION}`;
}

/** Names the SDK in the headers of a request, outside browsers. */
export function identify(headers: Headers): Headers {
  const agent = sdkUserAgent();
  if (agent !== null) headers.set("User-Agent", agent);
  return headers;
}

/** Milliseconds of a clock that never goes back. */
export function monotonicMs(): number {
  const clock = globalThis.performance as Performance | undefined;
  return typeof clock?.now === "function" ? clock.now() : Date.now();
}
