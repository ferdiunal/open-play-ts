/**
 * Sunucu saati: `GET /v1/time` örneklerinden gidiş-dönüş düzeltmeli, tekdüze artan sunucu zamanı (SPEC-0249 K4).
 *
 * **Neden var:** Oyun dünyası (saat, ışıklar, trafik, yarış başlangıcı) sunucu anının saf fonksiyonudur; her sekme aynı sunucu anını görmelidir. Ham
 * `Date.now()` oyuncunun saat ayarına bağlıdır, bu yüzden istemci sunucuya sorar ve yerel `performance.now()` tabanına göre ofset tutar
 * (`performance.now()` gizli sekmede de akar). Sınıf hiçbir oyuna bağlı değildir; yalnız bir adres, bir `fetch` ve isteğe bağlı tarayıcı
 * kaynakları alır, bu yüzden Node testlerinde deterministik koşar.
 * **Sözleşme:** Son 5 örnekten en kısa gidiş-dönüşlünün ofseti hedeftir. İlk örnek ofseti doğrudan kurar (ondan önce `now()` null'dır); sonra
 * yalnız `CLOCK_SNAP_MS`'ten büyük ileri düzeltme anında uygulanır, ileri ya da geri diğer her fark saniyede 50 ms kademeyle (slew) kapanır; böylece
 * küçük bir düzeltme hiçbir karede dünyayı ışınlamaz ve çıktı tekdüze artar. Yeni örnek en iyiden `CLOCK_SNAP_MS + (rtt_yeni + rtt_en_iyi) / 2`'den
 * fazla ayrışırsa (gerçek süreksizlik, ör. uyku/askı) pencere sıfırlanır; iki dürüst örnek her zaman `(rtt_a + rtt_b) / 2` içinde uyuşur, bu yüzden
 * yavaş ve asimetrik bir örnek pencereyi budamaz.
 * **Zamanlama:** `start()` sonrası ilk başarılı örneği 1 sn arayla iki hızlı örnek (başlangıç patlaması), sonra 60 sn kadansı izler; ilk eşitlemeye
 * dek 5 sn'de bir yeniden denenir. `resample()` uyanışta hemen örnekler. Görünür olan sayfa (`visibilitychange`) ve yeniden çevrimiçi olan bağlantı
 * (`online`) saatin kendi dinleyicileriyle örneklenir; dinleyiciler `start()`'ta kurulur, `stop()`'ta kalkar.
 * **Ölçüm:** Ana iş parçacığındaki uzun görevler yanıtı gözleyen JS kodunu geciktirir ve saati takılmanın yarısı kadar geride bırakır; bu yüzden örnek,
 * mümkünse kendi isteğinin `PerformanceResourceTiming` kaydındaki `requestStart`/`responseStart` çiftiyle (ikisi de `performance.now()` tabanında)
 * ölçülür. Kayıt yanıttan bir görev sonra düşebilir: ilk deneme boşsa sıfır gecikmeli tek bir zamanlayıcı beklenir ve bir kez daha denenir. Yine
 * yoksa (`Timing-Allow-Origin`'siz çapraz köken yanıt, gözlemcisiz tarayıcı) JS `[t0, t1]` aralığı kullanılır. Zamanlama kaynağının hatası saati
 * durdurmaz. İstek yalnız `Accept` başlığı taşıyan basit bir GET'tir (`credentials: "omit"`): özel başlık çapraz kökende ön kontrol (preflight) ister ve
 * ölçümü bozar.
 * **Terminal durumlar:** `404` (uç yok) ve `426` (sürüm uyumsuzluğu) saati HEMEN, art arda 3 `400` durdurur; zamanlayıcı kurulmaz, `resample()` etkisizdir,
 * son eşleme (varsa) korunur ve `onTerminal` bir kez çağrılır. Geçici hatalar (ağ, zaman aşımı, 5xx, 429, bozuk gövde) yeniden denemeyi sürdürür.
 * **Sahip olduğu tipler:** `ServerClock`, `ServerClockOptions`, `ServerClockState`, `ServerClockTerminalReason`.
 */
import { CrxError, ErrorKind } from "./error.js";

