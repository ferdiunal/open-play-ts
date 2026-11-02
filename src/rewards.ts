/**
 * Ödül tabloları (SPEC-0222 K9/K10): sunucu anahtarıyla tablo kaydı, okuma ve idempotent verme.
 *
 * **Neden var:** NPC, yaratık, turnuva, sezon, görev ve kural kaynakları AYNI belirlenimci, defterli ödül komutunu kullanır.
 * Oyun sunucusu "bu oyuncuya şu tablodan ver" der; çekiliş sunucuda yapılır ve sonuç tek transaction'da cüzdana/envantere yazılır.
 * **Kapsam:** tipler, katı çözücüler, `createServerRewards` (`CrxClient.createRewardTable`, `getRewardTable`, `grantRewardTable`).
 * **Sözleşme:** Tutarlar ve adetler `bigint`'tir (float yok); şans `chanceBp`'dir (10 000 = %100, tamsayı). Verme sonucunda ÇEKİLİŞ TOHUMU
 * yoktur ve hiçbir tipte tohum alanı bulunmaz. `grantRewardTable` `Idempotency-Key` taşır: verilmezse SDK çağrı başına BİR anahtar üretir ve
 * yeniden denemede aynısını kullanır; aynı anahtar + aynı gövde sunucuda `replayed: true` verir (ikinci verme yok).
 */
import { contractError } from "./error.js";
import { asIdempotencyKey, newIdempotencyKey } from "./ids.js";
import { dataRecord, type JsonValue } from "./json.js";
import type { Transport } from "./transport.js";

/** Tablo satırının/garanti ödülün içeriği (sunucu `RewardDrop` ile birebir). */
export type RewardDrop =
  | { readonly type: "currency"; readonly key: string; readonly min: bigint; readonly max: bigint }
  | { readonly type: "item"; readonly key: string; readonly min: bigint; readonly max: bigint }
  | { readonly type: "nothing" };
/** Girdi biçimi: adetler `number` ya da `bigint` olabilir. */
export type RewardDropInput =
  | { readonly type: "currency" | "item"; readonly key: string; readonly min: bigint | number; readonly max: bigint | number }
  | { readonly type: "nothing" };
/** Şans satırı: `chanceBp` baz puan (1..=10 000). */
export interface RewardTableEntry {
  /** Satırın şansı (baz puan). */ readonly chanceBp: number;
  /** Satırın ödülü. */ readonly drop: RewardDrop;
}
/** Kayıt gövdesi (yeni sürüm). */
export interface RewardTableDraft {
  /** Tablo anahtarı. */ readonly key: string;
  /** Görünen ad. */ readonly name: string;
  /** Çekiliş sayısı (1..=10). */ readonly rolls: number;
  /** Şans satırları: toplam TAM 10 000 baz puan (ya da boş). */ readonly entries: readonly { readonly chanceBp: number; readonly drop: RewardDropInput }[];
  /** Her zaman verilen ödüller (`nothing` olamaz). */ readonly guaranteed?: readonly RewardDropInput[];
}
/** Kayıtlı bir tablo sürümü. */
export interface RewardTable {
  /** Tablo kimliği. */ readonly id: string;
  /** Sürüm numarası (1'den). */ readonly version: number;
  /** Tablo anahtarı. */ readonly key: string;
  /** Görünen ad. */ readonly name: string;
  /** Çekiliş sayısı. */ readonly rolls: number;
  /** Şans satırları. */ readonly entries: readonly RewardTableEntry[];
  /** Her zaman verilen ödüller. */ readonly guaranteed: readonly RewardDrop[];
  /** Sürümün oluşturulma anı (epoch ms). */ readonly createdAtMs: bigint;
}
/** Ödülün tipli kaynağı (denetim ve idempotency bağlamı). */
export type RewardSource =
  | { readonly type: "content_entry"; readonly group: string; readonly entry: string }
  | { readonly type: "tournament"; readonly tournamentId: string; readonly placement: number }
  | { readonly type: "leaderboard_season"; readonly leaderboardKey: string; readonly season: string }
  | { readonly type: "quest"; readonly questKey: string }
  | { readonly type: "npc_reward"; readonly npcKey: string }
  | { readonly type: "rule"; readonly ruleKey: string; readonly eventId: string }
  | { readonly type: "manual"; readonly operatorId: string };
