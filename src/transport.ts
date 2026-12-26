/** REST: private API key, redirect yasağı, toplam deadline ve güvenli retry. */
import { operations, type OperationId, type OperationInputs, type OperationOutputs } from "./generated/operations.js";
import { schemas } from "./generated/schemas.js";
import { Diagnostics, type DiagnosticListener, type RequestTrace } from "./diagnostics.js";
import { CrxError, ErrorKind, contractError, readErrorEnvelope } from "./error.js";
import { dataRecord, parseJson, stringifyJson } from "./json.js";
import { identify } from "./platform.js";
import { transform } from "./runtime.js";
/** Oyuncu session/access JWT ile developer API key karışmasın. */
export interface ClientOptions {
  /** HTTPS kök veya geliştirmede literal loopback HTTP. */ readonly baseUrl: string;
  /** Browser/oyunda yalnız client key; güvenli sunucuda server key. */ readonly apiKey: string;
  /** Güvenilir Fetch; credential'ı görebilir, loglamamalıdır. */ readonly fetch?: typeof globalThis.fetch;
  /** Bütün denemeler/bekleme/gövde dahil 1..120000 ms. */ readonly timeoutMs?: number;
  /** İlk istekten sonra 0..5 deneme; varsayılan 2. */ readonly maxRetries?: number;
  /** Yanıt sınırı; 2 MiB varsayılan, en çok 16 MiB. */ readonly maxResponseBytes?: number;
  /** Receives an event for every request and retry; never a key, a body, a query string or an id. */ readonly diagnostics?: DiagnosticListener;
}
/** Tek mantıksal istek seçenekleri; iptal nedeni hata metnine kopyalanmaz. */
export interface RequestOptions {
  /** Fetch/body/backoff için ortak iptal. */ readonly signal?: AbortSignal;
  /** Toplam deadline; 1..120000 ms. */ readonly timeoutMs?: number;
  /** Güvenli operasyonlarda 0..5 retry. */ readonly maxRetries?: number;
}
function bounded(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const chosen = value ?? fallback;
  if (!Number.isSafeInteger(chosen) || chosen < minimum || chosen > maximum) throw new CrxError(ErrorKind.Configuration);
  return chosen;
}
/** The API root without a trailing slash: HTTPS, or HTTP on this machine. */
export function rootUrl(raw: string): string {
  try {
    if (typeof raw !== "string" || raw.trim() !== raw || /[\u0000-\u001f\u007f\\]/.test(raw)) throw new Error();
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) throw new Error();
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error();
    return url.href.replace(/\/+$/, "");
  } catch { throw new CrxError(ErrorKind.Configuration); }
}
function safeSegment(value: unknown): string {
  if (typeof value !== "string" || value === "." || value === ".." || !value.length || /[\u0000-\u001f\u007f\\]/.test(value)) throw contractError();
  try { return encodeURIComponent(value); } catch { throw contractError(); }
}
function headerValue(name: string, value: unknown): string {
  if (typeof value !== "string" || !/^[\x21-\x7e]+$/.test(value)) throw contractError();
  if (name === "Idempotency-Key" && value.length > 200) throw contractError();
  if (name === "If-None-Match" && !/^(?:W\/)?"[\x21\x23-\x7e]{1,128}"$/.test(value)) throw contractError();
  if (name === "If-Match") {
    const decimal = value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
    if (!/^\+?[0-9]+$/.test(decimal) || decimal.length > 21 || BigInt(decimal) > (1n << 63n) - 1n) throw contractError();
  }
  return value;
}
/** Waits for a promise, or fails as soon as the signal is aborted. */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new CrxError(ErrorKind.Cancelled));
    if (signal.aborted) { void promise.catch(() => undefined); abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)).catch(() => undefined);
  });
}
async function delay(ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await abortable(new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); }), signal); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
function retryDelay(value: string | null, attempt: number): number {
  const fallback = Math.min(200 * 2 ** (attempt - 1), 5000);
  if (value === null) return fallback;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  // Toplam deadline önce iptal eder; aşırı Retry-After erken retry'ye dönüşmez.
  return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, 120001) : fallback;
}
/** Reads an answer as text, up to a limit. */
export async function readBody(response: Response, maximum: number, signal: AbortSignal): Promise<string> {
  if (!response.body) throw contractError();
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    void response.body.cancel().catch(() => undefined); throw contractError();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0; let result = ""; let complete = false;
  try {
    while (true) {
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) { complete = true; return result + decoder.decode(); }
      bytes += chunk.value.byteLength;
      if (bytes > maximum) throw contractError();
      result += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
/** Generated API ile HTTP davranışını ayırır; #private alanlar inspect/JSON'a girmez. */
export class Transport {
  #root: string; #key: string; #fetch: typeof globalThis.fetch;
  #timeout: number; #retries: number; #maximum: number; #diagnostics: Diagnostics;
  /** Ayar doğrular; ağ/DB bağlantısı veya key logging yapmaz. */
  constructor(options: ClientOptions) {
    try {
      this.#root = rootUrl(options.baseUrl);
      if (typeof options.apiKey !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(options.apiKey)) throw new Error();
      this.#key = options.apiKey;
      const fetcher = options.fetch ?? globalThis.fetch;
      if (typeof fetcher !== "function") throw new Error();
      this.#fetch = fetcher.bind(globalThis);
      this.#timeout = bounded(options.timeoutMs, 15000, 1, 120000);
      this.#retries = bounded(options.maxRetries, 2, 0, 5);
      this.#maximum = bounded(options.maxResponseBytes, 2_097_152, 1, 16_777_216);
      this.#diagnostics = new Diagnostics(options.diagnostics);
    } catch { throw new CrxError(ErrorKind.Configuration); }
  }
  /**
   * Tipli REST isteği; yalnız GET veya aynı-key command tekrar edilir.
   * @param id Pinli operasyon adı.
   * @param input Path/query/headers/body; ilk gönderimden önce kopyalanır.
   * @param options Tüm denemeler için deadline/iptal.
   * @returns Doğrulanmış yanıt/204 undefined; diğer durumlar CrxError.
   */
  async request<K extends OperationId>(id: K, input: OperationInputs[K], options: RequestOptions = {}): Promise<OperationOutputs[K]> {
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let external: AbortSignal | undefined;
    const controller = new AbortController();
    let interruption = ErrorKind.Cancelled;
    let trace: RequestTrace | undefined;
    const cancel = () => { if (!controller.signal.aborted) { interruption = ErrorKind.Cancelled; controller.abort(); } };
    try {
      const timeout = bounded(options.timeoutMs, this.#timeout, 1, 120000);
      const retries = bounded(options.maxRetries, this.#retries, 0, 5);
      external = options.signal;
      if (external?.aborted) cancel();
      external?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => { if (!controller.signal.aborted) { interruption = ErrorKind.Timeout; controller.abort(); } }, timeout);
      if (controller.signal.aborted) throw new CrxError(interruption);
      if (!Object.hasOwn(operations, id)) throw contractError();
      const operation = operations[id];
      const prepared = dataRecord(transform(operation.input, input, schemas, "write"));
      const path = prepared.path === undefined ? {} : dataRecord(prepared.path);
      const query = prepared.query === undefined ? {} : dataRecord(prepared.query);
      const customHeaders = prepared.headers === undefined ? {} : dataRecord(prepared.headers);
      const url = new URL(this.#root + operation.path.replace(/\{([^}]+)\}/g, (_match, key: string) => safeSegment(path[key])));
      for (const [key, value] of Object.entries(query)) {
        if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint" && typeof value !== "boolean") throw contractError();
        url.searchParams.set(key, String(value));
      }
      const headers = identify(new Headers({ Accept: "application/json", Authorization: `Bearer ${this.#key}` }));
      for (const [name, value] of Object.entries(customHeaders)) {
        if (name !== "Idempotency-Key" && name !== "If-Match" && name !== "If-None-Match") throw contractError();
        headers.set(name, headerValue(name, value));
      }
      const payload = prepared.body === undefined ? undefined : stringifyJson(prepared.body as Parameters<typeof stringifyJson>[0]);
      if (payload !== undefined) {
        if (new TextEncoder().encode(payload).byteLength > 2_097_152) throw contractError();
        headers.set("Content-Type", "application/json");
      }
      const retryable = operation.retry === "read" || (operation.retry === "same-idempotency-key-only" && headers.has("Idempotency-Key"));
      while (true) {
        if (controller.signal.aborted) throw new CrxError(interruption);
        attempts++;
        trace = this.#diagnostics.request(operation.method, operation.path, attempts);
        let response: Response;
        try {
          response = await abortable(this.#fetch(url.href, {
            method: operation.method, headers: new Headers(headers), ...(payload === undefined ? {} : { body: payload }),
            redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal,
          }), controller.signal);
        } catch {
          if (controller.signal.aborted) throw new CrxError(interruption, null, attempts);
          if (retryable && attempts <= retries) { trace.end(new CrxError(ErrorKind.Network)); await delay(retryDelay(null, attempts), controller.signal); continue; }
          throw new CrxError(ErrorKind.Network, null, attempts);
        }
        trace.answered(response);
        if (response.redirected || response.status === 0) {
          void response.body?.cancel().catch(() => undefined);
          throw new CrxError(ErrorKind.Contract, response.status || null, attempts);
        }
        if (response.status !== operation.success) {
          if (retryable && attempts <= retries && [408, 429, 500, 502, 503, 504].includes(response.status)) {
            void response.body?.cancel().catch(() => undefined);
            trace.end(new CrxError(ErrorKind.Http, response.status));
            await delay(retryDelay(response.headers.get("retry-after"), attempts), controller.signal); continue;
          }
          throw new CrxError(ErrorKind.Http, response.status, attempts, await readErrorEnvelope(response, controller.signal));
        }
        if (operation.response === null) {
          void response.body?.cancel().catch(() => undefined); return undefined as OperationOutputs[K];
        }
        try {
          if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw contractError();
          const text = await readBody(response, this.#maximum, controller.signal);
          const schema = schemas[operation.response];
          if (!schema) throw contractError();
          return transform(schema, parseJson(text, this.#maximum), schemas, "read") as OperationOutputs[K];
        } catch {
          if (controller.signal.aborted) throw new CrxError(interruption, null, attempts);
          void response.body?.cancel().catch(() => undefined);
          throw new CrxError(ErrorKind.Contract, response.status, attempts);
        }
      }
    } catch (error: unknown) {
      const failure = controller.signal.aborted ? new CrxError(interruption, null, attempts)
        : error instanceof CrxError ? new CrxError(error.kind, error.status, attempts, { code: error.code, reason: error.reason })
        : new CrxError(ErrorKind.Contract, null, attempts);
      trace?.end(failure);
      throw failure;
    } finally {
      trace?.end(null);
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener("abort", cancel);
    }
  }
  /**
   * Ödül tablosu uçları (`/v1/reward-tables`) için sunucu anahtarlı JSON isteği.
   *
   * **Neden yazıldı:** Bu uçlar SDK'nın üretilmiş dilimi dışındadır (`outside_slice`); güvenlik kapıları aynıdır: yalnız
   * `/v1/reward-tables` yolu, redirect yasağı, toplam süre sınırı, yanıt boyut sınırı. Yeniden deneme yalnız `GET` ve aynı
   * `Idempotency-Key`'li `POST`'ta yapılır (anahtarsız kayıt `POST`'u asla tekrarlanmaz).
   * @param method `GET` ya da `POST`.
   * @param path `/v1/reward-tables[/{key}[/grant]]` göreli yolu.
   * @param success Beklenen başarı durumu (200 ya da 201).
   * @param options gövde, `Idempotency-Key`, iptal, süre ve yeniden deneme sınırı.
   * @returns Çözülmüş JSON gövdesi; diğer durumlar CrxError.
   */
  async rewardTable(method: "GET" | "POST", path: string, success: 200 | 201, options: { readonly body?: Parameters<typeof stringifyJson>[0]; readonly idempotencyKey?: string; readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly maxRetries?: number } = {}): Promise<unknown> {
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    let interruption = ErrorKind.Cancelled;
    let trace: RequestTrace | undefined;
    const external = options.signal;
    const cancel = () => { if (!controller.signal.aborted) { interruption = ErrorKind.Cancelled; controller.abort(); } };
    try {
      const timeout = bounded(options.timeoutMs, this.#timeout, 1, 120000);
      const retries = bounded(options.maxRetries, this.#retries, 0, 5);
      if (typeof path !== "string" || !/^\/v1\/reward-tables(?:\/[^/?#\u0000-\u001f\u007f\\]+(?:\/grant)?)?$/.test(path)) throw contractError();
      if (external?.aborted) cancel();
      external?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => { if (!controller.signal.aborted) { interruption = ErrorKind.Timeout; controller.abort(); } }, timeout);
      if (controller.signal.aborted) throw new CrxError(interruption);
      const url = new URL(this.resolve(path));
      const headers = identify(new Headers({ Accept: "application/json", Authorization: `Bearer ${this.#key}` }));
      if (options.idempotencyKey !== undefined) headers.set("Idempotency-Key", headerValue("Idempotency-Key", options.idempotencyKey));
      const payload = options.body === undefined ? undefined : stringifyJson(options.body);
      if (payload !== undefined) {
        if (new TextEncoder().encode(payload).byteLength > 2_097_152) throw contractError();
        headers.set("Content-Type", "application/json");
      }
      const retryable = method === "GET" || headers.has("Idempotency-Key");
      while (true) {
        if (controller.signal.aborted) throw new CrxError(interruption);
        attempts++;
        trace = this.#diagnostics.request(method, path, attempts);
        let response: Response;
        try {
          response = await abortable(this.#fetch(url.href, {
            method, headers: new Headers(headers), ...(payload === undefined ? {} : { body: payload }),
            redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal,
          }), controller.signal);
        } catch {
          if (controller.signal.aborted) throw new CrxError(interruption, null, attempts);
          if (retryable && attempts <= retries) { trace.end(new CrxError(ErrorKind.Network)); await delay(retryDelay(null, attempts), controller.signal); continue; }
          throw new CrxError(ErrorKind.Network, null, attempts);
        }
        trace.answered(response);
        if (response.redirected || response.status === 0) {
          void response.body?.cancel().catch(() => undefined);
          throw new CrxError(ErrorKind.Contract, response.status || null, attempts);
        }
        if (response.status !== success) {
          if (retryable && attempts <= retries && [408, 429, 500, 502, 503, 504].includes(response.status)) {
            void response.body?.cancel().catch(() => undefined);
            trace.end(new CrxError(ErrorKind.Http, response.status));
            await delay(retryDelay(response.headers.get("retry-after"), attempts), controller.signal); continue;
          }
          throw new CrxError(ErrorKind.Http, response.status, attempts, await readErrorEnvelope(response, controller.signal));
        }
        try {
          if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw contractError();
          return parseJson(await readBody(response, this.#maximum, controller.signal), this.#maximum);
        } catch {
          if (controller.signal.aborted) throw new CrxError(interruption, null, attempts);
          void response.body?.cancel().catch(() => undefined);
          throw new CrxError(ErrorKind.Contract, response.status, attempts);
        }
      }
    } catch (error: unknown) {
      const failure = controller.signal.aborted ? new CrxError(interruption, null, attempts)
        : error instanceof CrxError ? new CrxError(error.kind, error.status, attempts, { code: error.code, reason: error.reason })
        : new CrxError(ErrorKind.Contract, null, attempts);
      trace?.end(failure);
      throw failure;
    } finally {
      trace?.end(null);
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener("abort", cancel);
    }
  }
  /** Göreli yolu API köküne göre mutlak adrese çevirir (katalogdaki göreli glb adresi için); kök dışına çıkan yol reddedilir. */
  resolve(path: string): string {
    if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || /[\u0000-\u001f\u007f\\]/.test(path)) throw contractError();
    const url = new URL(this.#root + path);
    if (url.origin !== new URL(this.#root).origin || url.username || url.password || url.hash) throw contractError();
    return url.href;
  }
  /**
   * Koşullu GET (katalog okuması): `If-None-Match` ile sorar; 304 gövdesiz döner ve gövde çözülmez.
   * Üretilmiş `request()` 304'ü hata sayar ve katıdır; bu yol yalnız `/v1/catalog/` altındadır, yeniden denemez ve sunucu anahtarını taşır.
   * @param path `/v1/catalog/` altında göreli yol (sorgu dahil).
   * @param options `ifNoneMatch` (tırnaklı ETag), iptal ve toplam süre sınırı.
   * @returns 200 ya da 304; diğer durumlar CrxError (404 dahil).
   */
  async conditional(path: string, options: { readonly ifNoneMatch?: string; readonly signal?: AbortSignal; readonly timeoutMs?: number } = {}): Promise<{ readonly status: 200 | 304; readonly etag: string | null; readonly body: unknown }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    let interruption = ErrorKind.Cancelled;
    let trace: RequestTrace | undefined;
    const external = options.signal;
    const cancel = () => { if (!controller.signal.aborted) { interruption = ErrorKind.Cancelled; controller.abort(); } };
    try {
      const timeout = bounded(options.timeoutMs, this.#timeout, 1, 120000);
      if (typeof path !== "string" || !path.startsWith("/v1/catalog/")) throw contractError();
      if (external?.aborted) cancel();
      external?.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => { if (!controller.signal.aborted) { interruption = ErrorKind.Timeout; controller.abort(); } }, timeout);
      if (controller.signal.aborted) throw new CrxError(interruption);
      const url = new URL(this.resolve(path));
      const headers = identify(new Headers({ Accept: "application/json", Authorization: `Bearer ${this.#key}` }));
      if (options.ifNoneMatch !== undefined) headers.set("If-None-Match", headerValue("If-None-Match", options.ifNoneMatch));
      trace = this.#diagnostics.request("GET", path);
      let response: Response;
      try {
        response = await abortable(this.#fetch(url.href, {
          method: "GET", headers, redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal,
        }), controller.signal);
      } catch {
        if (controller.signal.aborted) throw new CrxError(interruption, null, 1);
        throw new CrxError(ErrorKind.Network, null, 1);
      }
      trace.answered(response);
      if (response.redirected || response.status === 0) {
        void response.body?.cancel().catch(() => undefined);
        throw new CrxError(ErrorKind.Contract, response.status || null, 1);
      }
      const etag = response.headers.get("etag");
      if (response.status === 304) {
        void response.body?.cancel().catch(() => undefined);
        return { status: 304, etag, body: null };
      }
      if (response.status !== 200) throw new CrxError(ErrorKind.Http, response.status, 1, await readErrorEnvelope(response, controller.signal));
      try {
        if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw contractError();
        const text = await readBody(response, this.#maximum, controller.signal);
        return { status: 200, etag, body: parseJson(text, this.#maximum) };
      } catch {
        if (controller.signal.aborted) throw new CrxError(interruption, null, 1);
        void response.body?.cancel().catch(() => undefined);
        throw new CrxError(ErrorKind.Contract, response.status, 1);
      }
    } catch (error: unknown) {
      const failure = controller.signal.aborted ? new CrxError(interruption, null, 1)
        : error instanceof CrxError ? new CrxError(error.kind, error.status, error.attempts || 1, { code: error.code, reason: error.reason })
        : new CrxError(ErrorKind.Contract, null, 1);
      trace?.end(failure);
      throw failure;
    } finally {
      trace?.end(null);
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener("abort", cancel);
    }
  }
}
