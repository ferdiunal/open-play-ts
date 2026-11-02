/**
 * Katalog okuması (SPEC-0197 S3b): oyunun tanım + yazılı veri satırları + modelin güncel glb adresini okuduğu kitleye özel uçlar.
 *
 * **Neden var:** Panelden yapılan veri ve model değişikliği, oyun yeniden yayımlanmadan herkese yansır (kullanıcı kararı 5). Oyuncu istemcisi
 * (`PlayerClient.catalog`, çerez oturumu) yalnız oyuncu satırlarını görür; sunucu istemcisi (`CrxClient.catalog`, sunucu anahtarı) her satırı
 * `visibility` ve `contentRevision` ile görür. İki kitlenin türleri ayrıdır: oyuncu türünde `contentRevision` ve satır `visibility` yoktur.
 * **Kapsam:** tipler, toleranslı çözücüler (bilinmeyen alan yok sayılır, bilinmeyen `kind`/`visibility` satırı atlanır; bilinmeyen görünürlük
 * asla oyuncu sayılmaz), koşullu okuma (`If-None-Match` → 304), model adresini çözme ve `watchCatalogEntry` yoklama döngüsü.
 * **Sözleşme:** Gövde `ETag` ile kitleye özgüdür; 304 gövde taşımaz ve gövde çözülmez. Yoklama en sık 15 saniyede bir yapılır ve sekme
 * gizliyken durur.
 */
import { CrxError, ErrorKind, contractError } from "./error.js";
import { dataRecord } from "./json.js";
import {
  createPlayerCatalogGroups,
  createServerCatalogGroups,
  type PlayerCatalogGroups,
  type ServerCatalogGroups,
} from "./catalog-groups.js";

/** Katalogdaki tanım türü. */
export type CatalogEntryKind = "item" | "character";
/** Veri satırının değer türü. */
export type CatalogDataKind = "int" | "decimal" | "text" | "bool";
/** Sunucu kitlesinde satır görünürlüğü; yalnız `server` oyuncuya gitmez. */
export type CatalogVisibility = "player" | "server";

/** Oyuncuya görünen veri satırı (görünürlük alanı yoktur). */
export type PlayerDataEntry =
  | { readonly key: string; readonly kind: "int"; readonly value: bigint }
  | { readonly key: string; readonly kind: "decimal"; readonly value: string }
  | { readonly key: string; readonly kind: "text"; readonly value: string }
  | { readonly key: string; readonly kind: "bool"; readonly value: boolean };
/** Sunucu kitlesinde veri satırı: oyuncu satırı + görünürlük. */
export type ServerDataEntry = PlayerDataEntry & { readonly visibility: CatalogVisibility };

/** Modelin bir animasyon klibi. */
export interface CatalogClip {
  /** Klip adı (düz metin). */ readonly name: string;
  /** Süre, milisaniye. */ readonly durationMs: number;
}
/** Modelin sunucuda hesaplanmış olguları (güvenilir; istemci hesaplamaz). */
export interface CatalogModelFacts {
  /** Üçgen sayısı. */ readonly triangles: number;
  /** Kemik sayısı (0 = iskeletsiz). */ readonly bones: number;
  /** Animasyon klipleri. */ readonly clips: readonly CatalogClip[];
  /** Dünya uzayında sınır kutusu, milimetre; hesaplanamadıysa `null`. */
  readonly boundsMm: { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] } | null;
}
/** Tanıma bağlı modelin güncel yayını. */
export interface CatalogModel {
  /** Model kimliği (UUID). */ readonly id: string;
  /** Yayınlanmış sürüm. */ readonly version: number;
  /** glb dosyası: içerik adresli, değişmez. */
  readonly glb: { readonly url: string; readonly sha256: string; readonly byteSize: number };
  /** Olgular. */ readonly facts: CatalogModelFacts;
}