/** Çekilişten çıkan birleşik ödül. */
export interface RolledReward {
  /** Ödül türü. */ readonly drop: "currency" | "item";
  /** Para birimi/eşya anahtarı. */ readonly key: string;
  /** Birleşik adet (`bigint`). */ readonly quantity: bigint;
}
/** Verme sonucu (TOHUMSUZ). */
export interface RewardGrant {
  /** `reward_grants` satırı; yoksa `null`. */ readonly grantId: string | null;
  /** Defter işlem kimliği. */ readonly txId: string;
  /** Outbox zarfı kimliği. */ readonly eventId: string;
  /** Çekilen tablonun anahtarı; yoksa `null`. */ readonly tableKey: string | null;
  /** Çekilen tablonun sürümü; yoksa `null`. */ readonly tableVersion: number | null;
  /** Verilen birleşik ödüller. */ readonly rewards: readonly RolledReward[];
  /** Aynı anahtar + aynı gövdeyle tekrarlandıysa `true` (ikinci verme yok). */ readonly replayed: boolean;
}
/** Ortak istek seçenekleri. */
export interface RewardRequestOptions {
  /** İptal. */ readonly signal?: AbortSignal;
  /** Toplam süre sınırı (ms). */ readonly timeoutMs?: number;
}
/** `grantRewardTable` girdisi. */
export interface RewardGrantInput extends RewardRequestOptions {
  /** Alıcı oyuncu (UUID). */ readonly playerId: string;
  /** Tipli kaynak. */ readonly source: RewardSource;
  /** `Idempotency-Key` (1..=200 yazdırılabilir ASCII); verilmezse çağrı başına üretilir. */ readonly idempotencyKey?: string;
}
/** Sunucu kitlesinin ödül yüzeyi (`CrxClient` üzerinden). */
export interface ServerRewards {
  /** Tabloyu yeni sürüm olarak kaydeder (`POST /v1/reward-tables`). */
  createRewardTable(draft: RewardTableDraft, options?: RewardRequestOptions): Promise<RewardTable>;
  /** Tablonun güncel sürümünü okur (`GET /v1/reward-tables/{key}`). */
  getRewardTable(key: string, options?: RewardRequestOptions): Promise<RewardTable>;
  /** Tablodan idempotent ödül verir (`POST /v1/reward-tables/{key}/grant`); yanıtta tohum yoktur. */
  grantRewardTable(key: string, input: RewardGrantInput): Promise<RewardGrant>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_I64 = (1n << 63n) - 1n;
const MAX_I32 = 2_147_483_647;
const MAX_ENTRIES = 64;

function text(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) throw contractError();
  return value;
}
function uuid(value: unknown): string {
  const result = text(value, 36);
  if (!UUID.test(result)) throw contractError();
  return result;
}
function bigintOf(value: unknown, minimum: bigint, maximum: bigint = MAX_I64): bigint {
  let result: bigint;
  if (typeof value === "bigint") result = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) result = BigInt(value);
  else throw contractError();
  if (result < minimum || result > maximum) throw contractError();
  return result;
}
function smallInt(value: unknown, minimum: number, maximum: number): number {
  return Number(bigintOf(value, BigInt(minimum), BigInt(maximum)));
}

function decodeDrop(value: unknown): RewardDrop {
  const drop = dataRecord(value);
  if (drop.type === "nothing") return { type: "nothing" };
  if (drop.type !== "currency" && drop.type !== "item") throw contractError();
  return { type: drop.type, key: text(drop.key, 200), min: bigintOf(drop.min, 1n), max: bigintOf(drop.max, 1n) };
}
function decodeTable(body: unknown): RewardTable {
  const record = dataRecord(body);
  if (!Array.isArray(record.entries) || record.entries.length > MAX_ENTRIES || !Array.isArray(record.guaranteed) || record.guaranteed.length > MAX_ENTRIES) throw contractError();
  return {
    id: uuid(record.id),
    version: smallInt(record.version, 1, MAX_I32),
    key: text(record.key, 200),
    name: text(record.name, 1024),
    rolls: smallInt(record.rolls, 1, 10),
    entries: (record.entries as unknown[]).map((raw): RewardTableEntry => {
      const entry = dataRecord(raw);
      return { chanceBp: smallInt(entry.chance_bp, 1, 10_000), drop: decodeDrop(entry.drop) };
    }),
    guaranteed: (record.guaranteed as unknown[]).map(decodeDrop),
    createdAtMs: bigintOf(record.created_at_ms, 0n),
  };
}
function decodeGrant(body: unknown): RewardGrant {
  const record = dataRecord(body);
  if (!Array.isArray(record.rewards) || record.rewards.length > 4096 || typeof record.replayed !== "boolean") throw contractError();
  const optionalUuid = (value: unknown): string | null => (value === undefined || value === null ? null : uuid(value));
  return {
    grantId: optionalUuid(record.grant_id),
    txId: uuid(record.tx_id),
    eventId: uuid(record.event_id),
    tableKey: record.table_key === undefined || record.table_key === null ? null : text(record.table_key, 200),
    tableVersion: record.table_version === undefined || record.table_version === null ? null : smallInt(record.table_version, 1, MAX_I32),
    rewards: (record.rewards as unknown[]).map((raw): RolledReward => {
      const reward = dataRecord(raw);
      if (reward.drop !== "currency" && reward.drop !== "item") throw contractError();
      return { drop: reward.drop, key: text(reward.key, 200), quantity: bigintOf(reward.quantity, 1n) };
    }),
    replayed: record.replayed,
  };
}

