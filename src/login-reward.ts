/**
 * Oyuncunun günlük giriş ödülü: bugünün durumunu okur ve kendi oturumuyla ödülü alır (SPEC-0249 K5, SDK 0.1.19).
 *
 * **Neden var:** Oyun, giriş ödülü ekranını operatörün panelden yönettiği takvimden çizer (gün gün tutarlar, döngü sonu, seri kuralı) ve oyuncunun
 * talebini tek çağrıyla yapar. Kimlik yalnız çerez oturumundan gelir: gövdede oyuncu kimliği ya da tutar YOKTUR; seriyi, günü ve tutarı sunucu hesaplar.
 * **Kapsam:** tipler, SIKI çözücüler (bilinmeyen/eksik alan, ondalık ya da sınır dışı sayı ve bilinmeyen ödül türü sözleşme ihlalidir),
 * `createPlayerLoginReward`.
 * **Sözleşme:** Tutarlar en küçük birimdedir ve HER ZAMAN `bigint`'tir (float yok). Tel alanları snake_case'tir, SDK camelCase sunar. Aynı gün ikinci
 * talep hata değildir: `claim()` 200 ile aynı makbuzu `replayed: true` olarak döndürür (ikinci ödeme olmaz). Takvim hiç kurulmamışsa `status()`
 * `configured: false` döndürür (404 değil); `claim()` ise `CrxError(Http, 404)` atar.
 */
import { contractError } from "./error.js";
import { dataRecord } from "./json.js";
import { safeText } from "./catalog.js";

/** Ödülün tek kalemi: şu an yalnız para birimi. */
export interface LoginRewardAmount {
  /** Ödül türü. */ readonly type: "currency";
  /** Para biriminin anahtarı. */ readonly key: string;
  /** En küçük birimde pozitif tutar (`bigint`; float yok). */ readonly amount: bigint;
}

/** Bugünün giriş ödülü durumu. */
export interface LoginRewardStatus {
  /** Ortamda giriş ödülü takvimi kurulu mu; `false` ise diğer alanlar boş/sıfırdır. */ readonly configured: boolean;
  /** Bugün (ortam saat diliminde) ödül alındı mı. */ readonly claimedToday: boolean;
  /** Ortam saat dilimindeki bugün (`YYYY-MM-DD`). */ readonly periodDate: string;
  /** Oyuncunun şu an taşıdığı seri: bugün alındıysa bugünün serisi, seri koptuysa 0. */ readonly currentStreak: number;
  /** Seri canlı mı: bugün alındı, dün alındı ya da seri kuralı `freeze`. */ readonly streakAlive: boolean;
  /** Bir sonraki talebin seri günü (bugün alınmadıysa bugünkü talebin, alındıysa yarınkinin). */ readonly nextStreakDay: number;
  /** Bir sonraki talebin ödülleri (VIP çarpanı uygulanmış). */ readonly nextRewards: readonly LoginRewardAmount[];
  /** Kullanılan takvim sürümü; kurulu değilse 0. */ readonly configVersion: bigint;
}

/** Talebin makbuzu. */
export interface LoginRewardClaim {
  /** Talebin ortam saat dilimindeki günü (`YYYY-MM-DD`). */ readonly periodDate: string;
  /** Hesaplanan seri günü (en az 1). */ readonly streakDay: number;
  /** Teslim edilen ödüller; çekirdeğe taşınan bir seriden gelen makbuzda boş olabilir. */ readonly rewards: readonly LoginRewardAmount[];
  /** Aynı gün makbuzu yeniden döndüyse `true` (ikinci ödeme yok). */ readonly replayed: boolean;
  /** Olay kimliği (UUID). */ readonly eventId: string;
  /** Defter işlem kimliği (UUID). */ readonly txId: string;
}

/** Ortak istek seçenekleri. */
export interface LoginRewardRequestOptions {
  /** İptal. */ readonly signal?: AbortSignal;
  /** Toplam süre sınırı (ms). */ readonly timeoutMs?: number;
}

/** Giriş ödülü yüzeyinin altındaki taşıma (`PlayerClient` çerez oturumuyla uygular). */
export interface LoginRewardTransport {
  /** `GET` (çerez oturumu); çözülmüş JSON gövdesini döner. */
  get(path: string, options: LoginRewardRequestOptions): Promise<unknown>;
  /** CSRF'li gövdesiz `POST`; çözülmüş JSON gövdesini döner. */
  post(path: string, options: LoginRewardRequestOptions): Promise<unknown>;
}