/** Oyuncu kitlesinin katalog satırı. */
export interface PlayerCatalogEntry {
  /** Tanım anahtarı. */ readonly key: string;
  /** Tür. */ readonly kind: CatalogEntryKind;
  /** Eşya adı; karakterde `null` (karakter adı `ad` veri satırındadır). */ readonly name: string | null;
  /** Tanımın güncel sürümü. */ readonly definitionVersion: number;
  /** Oyuncuya görünen veri satırları. */ readonly data: readonly PlayerDataEntry[];
  /** Bağlı modelin güncel yayını; yoksa `null`. */ readonly model: CatalogModel | null;
  /** Süzülmüş `{ data, model }` gövdesinin SHA-256'sı; değişim algılamak için. */ readonly contentSha256: string;
}
/** Sunucu kitlesinin katalog satırı: her satır görünürlüğüyle ve içerik revizyonuyla gelir. */
export interface ServerCatalogEntry extends Omit<PlayerCatalogEntry, "data"> {
  /** Bütün veri satırları. */ readonly data: readonly ServerDataEntry[];
  /** İçerik revizyon sayacı (içeriksiz tanımda 0). */ readonly contentRevision: number;
}

/** Bir koşullu okumanın sonucu: 200 gövdeyle, 304 gövdesiz (elindeki kopya güncel). */
export type CatalogResult<T> =
  | { readonly status: 200; readonly etag: string; readonly value: T }
  | { readonly status: 304; readonly etag: string };
/** Liste sayfası. */
export interface CatalogPage<E> {
  /** Anahtara göre artan satırlar. */ readonly items: readonly E[];
  /** Sonraki sayfanın imleci; son sayfada `null`. */ readonly nextCursor: string | null;
}
/** Koşullu okuma seçenekleri. */
export interface CatalogReadOptions {
  /** Önceki yanıtın `ETag`'i; eşitse sunucu 304 döner. */ readonly ifNoneMatch?: string;
  /** İptal. */ readonly signal?: AbortSignal;
  /** Toplam süre sınırı (ms). */ readonly timeoutMs?: number;
}
/** Liste seçenekleri. */
export interface CatalogListOptions extends CatalogReadOptions {
  /** Önceki sayfanın `nextCursor` değeri. */ readonly cursor?: string;
  /** Sayfa boyutu, 1..100 (varsayılan sunucuda 50). */ readonly limit?: number;
}
/** Tek tür (eşya ya da karakter) için okumalar. */
export interface CatalogCollection<E> {
  /** Anahtar sırasıyla sayfa okur; sayfanın kendi `ETag`'i vardır. */
  list(options?: CatalogListOptions): Promise<CatalogResult<CatalogPage<E>>>;
  /** Tek tanımı okur; yoksa `CrxError` (HTTP 404) atar. */
  get(key: string, options?: CatalogReadOptions): Promise<CatalogResult<E>>;
}
/** Bir kitlenin katalog yüzeyi. */
export interface Catalog<E> {
  /** Eşya/silah tanımları. */ readonly items: CatalogCollection<E>;
  /** Karakter tanımları. */ readonly characters: CatalogCollection<E>;
  /** Modelin göreli glb adresini API köküne göre mutlak adrese çevirir; beklenmeyen biçimde `CrxError` atar. */
  modelUrl(model: CatalogModel): string;
}

/** Katalog yüzeyinin altındaki taşıma: koşullu GET. */
export interface ConditionalTransport {
  /** `path` göreli ve `/v1/catalog/` altındadır. */
  conditional(path: string, options: CatalogReadOptions): Promise<{ readonly status: 200 | 304; readonly etag: string | null; readonly body: unknown }>;
  /** Göreli yolu API köküne göre mutlak adrese çevirir. */
  resolve(path: string): string;
}