/** Başarılı örnekten sonraki olağan örnekleme aralığı (ms). */
export const CLOCK_RESAMPLE_MS = 60_000;
/** İlk eşitlemeye dek başarısız örnekten sonraki yeniden deneme aralığı (ms). */
export const CLOCK_RETRY_MS = 5_000;
/** Bir örneğin (isteğin) en fazla bekleyeceği süre (ms); aşılırsa istek iptal edilir ve örnek başarısız sayılır. */
export const CLOCK_QUERY_TIMEOUT_MS = 10_000;
/** Ofset penceresindeki en fazla örnek sayısı. */
export const CLOCK_SAMPLE_WINDOW = 5;
/** Kademeli düzeltme hızı: saniyede kapanan en çok fark (ms). */
export const CLOCK_SLEW_MS_PER_SECOND = 50;
/**
 * Askı ölçeğindeki fark eşiği (ms). Hedef ofset uygulananı bundan fazla aşarsa ileri düzeltme anında uygulanır (ileri adım monotonluğu bozmaz); bu
 * eşiğe kadarki ileri farklar kademelenir. Yeni örneğin ofseti en iyi örnekten bundan ve iki örneğin gidiş-dönüş belirsizliğinden fazla ayrışırsa eski
 * örnekler atılır. Geri farklar her boyutta kademeli kalır.
 */
export const CLOCK_SNAP_MS = 2_000;
/** Başlangıç patlamasındaki hızlı örnekler arası süre (ms). */
export const CLOCK_BURST_INTERVAL_MS = 1_000;
/** İlk başarılı örneği izleyen hızlı örnek sayısı; en kısa gidiş-dönüş seçimi baştan anlamlı olur. */
export const CLOCK_BURST_SAMPLES = 2;
/** Art arda bu kadar `400` saati durdurur (şema/sözleşme uyuşmazlığı yeniden denemekle düzelmez). */
export const CLOCK_REFUSAL_STRIKES = 3;
/** Saklanan en fazla eşleşen kaynak zamanlaması kaydı. */
const TIMING_ENTRY_LIMIT = 16;
/** Zaman yanıtı gövdesinin kabul edilen en büyük uzunluğu (karakter). */
const MAX_BODY_CHARS = 1_024;

/** Saatin durumu: `idle` başlamadı, `syncing` ilk örnek bekleniyor, `synced` eşleme var, `unavailable` eşleme yok ve son örnek başarısız, `stopped` durduruldu ya da terminal. */
export type ServerClockState = "idle" | "syncing" | "synced" | "unavailable" | "stopped";

/** Saati kalıcı durduran sebepler (`onTerminal` argümanı). */
export const ServerClockTerminalReason = {
  /** Uç yok (`404`): sunucu bu sürümde saat ucu sunmuyor. */ NotFound: "not_found",
  /** Sürüm uyumsuzluğu (`426`): sayfa yenilenmeli. */ UpgradeRequired: "upgrade_required",
  /** Art arda `CLOCK_REFUSAL_STRIKES` kez `400`: istek sözleşmeye uymuyor. */ Refused: "refused",
} as const;
export type ServerClockTerminalReason = (typeof ServerClockTerminalReason)[keyof typeof ServerClockTerminalReason];

/** `addEventListener`/`removeEventListener` taşıyan en küçük olay hedefi (`window`, `document`). */
export interface ServerClockEventTarget {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}
/** Sayfa görünürlüğünü de bildiren olay hedefi (`document`). */
export interface ServerClockDocument extends ServerClockEventTarget {
  /** `"visible"` ise sayfa görünürdür. */ readonly visibilityState?: string;
}
/** Kaynak zamanlaması kaydının saatin okuduğu alanları (`PerformanceResourceTiming` alt kümesi). */
export interface ServerClockTimingEntry {
  readonly name: string;
  readonly startTime: number;
  readonly requestStart: number;
  readonly responseStart: number;
  readonly responseEnd: number;
}
/** `PerformanceObserver`'ın saatin kullandığı alt kümesi. */
export interface ServerClockObserver {
  observe(options: { readonly type: string; readonly buffered: boolean }): void;
  takeRecords(): readonly ServerClockTimingEntry[];
  disconnect(): void;
}
/** `PerformanceObserver` kurucusunun saatin kullandığı biçimi. */
export type ServerClockObserverConstructor = new (
  callback: (list: { getEntries(): readonly ServerClockTimingEntry[] }) => void,
) => ServerClockObserver;

