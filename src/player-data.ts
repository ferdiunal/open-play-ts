/**
 * Oyuncu verisi (bulut kaydı): oyuncunun kendi oturumuyla kendi anahtar-değer kayıtlarını okuma, oluşturma, güncelleme ve silme.
 *
 * **Neden var:** Bir oyunun ilerlemesini oyuncuya bağlı bulutta saklar ve başka cihazdan kaldığı yerden sürdürür. Değer sunucuda
 * YORUMLANMAYAN opak bir JSON nesnesidir (en çok 64 KiB, oyuncu başına en çok 16 anahtar); oyun kendi kayıt biçimini ve sürümünü blob içinde taşır.
 * **Kapsam:** tipler, `PlayerDataConflict`, tipli ret kodları (`PlayerDataErrorCode`, `playerDataErrorCode`) ve `createPlayerData`.
 * **Sözleşme:** Yazımlar sürümlüdür (CAS): `create` yalnız anahtar yoksa (`If-None-Match: *`), `update`/`delete` yalnız güncel sürüm verilen sürümse
 * (`If-Match`) uygulanır; uyuşmazlık `PlayerDataConflict` (+ `currentVersion`) fırlatır: uzak kaydı `get` ile okuyup birleştirin ve yeniden deneyin.
 * Sürümler `bigint`'tir. DEĞER düz JSON'dur (normal JS sayıları ve nesneler): tamsayı güvenli aralıktaysa `number`, aralık dışıysa `bigint` döner,
 * ondalıklar `number`'dır; 2^64'ten büyük tamsayılar ve çift duyarlığı aşan ondalıklar sunucuda `jsonb` yüzünden yuvarlanır, onları dize olarak saklayın.
 * Nesne anahtar sırası korunmaz. Kimlik yalnız çerez oturumundan gelir; yazımlar CSRF ve Origin korumalıdır (çerez şeridi `PlayerClient` içindedir).
 */
import { contractError, CrxError } from "./error.js";
import { dataRecord, LosslessNumber, type JsonValue } from "./json.js";

/** Oyuncu verisi değeri: düz JSON nesnesi (üst düzey nesne zorunludur). */
export type PlayerDataValue = { [key: string]: unknown };

/** Listelemedeki bir anahtarın özeti (değer yok). */
export interface PlayerDataItem {
  /** Anahtar. */ readonly key: string;
  /** Güncel sürüm (`bigint`). */ readonly version: bigint;
  /** Serileşmiş boyut, bayt. */ readonly size: number;
  /** Son yazım anı (RFC 3339). */ readonly updatedAt: string;
}
/** Bir anahtarın tam kaydı. */
export interface PlayerDataRecord {
  /** Anahtar. */ readonly key: string;
  /** Opak değer (düz JSON nesnesi). */ readonly value: PlayerDataValue;
  /** Güncel sürüm: `update`/`delete`'e `version` olarak verilir. */ readonly version: bigint;
  /** Son yazım anı (RFC 3339). */ readonly updatedAt: string;
}
/** Başarılı yazımın sonucu. */
export interface PlayerDataWritten {
  /** Anahtar. */ readonly key: string;
  /** Yazımdan SONRAki sürüm. */ readonly version: bigint;
  /** Yazım anı (RFC 3339). */ readonly updatedAt: string;
}

/** Ortak istek seçenekleri. */
export interface PlayerDataRequestOptions {
  /** İptal. */ readonly signal?: AbortSignal;
  /** Toplam süre sınırı (ms). */ readonly timeoutMs?: number;
}

/** Tipli ret kodları (sunucu hata gövdesindeki `code`; `CrxError.code` ile eşleşir). */
export const PlayerDataErrorCode = {
  /** Anahtar yok (404). */ NotFound: "not_found",
  /** Sürüm uyuşmazlığı ya da var olan anahtara `create` (409): `PlayerDataConflict` olarak fırlar. */ VersionConflict: "version_conflict",
  /** Değer 64 KiB sınırını aştı (413). */ ValueTooLarge: "value_too_large",
  /** Anahtar geçersiz (422). */ InvalidKey: "invalid_key",
  /** Değer geçersiz (422). */ InvalidValue: "invalid_value",
  /** Oyuncu 16 anahtar sınırında (422). */ TooManyKeys: "too_many_keys",
  /** Dakikada 60 yazım aşıldı (429): bir süre bekleyip yeniden deneyin. */ RateLimited: "rate_limited",
} as const;
export type PlayerDataErrorCode = (typeof PlayerDataErrorCode)[keyof typeof PlayerDataErrorCode];

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.values(PlayerDataErrorCode));

