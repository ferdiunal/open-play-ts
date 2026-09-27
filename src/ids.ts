/**
 * Oyuncu SDK'sının kimlik eksenleri ve monotonic sayaçleri.
 *
 * **Neden var:** Player session, plugin schema, realtime epoch ve cursor değerleri
 * aynı `string`/`bigint` türüyle taşınırsa scope fence'leri derleme sırasında
 * görünmezleşir. Bu modül yalnız branded (markalı) değerler ve sınır doğrulaması
 * sağlar; credential veya browser state saklamaz.
 */

import { CrxError, ErrorKind } from "./error.js";

/** Yapısal olarak string kalan, compile-time'da eksen ayrımı yapan marka yardımcı tipi. */
 type Brand<Value, Name extends string> = Value & { readonly __openPlayBrand: Name };

/** Environment tenant kimliği. */
export type EnvironmentId = Brand<string, "EnvironmentId">;
/** Oyuncu kimliği. */
export type PlayerId = Brand<string, "PlayerId">;
/** Oyuncu session kimliği. */
export type SessionId = Brand<string, "SessionId">;
/** Plugin namespace kimliği. */
export type PluginId = Brand<string, "PluginId">;
/** Plugin/schema sürüm pin'i. */
export type SchemaVersion = Brand<number, "SchemaVersion">;
/** 64-hex schema özeti. */
export type SchemaHash = Brand<string, "SchemaHash">;
/** Soket denemesi correlation kimliği. */
export type RequestId = Brand<string, "RequestId">;
/** Durable command logical key'i. */
export type IdempotencyKey = Brand<string, "IdempotencyKey">;
/** Authorized realtime subscription kimliği. */
export type SubscriptionId = Brand<string, "SubscriptionId">;
/** Cursor backend tarafından opak bırakılır. */
export type Cursor = Brand<string, "Cursor">;
/** Bir stream'in cache/restart epoch'u. */
export type StreamEpoch = Brand<bigint, "StreamEpoch">;
/** Bir realtime writer session epoch'u. */
export type SessionEpoch = Brand<bigint, "SessionEpoch">;
/** Realtime state revision'ı. */
export type Revision = Brand<bigint, "Revision">;
/** Strict input sequence'i. */
export type InputSeq = Brand<bigint, "InputSeq">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLUGIN_ID = /^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/;
const MESSAGE_ID = /^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_KEY = /^[\x21-\x7e]{1,200}$/;

/** UUID tenant/player/session değerini doğrular. */
function uuid<Value>(value: string, name: string): Value {
  if (typeof value !== "string" || !UUID.test(value)) throw configuration(name);
  return value as Value;
}

/** Environment string'ini branded tenant kimliğine çevirir. */
export function asEnvironmentId(value: string): EnvironmentId { return uuid<EnvironmentId>(value, "environment"); }
/** Player string'ini branded oyuncu kimliğine çevirir. */
export function asPlayerId(value: string): PlayerId { return uuid<PlayerId>(value, "player"); }
/** Session string'ini branded session kimliğine çevirir. */
export function asSessionId(value: string): SessionId { return uuid<SessionId>(value, "session"); }
/** Subscription string'ini branded subscription kimliğine çevirir. */
export function asSubscriptionId(value: string): SubscriptionId { return uuid<SubscriptionId>(value, "subscription"); }
/** Request string'ini branded correlation kimliğine çevirir. */
export function asRequestId(value: string): RequestId { return uuid<RequestId>(value, "request"); }

/** Plugin namespace'ini doğrular; URL/path veya serbest event metni kabul etmez. */
export function asPluginId(value: string): PluginId {
  if (typeof value !== "string" || !PLUGIN_ID.test(value) || value.length > 128) throw configuration("plugin");
  return value as PluginId;
}

/** Message/module kimliğini doğrular; yalnız namespace'li güvenli segmentler kabul edilir. */
export function asMessageId(value: string): string {
  if (typeof value !== "string" || value.length > 200 || !MESSAGE_ID.test(value)) throw configuration("message");
  return value;
}

/** Schema hash pin'ini doğrular. */
export function asSchemaHash(value: string): SchemaHash {
  if (typeof value !== "string" || !SHA256.test(value)) throw configuration("schema");
  return value as SchemaHash;
}

/** Schema version'ı pozitif u32 olarak markalar. */
export function asSchemaVersion(value: number): SchemaVersion {
  if (!Number.isSafeInteger(value) || value < 1 || value > 4_294_967_295) throw configuration("schema version");
  return value as SchemaVersion;
}

/** Idempotency key'in URL/header güvenli, bounded formunu markalar. */
export function asIdempotencyKey(value: string): IdempotencyKey {
  if (typeof value !== "string" || !SAFE_KEY.test(value)) throw configuration("idempotency key");
  return value as IdempotencyKey;
}

/** Opak cursor'ı boş olmayan string olarak markalar. */
export function asCursor(value: string): Cursor {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024 || !SAFE_KEY.test(value)) throw configuration("cursor");
  return value as Cursor;
}

/** Non-negative int64 counter'ı marka ile birlikte doğrular. */
function counter<Value>(value: bigint, name: string): Value {
  if (typeof value !== "bigint" || value < 0n || value > 9_223_372_036_854_775_807n) throw configuration(name);
  return value as Value;
}
/** Session epoch'i non-negative int64 olarak markalar. */
export function asSessionEpoch(value: bigint): SessionEpoch { return counter<SessionEpoch>(value, "session epoch"); }
/** Stream epoch'i non-negative int64 olarak markalar. */
export function asStreamEpoch(value: bigint): StreamEpoch { return counter<StreamEpoch>(value, "stream epoch"); }
/** Realtime revision'ı non-negative int64 olarak markalar. */
export function asRevision(value: bigint): Revision { return counter<Revision>(value, "revision"); }
/** Input sequence'i pozitif int64 olarak markalar. */
export function asInputSeq(value: bigint): InputSeq {
  if (value < 1n) throw configuration("input sequence");
  return counter<InputSeq>(value, "input sequence");
}

/** Yeni random UUID correlation key üretir; güvenli crypto yoksa sessiz fallback yapmaz. */
export function newRequestId(): RequestId {
  const crypto = globalThis.crypto;
  if (!crypto || typeof crypto.randomUUID !== "function") throw configuration("secure random");
  return asRequestId(crypto.randomUUID());
}

/** Yeni logical command key üretir; randomness olmadan otomatik key türetmez. */
export function newIdempotencyKey(): IdempotencyKey {
  const crypto = globalThis.crypto;
  if (!crypto || typeof crypto.randomUUID !== "function") throw configuration("secure random");
  return asIdempotencyKey(crypto.randomUUID());
}

/** Public helper'ların güvenli ve sabit hata üreticisi. */
function configuration(_field: string): CrxError {
  return new CrxError(ErrorKind.Configuration);
}