/** `ServerClock` kurulumu; tarayıcı kaynaklarının hepsi enjekte edilebilir. */
export interface ServerClockOptions {
  /** `GET` ile okunacak mutlak adres (`<API kökü>/v1/time`). */ readonly url: string;
  /** İstek gönderen `fetch`; saat ona yalnız `Accept` başlığı verir. */ readonly fetch: typeof globalThis.fetch;
  /** Yerel tekdüze taban (ms); varsayılan `performance.now()`. Kaynak zamanlaması aynı tabanı kullanır. */ readonly now?: () => number;
  /** Zamanlayıcı kurar; varsayılan `setTimeout`. */ readonly setTimer?: (callback: () => void, delayMs: number) => unknown;
  /** Zamanlayıcıyı iptal eder; varsayılan `clearTimeout`. */ readonly clearTimer?: (timer: unknown) => void;
  /** Kaynak zamanlaması gözlemcisi kurucusu; `null` ölçümü JS aralığına indirir, verilmezse tarayıcınınki. */ readonly PerformanceObserver?: ServerClockObserverConstructor | null;
  /** `visibilitychange` hedefi; `null` dinleyici kurmaz, verilmezse tarayıcının `document`'i (varsa). */ readonly document?: ServerClockDocument | null;
  /** `online` hedefi; `null` dinleyici kurmaz, verilmezse tarayıcının `window`'u (varsa). */ readonly window?: ServerClockEventTarget | null;
  /** Durum değişince çağrılır; fırlattığı hata yutulur. */ readonly onState?: (state: ServerClockState) => void;
  /** Saati kalıcı durduran sebep için bir kez çağrılır; fırlattığı hata yutulur. */ readonly onTerminal?: (reason: ServerClockTerminalReason) => void;
}

/** Bir isteğin sonucu: başarıda sunucu ms'si; başarısızlıkta HTTP durumu (ağ/zaman aşımı/bozuk gövdede `null`). */
type Outcome = { readonly ok: true; readonly serverNowMs: number } | { readonly ok: false; readonly status: number | null };

/** Penceredeki bir örnek. */
interface Sample { readonly rtt: number; readonly offset: number }

/** En kısa gidiş-dönüşlü örnek. */
function fastest(entries: readonly Sample[]): Sample {
  let best = entries[0];
  if (best === undefined) throw new CrxError(ErrorKind.Contract);
  for (const entry of entries) if (entry.rtt < best.rtt) best = entry;
  return best;
}