function encodeDrop(drop: RewardDropInput): JsonValue {
  if (drop === null || typeof drop !== "object") throw contractError();
  if (drop.type === "nothing") return { type: "nothing" };
  if (drop.type !== "currency" && drop.type !== "item") throw contractError();
  return { type: drop.type, key: text(drop.key, 200), min: bigintOf(drop.min, 1n), max: bigintOf(drop.max, 1n) };
}
function encodeDraft(draft: RewardTableDraft): JsonValue {
  if (draft === null || typeof draft !== "object" || !Array.isArray(draft.entries) || draft.entries.length > MAX_ENTRIES) throw contractError();
  const guaranteed = draft.guaranteed ?? [];
  if (!Array.isArray(guaranteed) || guaranteed.length > MAX_ENTRIES) throw contractError();
  return {
    key: text(draft.key, 200),
    name: text(draft.name, 1024),
    rolls: smallInt(draft.rolls, 1, 10),
    entries: draft.entries.map((entry) => ({ chance_bp: smallInt(entry?.chanceBp, 1, 10_000), drop: encodeDrop(entry.drop) })),
    guaranteed: guaranteed.map(encodeDrop),
  };
}
function encodeSource(source: RewardSource): JsonValue {
  if (source === null || typeof source !== "object") throw contractError();
  switch (source.type) {
    case "content_entry": return { type: "content_entry", group: text(source.group, 200), entry: text(source.entry, 200) };
    case "tournament": return { type: "tournament", tournament_id: uuid(source.tournamentId), placement: smallInt(source.placement, 1, 4_294_967_295) };
    case "leaderboard_season": return { type: "leaderboard_season", leaderboard_key: text(source.leaderboardKey, 200), season: text(source.season, 200) };
    case "quest": return { type: "quest", quest_key: text(source.questKey, 200) };
    case "npc_reward": return { type: "npc_reward", npc_key: text(source.npcKey, 200) };
    case "rule": return { type: "rule", rule_key: text(source.ruleKey, 200), event_id: uuid(source.eventId) };
    case "manual": return { type: "manual", operator_id: uuid(source.operatorId) };
    default: throw contractError();
  }
}
function tuning(options: RewardRequestOptions | undefined): { readonly signal?: AbortSignal; readonly timeoutMs?: number } {
  const signal = options?.signal;
  const timeoutMs = options?.timeoutMs;
  return { ...(signal === undefined ? {} : { signal }), ...(timeoutMs === undefined ? {} : { timeoutMs }) };
}

/**
 * Sunucu ödül yüzeyini kurar.
 *
 * # Parametreler
 * - `transport: Transport` — sunucu anahtarlı REST taşıması
 *
 * # Dönüş
 * - `ServerRewards` — `createRewardTable`, `getRewardTable`, `grantRewardTable`
 */
export function createServerRewards(transport: Transport): ServerRewards {
  return {
    async createRewardTable(draft, options) {
      const body = encodeDraft(draft);
      return decodeTable(await transport.rewardTable("POST", "/v1/reward-tables", 201, { body, ...tuning(options) }));
    },
    async getRewardTable(key, options) {
      const safe = text(key, 200);
      return decodeTable(await transport.rewardTable("GET", `/v1/reward-tables/${encodeURIComponent(safe)}`, 200, tuning(options)));
    },
    async grantRewardTable(key, input) {
      const safe = text(key, 200);
      if (input === null || typeof input !== "object") throw contractError();
      const body: JsonValue = { player_id: uuid(input.playerId), source: encodeSource(input.source) };
      let idempotencyKey: string;
      try {
        idempotencyKey = input.idempotencyKey === undefined ? newIdempotencyKey() : asIdempotencyKey(input.idempotencyKey);
      } catch {
        throw contractError();
      }
      if (idempotencyKey.length > 200) throw contractError();
      return decodeGrant(await transport.rewardTable("POST", `/v1/reward-tables/${encodeURIComponent(safe)}/grant`, 200, { body, idempotencyKey, ...tuning(input) }));
    },
  };
}
