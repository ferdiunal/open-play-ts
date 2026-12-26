import { CrxError, ErrorKind } from "./error.js";

/** Hands events to listeners. A listener that throws does not affect the others or the SDK. */
export class Emitter<Event> {
  readonly #listeners = new Set<(event: Event) => void>();

  /** Adds a listener; the returned function removes it. */
  subscribe(listener: (event: Event) => void): () => void {
    if (typeof listener !== "function") throw new CrxError(ErrorKind.Configuration);
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Calls every listener in the order they were added. */
  emit(event: Event): void {
    for (const listener of [...this.#listeners]) {
      try { listener(event); } catch { /* see the class comment */ }
    }
  }

  /** Forgets every listener. */
  clear(): void { this.#listeners.clear(); }
}