/** Yanıt gövdesinden `server_time_ms`'i güvenli, negatif olmayan tamsayı olarak okur; geçersizse `null`. */
function decodeServerTime(text: string): number | null {
  if (text.length === 0 || text.length > MAX_BODY_CHARS) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const value = (parsed as Record<string, unknown>)["server_time_ms"];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Saatin kendi isteğinin ağ düzeyi zamanlama çiftini veren kaynak.
 *
 * **Neden yazıldı:** JS ile ölçülen `t1` ana iş parçacığı takılmasıyla geç kalır; `requestStart`/`responseStart` çifti takılmadan etkilenmez.
 * **Kullanım:** Saat çalışırken bir gözlemci açar; yalnız `name === adres` kayıtlarını küçük, sınırlı bir listede tutar (`getEntriesByType` kullanılmaz:
 * varsayılan tampon açılışta dolar). `pairFor` yalnız saatin KENDİ isteğini (`startTime >= t0`) eşler; çifti verir ve o kaydı ve eskilerini tüketir.
 * Hiçbir hata dışarı sızmaz: gözlemci kurulamazsa `open` null döner, `pairFor` hata alırsa null döner.
 */
class ResourceTimingSource {
  readonly #entries: ServerClockTimingEntry[] = [];
  readonly #observer: ServerClockObserver;
  readonly #href: string;

  private constructor(observer: ServerClockObserver, href: string) {
    this.#observer = observer;
    this.#href = href;
  }

  /** Gözlemciyi kurar; kurucu yoksa, kurucu/`observe` atarsa ya da `takeRecords` yoksa `null`. */
  static open(Impl: ServerClockObserverConstructor | null, href: string): ResourceTimingSource | null {
    if (typeof Impl !== "function") return null;
    try {
      let source: ResourceTimingSource | undefined;
      const observer = new Impl((list) => { if (source !== undefined) source.#keep(list.getEntries()); });
      if (typeof observer.takeRecords !== "function") return null;
      observer.observe({ type: "resource", buffered: true });
      source = new ResourceTimingSource(observer, href);
      return source;
    } catch { return null; }
  }

  #keep(list: readonly ServerClockTimingEntry[]): void {
    for (const entry of list) {
      if (entry?.name !== this.#href) continue;
      this.#entries.push(entry);
      if (this.#entries.length > TIMING_ENTRY_LIMIT) this.#entries.shift();
    }
  }

  /**
   * Bu örneğin `{ start: requestStart, end: responseStart }` çiftini verir ve o kaydı tüketir; uygun kayıt yoksa ya da gözlemci hata verdiyse `null`.
   * Uygun kayıt: `requestStart > 0` (çapraz kökende `Timing-Allow-Origin` yoksa 0'dır), `responseStart >= requestStart`, `startTime >= t0` (saatin kendi
   * isteği; önceki örneğin geç düşen kaydı değil) ve `responseEnd <= t1 + 1`; birden çoksa `responseEnd`'i en büyük olan.
   */
  pairFor(t0: number, t1: number): { readonly start: number; readonly end: number } | null {
    try {
      this.#keep(this.#observer.takeRecords());
      let best: ServerClockTimingEntry | null = null;
      for (const entry of this.#entries) {
        if (!(entry.requestStart > 0 && entry.responseStart >= entry.requestStart && entry.startTime >= t0 && entry.responseEnd <= t1 + 1)) continue;
        if (best === null || entry.responseEnd > best.responseEnd) best = entry;
      }
      if (best === null) return null;
      for (let index = this.#entries.length - 1; index >= 0; index -= 1) {
        if ((this.#entries[index]?.responseEnd ?? Infinity) <= best.responseEnd) this.#entries.splice(index, 1);
      }
      return { start: best.requestStart, end: best.responseStart };
    } catch { return null; }
  }

  /** Gözlemciyi kapatır ve saklanan kayıtları bırakır. */
  dispose(): void {
    this.#entries.length = 0;
    try { this.#observer.disconnect(); } catch { /* kapatılamayan gözlemci yine kullanılmaz */ }
  }
}

/**
 * Sunucu saati.
 *
 * **Neden yazıldı:** Bkz. dosya başlığı. `PlayerClient.serverClock` bunun tembel kurulan, oturumsuz (`credentials: "omit"`) örneğidir.
 * **Kullanım:** `await clock.start()` ilk örnek denemesinin bitmesini bekler (hiç fırlatmaz); `clock.now()` ilk eşitlemeye dek `null`, sonra tekdüze artan
 * sunucu epoch milisaniyesidir. `stop()` zamanlayıcıları, dinleyicileri ve gözlemciyi bırakır; son eşleme `now()`'da yerel tabana göre ilerlemeyi sürdürür.
 */
export class ServerClock {
  /** Saati kalıcı durduran sebep için bir kez çağrılır; sonradan atanabilir. */
  onTerminal: ((reason: ServerClockTerminalReason) => void) | undefined;

  readonly #href: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #nowFn: () => number;
  readonly #setTimer: (callback: () => void, delayMs: number) => unknown;
  readonly #clearTimer: (timer: unknown) => void;
  readonly #observerImpl: ServerClockObserverConstructor | null;
  readonly #document: ServerClockDocument | null;
  readonly #window: ServerClockEventTarget | null;
  readonly #onState: ((state: ServerClockState) => void) | undefined;
  readonly #samples: Sample[] = [];
  /** Canlı isteklerin zaman aşımı zamanlayıcıları; her örnek yalnız kendisininkini temizler. */
  readonly #queryTimers = new Set<unknown>();
  readonly #controllers = new Set<AbortController>();
  #target: number | null = null;
  #applied: number | null = null;
  #lastLocal: number | null = null;
  #lastOut = -Infinity;
  #timer: unknown = null;
  #generation = 0;
  #state: ServerClockState = "idle";
  #running = false;
  #terminal = false;
  #strikes = 0;
  /** Başlangıç patlamasında kalan hızlı örnek sayısı; `start()` kurar. */
  #burstLeft = 0;
  /** Bu kuşağın uçuştaki örneği; eşzamanlı çağrılar onu paylaşır. */
  #inflight: { readonly generation: number; readonly promise: Promise<void> } | null = null;
  #timing: ResourceTimingSource | null = null;
  #detach: (() => void) | null = null;

  /**
   * Saati kurar; ağ isteğini ve dinleyicileri kurucuda başlatmaz.
   *
   * # Parametreler
   * - `options: ServerClockOptions` — adres, `fetch` ve enjekte edilebilir tarayıcı kaynakları
   *
   * # Hatalar
   * - `CrxError(Configuration)` — adres mutlak `http(s)` değilse ya da `fetch` işlev değilse
   */
  constructor(options: ServerClockOptions) {
    let href: string;
    try {
      const parsed = new URL(options.url);
      if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password || parsed.hash) throw new Error("unsafe");
      href = parsed.href;
    } catch { throw new CrxError(ErrorKind.Configuration); }
    if (typeof options.fetch !== "function") throw new CrxError(ErrorKind.Configuration);
    this.#href = href;
    this.#fetch = options.fetch;
    this.#nowFn = options.now ?? ((): number => performance.now());
    this.#setTimer = options.setTimer ?? ((callback, delayMs): unknown => setTimeout(callback, delayMs));
    this.#clearTimer = options.clearTimer ?? ((timer): void => clearTimeout(timer as ReturnType<typeof setTimeout>));
    this.#observerImpl = options.PerformanceObserver !== undefined
      ? options.PerformanceObserver
      : typeof PerformanceObserver === "function" ? (PerformanceObserver as unknown as ServerClockObserverConstructor) : null;
    this.#document = options.document !== undefined ? options.document : typeof document === "undefined" ? null : (document as ServerClockDocument);
    this.#window = options.window !== undefined ? options.window : typeof window === "undefined" ? null : (window as ServerClockEventTarget);
    this.#onState = options.onState;
    this.onTerminal = options.onTerminal;
  }

  /** Saatin durumu. */
  get state(): ServerClockState { return this.#state; }

  /**
   * Saati başlatır: olay dinleyicilerini ve gözlemciyi kurar, ilk örneği hemen alır, sonra başlangıç patlaması ve 60 sn kadansını zamanlar.
   *
   * **Neden yazıldı:** Oyun açılışında tek çağrıyla eşitleme başlasın. Zaten çalışan saatte yeni örnek yığmaz, uçuştaki örneği paylaşır; durdurulmuş ya da terminal
   * saatte (mandal açılır) yeniden başlatır ve patlamayı yeniden kurar.
   *
   * # Dönüş
   * - `Promise<void>` — ilk örnek denemesi (başarılı ya da değil) bitince çözülür; asla reddedilmez
   */
  start(): Promise<void> {
    if (this.#running && !this.#terminal) return this.#inflight?.promise ?? Promise.resolve();
    this.#terminal = false;
    this.#strikes = 0;
    const expected = ++this.#generation;
    this.#running = true;
    this.#burstLeft = CLOCK_BURST_SAMPLES;
    this.#attach();
    this.#timing ??= ResourceTimingSource.open(this.#observerImpl, this.#href);
    this.#setState(this.#applied === null ? "syncing" : "synced");
    return this.#run(expected);
  }

  /**
   * Bu kuşakta hemen bir örnek alır (uyanış, yeniden çevrimiçi).
   *
   * **Neden yazıldı:** Uyku/askı sonrası `performance.now()` geride kalır; uyanış örneği pencere sıfırlama + ileri sıçramayla hatayı tek örnekte kapatır.
   * Uçuştaki örnek varsa onu paylaşır; bekleyen zamanlayıcıyı iptal eder, örnek bitince sıradaki kendiliğinden kurulur. Durmuş ya da terminal saatte etkisizdir.
   *
   * # Dönüş
   * - `Promise<void>` — örnek bitince çözülür; asla reddedilmez
   */
  resample(): Promise<void> {
    if (!this.#running || this.#terminal) return Promise.resolve();
    if (this.#inflight !== null && this.#inflight.generation === this.#generation) return this.#inflight.promise;
    this.#clearPending();
    return this.#run(this.#generation);
  }

  /**
   * Saati durdurur: zamanlayıcıları, uçuştaki istekleri, dinleyicileri ve gözlemciyi bırakır; uçuştaki örnek geç gelse de hiçbir şey kabul edilmez.
   * Son eşleme korunur ve `now()` yerel tabana göre ilerlemeyi sürdürür; yeni `start()` yeniden başlatır.
   */
  stop(): void {
    const wasRunning = this.#running;
    this.#running = false;
    this.#generation += 1;
    this.#clearPending();
    for (const pending of this.#queryTimers) this.#clearTimer(pending);
    this.#queryTimers.clear();
    for (const controller of this.#controllers) controller.abort();
    this.#controllers.clear();
    this.#shutdown();
    if (wasRunning) this.#setState("stopped");
  }

  /**
   * Tekdüze artan sunucu zamanını döndürür.
   *
   * # Dönüş
   * - `number` — sunucunun UNIX epoch milisaniyesi (tamsayı; asla azalmaz)
   * - `null` — henüz hiçbir örnek kabul edilmedi
   */
  now(): number | null {
    if (this.#applied === null || this.#target === null) return null;
    const local = this.#nowFn();
    if (this.#target !== this.#applied) {
      const gap = this.#target - this.#applied;
      // Yalnız askı ölçeğindeki (> CLOCK_SNAP_MS) ileri fark anında uygulanır (ileri adım monotonluğu bozmaz); diğer her ileri ve geri fark
      // saniyede 50 ms kademelenir, karede sıçrama olmaz.
      if (gap > CLOCK_SNAP_MS) this.#applied = this.#target;
      else if (this.#lastLocal !== null) {
        const step = (Math.max(0, local - this.#lastLocal) * CLOCK_SLEW_MS_PER_SECOND) / 1000;
        this.#applied += Math.sign(gap) * Math.min(Math.abs(gap), step);
      }
    }
    this.#lastLocal = local;
    this.#lastOut = Math.max(this.#lastOut, Math.floor(local + this.#applied));
    return this.#lastOut;
  }

  #setState(next: ServerClockState): void {
    if (next === this.#state) return;
    this.#state = next;
    try { this.#onState?.(next); } catch { /* gözlemcinin hatası saati durdurmaz */ }
  }

  /** Bekleyen yeniden örnekleme zamanlayıcısını iptal eder. */
  #clearPending(): void {
    if (this.#timer !== null) this.#clearTimer(this.#timer);
    this.#timer = null;
  }

  #schedule(delayMs: number, expected: number): void {
    this.#clearPending();
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      if (expected === this.#generation) void this.#run(expected);
    }, delayMs);
  }

  /** Bu kuşakta uçuşta örnek varsa onu döndürür, yoksa yenisini başlatır. */
  #run(expected: number): Promise<void> {
    if (this.#inflight !== null && this.#inflight.generation === expected) return this.#inflight.promise;
    const promise: Promise<void> = this.#sample(expected).finally(() => { if (this.#inflight?.promise === promise) this.#inflight = null; });
    this.#inflight = { generation: expected, promise };
    return promise;
  }

  /** `visibilitychange` ve `online` dinleyicilerini kurar (çalışma başına bir kez). */
  #attach(): void {
    if (this.#detach !== null) return;
    const document = this.#document;
    const window = this.#window;
    const onVisible = (): void => { if (document?.visibilityState === "visible") void this.resample(); };
    const onOnline = (): void => { void this.resample(); };
    document?.addEventListener("visibilitychange", onVisible);
    window?.addEventListener("online", onOnline);
    this.#detach = (): void => {
      document?.removeEventListener("visibilitychange", onVisible);
      window?.removeEventListener("online", onOnline);
    };
  }

  /** Dinleyicileri kaldırır ve zamanlama gözlemcisini kapatır. */
  #shutdown(): void {
    this.#detach?.();
    this.#detach = null;
    this.#timing?.dispose();
    this.#timing = null;
  }

  /** Yeni örneği pencereye alır; gidiş-dönüş geçersizse `false`. */
  #accept(t0: number, serverNowMs: number, t1: number): boolean {
    const rtt = t1 - t0;
    if (!Number.isFinite(rtt) || rtt < 0) return false;
    const offset = serverNowMs + rtt / 2 - t1;
    // Askıdan dönen sayfada eski, kısa gidiş-dönüşlü örnek sonsuza dek kazanmasın: yeni örnek en iyiden CLOCK_SNAP_MS'ten fazla ayrışıyorsa
    // pencere yeni örnekten yeniden başlar. İki dürüst örneğin ofsetleri en çok (rtt_a + rtt_b) / 2 ayrışır; yalnız bunu aşan fark süreksizliktir.
    const best = this.#samples.length > 0 ? fastest(this.#samples) : null;
    if (best !== null && Math.abs(offset - best.offset) > CLOCK_SNAP_MS + (rtt + best.rtt) / 2) this.#samples.length = 0;
    this.#samples.push({ rtt, offset });
    if (this.#samples.length > CLOCK_SAMPLE_WINDOW) this.#samples.shift();
    this.#target = fastest(this.#samples).offset;
    this.#applied ??= this.#target;
    return true;
  }

  /** Bir isteği zaman aşımıyla atar ve sonucu sınıflar (hiç fırlatmaz). */
  async #request(): Promise<Outcome> {
    const controller = new AbortController();
    this.#controllers.add(controller);
    let ownTimer: unknown = null;
    const timedOut = new Promise<Outcome>((resolve) => {
      ownTimer = this.#setTimer(() => { this.#queryTimers.delete(ownTimer); controller.abort(); resolve({ ok: false, status: null }); }, CLOCK_QUERY_TIMEOUT_MS);
      this.#queryTimers.add(ownTimer);
    });
    try {
      return await Promise.race([this.#attempt(controller.signal), timedOut]);
    } finally {
      if (ownTimer !== null) { this.#clearTimer(ownTimer); this.#queryTimers.delete(ownTimer); }
      this.#controllers.delete(controller);
    }
  }

  async #attempt(signal: AbortSignal): Promise<Outcome> {
    try {
      const response = await this.#fetch(this.#href, {
        method: "GET",
        headers: { Accept: "application/json" },
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal,
      });
      if (response.redirected || response.status === 0) {
        void response.body?.cancel().catch(() => undefined);
        return { ok: false, status: null };
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        return { ok: false, status: response.status };
      }
      const serverNowMs = decodeServerTime(await response.text());
      return serverNowMs === null ? { ok: false, status: null } : { ok: true, serverNowMs };
    } catch {
      return { ok: false, status: null };
    }
  }

  /** Bir örnek alır, kabul eder ve sıradakini zamanlar; durdurulmuş kuşakta hiçbir şeyi kabul etmez ya da kurmaz. */
  async #sample(expected: number): Promise<void> {
    const t0 = this.#nowFn();
    const timing = this.#timing;
    const outcome = await this.#request();
    const t1 = this.#nowFn();
    if (expected !== this.#generation) return;
    let start = t0;
    let end = t1;
    if (outcome.ok && timing !== null) {
      // Ağ çifti JS gözlemine yeğlenir; kaynak zamanlaması kaydı yanıttan bir görev sonra düşebilir.
      let pair = timing.pairFor(t0, t1);
      if (pair === null) {
        await new Promise<void>((resolve) => { this.#setTimer(() => resolve(), 0); });
        if (expected !== this.#generation) return;
        pair = timing.pairFor(t0, t1);
      }
      if (pair !== null) ({ start, end } = pair);
    }
    if (outcome.ok && this.#accept(start, outcome.serverNowMs, end)) {
      this.#strikes = 0;
      this.#setState("synced");
      if (this.#burstLeft > 0) {
        this.#burstLeft -= 1;
        this.#schedule(CLOCK_BURST_INTERVAL_MS, expected);
      } else this.#schedule(CLOCK_RESAMPLE_MS, expected);
      return;
    }
    if (this.#applied === null) this.#setState("unavailable");
    // Eşlemeden sonra başarısız bir örnek patlamayı bitirir; olağan kadansa dönülür.
    else this.#burstLeft = 0;
    const reason = outcome.ok ? null : this.#refusal(outcome.status);
    if (reason !== null) { this.#terminate(reason); return; }
    this.#schedule(this.#applied === null ? CLOCK_RETRY_MS : CLOCK_RESAMPLE_MS, expected);
  }

  /** Bir HTTP durumunun saati kalıcı durdurup durdurmadığını söyler (`404`/`426` hemen, `400` art arda 3 kez). */
  #refusal(status: number | null): ServerClockTerminalReason | null {
    if (status === 404) return ServerClockTerminalReason.NotFound;
    if (status === 426) return ServerClockTerminalReason.UpgradeRequired;
    if (status === 400) {
      this.#strikes += 1;
      return this.#strikes >= CLOCK_REFUSAL_STRIKES ? ServerClockTerminalReason.Refused : null;
    }
    return null;
  }

  /** Saati kalıcı durdurur: zamanlayıcı yok, `resample()` etkisiz, son eşleme korunur; `onTerminal` bir kez çağrılır. */
  #terminate(reason: ServerClockTerminalReason): void {
    this.#terminal = true;
    this.#running = false;
    this.#clearPending();
    this.#shutdown();
    this.#setState("stopped");
    try { this.onTerminal?.(reason); } catch { /* çağıranın hatası saati bozmaz */ }
  }
}