export const HEX64 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ETAG = /^(?:W\/)?"[\x21\x23-\x7e]{1,128}"$/;
const MODEL_FILE_PATH = /^\/v1\/model-files\/[0-9a-f]{64}\?env=[0-9a-f-]{36}$/;
const MAX_ROWS = 4096;
const MAX_PAGE = 200;
const MIN_WATCH_INTERVAL_MS = 15_000;
const DEFAULT_WATCH_INTERVAL_MS = 60_000;

export function safeInt(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): number {
  const number = typeof value === "bigint" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < minimum || number > maximum) throw contractError();
  if (typeof value === "bigint" && BigInt(number) !== value) throw contractError();
  return number;
}
export function safeText(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.length > maximum) throw contractError();
  return value;
}
export function safeKey(value: unknown): string {
  const key = safeText(value, 256);
  if (key.length === 0 || /[\u0000-\u001f\u007f]/.test(key)) throw contractError();
  return key;
}
function triple(value: unknown): readonly [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) throw contractError();
  const items = value as unknown[];
  return [safeInt(items[0], -1e12, 1e12), safeInt(items[1], -1e12, 1e12), safeInt(items[2], -1e12, 1e12)];
}

function decodeFacts(value: unknown): CatalogModelFacts {
  const facts = dataRecord(value);
  const clips: CatalogClip[] = [];
  if (facts.clips !== undefined) {
    if (!Array.isArray(facts.clips) || facts.clips.length > 256) throw contractError();
    for (const raw of facts.clips as unknown[]) {
      const clip = dataRecord(raw);
      clips.push({ name: safeText(clip.name, 256), durationMs: safeInt(clip.duration_ms) });
    }
  }
  let boundsMm: CatalogModelFacts["boundsMm"] = null;
  if (facts.bounds_mm !== undefined && facts.bounds_mm !== null) {
    const bounds = dataRecord(facts.bounds_mm);
    boundsMm = { min: triple(bounds.min), max: triple(bounds.max) };
  }
  return {
    triangles: facts.triangles === undefined ? 0 : safeInt(facts.triangles),
    bones: facts.bones === undefined ? 0 : safeInt(facts.bones),
    clips,
    boundsMm,
  };
}

/** Model manifestini çözer (`null`/`undefined` → `null`); katalog ve içerik grubu çözücüleri ortak kullanır. */
export function decodeCatalogModel(value: unknown): CatalogModel | null {
  if (value === null || value === undefined) return null;
  const model = dataRecord(value);
  const glb = dataRecord(model.glb);
  const id = safeText(model.id, 36);
  const sha256 = safeText(glb.sha256, 64);
  if (!UUID.test(id) || !HEX64.test(sha256)) throw contractError();
  return {
    id,
    version: safeInt(model.version, 1, 2_147_483_647),
    glb: { url: safeText(glb.url, 256), sha256, byteSize: safeInt(glb.byte_size) },
    facts: decodeFacts(model.facts ?? {}),
  };
}

/** Bir veri satırını çözer; bilinmeyen `kind` için `null` (satır atlanır), bilinen `kind`'da yanlış değer tipi sözleşme ihlalidir. */
function decodeRow(raw: unknown): PlayerDataEntry | null {
  const row = dataRecord(raw);
  const key = safeKey(row.key);
  switch (row.kind) {
    case "int": {
      const value = row.value;
      if (typeof value === "bigint") return { key, kind: "int", value };
      if (typeof value === "number" && Number.isSafeInteger(value)) return { key, kind: "int", value: BigInt(value) };
      throw contractError();
    }
    case "decimal": return { key, kind: "decimal", value: safeText(row.value, 64) };
    case "text": return { key, kind: "text", value: safeText(row.value, 65_536) };
    case "bool":
      if (typeof row.value !== "boolean") throw contractError();
      return { key, kind: "bool", value: row.value };
    default: return null;
  }
}