/** Oyuncu giriş ödülü yüzeyi (`PlayerClient.loginReward`). */
export interface PlayerLoginReward {
  /**
   * Bugünün durumunu okur (`GET /v1/player/login-reward`).
   *
   * # Hatalar
   * - `CrxError(Contract)` — yanıt biçimi beklenenden farklı
   * - `CrxError(Auth|Http|Network|Timeout|Cancelled)` — oturum yok (401), modül kapalı (404) ve taşıma hataları
   */
  status(options?: LoginRewardRequestOptions): Promise<LoginRewardStatus>;
  /**
   * Bugünün ödülünü alır (`POST /v1/player/login-reward/claim`).
   *
   * **Kullanım:** Aynı gün tekrar çağrı hata değildir; aynı makbuz `replayed: true` ile döner. Ağ kopması sonrası güvenle yeniden denenebilir.
   *
   * # Hatalar
   * - `CrxError(Contract)` — beklenmeyen yanıt
   * - `CrxError(Http)` — takvim kurulu değil ya da para birimi yok (404), arz tavanı (422)
   * - `CrxError(Auth)` — oturum yok (401) ya da CSRF/Origin reddi (403)
   */
  claim(options?: LoginRewardRequestOptions): Promise<LoginRewardClaim>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_I64 = (1n << 63n) - 1n;
const MAX_I32 = 2_147_483_647n;
const MAX_REWARDS = 64;

/** Beklenen anahtar kümesinden fazlası ya da eksiği olan nesne sözleşme ihlalidir (sıkı çözücü). */
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> {
  const record = dataRecord(value);
  const names = Object.keys(record);
  if (names.length !== keys.length || !keys.every((key) => Object.prototype.hasOwnProperty.call(record, key))) throw contractError();
  return record;
}

/** Tamsayıyı `bigint` olarak çözer (`bigint` ya da güvenli tamsayı `number`); ondalık ve sınır dışı değer sözleşme ihlalidir. */
function bigintOf(value: unknown, minimum: bigint, maximum: bigint): bigint {
  let result: bigint;
  if (typeof value === "bigint") result = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) result = BigInt(value);
  else throw contractError();
  if (result < minimum || result > maximum) throw contractError();
  return result;
}

/** int32 aralığındaki sayacı (`seri`) JS `number` olarak çözer. */
function counter(value: unknown, minimum: bigint): number {
  return Number(bigintOf(value, minimum, MAX_I32));
}

function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw contractError();
  return value;
}

function date(value: unknown): string {
  const text = safeText(value, 10);
  if (!DATE.test(text)) throw contractError();
  return text;
}

function uuid(value: unknown): string {
  const text = safeText(value, 36);
  if (!UUID.test(text)) throw contractError();
  return text;
}

function decodeRewards(value: unknown): readonly LoginRewardAmount[] {
  if (!Array.isArray(value) || value.length > MAX_REWARDS) throw contractError();
  return (value as unknown[]).map((raw): LoginRewardAmount => {
    const reward = exactRecord(raw, ["type", "key", "amount"]);
    if (reward.type !== "currency") throw contractError();
    const key = safeText(reward.key, 200);
    if (key.length === 0) throw contractError();
    return { type: "currency", key, amount: bigintOf(reward.amount, 1n, MAX_I64) };
  });
}

function decodeStatus(body: unknown): LoginRewardStatus {
  const record = exactRecord(body, ["configured", "claimed_today", "period_date", "current_streak", "streak_alive", "next_streak_day", "next_rewards", "config_version"]);
  return {
    configured: flag(record.configured),
    claimedToday: flag(record.claimed_today),
    periodDate: date(record.period_date),
    currentStreak: counter(record.current_streak, 0n),
    streakAlive: flag(record.streak_alive),
    nextStreakDay: counter(record.next_streak_day, 1n),
    nextRewards: decodeRewards(record.next_rewards),
    configVersion: bigintOf(record.config_version, 0n, MAX_I64),
  };
}

function decodeClaim(body: unknown): LoginRewardClaim {
  const record = exactRecord(body, ["period_date", "streak_day", "rewards", "replayed", "event_id", "tx_id"]);
  return {
    periodDate: date(record.period_date),
    streakDay: counter(record.streak_day, 1n),
    rewards: decodeRewards(record.rewards),
    replayed: flag(record.replayed),
    eventId: uuid(record.event_id),
    txId: uuid(record.tx_id),
  };
}

/** İstek seçeneklerinden tanımsız alanları ayıklar (`exactOptionalPropertyTypes`). */
function pick(options: LoginRewardRequestOptions | undefined): LoginRewardRequestOptions {
  const { signal, timeoutMs } = options ?? {};
  return { ...(signal === undefined ? {} : { signal }), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

/**
 * Oyuncu giriş ödülü yüzeyini kurar.
 *
 * # Parametreler
 * - `transport: LoginRewardTransport` — çerez oturumuyla GET ve CSRF'li POST
 *
 * # Dönüş
 * - `PlayerLoginReward` — `status` ve `claim`
 */
export function createPlayerLoginReward(transport: LoginRewardTransport): PlayerLoginReward {
  return {
    async status(options?: LoginRewardRequestOptions): Promise<LoginRewardStatus> {
      return decodeStatus(await transport.get("/v1/player/login-reward", pick(options)));
    },
    async claim(options?: LoginRewardRequestOptions): Promise<LoginRewardClaim> {
      return decodeClaim(await transport.post("/v1/player/login-reward/claim", pick(options)));
    },
  };
}