/**
 * Bir hatanın tipli oyuncu verisi ret kodunu verir.
 *
 * # Parametreler
 * - `error: unknown` — `PlayerData` çağrısının attığı hata
 *
 * # Dönüş
 * - `PlayerDataErrorCode | null` — bilinen kod ya da `null` (başka tür hata, kodsuz hata, bilinmeyen kod)
 */
export function playerDataErrorCode(error: unknown): PlayerDataErrorCode | null {
  if (!(error instanceof CrxError)) return null;
  const code = error.code;
  return typeof code === "string" && KNOWN_CODES.has(code) ? (code as PlayerDataErrorCode) : null;
}

/**
 * Sürüm uyuşmazlığı (409 `version_conflict`): anahtar bu sürümde değil ya da `create` var olan anahtara çarptı.
 *
 * **Neden yazıldı:** Çatışma bir hata değil birleştirme çağrısıdır; `currentVersion` istemciye uzak kaydın hangi sürümde olduğunu söyler.
 * **Alanlar:** `currentVersion` güncel sürüm (`bigint`); anahtar hiç yoksa `null`.
 */
export class PlayerDataConflict extends CrxError {
  /** Sunucudaki güncel sürüm; anahtar yoksa `null`. */ readonly currentVersion: bigint | null;
  /** Genel `CrxError`'dan çatışma hatasını kurar. */
  constructor(source: CrxError) {
    super(source.kind, source.status, source.attempts, { code: source.code, operation: source.operation, reason: source.reason, conflictVersion: source.conflictVersion });
    this.name = "PlayerDataConflict";
    this.currentVersion = source.conflictVersion === null ? null : BigInt(source.conflictVersion);
  }
}

/** Oyuncu verisi yüzeyinin altındaki taşıma (`PlayerClient` çerez oturumu ve CSRF şeridiyle uygular). */
export interface PlayerDataTransport {
  /** `GET` (çerez oturumu); çözülmüş JSON gövdesini döner. */
  get(path: string, options: PlayerDataRequestOptions): Promise<unknown>;
  /** CSRF'li `PUT`/`DELETE`; `headers` önkoşul başlıklarıdır; durumu ve çözülmüş gövdeyi (204'te `null`) döner. */
  write(method: "PUT" | "DELETE", path: string, body: JsonValue | undefined, headers: Record<string, string>, options: PlayerDataRequestOptions): Promise<{ readonly status: number; readonly body: unknown }>;
}

/** Oyuncu verisi yüzeyi (`PlayerClient.data`). */
export interface PlayerData {
  /**
   * Oyuncunun anahtar özetlerini listeler (`GET /v1/player/data`).
   *
   * # Hatalar
   * - `CrxError(Contract)` — beklenmeyen yanıt; `CrxError(Auth|Http|Network|Timeout|Cancelled)` — oturum yok (401) ve taşıma hataları
   */
  list(options?: PlayerDataRequestOptions): Promise<readonly PlayerDataItem[]>;
  /**
   * Bir anahtarı okur (`GET /v1/player/data/{key}`).
   *
   * # Hatalar
   * - `CrxError(Contract)` — anahtar kalıba uymuyor (ağa çıkılmaz) ya da beklenmeyen yanıt
   * - `CrxError(Http)` — `not_found` 404
   */
  get(key: string, options?: PlayerDataRequestOptions): Promise<PlayerDataRecord>;
  /**
   * Anahtarı yalnız yoksa oluşturur (`PUT` + `If-None-Match: *`).
   *
   * # Hatalar
   * - `PlayerDataConflict` — anahtar zaten var (`currentVersion` dolu)
   * - `CrxError(Http)` — `too_many_keys`, `value_too_large`, `invalid_value`, `rate_limited`
   */
  create(key: string, value: PlayerDataValue, options?: PlayerDataRequestOptions): Promise<PlayerDataWritten>;
  /**
   * Anahtarı yalnız güncel sürüm `version` ise günceller (`PUT` + `If-Match`).
   *
   * # Hatalar
   * - `PlayerDataConflict` — sürüm uyuşmadı ya da anahtar yok (`currentVersion` `null`)
   */
  update(key: string, value: PlayerDataValue, version: bigint | number, options?: PlayerDataRequestOptions): Promise<PlayerDataWritten>;
  /**
   * Anahtarı yalnız güncel sürüm `version` ise siler (`DELETE` + `If-Match`).
   *
   * # Hatalar
   * - `PlayerDataConflict` — sürüm uyuşmadı ya da anahtar yok
   */
  delete(key: string, version: bigint | number, options?: PlayerDataRequestOptions): Promise<void>;
}