function decodeRows(value: unknown, server: boolean): { rows: PlayerDataEntry[]; visibilities: CatalogVisibility[] } {
  if (!Array.isArray(value) || value.length > MAX_ROWS) throw contractError();
  const rows: PlayerDataEntry[] = [];
  const visibilities: CatalogVisibility[] = [];
  for (const raw of value as unknown[]) {
    const row = decodeRow(raw);
    if (row === null) continue;
    if (!server) { rows.push(row); continue; }
    const visibility = dataRecord(raw).visibility;
    // Bilinmeyen görünürlük asla oyuncu sayılmaz: satır tamamen atlanır.
    if (visibility !== "player" && visibility !== "server") continue;
    rows.push(row);
    visibilities.push(visibility);
  }
  return { rows, visibilities };
}

function decodeCommon(record: Record<string, unknown>): Omit<PlayerCatalogEntry, "data"> | null {
  const kind = record.kind;
  if (kind !== "item" && kind !== "character") return null;
  const name = record.name === undefined || record.name === null ? null : safeText(record.name, 1024);
  const contentSha256 = safeText(record.content_sha256, 64);
  if (!HEX64.test(contentSha256)) throw contractError();
  return {
    key: safeKey(record.key),
    kind,
    name,
    definitionVersion: safeInt(record.definition_version, 0, 2_147_483_647),
    model: decodeCatalogModel(record.model),
    contentSha256,
  };
}

/** Oyuncu satırını çözer; bilinmeyen tanım türünde `null`. */
export function decodePlayerCatalogEntry(value: unknown): PlayerCatalogEntry | null {
  const record = dataRecord(value);
  const common = decodeCommon(record);
  if (common === null) return null;
  return { ...common, data: decodeRows(record.data, false).rows };
}

/** Sunucu satırını çözer; bilinmeyen tanım türünde `null`. */
export function decodeServerCatalogEntry(value: unknown): ServerCatalogEntry | null {
  const record = dataRecord(value);
  const common = decodeCommon(record);
  if (common === null) return null;
  const { rows, visibilities } = decodeRows(record.data, true);
  const data = rows.map((row, index) => ({ ...row, visibility: visibilities[index] as CatalogVisibility }) as ServerDataEntry);
  return { ...common, data, contentRevision: safeInt(record.content_revision) };
}

function decodePage<E>(body: unknown, decode: (value: unknown) => E | null): CatalogPage<E> {
  const record = dataRecord(body);
  const raw = record.items ?? record.entries;
  if (!Array.isArray(raw) || raw.length > MAX_PAGE) throw contractError();
  const items: E[] = [];
  for (const entry of raw as unknown[]) {
    const decoded = decode(entry);
    if (decoded !== null) items.push(decoded);
  }
  const next = record.next_cursor;
  if (next !== null && next !== undefined && typeof next !== "string") throw contractError();
  return { items, nextCursor: typeof next === "string" ? safeText(next, 512) : null };
}

export function validEtag(value: string | null | undefined): string | null {
  return typeof value === "string" && ETAG.test(value) ? value : null;
}
export function checkedIfNoneMatch(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (validEtag(value) === null) throw contractError();
  return value;
}
export function segment(key: string): string {
  if (typeof key !== "string" || key === "." || key === ".." || key.length === 0 || key.length > 256 || /[\u0000-\u001f\u007f\\]/.test(key)) throw contractError();
  return encodeURIComponent(key);
}

/**
 * Koşullu GET okur ve gövdeyi `build` ile çözer; katalog ve içerik grubu okumaları aynı kuralı paylaşır.
 *
 * **Neden yazıldı:** 304 gövdesizdir ve gövde çözülmez; 200'de geçerli `ETag` zorunludur. Bozuk `If-None-Match` ağa çıkmadan reddedilir.
 *
 * # Parametreler
 * - `transport` — koşullu GET taşıması
 * - `path` — `/v1/catalog/` altında göreli yol
 * - `options` — `ifNoneMatch`, iptal ve süre sınırı
 * - `build` — 200 gövdesini çözen işlev
 *
 * # Dönüş
 * - `Promise<CatalogResult<T>>` — 200 (çözülmüş değer + `ETag`) ya da 304 (elindeki doğrulayıcı)
 *
 * # Hatalar
 * - `CrxError` (`Contract`) — bozuk `If-None-Match`, eksik/bozuk `ETag` ya da gövde
 */
