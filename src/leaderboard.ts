/**
 * Oyuncu sıralama tablosu okuması (SPEC-0225 K5): `GET /v1/player/leaderboards/{key}`.
 *
 * **Neden var:** Oyun HUD'u günlük sıralamayı sunucu anahtarı olmadan, oyuncu oturumuyla çekirdek (core) leaderboard'dan okur
 * (`PlayerClient.leaderboard`). Yalnız `player_visible` tablolar görünür; yasaklı/silinmiş oyuncular süzülür, sıra sayfa
 * içinde yoğun numaralanır, `me` oyuncunun kanonik satırıdır.
 * **Kapsam:** tipler ve toleranslı çözücü: bilinmeyen EK alan yok sayılır, zorunlu alan eksik/yanlış tipli ise
 * `CrxError(Contract)`. `rank` ve `score` JSON'da ondalık metindir (kayıpsız); SDK bunları `bigint` yapar.
 * **Sözleşme:** `achievedAtMs` ve `seasonEndsAtMs` güvenli tamsayı milisaniyedir.
 */
import { contractError } from "./error.js";
import { dataRecord } from "./json.js";

/** Puanın hangi yönde öne geçtiği. */
export type LeaderboardOrder = "asc" | "desc";
/** Tablonun sıfırlanma ailesi. */
export type LeaderboardSeasonKind = "none" | "daily" | "weekly" | "monthly" | "custom";
/** Puanın gösterim türü: sayı, para (en küçük birim) ya da süre (ms). */
export type LeaderboardScoreUnit = "points" | "money" | "duration_ms";

/** Tablonun özeti. */
export interface PlayerLeaderboardInfo {
  /** Tablo anahtarı. */ readonly key: string;
  /** Görünen ad. */ readonly name: string;
  /** Puan yönü. */ readonly order: LeaderboardOrder;
  /** Sıfırlanma ailesi. */ readonly season: LeaderboardSeasonKind;
  /** Bu sezonun anahtarı (`2026-11-01` gibi). */ readonly seasonKey: string;
  /** Sezonun bittiği an (Unix ms); bitmeyen tabloda `null`. */ readonly seasonEndsAtMs: number | null;
  /** Puan gösterim türü. */ readonly unit: LeaderboardScoreUnit;
  /** Birim eki (1…8 karakter) ya da `null`. */ readonly unitSuffix: string | null;
}

/** Tablonun bir satırı. */
export interface PlayerLeaderboardRow {
  /** Sıra (1'den başlar); kayıpsız. */ readonly rank: bigint;
  /** Oyuncu kimliği (UUID). */ readonly playerId: string;
  /** Görünen ad. */ readonly displayName: string;
  /** Puan; kayıpsız (`i64`). */ readonly score: bigint;
  /** Puanın ulaşıldığı an (Unix ms). */ readonly achievedAtMs: number;
}

/** `PlayerClient.leaderboard` yanıtı: tablo özeti, ilk sayfa ve oyuncunun kendi satırı. */
export interface PlayerLeaderboardView {
  /** Tablo özeti. */ readonly leaderboard: PlayerLeaderboardInfo;
  /** İlk sayfa satırları, sıra artan. */ readonly entries: readonly PlayerLeaderboardRow[];
  /** Oyuncunun kendi satırı; bu sezonda puanı yoksa `null`. */ readonly me: PlayerLeaderboardRow | null;
}

/** `PlayerClient.leaderboard` seçenekleri. */
export interface PlayerLeaderboardOptions {
  /** Satır sayısı, 1…50 (varsayılan sunucuda 20). */ readonly limit?: number;
  /** İptal. */ readonly signal?: AbortSignal;
}

/** Sunucunun kabul ettiği en küçük ve en büyük `limit`. */
export const PLAYER_LEADERBOARD_MIN_LIMIT = 1;
/** Sunucunun kabul ettiği en büyük `limit`. */
export const PLAYER_LEADERBOARD_MAX_LIMIT = 50;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RANK = /^[0-9]{1,20}$/;
const SCORE = /^-?[0-9]{1,19}$/;
const MAX_ROWS = 200;

function text(value: unknown, maximum: number, minimum = 0): string {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum) throw contractError();
  return value;
}

/** Güvenli tamsayı ms: JSON sayısı ya da bigint kabul edilir. */
function safeMs(value: unknown): number {
  const number = typeof value === "bigint" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number)) throw contractError();
  if (typeof value === "bigint" && BigInt(number) !== value) throw contractError();
  return number;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw contractError();
  return value as T;
}

function decodeRow(raw: unknown): PlayerLeaderboardRow {
  const row = dataRecord(raw);
  const playerId = text(row.playerId, 36, 36);
  const rank = text(row.rank, 20, 1);
  const score = text(row.score, 20, 1);
  if (!UUID.test(playerId) || !RANK.test(rank) || !SCORE.test(score)) throw contractError();
  return {
    rank: BigInt(rank),
    playerId,
    displayName: text(row.displayName, 400),
    score: BigInt(score),
    achievedAtMs: safeMs(row.achievedAtMs),
  };
}

function decodeInfo(raw: unknown): PlayerLeaderboardInfo {
  const info = dataRecord(raw);
  const unitSuffix = info.unitSuffix === null ? null : text(info.unitSuffix, 8, 1);
  return {
    key: text(info.key, 200, 1),
    name: text(info.name, 400),
    order: oneOf(info.order, ["asc", "desc"] as const),
    season: oneOf(info.season, ["none", "daily", "weekly", "monthly", "custom"] as const),
    seasonKey: text(info.seasonKey, 64),
    seasonEndsAtMs: info.seasonEndsAtMs === null ? null : safeMs(info.seasonEndsAtMs),
    unit: oneOf(info.unit, ["points", "money", "duration_ms"] as const),
    unitSuffix,
  };
}

/**
 * Oyuncu okuma ucunun gövdesini çözer.
 *
 * # Parametreler
 * - `body: unknown` — `parseJson` çıktısı
 *
 * # Dönüş
 * - `PlayerLeaderboardView` — `rank`/`score` `bigint`; `me` yoksa `null`
 *
 * # Hatalar
 * - `CrxError(Contract)` — zorunlu alan eksik, tip yanlış, sayı kayıplı ya da bilinmeyen enum değeri
 */
export function decodePlayerLeaderboardView(body: unknown): PlayerLeaderboardView {
  const record = dataRecord(body);
  const rows = record.entries;
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) throw contractError();
  return {
    leaderboard: decodeInfo(record.leaderboard),
    entries: (rows as unknown[]).map(decodeRow),
    me: record.me === null || record.me === undefined ? null : decodeRow(record.me),
  };
}