const KEY = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const DIGITS = /^[0-9]{1,19}$/;
const MAX_I64 = (1n << 63n) - 1n;
const MAX_DEPTH = 64;
const MAX_NODES = 100_000;

/** Anahtarı doğrular (kalıp dışı ağa çıkmadan sözleşme hatasıdır). */
function validKey(key: unknown): string {
  if (typeof key !== "string" || !KEY.test(key)) throw contractError();
  return key;
}

/** Sürüm argümanını (`bigint` ya da güvenli `number`, 1..=i64) ondalık dizeye çevirir. */
function versionText(version: unknown): string {
  let value: bigint;
  if (typeof version === "bigint") value = version;
  else if (typeof version === "number" && Number.isSafeInteger(version)) value = BigInt(version);
  else throw contractError();
  if (value < 1n || value > MAX_I64) throw contractError();
  return value.toString();
}

/** Sunucunun ondalık sürüm dizesini `bigint`'e çözer (1..=i64). */
function decodeVersion(raw: unknown): bigint {
  if (typeof raw !== "string" || !DIGITS.test(raw)) throw contractError();
  const value = BigInt(raw);
  if (value < 1n || value > MAX_I64) throw contractError();
  return value;
}

function decodeText(raw: unknown, maximum: number): string {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > maximum || /[\u0000-\u001f\u007f]/.test(raw)) throw contractError();
  return raw;
}

/**
 * Düz JS değerini tel JSON'una çevirir: ondalık `number` kayıpsız `LosslessNumber` olur, tamsayılar güvenli aralıkta kalır.
 *
 * **Neden yazıldı:** SDK'nın genel JSON katmanı ondalık `number`'ı reddeder (komut sözleşmeleri tamsayıdır); oyuncu verisi ise opaktır ve ondalık
 * içerebilir. Dönüşüm yalnız bu yüzeydedir. `undefined`, fonksiyon, sembol, sonsuz/NaN, döngü ve aşırı derinlik sözleşme hatasıdır.
 */
function toWire(value: unknown): JsonValue {
  let nodes = 0;
  const ancestors = new Set<object>();
  const visit = (current: unknown, depth: number): JsonValue => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw contractError();
    if (current === null || typeof current === "boolean" || typeof current === "string") return current;
    if (typeof current === "bigint") return current;
    if (typeof current === "number") {
      if (!Number.isFinite(current)) throw contractError();
      if (Object.is(current, -0)) return 0;
      return Number.isSafeInteger(current) ? current : new LosslessNumber(String(current));
    }
    if (typeof current !== "object" || ancestors.has(current)) throw contractError();
    ancestors.add(current);
    try {
      if (Array.isArray(current)) return current.map((entry) => visit(entry, depth + 1));
      const record = dataRecord(current);
      const out: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
      for (const [name, child] of Object.entries(record)) out[name] = visit(child, depth + 1);
      return out;
    } finally {
      ancestors.delete(current);
    }
  };
  return visit(value, 0);
}

/** Tel JSON'unu düz JS değerine çevirir (güvenli tamsayı `number`, aralık dışı `bigint`, ondalık `number`). */
function fromWire(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "bigint") return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
  if (typeof value === "number") return value;
  if (value instanceof LosslessNumber) return Number(value.toString());
  if (Array.isArray(value)) return value.map(fromWire);
  if (typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([name, child]) => [name, fromWire(child)]));
  throw contractError();
}