export async function conditionalRead<T>(
  transport: ConditionalTransport,
  path: string,
  options: CatalogReadOptions,
  build: (body: unknown) => T,
): Promise<CatalogResult<T>> {
  const ifNoneMatch = checkedIfNoneMatch(options.ifNoneMatch);
  const result = await transport.conditional(path, {
    ...(ifNoneMatch === undefined ? {} : { ifNoneMatch }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  const etag = validEtag(result.etag);
  if (result.status === 304) {
    // 304 ETag taşımayabilir; geçerli doğrulayıcı elimizdeki kopyanınkidir.
    const kept = etag ?? ifNoneMatch ?? null;
    if (kept === null) throw contractError();
    return { status: 304, etag: kept };
  }
  if (etag === null) throw contractError();
  return { status: 200, etag, value: build(result.body) };
}

function collection<E>(transport: ConditionalTransport, base: string, decode: (value: unknown) => E | null): CatalogCollection<E> {
  const run = <T>(path: string, options: CatalogReadOptions, build: (body: unknown) => T): Promise<CatalogResult<T>> =>
    conditionalRead(transport, path, options, build);
  return {
    list(options: CatalogListOptions = {}) {
      const query: string[] = [];
      if (options.cursor !== undefined) {
        if (typeof options.cursor !== "string" || options.cursor.length === 0 || options.cursor.length > 512 || /[\u0000-\u001f\u007f]/.test(options.cursor)) throw contractError();
        query.push(`cursor=${encodeURIComponent(options.cursor)}`);
      }
      if (options.limit !== undefined) {
        if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100) throw contractError();
        query.push(`limit=${options.limit}`);
      }
      return run(base + (query.length === 0 ? "" : `?${query.join("&")}`), options, (body) => decodePage(body, decode));
    },
    get(key: string, options: CatalogReadOptions = {}) {
      return run(`${base}/${segment(key)}`, options, (body) => {
        const entry = decode(body);
        if (entry === null) throw contractError();
        return entry;
      });
    },
  };
}

function build<E>(transport: ConditionalTransport, decode: (value: unknown) => E | null): Catalog<E> {
  return {
    items: collection(transport, "/v1/catalog/items", decode),
    characters: collection(transport, "/v1/catalog/characters", decode),
    modelUrl(model: CatalogModel): string {
      if (!MODEL_FILE_PATH.test(model.glb.url)) throw contractError();
      return transport.resolve(model.glb.url);
    },
  };
}

/** Oyuncu kitlesinin katalog yüzeyi: eşya/karakter okumaları + içerik grupları (`PlayerClient.catalog`). */
export type PlayerCatalog = Catalog<PlayerCatalogEntry> & {
  /** İçerik grupları (SPEC-0221): oyuncu kitlesi; `seq`, alan görünürlüğü ve yalnız-sunucu alanları yoktur. */
  readonly groups: PlayerCatalogGroups;
};
/** Sunucu kitlesinin katalog yüzeyi: eşya/karakter okumaları + içerik grupları (`CrxClient.catalog`). */
export type ServerCatalog = Catalog<ServerCatalogEntry> & {
  /** İçerik grupları (SPEC-0221): sunucu kitlesi; `seq` ve alan başına `visibility`/`locked` ile tam hâl. */
  readonly groups: ServerCatalogGroups;
};

/** Oyuncu kitlesinin katalog yüzeyini kurar (`PlayerClient.catalog`). */
export function createPlayerCatalog(transport: ConditionalTransport): PlayerCatalog {
  return { ...build(transport, decodePlayerCatalogEntry), groups: createPlayerCatalogGroups(transport) };
}
/** Sunucu kitlesinin katalog yüzeyini kurar (`CrxClient.catalog`). */
export function createServerCatalog(transport: ConditionalTransport): ServerCatalog {
  return { ...build(transport, decodeServerCatalogEntry), groups: createServerCatalogGroups(transport) };
}

/** `watchCatalogEntry` seçenekleri. */
export interface WatchCatalogOptions<E> {
  /** Yoklama aralığı ms; en az 15000, varsayılan 60000. */ readonly intervalMs?: number;
  /** İlk okumada ve her değişimde çağrılır (yeni `ETag` ile 200). */ readonly onChange: (value: E, etag: string) => void;
  /** Okuma hatasında çağrılır; döngü sürer. */ readonly onError?: (error: unknown) => void;
  /** Döngüyü durdurur; zorunludur. */ readonly signal: AbortSignal;
}

function visibilityHidden(): boolean {
  const doc = (globalThis as { document?: { visibilityState?: string } }).document;
  return doc?.visibilityState === "hidden";
}
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}
function waitVisible(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const doc = (globalThis as { document?: { addEventListener?: (n: string, f: () => void) => void; removeEventListener?: (n: string, f: () => void) => void } }).document;
    if (signal.aborted || !doc?.addEventListener) { resolve(); return; }
    const done = (): void => { doc.removeEventListener?.("visibilitychange", onChange); signal.removeEventListener("abort", done); resolve(); };
    const onChange = (): void => { if (!visibilityHidden()) done(); };
    doc.addEventListener("visibilitychange", onChange);
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Bir katalog satırını yoklayıp değişimde haber verir.
 *
 * **Neden yazıldı:** Oyun, panelden yapılan değişimi yeniden yayım olmadan görmeli; koşullu okuma ucuzdur (304 gövdesizdir).
 * **Kullanım:** `watchCatalogEntry((o) => catalog.items.get("kilic", o), { onChange, signal })`. İlk okuma hemen yapılır; sonra her
 * `intervalMs`'te `If-None-Match` ile sorulur. Sekme gizliyken yoklama durur, görünür olunca hemen sürer.
 *
 * # Parametreler
 * - `get` — `ifNoneMatch` ve `signal` kabul eden okuma (`catalog.items.get(key, o)` gibi)
 * - `options` — aralık (en az 15000 ms), `onChange`, `onError` ve zorunlu `signal`
 *
 * # Dönüş
 * - `Promise<void>` — `signal` iptal edilince çözülür; hiç reddedilmez
 *
 * # Hatalar
 * - `CrxError` (`Configuration`) — eşzamanlı olarak: aralık 15000 ms'den kısa ya da `signal` yok
 */
export function watchCatalogEntry<E>(
  get: (options: { readonly ifNoneMatch?: string; readonly signal: AbortSignal }) => Promise<CatalogResult<E>>,
  options: WatchCatalogOptions<E>,
): Promise<void> {
  const interval = options.intervalMs ?? DEFAULT_WATCH_INTERVAL_MS;
  if (!Number.isSafeInteger(interval) || interval < MIN_WATCH_INTERVAL_MS || !(options.signal instanceof AbortSignal) || typeof options.onChange !== "function") {
    throw new CrxError(ErrorKind.Configuration);
  }
  const { signal } = options;
  return (async () => {
    let etag: string | undefined;
    while (!signal.aborted) {
      if (visibilityHidden()) { await waitVisible(signal); continue; }
      try {
        const result = await get({ ...(etag === undefined ? {} : { ifNoneMatch: etag }), signal });
        if (signal.aborted) break;
        if (result.status === 200 && result.etag !== etag) {
          etag = result.etag;
          options.onChange(result.value, result.etag);
        }
      } catch (error: unknown) {
        if (signal.aborted) break;
        try { options.onError?.(error); } catch { /* geri çağrı hatası döngüyü durdurmaz */ }
      }
      await sleep(interval, signal);
    }
  })();
}