function decodeItem(raw: unknown): PlayerDataItem {
  const item = dataRecord(raw);
  const size = item.size;
  if (typeof size !== "number" && typeof size !== "bigint") throw contractError();
  const sizeNumber = Number(size);
  if (!Number.isSafeInteger(sizeNumber) || sizeNumber < 0) throw contractError();
  return { key: validKey(item.key), version: decodeVersion(item.version), size: sizeNumber, updatedAt: decodeText(item.updatedAt, 64) };
}

function decodeRecord(raw: unknown): PlayerDataRecord {
  const record = dataRecord(raw);
  const value = record.value;
  if (value === null || typeof value !== "object" || Array.isArray(value) || value instanceof LosslessNumber) throw contractError();
  return { key: validKey(record.key), value: fromWire(value) as PlayerDataValue, version: decodeVersion(record.version), updatedAt: decodeText(record.updatedAt, 64) };
}

function decodeWritten(raw: unknown): PlayerDataWritten {
  const record = dataRecord(raw);
  return { key: validKey(record.key), version: decodeVersion(record.version), updatedAt: decodeText(record.updatedAt, 64) };
}

/** Taşıma hatasını tipli hataya çevirir: 409 `version_conflict` → `PlayerDataConflict`. */
function typed(error: unknown): never {
  if (error instanceof CrxError && error.status === 409 && error.code === PlayerDataErrorCode.VersionConflict) throw new PlayerDataConflict(error);
  throw error;
}

function requestOptions(options: PlayerDataRequestOptions | undefined): PlayerDataRequestOptions {
  const { signal, timeoutMs } = options ?? {};
  return { ...(signal === undefined ? {} : { signal }), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

/**
 * Oyuncu verisi yüzeyini kurar.
 *
 * # Parametreler
 * - `transport: PlayerDataTransport` — çerez oturumuyla GET ve CSRF'li PUT/DELETE
 *
 * # Dönüş
 * - `PlayerData` — `list`, `get`, `create`, `update`, `delete`
 */
export function createPlayerData(transport: PlayerDataTransport): PlayerData {
  const path = (key: string): string => `/v1/player/data/${validKey(key)}`;
  const write = async (method: "PUT" | "DELETE", target: string, body: JsonValue | undefined, headers: Record<string, string>, options: PlayerDataRequestOptions | undefined): Promise<{ readonly status: number; readonly body: unknown }> => {
    try {
      return await transport.write(method, target, body, headers, requestOptions(options));
    } catch (error: unknown) {
      return typed(error);
    }
  };
  return {
    async list(options?: PlayerDataRequestOptions): Promise<readonly PlayerDataItem[]> {
      const body = dataRecord(await transport.get("/v1/player/data", requestOptions(options)));
      if (!Array.isArray(body.items) || body.items.length > 16) throw contractError();
      return (body.items as unknown[]).map(decodeItem);
    },
    async get(key: string, options?: PlayerDataRequestOptions): Promise<PlayerDataRecord> {
      return decodeRecord(await transport.get(path(key), requestOptions(options)));
    },
    async create(key: string, value: PlayerDataValue, options?: PlayerDataRequestOptions): Promise<PlayerDataWritten> {
      const target = path(key);
      const body = toWire({ value } as { value: unknown });
      const result = await write("PUT", target, body, { "If-None-Match": "*" }, options);
      if (result.status !== 200) throw contractError();
      return decodeWritten(result.body);
    },
    async update(key: string, value: PlayerDataValue, version: bigint | number, options?: PlayerDataRequestOptions): Promise<PlayerDataWritten> {
      const target = path(key);
      const etag = `"${versionText(version)}"`;
      const body = toWire({ value } as { value: unknown });
      const result = await write("PUT", target, body, { "If-Match": etag }, options);
      if (result.status !== 200) throw contractError();
      return decodeWritten(result.body);
    },
    async delete(key: string, version: bigint | number, options?: PlayerDataRequestOptions): Promise<void> {
      const target = path(key);
      const etag = `"${versionText(version)}"`;
      const result = await write("DELETE", target, undefined, { "If-Match": etag }, options);
      if (result.status !== 204) throw contractError();
    },
  };
}
