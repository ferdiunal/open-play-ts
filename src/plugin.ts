/**
 * Plugin artifact, schema-aware codec ve typed HTTP command/query façade.
 *
 * **Neden var:** Rust plugin manifesti, command/query/input/event/state
 * sözleşmesinin tek kaynağıdır. SDK bu artifact'ı exact plugin/schema/codec pin'i
 * ile tüketir; belirli bir oyunun DTO'sunu core'a elle eklemez.
 * **Kapsam:** JSON Schema'nın denetimli alt kümesi, `plugin-v1-decimal-int64`
 * ve mevcut `rest-v0-lossless-number` profilleri, immutable command handle,
 * send-before-persist journal policy ve read single-flight.
 */

import { canonicalJson, copyJson, dataRecord, parseJson, type JsonValue } from "./json.js";
import { CrxError, ErrorKind, type CrxErrorOptions } from "./error.js";
import { newIdempotencyKey, newRequestId, asIdempotencyKey, type IdempotencyKey, type RequestId } from "./ids.js";
import {
  journalStorageKey,
  validateJournalRecord,
  type JournalRecord,
  type JournalScope,
  type JournalStore,
  type LockCoordinator,
  MemoryJournalStore,
} from "./browser.js";
import type { RequestOptions } from "./transport.js";
import { LosslessNumber } from "./json.js";

/** Plugin wire'ında kullanılabilen, birbirine otomatik dönüşmeyen codec profili. */
export type PluginCodecProfile = "rest-v0-lossless-number" | "plugin-v1-decimal-int64";

/** Rust plugin manifestindeki realtime otorite sınıfı. */
export type PluginAuthorityMode = "server_authoritative" | "client_cosmetic";

/** Realtime mesajının kayıp ve replay semantiği. */
export type PluginDeliveryClass = "ephemeral_snapshot" | "ephemeral_signal";

/** Host tarafından çözülen realtime hedef/audience politikası. */
export type PluginInterestPolicy = "player_self" | "authorized_room" | "authorized_scene" | "interest_set";

/** Strict input sequence kabul politikası. */
export type PluginSequencePolicy = "strict" | "latest";

/**
 * Realtime state anahtarını neyin canlı tuttuğu (SPEC-0148 K20). Rust `RealtimeStateKeepalive` serde tel adlarıdır:
 * `input_only` (varsayılan; state yalnız kabul edilen girdiyle tazelenir) ve `lease_heartbeat` (sunucunun lease
 * heartbeat'i state'i de saklama süresine tazeler; yalnız state'i olan modülde geçerlidir).
 */
export type PluginStateKeepalive = "input_only" | "lease_heartbeat";

/** Host'un state saklama tavanı (ms; Rust `MAX_REALTIME_STATE_RETENTION_MS`, SPEC-0148 K20). */
const MAX_STATE_RETENTION_MS = 15 * 60 * 1_000;

/** JSON Schema'nın SDK tarafından fail-closed kabul edilen alt kümesi. */
export type PluginSchema =
  | { readonly $ref: string }
  | { readonly "x-crx-json-value": true }
  | { readonly type: "object"; readonly properties: Readonly<Record<string, PluginSchema>>; readonly required: readonly string[]; readonly additionalProperties?: false | PluginSchema }
  | { readonly type: "array"; readonly items: PluginSchema; readonly minItems?: number; readonly maxItems?: number }
  | { readonly type: "integer"; readonly format: "int64" | "uint64" | "int32" | "uint32"; readonly minimum: string | number; readonly maximum: string | number }
  | { readonly type: "string"; readonly enum?: readonly string[]; readonly format?: "uuid" | "uri" | "date-time"; readonly minLength?: number; readonly maxLength?: number; readonly pattern?: string }
  | { readonly type: "boolean" }
  | { readonly type: "number" }
  | { readonly type: "null" }
  | { readonly oneOf: readonly PluginSchema[]; readonly discriminator?: { readonly propertyName: string } };

/**
 * Kullanımdan kalkan (deprecated) operasyon işareti (SPEC-0225 K8).
 *
 * Artifact'ta yalnız kalkan işlemde bulunur; yoksa alan hiç yazılmaz. Üreteç bunu bağlamadaki üyeye
 * `@deprecated` JSDoc'u olarak yansıtır.
 */
export interface PluginDeprecation {
  /** Kullanımdan kalkmanın başladığı eklenti sürümü (`"1.44.0"`). */
  readonly since: string;
  /** RFC 9745 `Deprecation` başlığının unix saniyesi (UTC). */
  readonly sinceUnixS: number;
  /** Yerine geçen yüzeyin adı (1…200 karakter, kontrol karakteri yok). */
  readonly replacement: string;
}

/** Bir plugin operasyonunun HTTP ve durable davranış tarifi. */
export interface PluginOperationDefinition {
  /** Generated map anahtarı; URL segmenti değildir. */
  readonly name: string;
  /** Read veya transactional command ayrımı. */
  readonly kind: "query" | "command";
  /** Yalnız allowlisted relative path; absolute URL kabul edilmez. */
  readonly path: string;
  /** Plugin HTTP methodu. */
  readonly method: "GET" | "POST" | "PATCH";
  /** İstek schema bileşeni. */
  readonly requestSchema: string;
  /** Yanıt schema bileşeni. */
  readonly responseSchema: string;
  /** Plugin contract schema version. */
  readonly schemaVersion: number;
  /** Retry sınıfı; command yalnız aynı key ile tekrar edilebilir. */
  readonly retry: "read" | "same-key-command" | "never";
  /** Send-before-persist journal policy. */
  readonly journal: "none" | "full" | "reference";
  /** Activity/aggregate fence etiketi; serbest global lock değildir. */
  readonly resource?: string;
  /** B3 result lookup için aynı key'i alan scoped relative path. */
  readonly resultPath?: string;
  /** Başarılı HTTP yanıt kodu; verilmezse 200 kabul edilir. */
  readonly success?: number;
  /** Generated binding üzerinde taşınan plugin namespace'i; artifact girdisinde yoktur. */
  readonly pluginId?: string;
  /** Generated binding'in schema-aware codec'i; artifact JSON'ında bulunmaz. */
  readonly codec?: PluginCodec;
  /** Rust manifestindeki istek mesaj kimliği. */
  readonly requestMessageType: string;
  /** Rust manifestindeki yanıt mesaj kimliği. */
  readonly responseMessageType: string;
  /** Server'ın command receipt'i en az kaç saniye tutacağını belirtir. */
  readonly receiptRetentionSeconds?: number;
  /** Durable command için aynı logical key ile replay zorunluluğu. */
  readonly idempotencyRequired: boolean;
  /** Operasyon kullanımdan kalkıyorsa işaret; yoksa alan yoktur (SPEC-0225 K8). */
  readonly deprecated?: PluginDeprecation;
  /**
   * Operasyonun anonymous, player veya trusted developer-server erişim sınıfı.
   * Eski artifact'larda alan yoksa runtime bunu `player` kabul eder.
   */
  readonly access?: "public" | "player" | "server";
}

/** Realtime mesajı için artifact descriptor'ı. */
export interface PluginMessageDefinition {
  /** Plugin namespace'li mesaj kimliği. */
  readonly messageType: string;
  /** Schema bileşen adı. */
  readonly schema: string;
  /** Schema version. */
  readonly schemaVersion: number;
  /** Delivery sınıfı. */
  readonly delivery: "strict_input" | "latest_state" | "best_effort_signal";
  /** Host tarafından ilan edilen payload üst sınırı; SDK daha genişini kabul etmez. */
  readonly maxBytes?: number;
  /** Host tarafından ilan edilen steady-state rate; yalnız metadata'dır. */
  readonly ratePerSecond?: number;
  /** Host tarafından ilan edilen burst; yalnız metadata'dır. */
  readonly burst?: number;
}

/** Generic realtime modülünün artifact descriptor'ı. */
export interface PluginModuleDefinition {
  /** Module namespace'li kimliği. */
  readonly moduleId: string;
  /** Client-to-host strict input. */
  readonly input?: PluginMessageDefinition;
  /** Host-to-client authoritative snapshot/state. */
  readonly state?: PluginMessageDefinition;
  /** Host-to-client event mesajları. */
  readonly events?: Readonly<Record<string, PluginMessageDefinition>>;
  /** Host-to-client best-effort signal mesajları. */
  readonly signals?: Readonly<Record<string, PluginMessageDefinition>>;
  /** State üretiminin server veya client kozmetik sınırı. */
  readonly authorityMode: PluginAuthorityMode;
  /** Snapshot veya signal kayıp/replay sınıfı. */
  readonly deliveryClass: PluginDeliveryClass;
  /** Host'un hedef/audience çözümleme politikası. */
  readonly interestPolicy: PluginInterestPolicy;
  /** Ephemeral state/lease için server TTL süresi. */
  readonly stateTtlMs: number;
  /** Input sequence kabul politikası. */
  readonly sequencePolicy: PluginSequencePolicy;
  /** State'i neyin canlı tuttuğu (SPEC-0148 K20); yoksa `input_only`. Rust varsayılanı artefakta yazmaz. */
  readonly stateKeepalive?: PluginStateKeepalive;
  /**
   * Bağlantı kapandıktan sonra state'in saklandığı süre (ms, SPEC-0148 K20); yoksa state `stateTtlMs` kadar yaşar.
   * Sınır: `stateTtlMs ≤ değer ≤ 900 000`. Lease ve üyelik TTL'i değişmez.
   */
  readonly stateRetentionMs?: number;
}

/** Rust export'undan tüketilen exact plugin artifact formatı. */
export interface PluginArtifact {
  /** Plugin namespace; generated binding'lerin ortak prefix'i. */
  readonly pluginId: string;
  /** Plugin semver veya monoton manifest sürümü. */
  readonly version: string | number;
  /** Exact resolved schema SHA-256 pin'i. */
  readonly schemaSha256: string;
  /** Host protocol major. */
  readonly protocolVersion: number;
  /** Descriptor'ın seçtiği wire codec. */
  readonly codecProfile: PluginCodecProfile;
  /** Bileşen adı → schema. */
  readonly schemas: Readonly<Record<string, PluginSchema>>;
  /** Salt-okunur query map'i. */
  readonly queries?: Readonly<Record<string, PluginOperationDefinition>>;
  /** Durable command map'i. */
  readonly commands?: Readonly<Record<string, PluginOperationDefinition>>;
  /** Realtime module map'i. */
  readonly modules?: Readonly<Record<string, PluginModuleDefinition>>;
}

/** Generated query descriptor'ının generic tür taşıyıcısı. */
export interface PluginQueryDefinition<Input, Output> extends PluginOperationDefinition {
  /** Bu descriptor query olduğundan yalnız `read` retry alabilir. */
  readonly kind: "query";
  /** Compile-time input markası; runtime'da veri tutmaz. */
  readonly inputType?: Input;
  /** Compile-time output markası; runtime'da veri tutmaz. */
  readonly outputType?: Output;
}

/** Generated command descriptor'ının generic tür taşıyıcısı. */
export interface PluginCommandDefinition<Input, Output> extends PluginOperationDefinition {
  /** Bu descriptor transactional command'dır. */
  readonly kind: "command";
  /** Compile-time input markası; runtime'da veri tutmaz. */
  readonly inputType?: Input;
  /** Compile-time output markası; runtime'da veri tutmaz. */
  readonly outputType?: Output;
}

/** Generated query map'i. */
export type PluginQueryMap = Readonly<Record<string, PluginQueryDefinition<unknown, unknown>>>;
/** Generated command map'i. */
export type PluginCommandMap = Readonly<Record<string, PluginCommandDefinition<unknown, unknown>>>;
/** Generated module map'i. */
export type PluginModuleMap = Readonly<Record<string, PluginModuleDefinition>>;
/** Query descriptor'ından input türünü çıkarır. */
export type QueryInput<Definition> = Definition extends PluginQueryDefinition<infer Input, unknown> ? Input : never;
/** Query descriptor'ından output türünü çıkarır. */
export type QueryOutput<Definition> = Definition extends PluginQueryDefinition<unknown, infer Output> ? Output : never;
/** Command descriptor'ından input türünü çıkarır. */
export type CommandInput<Definition> = Definition extends PluginCommandDefinition<infer Input, unknown> ? Input : never;
/** Command descriptor'ından output türünü çıkarır. */
export type CommandOutput<Definition> = Definition extends PluginCommandDefinition<unknown, infer Output> ? Output : never;

/** Realtime payload descriptor'ı; connection join/input/on API'si bunu kullanır. */
export interface PluginMessageDescriptor<
  Payload = unknown,
  TPluginId extends string = string,
  TModuleId extends string = string,
  TMessageType extends string = string,
> {
  /** Plugin namespace. */
  readonly pluginId: TPluginId;
  /** Module kimliği. */
  readonly moduleId: TModuleId;
  /** Wire message type. */
  readonly messageType: TMessageType;
  /** Schema version. */
  readonly schemaVersion: number;
  /** Delivery sınıfı. */
  readonly delivery: "strict_input" | "latest_state" | "best_effort_signal";
  /** Payload schema bileşen adı. */
  readonly schema: string;
  /** Compile-time payload markası; runtime'da veri tutmaz. */
  readonly payloadType?: Payload;
  /** Aynı plugin binding'in schema-aware codec'i; realtime decoder bunu kullanır. */
  readonly codec?: PluginCodec;
  /** Host payload üst sınırı; descriptor verilmezse host default'u uygulanır. */
  readonly maxBytes?: number;
  /** Host steady-state rate metadata'sı. */
  readonly ratePerSecond?: number;
  /** Host burst metadata'sı. */
  readonly burst?: number;
}

/** Generated module'ın typed realtime yüzeyi. */
export interface TypedPluginModule<
  Input = unknown,
  State = unknown,
  Event = unknown,
  Signal = unknown,
  TPluginId extends string = string,
  TModuleId extends string = string,
> extends PluginModuleDefinition {
  /** Plugin namespace. */
  readonly pluginId: TPluginId;
  /** Input descriptor; yoksa module client input kabul etmez. */
  readonly input?: PluginMessageDescriptor<Input, TPluginId, TModuleId>;
  /** State/snapshot descriptor. */
  readonly state?: PluginMessageDescriptor<State, TPluginId, TModuleId>;
  /** Named event descriptor map'i. */
  readonly events: Readonly<Record<string, PluginMessageDescriptor<Event, TPluginId, TModuleId>>>;
  /** Named signal descriptor map'i. */
  readonly signals: Readonly<Record<string, PluginMessageDescriptor<Signal, TPluginId, TModuleId>>>;
  /** Module descriptor'larının paylaştığı schema-aware codec. */
  readonly codec?: PluginCodec;
}

/** Generated binding; type map'leri oyun deposunda artifact'tan üretilir. */
export interface PluginBinding<
  TQueries extends PluginQueryMap = PluginQueryMap,
  TCommands extends PluginCommandMap = PluginCommandMap,
  TModules extends PluginModuleMap = PluginModuleMap,
> {
  /** Immutable plugin namespace. */
  readonly pluginId: string;
  /** Manifest version pin'i. */
  readonly version: string | number;
  /** Exact schema pin'i. */
  readonly schemaSha256: string;
  /** Host protocol major. */
  readonly protocolVersion: number;
  /** Selected codec profile. */
  readonly codecProfile: PluginCodecProfile;
  /** Runtime component tables. */
  readonly schemas: Readonly<Record<string, PluginSchema>>;
  /** Query descriptors. */
  readonly queries: TQueries;
  /** Command descriptors. */
  readonly commands: TCommands;
  /** Realtime module descriptors. */
  readonly modules: TModules;
  /** Bounded schema-aware wire codec. */
  readonly codec: PluginCodec;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLUGIN = /^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/;
const IDENTIFIER = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const MESSAGE = /^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/;
const SHA256 = /^[a-f0-9]{64}$/;
const DECIMAL = /^(?:0|-?[1-9][0-9]*)$/;
const MAX_I64 = (1n << 63n) - 1n;
const MIN_I64 = -(1n << 63n);
const MAX_U64 = (1n << 64n) - 1n;

/** Schema-aware plugin codec; profile değişimi aynı payload'ı sessiz dönüştürmez. */
export class PluginCodec {
  readonly #profile: PluginCodecProfile;
  readonly #schemas: Readonly<Record<string, PluginSchema>>;
  /** Profile ve immutable schema tablosu ile codec kurar. */
  constructor(profile: PluginCodecProfile, schemas: Readonly<Record<string, PluginSchema>>) {
    if (profile !== "rest-v0-lossless-number" && profile !== "plugin-v1-decimal-int64") throw codegenError();
    this.#profile = profile; this.#schemas = schemas;
  }
  /** Seçili schema ile typed payload'ı wire JSON değerine dönüştürür. */
  encode<T>(schemaName: string, value: T): JsonValue {
    try { return convert(this.#schemas, schemaName, value, "write", this.#profile); } catch { throw contractError(); }
  }
  /** Wire JSON metnini bounded parse edip typed schema değerine dönüştürür. */
  decode<T>(schemaName: string, text: string): T {
    try { return convert(this.#schemas, schemaName, parseJson(text), "read", this.#profile) as T; } catch { throw contractError(); }
  }
  /** Zaten parse edilmiş wire değerini typed schema ile çözer. */
  decodeValue<T>(schemaName: string, value: JsonValue): T {
    try { return convert(this.#schemas, schemaName, value, "read", this.#profile) as T; } catch { throw contractError(); }
  }
  /** Payload'ın backend canonical fingerprint girdisini üretir. */
  canonical<T>(schemaName: string, value: T): string { return canonicalJson(this.encode(schemaName, value)); }
  /** Seçili profile'ı dışarı verir; başka profile fallback'i yoktur. */
  get profile(): PluginCodecProfile { return this.#profile; }
}

/** Artifact'ı doğrular, freeze eder ve generated binding runtime descriptor'larını kurar. */
export function createPluginBinding<
  TQueries extends PluginQueryMap = PluginQueryMap,
  TCommands extends PluginCommandMap = PluginCommandMap,
  TModules extends PluginModuleMap = PluginModuleMap,
>(artifact: PluginArtifact): PluginBinding<TQueries, TCommands, TModules> {
  try { validateArtifact(artifact); } catch (error: unknown) {
    if (error instanceof CrxError) throw error;
    throw codegenError();
  }
  const schemas = deepFreeze(cloneArtifactSchemas(artifact.schemas));
  const codec = new PluginCodec(artifact.codecProfile, schemas);
  const queries = buildOperations(artifact.pluginId, artifact.queries ?? {}, "query", schemas, codec) as unknown as TQueries;
  const commands = buildOperations(artifact.pluginId, artifact.commands ?? {}, "command", schemas, codec) as unknown as TCommands;
  const modules = buildModules(artifact.pluginId, artifact.modules ?? {}, codec, schemas) as unknown as TModules;
  return Object.freeze({
    pluginId: artifact.pluginId,
    version: artifact.version,
    schemaSha256: artifact.schemaSha256,
    protocolVersion: artifact.protocolVersion,
    codecProfile: artifact.codecProfile,
    schemas,
    queries,
    commands,
    modules,
    codec,
  });
}

/** B3 result lookup'ın güvenli, ham-gövdesiz transport sonucu. */
export type PluginCommandLookup =
  | { readonly status: "committed"; readonly body: JsonValue }
  | { readonly status: "pending" }
  | { readonly status: "rejected" }
  | { readonly status: "notFound" }
  | { readonly status: "expired" };

/** CommandHandle.lookup() çağrısının typed, oyun-bağımsız sonucu. */
export type CommandLookupResult<Output> =
  | { readonly status: "committed"; readonly result: Output }
  | { readonly status: "pending" }
  | { readonly status: "rejected" }
  | { readonly status: "notFound" }
  | { readonly status: "expired" };

/** HTTP veya realtime üzerinden gönderilecek tek command denemesinin immutable zarfı. */
export interface PluginCommandAttempt {
  /** Generated command descriptor'ı; operation ve response pinlerini taşır. */
  readonly definition: PluginCommandDefinition<unknown, unknown>;
  /** Descriptor request schema'sı ile önceden encode edilmiş payload. */
  readonly payload: JsonValue;
  /** Retry boyunca değişmeyen logical idempotency key. */
  readonly idempotencyKey: IdempotencyKey;
  /** Bu network denemesine özgü correlation kimliği. */
  readonly requestId: RequestId;
  /** Varsa optimistic version; bütün transport'larda aynı değer korunur. */
  readonly expectedVersion?: bigint;
  /** Realtime module context'i; HTTP command'larında yoktur. */
  readonly moduleId?: string;
}

/** HTTP ve realtime command handle'larının ortak, tek-deneme executor sözleşmesi. */
export interface PluginLogicalCommandExecutor {
  /** Bir logical command'ın tek network denemesini çalıştırır; retry üretmez. */
  execute(attempt: PluginCommandAttempt, options: RequestOptions): Promise<JsonValue>;
  /** Varsa aynı logical key'in backend receipt durumunu sorgular. */
  lookup?(operation: PluginOperationDefinition, key: IdempotencyKey, options: RequestOptions): Promise<PluginCommandLookup>;
}

/** Plugin executor; HTTP player client bunu sağlar, testte deterministic fake kullanılabilir. */
export interface PluginRequestExecutor {
  /** Operation path ve encoded payload ile güvenli istek yapar. */
  request(operation: PluginOperationDefinition, payload: JsonValue, options: PluginExecuteOptions): Promise<JsonValue>;
  /** Ortak logical command contract'ının native tek-deneme uygulaması; eski executor'larda yoktur. */
  execute?: PluginLogicalCommandExecutor["execute"];
  /** B3 result lookup; accepted durumlar ham HTTP body'si taşımadan normalize edilir. */
  lookup?(operation: PluginOperationDefinition, key: IdempotencyKey, options: RequestOptions): Promise<PluginCommandLookup>;
}

/** Plugin HTTP isteği için logical key/expected-version zarfı. */
export interface PluginExecuteOptions extends RequestOptions {
  /** Command retry boyunca sabit logical key. */
  readonly idempotencyKey?: IdempotencyKey;
  /** Optimistic version; HTTP header'a yalnız executor çevirir. */
  readonly expectedVersion?: bigint;
  /** Per-attempt request correlation; her retry'da executor yenileyebilir. */
  readonly requestId?: RequestId;
}

/**
 * Eski HTTP request executor'ını ortak logical command executor'a bağlar.
 *
 * **Neden yazıldı:** HTTP ve realtime command handle'ları aynı logical key,
 * optimistic version ve per-attempt request ID sözleşmesini kullanmalıdır;
 * eski test/fake executor'ları kırmadan bu ortak sınırı tek yerde kurar.
 * **Kullanım:** `BoundPlugin` içinden çağrılır; caller yeni key veya retry
 * üretmez. Native `execute` varsa o kullanılır, yoksa `request` aynı alanlarla
 * bir tek-deneme çağrısına sarılır.
 *
 * # Parametreler
 * - `executor: PluginRequestExecutor` — query ve eski command request yüzeyi.
 *
 * # Dönüş
 * - `PluginLogicalCommandExecutor` — tek command denemesi ve optional lookup.
 *
 * # Hatalar
 * - `CrxError(Contract)` — executor request fonksiyonu taşımıyorsa.
 */
export function toLogicalCommandExecutor(executor: PluginRequestExecutor): PluginLogicalCommandExecutor {
  if (!executor || typeof executor.request !== "function") throw contractError();
  const execute = async (attempt: PluginCommandAttempt, options: RequestOptions): Promise<JsonValue> => {
    if (typeof executor.execute === "function") return executor.execute(attempt, options);
    return executor.request(attempt.definition, attempt.payload, {
      ...options,
      idempotencyKey: attempt.idempotencyKey,
      ...(attempt.expectedVersion === undefined ? {} : { expectedVersion: attempt.expectedVersion }),
      requestId: attempt.requestId,
    });
  };
  const lookup = typeof executor.lookup === "function"
    ? (operation: PluginOperationDefinition, key: IdempotencyKey, options: RequestOptions): Promise<PluginCommandLookup> => executor.lookup!(operation, key, options)
    : undefined;
  return Object.freeze({ execute, ...(lookup === undefined ? {} : { lookup }) });
}

/** Prepare command sonrası immutable logical işlem options'ı. */
export interface PrepareCommandOptions extends RequestOptions {
  /** Caller key vermezse secure random UUID bir kez üretilir. */
  readonly idempotencyKey?: string;
  /** Optimistic lock version; command boyunca değişmez. */
  readonly expectedVersion?: bigint;
  /** Aggregate/activity scope fence etiketi. */
  readonly resource?: string;
  /** `reference` policy için explicit safe lookup reference. */
  readonly recoveryReference?: string;
}

/** Reload sonrası command araması; resource verilmezse scoped listeden eşleştirilir. */
export interface ResumeCommandOptions extends RequestOptions {
  /** Aynı operation için kullanılan aggregate/activity etiketi. */
  readonly resource?: string;
}

/** Command lifecycle state; unknown outcome sessiz confirmed/rejected yapılmaz. */
export type CommandState = "notSent" | "prepared" | "sending" | "confirmed" | "rejected" | "uncertain";

/** Journal ile birlikte çalışan generic typed command handle. */
export class CommandHandle<Input, Output> {
  readonly #definition: PluginCommandDefinition<Input, Output>;
  readonly #executor: PluginLogicalCommandExecutor;
  readonly #codec: PluginCodec;
  readonly #journal: JournalStore | undefined;
  readonly #scope: JournalScope;
  readonly #payload: JsonValue | null;
  readonly #fingerprint: string;
  readonly #key: IdempotencyKey;
  readonly #expectedVersion: bigint | undefined;
  readonly #canonicalRequest: string;
  #state: CommandState;
  #result: Output | undefined;
  #failure: CrxError | undefined;
  #inFlight: Promise<Output> | undefined;
  #requestGeneration = 0n;
  /** Internal constructor; public handle yalnız `prepare` veya journal resume ile oluşur. */
  constructor(args: CommandHandleArgs<Input, Output>) {
    if (!SHA256.test(args.fingerprint)) throw contractError();
    this.#definition = args.definition;
    this.#executor = args.executor;
    this.#codec = args.codec;
    this.#journal = args.journal;
    this.#scope = { ...args.scope };
    this.#payload = args.payload === null ? null : copyJson(args.payload);
    this.#fingerprint = args.fingerprint;
    this.#key = args.key;
    this.#expectedVersion = args.expectedVersion;
    this.#canonicalRequest = args.canonicalRequest;
    this.#state = args.state ?? "prepared";
    this.#failure = args.failure;
  }
  /** Logical command key; retry ve recovery boyunca değişmez. */
  get idempotencyKey(): IdempotencyKey { return this.#key; }
  /** `idempotencyKey` için kısa alias; yeni key üretmez. */
  get key(): IdempotencyKey { return this.#key; }
  /** Immutable scope actor/pin zarfı. */
  get scope(): JournalScope { return { ...this.#scope }; }
  /** Operation descriptor adı. */
  get operation(): string { return this.#definition.name; }
  /** Encoded canonical request; secret içeriyorsa reference journal policy'si kullanılır. */
  get canonicalRequest(): string { return this.#canonicalRequest; }
  /** Secret taşımayan payload/version fingerprint'i. */
  get fingerprint(): string { return this.#fingerprint; }
  /** Current durable delivery state. */
  get state(): CommandState { return this.#state; }
  /** Server yanıtı onaylandıysa typed receipt; aksi halde undefined. */
  get result(): Output | undefined { return this.#result; }

  /**
   * Command'ı aynı logical key ile gönderir veya uncertain sonucu güvenle recovery eder.
   *
   * **Kullanım:** `prepare` tekrar çağrılmaz; timeout/abort sonrası aynı handle
   * `send` veya `resume` ile kullanılır. Payload, key ve expected version değişmez.
   * @param options Auth/transport deadline ve caller abort sinyali.
   * @returns Doğrulanmış plugin command sonucu.
   * @throws CrxError — unknown outcome, storage, HTTP veya schema reddi.
   */
  send(options: RequestOptions = {}): Promise<Output> {
    if (this.#inFlight) return this.#inFlight;
    if (this.#state === "confirmed" && this.#result !== undefined) return Promise.resolve(this.#result);
    if (this.#state === "rejected") return Promise.reject(this.#failure ?? commandError(ErrorKind.Http, this.#definition.name, "rejected"));
    if (this.#state === "notSent") return Promise.reject(commandError(ErrorKind.Contract, this.#definition.name, this.#state));
    const promise = this.#send(options);
    this.#inFlight = promise;
    void promise.finally(() => { if (this.#inFlight === promise) this.#inFlight = undefined; }).catch(() => undefined);
    return promise;
  }

  /** Belirsiz sonucu önce scoped result lookup ile arar, yoksa aynı key'i tekrar yollar. */
  resume(options: RequestOptions = {}): Promise<Output> { return this.send(options); }

  /**
   * Belirsiz command'ın backend receipt durumunu typed olarak sorgular.
   *
   * **Neden yazıldı:** Response-loss sonrası uygulama `pending`, `rejected`,
   * `notFound` ve retention `expired` ayrımını kendi HTTP status parser'ını
   * yazarak yapmamalıdır. Yalnız `committed` sonucu response schema ile decode
   * edilerek handle'ın terminal sonucuna yükseltilir.
   * **Kullanım:** `send()` veya `resume()` `UnknownOutcome` döndürdükten sonra
   * aynı immutable idempotency key ile çağrılır; bu method command göndermez.
   *
   * # Parametreler
   * - `options: RequestOptions` — lookup deadline'i ve caller iptal sinyali.
   *
   * # Dönüş
   * - `CommandLookupResult<Output>` — commit, bekleme, ret, bulunamama veya
   *   retention sona ermesi durumu.
   *
   * # Hatalar
   * - `CrxError(CapabilityUnavailable)` — descriptor'da result lookup yolu yoksa.
   * - `CrxError(Contract|Network|Timeout|Auth|Cancelled)` — lookup transport'u
   *   veya committed response schema'sı doğrulanamazsa.
   */
  async lookup(options: RequestOptions = {}): Promise<CommandLookupResult<Output>> {
    if (this.#state === "confirmed" && this.#result !== undefined) return { status: "committed", result: this.#result };
    if (this.#state === "rejected") return { status: "rejected" };
    if (this.#state === "prepared" || this.#state === "notSent") throw commandError(ErrorKind.Contract, this.#definition.name, this.#state);
    if (this.#state === "sending") throw commandError(ErrorKind.UnknownOutcome, this.#definition.name, "sending", this.#journalReference());
    return this.#lookupResult(options);
  }

  async #send(options: RequestOptions): Promise<Output> {
    if (options.signal?.aborted) throw commandError(ErrorKind.Cancelled, this.#definition.name, this.#state === "prepared" ? "notSent" : this.#state);
    if (this.#state === "uncertain" && this.#definition.resultPath !== undefined && this.#executor.lookup) {
      let lookup: CommandLookupResult<Output> | undefined;
      try {
        lookup = await this.#lookupResult(options);
      } catch (error: unknown) {
        if (error instanceof CrxError && error.kind === ErrorKind.Cancelled) throw error;
        const safe = normalizeError(error, this.#definition.name, "uncertain");
        if (!lookupFailureAllowsReplay(safe)) throw safe;
        // A bounded network/timeout lookup failure is not evidence of non-application;
        // the exact idempotency key remains the only allowed replay identity.
      }
      if (lookup?.status === "committed") return lookup.result;
      if (lookup?.status === "pending") throw commandError(ErrorKind.UnknownOutcome, this.#definition.name, "uncertain", this.#journalReference());
      if (lookup?.status === "rejected") throw this.#failure ?? commandError(ErrorKind.Http, this.#definition.name, "rejected", this.#journalReference());
      if (lookup?.status === "expired") throw commandError(ErrorKind.UnknownOutcome, this.#definition.name, "uncertain", this.#journalReference());
      // notFound is the only terminal lookup answer which opens the exact-key replay gate.
    }
    if (this.#state === "uncertain" && this.#definition.retry !== "same-key-command") {
      throw commandError(ErrorKind.UnknownOutcome, this.#definition.name, "uncertain", this.#journalReference());
    }
    if (this.#payload === null) throw commandError(ErrorKind.UnknownOutcome, this.#definition.name, "uncertain", this.#journalReference());
    this.#state = "sending";
    try {
      await this.#updateJournal("sending");
    } catch (error: unknown) {
      // The prepared record is the send gate. If its state cannot be advanced,
      // no network request is allowed to leave this client.
      this.#state = "prepared";
      throw normalizeError(error, this.#definition.name, "prepared");
    }
    const requestId = newRequestId();
    const generation = ++this.#requestGeneration;
    try {
      const wire = await this.#executor.execute({
        definition: this.#definition as unknown as PluginCommandDefinition<unknown, unknown>,
        payload: this.#payload,
        idempotencyKey: this.#key,
        requestId,
        ...(this.#expectedVersion === undefined ? {} : { expectedVersion: this.#expectedVersion }),
      }, options);
      if (generation !== this.#requestGeneration) throw commandError(ErrorKind.ScopeChanged, this.#definition.name, "uncertain");
      return this.#confirm(wire);
    } catch (error: unknown) {
      const safe = normalizeError(error, this.#definition.name, this.#state);
      if (safe.kind === ErrorKind.Cancelled && this.#state === "sending") {
        this.#state = "uncertain";
        await this.#updateJournal("uncertain");
        throw withDelivery(safe, "uncertain");
      }
      if (safe.kind === ErrorKind.Contract || safe.kind === ErrorKind.Network || safe.kind === ErrorKind.Timeout || safe.kind === ErrorKind.Auth) {
        this.#state = "uncertain";
        await this.#updateJournal("uncertain");
        throw withDelivery(safe, "uncertain");
      }
      if (safe.status !== null && [400, 403, 404, 409, 422].includes(safe.status)) {
        this.#state = "rejected"; this.#failure = withDelivery(safe, "rejected");
        await this.#updateJournal("rejected");
        throw this.#failure;
      }
      this.#state = "uncertain";
      await this.#updateJournal("uncertain");
      throw withDelivery(safe, "uncertain");
    }
  }

  async #lookupResult(options: RequestOptions): Promise<CommandLookupResult<Output>> {
    if (!this.#definition.resultPath || !this.#executor.lookup) {
      throw new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { operation: this.#definition.name });
    }
    let lookup: PluginCommandLookup;
    try {
      lookup = normalizeLookupResult(await this.#executor.lookup(this.#definition, this.#key, options));
    } catch (error: unknown) {
      throw normalizeError(error, this.#definition.name, "uncertain");
    }
    if (lookup.status === "committed") {
      const result = await this.#confirm(lookup.body);
      return { status: "committed", result };
    }
    if (lookup.status === "rejected") {
      this.#state = "rejected";
      this.#failure = commandError(ErrorKind.Http, this.#definition.name, "rejected", this.#journalReference());
      await this.#updateJournal("rejected");
    }
    return lookup.status === "pending" ? { status: "pending" }
      : lookup.status === "rejected" ? { status: "rejected" }
      : lookup.status === "notFound" ? { status: "notFound" }
      : { status: "expired" };
  }

  async #confirm(wire: JsonValue): Promise<Output> {
    try {
      const result = this.#codec.decodeValue<Output>(this.#definition.responseSchema, wire);
      this.#result = result; this.#state = "confirmed";
      await this.#updateJournal("confirmed");
      return result;
    } catch (error: unknown) {
      this.#state = "uncertain";
      await this.#updateJournal("uncertain");
      throw withDelivery(normalizeError(error, this.#definition.name, "uncertain"), "uncertain");
    }
  }

  async #updateJournal(state: JournalStateForRecord): Promise<void> {
    if (!this.#journal) return;
    try {
      const reference = this.#journalReference();
      const update = reference === undefined ? { state } : { state, recoveryReference: reference };
      await this.#journal.update(this.#scope, this.#key, update);
    } catch (error: unknown) {
      if (state === "sending") throw normalizeError(error, this.#definition.name, state);
      // A successful network result remains observable on the handle even if terminal
      // journal cleanup is unavailable; it must never turn into a false rejection.
    }
  }

  #journalReference(): string | undefined { return this.#definition.journal === "reference" ? String(this.#key) : undefined; }
}

/** CommandHandle için internal immutable argüman zarfı. */
interface CommandHandleArgs<Input, Output> {
  readonly definition: PluginCommandDefinition<Input, Output>;
  readonly executor: PluginLogicalCommandExecutor;
  readonly codec: PluginCodec;
  readonly journal?: JournalStore;
  readonly scope: JournalScope;
  readonly payload: JsonValue | null;
  readonly fingerprint: string;
  readonly key: IdempotencyKey;
  readonly expectedVersion?: bigint;
  readonly resource?: string;
  readonly canonicalRequest: string;
  readonly state?: CommandState;
  readonly failure?: CrxError;
}

/** Player-bound façade'da callable kalan query anahtarları. */
export type PlayerQueryKeys<TQueries extends PluginQueryMap> = {
  [Key in keyof TQueries]-?: TQueries[Key] extends { readonly access: "server" } ? never : Key;
}[keyof TQueries] & string;

/** Query callable map; trusted server operasyonları browser/player yüzeyine girmez. */
export type BoundQueryMap<TQueries extends PluginQueryMap> = {
  readonly [Key in PlayerQueryKeys<TQueries>]: (input: QueryInput<TQueries[Key]>, options?: RequestOptions) => Promise<QueryOutput<TQueries[Key]>>;
};

/** Public erişime açık query descriptor anahtarları; eksik `access` private kabul edilir. */
export type PublicQueryKeys<TQueries extends PluginQueryMap> = {
  [Key in keyof TQueries]-?: TQueries[Key] extends { readonly access: "public" } ? Key : never;
}[keyof TQueries] & string;

/** Generated query map'inin yalnız anonim/public alt kümesi. */
export type PublicQueryMap<TQueries extends PluginQueryMap> = Pick<TQueries, PublicQueryKeys<TQueries>>;

/** Public plugin query callable map'i; command ve realtime module içermez. */
export type PublicBoundQueryMap<TQueries extends PluginQueryMap> = {
  readonly [Key in PublicQueryKeys<TQueries>]: (
    input: QueryInput<TQueries[Key]>,
    options?: RequestOptions,
  ) => Promise<QueryOutput<TQueries[Key]>>;
};

/** Player-bound façade'da callable kalan command anahtarları. */
export type PlayerCommandKeys<TCommands extends PluginCommandMap> = {
  [Key in keyof TCommands]-?: TCommands[Key] extends { readonly access: "server" } ? never : Key;
}[keyof TCommands] & string;

/** Command prepare callable map; trusted server operasyonları browser/player yüzeyine girmez. */
export type BoundCommandMap<TCommands extends PluginCommandMap> = {
  readonly [Key in PlayerCommandKeys<TCommands>]: {
    prepare(input: CommandInput<TCommands[Key]>, options?: PrepareCommandOptions): Promise<CommandHandle<CommandInput<TCommands[Key]>, CommandOutput<TCommands[Key]>>>;
  };
};

/** Bound plugin runtime options; PlayerClient bunu session scope ile doldurur. */
export interface BoundPluginOptions {
  /** Journal scope; player session authenticated olduktan sonra sabitlenir. */
  readonly scope: JournalScope;
  /** Durable command journal; verilmezse memory-only preparation kullanılır. */
  readonly journal?: JournalStore;
  /** CSRF/command activity lock provider. */
  readonly locks?: LockCoordinator;
  /** Deterministic time injection for tests/retention. */
  readonly nowMs?: () => number;
}

/** Generic plugin command/query client; oyun business reducer'ı içermez. */
export class BoundPlugin<TQueries extends PluginQueryMap, TCommands extends PluginCommandMap, TModules extends PluginModuleMap> {
  readonly #binding: PluginBinding<TQueries, TCommands, TModules>;
  readonly #executor: PluginRequestExecutor;
  readonly #commandExecutor: PluginLogicalCommandExecutor;
  readonly #options: BoundPluginOptions;
  readonly #journal: JournalStore;
  readonly #flights = new Map<string, QueryFlight>();
  #disposed = false;
  /** Generated descriptors ve player executor ile façade kurar. */
  constructor(binding: PluginBinding<TQueries, TCommands, TModules>, executor: PluginRequestExecutor, options: BoundPluginOptions) {
    this.#binding = binding; this.#executor = executor; this.#commandExecutor = toLogicalCommandExecutor(executor);
    this.#options = { ...options, scope: { ...options.scope } };
    this.#journal = options.journal ?? new MemoryJournalStore();
    this.queries = this.#buildQueries();
    this.commands = this.#buildCommands();
    this.modules = binding.modules;
  }
  /** Typed query façade. */
  readonly queries: BoundQueryMap<TQueries>;
  /** Typed command prepare façade. */
  readonly commands: BoundCommandMap<TCommands>;
  /** Typed realtime module descriptors. */
  readonly modules: TModules;

  /** Scope'lu pending command'ı reload sonrası aynı binding ile yeniden açar. */
  async resumeCommand<Key extends PlayerCommandKeys<TCommands>>(key: string, operation: Key, options: ResumeCommandOptions = {}): Promise<CommandOutput<TCommands[Key]>> {
    if (this.#disposed) throw disposedError();
    const descriptor = this.#binding.commands[operation];
    if (!descriptor) throw commandError(ErrorKind.Contract, operation, "uncertain");
    if (descriptor.access === "server") throw capabilityUnavailable(descriptor.name);
    const requestedResource = options.resource ?? descriptor.resource;
    const lookupScope = requestedResource === undefined ? this.#options.scope : { ...this.#options.scope, resource: requestedResource };
    let record = await this.#journal.get(lookupScope, key);
    if (!record && options.resource === undefined && descriptor.resource === undefined) {
      const candidates = (await this.#journal.list(this.#options.scope, { includeTerminal: true })).filter((candidate) => candidate.key === key);
      if (candidates.length === 1) record = candidates[0] as JournalRecord;
      else if (candidates.length > 1) throw commandError(ErrorKind.UnknownOutcome, descriptor.name, "uncertain");
    }
    if (!record || record.operation !== descriptor.name || record.schemaVersion !== descriptor.schemaVersion) {
      throw commandError(ErrorKind.UnknownOutcome, descriptor.name, "uncertain");
    }
    try {
      validateJournalRecord(record);
      if (!sameJournalScope(record.scope, this.#options.scope) ||
          (requestedResource !== undefined && record.scope.resource !== requestedResource)) throw new Error();
      if (record.expiresAtMs <= Date.now()) throw new Error();
    } catch {
      throw new CrxError(ErrorKind.Storage);
    }
    const payload = record.payload;
    let canonicalRequest: string;
    if (payload === null) {
      if (descriptor.journal === "full") throw new CrxError(ErrorKind.Storage);
      canonicalRequest = `reference:${record.recoveryReference ?? record.key}`;
    } else {
      try {
        // Journal data is wire JSON. Decode and encode it again so a reload
        // verifies the exact canonical payload instead of trusting a stored
        // fingerprint supplied by a corrupted or replaced record.
        const decoded = this.#binding.codec.decodeValue(descriptor.requestSchema, payload);
        const canonicalPayload = this.#binding.codec.encode(descriptor.requestSchema, decoded);
        canonicalRequest = canonicalJson({ operation: descriptor.name, payload: canonicalPayload, expectedVersion: record.expectedVersion ?? null });
        if (await sha256Text(canonicalRequest) !== record.fingerprint) throw new CrxError(ErrorKind.Storage);
      } catch (error: unknown) {
        if (error instanceof CrxError && error.kind === ErrorKind.Storage) throw error;
        throw new CrxError(ErrorKind.Storage);
      }
    }
    const handle = new CommandHandle<CommandInput<TCommands[Key]>, CommandOutput<TCommands[Key]>>({
      definition: descriptor as unknown as PluginCommandDefinition<CommandInput<TCommands[Key]>, CommandOutput<TCommands[Key]>>,
      executor: this.#commandExecutor,
      codec: this.#binding.codec,
      journal: this.#journal,
      scope: record.scope,
      payload,
      fingerprint: record.fingerprint,
      key: asIdempotencyKey(record.key),
      ...(record.scope.resource === undefined ? {} : { resource: record.scope.resource }),
      ...(record.expectedVersion === undefined ? {} : { expectedVersion: record.expectedVersion }),
      canonicalRequest,
      // A reload has no in-memory receipt. Terminal rows must go through B3 or
      // an exact-key replay; they are never claimed as a successful result.
      state: record.state === "rejected" ? "rejected" : "uncertain",
      ...(record.state === "rejected" ? { failure: commandError(ErrorKind.Http, descriptor.name, "rejected", record.recoveryReference) } : {}),
    });
    return handle.resume(options) as Promise<CommandOutput<TCommands[Key]>>;
  }

  /** Memory/read flight'larını ve listener referanslarını kapatır. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const flight of this.#flights.values()) rejectQueryFlight(flight, disposedError());
    this.#flights.clear();
  }

  #buildQueries(): BoundQueryMap<TQueries> {
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const name of Object.keys(this.#binding.queries)) {
      const descriptor = this.#binding.queries[name as keyof TQueries] as unknown as PluginQueryDefinition<unknown, unknown>;
      if (descriptor.access === "server") continue;
      result[name] = (input: unknown, options: RequestOptions = {}) => this.#query(descriptor, input, options);
    }
    return Object.freeze(result) as BoundQueryMap<TQueries>;
  }

  #buildCommands(): BoundCommandMap<TCommands> {
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const name of Object.keys(this.#binding.commands)) {
      const descriptor = this.#binding.commands[name as keyof TCommands] as unknown as PluginCommandDefinition<unknown, unknown>;
      if (descriptor.access === "server") continue;
      result[name] = { prepare: (input: unknown, options: PrepareCommandOptions = {}) => this.#prepare(descriptor, input, options) };
    }
    return Object.freeze(result) as BoundCommandMap<TCommands>;
  }

  async #query(descriptor: PluginQueryDefinition<unknown, unknown>, input: unknown, options: RequestOptions): Promise<unknown> {
    if (this.#disposed) throw disposedError();
    if (options.signal?.aborted) throw cancelledError();
    const encoded = this.#binding.codec.encode(descriptor.requestSchema, input);
    const key = `${descriptor.name}\u0000${canonicalJson(encoded)}`;
    let flight = this.#flights.get(key);
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController();
      let createdFlight!: QueryFlight;
      const promise = this.#executor.request(descriptor, encoded, { ...options, signal: controller.signal })
        .then((wire) => this.#binding.codec.decodeValue(descriptor.responseSchema, wire))
        .finally(() => { if (this.#flights.get(key) === createdFlight) this.#flights.delete(key); });
      createdFlight = {
        controller,
        promise,
        subscribers: new Set<QuerySubscriber>(),
        onEmpty: () => { if (this.#flights.get(key) === createdFlight) this.#flights.delete(key); },
      };
      flight = createdFlight;
      this.#flights.set(key, createdFlight);
    }
    return subscribeFlight(flight, options.signal, () => this.#disposed);
  }

  async #prepare(descriptor: PluginCommandDefinition<unknown, unknown>, input: unknown, options: PrepareCommandOptions): Promise<CommandHandle<unknown, unknown>> {
    if (this.#disposed) throw disposedError();
    if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    const payload = this.#binding.codec.encode(descriptor.requestSchema, input);
    const key = options.idempotencyKey === undefined ? newIdempotencyKey() : asIdempotencyKey(options.idempotencyKey);
    const expectedVersion = options.expectedVersion;
    if (expectedVersion !== undefined && (typeof expectedVersion !== "bigint" || expectedVersion < 0n || expectedVersion > MAX_I64)) throw new CrxError(ErrorKind.Contract);
    const resource = options.resource ?? descriptor.resource;
    if (resource !== undefined && !IDENTIFIER.test(resource)) throw new CrxError(ErrorKind.Contract);
    const canonicalRequest = canonicalJson({ operation: descriptor.name, payload, expectedVersion: expectedVersion === undefined ? null : expectedVersion });
    const fingerprint = await sha256Text(canonicalRequest);
    const now = this.#now();
    const scope = { ...this.#options.scope, ...(resource === undefined ? {} : { resource }) };
    const record: JournalRecord = {
      storageKey: journalStorageKey(scope, key),
      key,
      scope,
      operation: descriptor.name,
      schemaVersion: descriptor.schemaVersion,
      payload: descriptor.journal === "reference" || descriptor.journal === "none" ? null : payload,
      fingerprint,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      ...(descriptor.journal === "reference" && options.recoveryReference === undefined ? { recoveryReference: String(key) } : {}),
      ...(options.recoveryReference === undefined ? {} : { recoveryReference: options.recoveryReference }),
      state: "prepared",
      createdAtMs: now,
      expiresAtMs: now + 7 * 24 * 60 * 60 * 1000,
    };
    if (descriptor.journal !== "none") {
      const lockName = `journal:${lockPart(this.#options.scope.origin)}:${lockPart(this.#options.scope.environmentId)}:${lockPart(this.#options.scope.playerId)}:${lockPart(descriptor.name)}`;
      await (this.#options.locks?.runExclusive(lockName, () => this.#journal.put(record)) ?? this.#journal.put(record));
    }
    return new CommandHandle({
      definition: descriptor,
      executor: this.#commandExecutor,
      codec: this.#binding.codec,
      ...(descriptor.journal === "none" ? {} : { journal: this.#journal }),
      scope: record.scope,
      payload,
      fingerprint,
      key,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      ...(resource === undefined ? {} : { resource }),
      canonicalRequest,
    });
  }

  #now(): number {
    const value = this.#options.nowMs?.() ?? Date.now();
    if (!Number.isSafeInteger(value) || value < 0) throw new CrxError(ErrorKind.Configuration);
    return value;
  }
}

/**
 * Credential gerektirmeyen, yalnız generated public query'leri sunan plugin façade'ı.
 *
 * **Neden yazıldı:** Şehir, paylaşım veya katalog gibi anonim okunabilir veriler
 * oyuncu session'ına bağlanmadan tüketilebilmelidir; bunun için player command
 * façade'sı anonimleştirilmez. Public façade'da command ve realtime module
 * yüzeyi yoktur, private query descriptor'ları runtime'da capability hatası verir.
 * **Kullanım:** `PlayerClient.publicPlugin(binding)` ile oluşturulur; yalnız
 * artifact'ında `access: "public"` ve `GET` olan query'ler gerçek HTTP isteği yapar.
 * **Sözleşme:** Public query'ler journal/CSRF/session kullanmaz ve executor
 * credential'ı `omit` olarak kurar.
 */
export class PublicBoundPlugin<
  TQueries extends PluginQueryMap,
  TCommands extends PluginCommandMap = PluginCommandMap,
  TModules extends PluginModuleMap = PluginModuleMap,
> {
  readonly #binding: PluginBinding<TQueries, TCommands, TModules>;
  readonly #executor: PluginRequestExecutor;
  readonly #flights = new Map<string, QueryFlight>();
  #disposed = false;

  /** Generated binding ve credential'sız executor ile public façade kurar. */
  constructor(
    binding: PluginBinding<TQueries, TCommands, TModules>,
    executor: PluginRequestExecutor,
  ) {
    this.#binding = binding;
    this.#executor = executor;
    this.queries = this.#buildQueries();
  }

  /** Yalnız `access: "public"` query'lerin typed callable map'i. */
  readonly queries: PublicBoundQueryMap<TQueries>;

  /** Public query flight'larını ve gelecekteki listener'ları kapatır. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const flight of this.#flights.values()) rejectQueryFlight(flight, disposedError());
    this.#flights.clear();
  }

  #buildQueries(): PublicBoundQueryMap<TQueries> {
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const name of Object.keys(this.#binding.queries)) {
      const descriptor = this.#binding.queries[name as keyof TQueries] as unknown as PluginQueryDefinition<unknown, unknown>;
      result[name] = descriptor.access === "public"
        ? (input: unknown, options: RequestOptions = {}) => this.#query(descriptor, input, options)
        : async () => { throw capabilityUnavailable(descriptor.name); };
    }
    return Object.freeze(result) as PublicBoundQueryMap<TQueries>;
  }

  async #query(
    descriptor: PluginQueryDefinition<unknown, unknown>,
    input: unknown,
    options: RequestOptions,
  ): Promise<unknown> {
    if (this.#disposed) throw new CrxError(ErrorKind.Disposed);
    if (options.signal?.aborted) throw cancelledError();
    const encoded = this.#binding.codec.encode(descriptor.requestSchema, input);
    const key = `${descriptor.name}\u0000${canonicalJson(encoded)}`;
    let flight = this.#flights.get(key);
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController();
      let createdFlight!: QueryFlight;
      const promise = this.#executor.request(descriptor, encoded, { ...options, signal: controller.signal })
        .then((wire) => this.#binding.codec.decodeValue(descriptor.responseSchema, wire))
        .finally(() => { if (this.#flights.get(key) === createdFlight) this.#flights.delete(key); });
      createdFlight = {
        controller,
        promise,
        subscribers: new Set<QuerySubscriber>(),
        onEmpty: () => { if (this.#flights.get(key) === createdFlight) this.#flights.delete(key); },
      };
      flight = createdFlight;
      this.#flights.set(key, createdFlight);
    }
    return subscribeFlight(flight, options.signal, () => this.#disposed);
  }
}

/** PlayerClient'ın generic binding kurulum yardımcısı. */
export function createBoundPlugin<TQueries extends PluginQueryMap, TCommands extends PluginCommandMap, TModules extends PluginModuleMap>(
  binding: PluginBinding<TQueries, TCommands, TModules>,
  executor: PluginRequestExecutor,
  options: BoundPluginOptions,
): BoundPlugin<TQueries, TCommands, TModules> {
  return new BoundPlugin(binding, executor, options);
}

/** Public query alt kümesini credential'sız executor'a bağlar. */
export function createPublicBoundPlugin<
  TQueries extends PluginQueryMap,
  TCommands extends PluginCommandMap,
  TModules extends PluginModuleMap,
>(
  binding: PluginBinding<TQueries, TCommands, TModules>,
  executor: PluginRequestExecutor,
): PublicBoundPlugin<TQueries, TCommands, TModules> {
  return new PublicBoundPlugin(binding, executor);
}

interface QueryFlight {
  readonly controller: AbortController;
  readonly promise: Promise<unknown>;
  readonly subscribers: Set<QuerySubscriber>;
  readonly onEmpty: () => void;
}

interface QuerySubscriber {
  settled: boolean;
  readonly signal: AbortSignal | undefined;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
  readonly abort: () => void;
}

type QueryOutcome =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: unknown };

/** Shared query'de subscriber abort olurken diğerlerinin fetch'i sürer. */
function subscribeFlight(flight: QueryFlight, signal: AbortSignal | undefined, isDisposed: () => boolean): Promise<unknown> {
  if (isDisposed()) return Promise.reject(disposedError());
  if (signal?.aborted) return Promise.reject(cancelledError());
  return new Promise((resolve, reject) => {
    const subscriber: QuerySubscriber = {
      settled: false,
      signal,
      resolve,
      reject,
      abort: () => finishQuerySubscriber(flight, subscriber, { ok: false, error: cancelledError() }),
    };
    flight.subscribers.add(subscriber);
    signal?.addEventListener("abort", subscriber.abort, { once: true });
    flight.promise.then(
      (value) => finishQuerySubscriber(flight, subscriber, isDisposed() ? { ok: false, error: disposedError() } : { ok: true, value }),
      (error: unknown) => finishQuerySubscriber(flight, subscriber, { ok: false, error: isDisposed() ? disposedError() : error }),
    );
  });
}

/** Bir shared-query subscriber'ını tamamlar; son subscriber underlying isteği keser. */
function finishQuerySubscriber(flight: QueryFlight, subscriber: QuerySubscriber, outcome: QueryOutcome): void {
  if (subscriber.settled) return;
  subscriber.settled = true;
  flight.subscribers.delete(subscriber);
  subscriber.signal?.removeEventListener("abort", subscriber.abort);
  if (flight.subscribers.size === 0) {
    flight.onEmpty();
    if (!flight.controller.signal.aborted) flight.controller.abort();
  }
  // Abort the underlying flight before settling the last subscriber. This
  // makes the no-consumer fence observable to code resumed by the subscriber
  // promise, including fetch implementations that ignore AbortSignal.
  if (outcome.ok) subscriber.resolve(outcome.value);
  else subscriber.reject(outcome.error);
}

/** Dispose tüm aktif subscriber'ları aynı typed lifecycle hatasıyla bitirir. */
function rejectQueryFlight(flight: QueryFlight, error: CrxError): void {
  for (const subscriber of [...flight.subscribers]) finishQuerySubscriber(flight, subscriber, { ok: false, error });
  if (!flight.controller.signal.aborted) flight.controller.abort();
}

function cancelledError(): CrxError { return new CrxError(ErrorKind.Cancelled); }
function disposedError(): CrxError { return new CrxError(ErrorKind.Disposed); }

type JournalStateForRecord = "prepared" | "sending" | "confirmed" | "rejected" | "uncertain";

/** Wire schema'yı profile göre dönüştüren recursive validator. */
function convert(
  schemas: Readonly<Record<string, PluginSchema>>,
  schemaName: string,
  value: unknown,
  direction: "read" | "write",
  profile: PluginCodecProfile,
): JsonValue {
  const schema = resolveSchema(schemas, schemaName);
  return visit(schemas, schema, value, direction, profile, 0, new Set<string>());
}

function visit(
  schemas: Readonly<Record<string, PluginSchema>>,
  schema: PluginSchema,
  value: unknown,
  direction: "read" | "write",
  profile: PluginCodecProfile,
  depth: number,
  refs: Set<string>,
): JsonValue {
  if (depth > 64) throw contractError();
  if ("$ref" in schema) {
    const name = schema.$ref.startsWith("#/components/schemas/") ? schema.$ref.slice("#/components/schemas/".length) : schema.$ref;
    if (refs.has(name)) throw contractError();
    const target = schemas[name]; if (!target) throw contractError();
    const next = new Set(refs); next.add(name);
    return visit(schemas, target, value, direction, profile, depth + 1, next);
  }
  if ("x-crx-json-value" in schema) return copyJson(value);
  if ("oneOf" in schema) {
    // JSON Schema oneOf applies to every schema shape. Generated Option<T> contracts use
    // scalar/null alternatives, so selecting only object discriminator variants rejects valid wire values.
    const matches: JsonValue[] = [];
    for (const variant of schema.oneOf) {
      try {
        matches.push(visit(schemas, variant, value, direction, profile, depth + 1, refs));
      } catch (error) {
        if (!(error instanceof CrxError) || error.kind !== ErrorKind.Contract) throw error;
      }
    }
    if (matches.length !== 1) throw contractError();
    return matches[0] as JsonValue;
  }
  if ("type" in schema && schema.type === "null") { if (value !== null) throw contractError(); return null; }
  if (value === null) throw contractError();
  if ("type" in schema && schema.type === "object") {
    const record = dataRecord(value);
    if (schema.required.some((key) => !Object.hasOwn(record, key) || record[key] === undefined)) throw contractError();
    const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
    for (const [key, child] of Object.entries(record)) {
      const childSchema = schema.properties[key];
      if (childSchema) { result[key] = visit(schemas, childSchema, child, direction, profile, depth + 1, refs); continue; }
      if (schema.additionalProperties === false || schema.additionalProperties === undefined) throw contractError();
      result[key] = visit(schemas, schema.additionalProperties, child, direction, profile, depth + 1, refs);
    }
    return result;
  }
  if ("type" in schema && schema.type === "array") {
    if (!Array.isArray(value) || Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length) throw contractError();
    if (schema.minItems !== undefined && value.length < schema.minItems) throw contractError();
    if (schema.maxItems !== undefined && value.length > schema.maxItems) throw contractError();
    const result: JsonValue[] = [];
    for (let index = 0; index < value.length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor)) throw contractError();
      result.push(visit(schemas, schema.items, descriptor.value, direction, profile, depth + 1, refs));
    }
    return result;
  }
  if ("type" in schema && schema.type === "integer") return integer(schema, value, direction, profile);
  if ("type" in schema && schema.type === "string") {
    if (typeof value !== "string") throw contractError();
    if (schema.enum && !schema.enum.includes(value)) throw contractError();
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) throw contractError();
    if (schema.maxLength !== undefined && length > schema.maxLength) throw contractError();
    if (schema.pattern !== undefined && !compiledPattern(schema, schema.pattern).test(value)) throw contractError();
    if (schema.format === "uuid" && !UUID.test(value)) throw contractError();
    if (schema.format === "uri") { try { new URL(value); } catch { throw contractError(); } }
    if (schema.format === "date-time" && !Number.isFinite(Date.parse(value))) throw contractError();
    return value;
  }
  if ("type" in schema && schema.type === "boolean") { if (typeof value !== "boolean") throw contractError(); return value; }
  if ("type" in schema && schema.type === "number") {
    if (direction === "write") {
      if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0)) throw contractError();
      return Number.isInteger(value) ? value : new LosslessNumber(value.toString());
    }
    if (value instanceof LosslessNumber) {
      const token = numberToken(value); const result = Number(token);
      if (!Number.isFinite(result)) throw contractError(); return result;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) throw contractError();
    return value;
  }
  throw contractError();
}

function integer(schema: Extract<PluginSchema, { readonly type: "integer" }>, value: unknown, direction: "read" | "write", profile: PluginCodecProfile): JsonValue {
  const wide = schema.format === "int64" || schema.format === "uint64";
  let integerValue: bigint;
  if (direction === "write") {
    if (wide) { if (typeof value !== "bigint") throw contractError(); integerValue = value; }
    else { if (typeof value !== "number" || !Number.isSafeInteger(value) || Object.is(value, -0)) throw contractError(); integerValue = BigInt(value); }
  } else if (wide && profile === "plugin-v1-decimal-int64") {
    if (typeof value !== "string" || !DECIMAL.test(value)) throw contractError(); integerValue = BigInt(value);
  } else if (typeof value === "bigint") integerValue = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) integerValue = BigInt(value);
  else throw contractError();
  const minimum = BigInt(schema.minimum); const maximum = BigInt(schema.maximum);
  if (integerValue < minimum || integerValue > maximum) throw contractError();
  if (!wide) return Number(integerValue);
  // plugin-v1 wire'da string kullanır; decode yönünde public TypeScript değeri
  // yeniden bigint olur. String'i oyun katmanına sızdırmak sayı sözleşmesini bozar.
  if (direction === "read") return integerValue;
  if (profile === "plugin-v1-decimal-int64") return integerValue.toString();
  return integerValue;
}

function numberToken(value: LosslessNumber): string {
  const token: unknown = Object.getOwnPropertyDescriptor(value, "value")?.value;
  if (typeof token !== "string" || !/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(token)) throw contractError();
  return token;
}

function resolveSchema(schemas: Readonly<Record<string, PluginSchema>>, name: string): PluginSchema {
  const schema = schemas[name]; if (!schema) throw contractError(); return schema;
}

function validateArtifact(artifact: PluginArtifact): void {
  if (!isPlainRecord(artifact) || !PLUGIN.test(artifact.pluginId) || artifact.pluginId.length > 128) throw codegenError();
  if (!(typeof artifact.version === "string" || (typeof artifact.version === "number" && Number.isSafeInteger(artifact.version) && artifact.version >= 1))) throw codegenError();
  if (!SHA256.test(artifact.schemaSha256) || artifact.protocolVersion !== 1 || (artifact.codecProfile !== "rest-v0-lossless-number" && artifact.codecProfile !== "plugin-v1-decimal-int64")) throw codegenError();
  if (!isPlainRecord(artifact.schemas) || Object.keys(artifact.schemas).length === 0) throw codegenError();
  for (const [name, schema] of Object.entries(artifact.schemas)) { if (!IDENTIFIER.test(name)) throw codegenError(); validateSchema(schema, new Set(), 0); }
  for (const schema of Object.values(artifact.schemas)) validateSchemaReferences(schema, artifact.schemas, new Set(), 0);
  if (artifact.queries !== undefined && !isPlainRecord(artifact.queries)) throw codegenError();
  if (artifact.commands !== undefined && !isPlainRecord(artifact.commands)) throw codegenError();
  if (artifact.modules !== undefined && !isPlainRecord(artifact.modules)) throw codegenError();
  for (const [name, operation] of Object.entries(artifact.queries ?? {})) validateOperation(artifact.pluginId, name, operation, "query", artifact.schemas);
  for (const [name, operation] of Object.entries(artifact.commands ?? {})) validateOperation(artifact.pluginId, name, operation, "command", artifact.schemas);
  for (const [name, module] of Object.entries(artifact.modules ?? {})) {
    if (!IDENTIFIER.test(name)) throw codegenError(); validateModule(artifact.pluginId, module, artifact.schemas);
    for (const descriptor of [module.input, module.state, ...Object.values(module.events ?? {}), ...Object.values(module.signals ?? {})]) {
      if (descriptor && !Object.hasOwn(artifact.schemas, descriptor.schema)) throw codegenError();
    }
  }
}

function validateSchema(schema: PluginSchema, refs: Set<string>, depth: number): void {
  if (!schema || typeof schema !== "object" || depth > 64) throw codegenError();
  if ("$ref" in schema) { if (Object.keys(schema).length !== 1 || typeof schema.$ref !== "string" || schema.$ref.includes("..")) throw codegenError(); return; }
  if ("x-crx-json-value" in schema) { if (Object.keys(schema).length !== 1 || schema["x-crx-json-value"] !== true) throw codegenError(); return; }
  if ("oneOf" in schema) {
    if (Object.keys(schema).some((key) => key !== "oneOf" && key !== "discriminator") || !Array.isArray(schema.oneOf) || schema.oneOf.length === 0) throw codegenError();
    if (schema.discriminator !== undefined && (!isPlainRecord(schema.discriminator) || Object.keys(schema.discriminator).length !== 1 || typeof schema.discriminator.propertyName !== "string")) throw codegenError();
    for (const variant of schema.oneOf) validateSchema(variant, refs, depth + 1); return;
  }
  if (!("type" in schema)) throw codegenError();
  if (schema.type === "object") {
    const allowed = new Set(["type", "properties", "required", "additionalProperties"]);
    if (Object.keys(schema).some((key) => !allowed.has(key)) || !isPlainRecord(schema.properties) || !Array.isArray(schema.required) || new Set(schema.required).size !== schema.required.length || schema.required.some((key) => typeof key !== "string" || !Object.hasOwn(schema.properties, key))) throw codegenError();
    for (const [key, child] of Object.entries(schema.properties)) { if (key === "__proto__" || key.length > 256) throw codegenError(); validateSchema(child, refs, depth + 1); }
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) validateSchema(schema.additionalProperties, refs, depth + 1);
  } else if (schema.type === "array") {
    if (Object.keys(schema).some((key) => !new Set(["type", "items", "minItems", "maxItems"]).has(key)) || !schema.items) throw codegenError(); validateSchema(schema.items, refs, depth + 1);
    if (schema.minItems !== undefined && (!Number.isSafeInteger(schema.minItems) || schema.minItems < 0)) throw codegenError();
    if (schema.maxItems !== undefined && (!Number.isSafeInteger(schema.maxItems) || schema.maxItems < 0 || (schema.minItems !== undefined && schema.maxItems < schema.minItems))) throw codegenError();
  } else if (schema.type === "integer") {
    if (Object.keys(schema).some((key) => !new Set(["type", "format", "minimum", "maximum"]).has(key)) || typeof schema.format !== "string" || typeof schema.minimum !== "string" && typeof schema.minimum !== "number" || typeof schema.maximum !== "string" && typeof schema.maximum !== "number") throw codegenError();
    if (typeof schema.minimum === "number" && !Number.isSafeInteger(schema.minimum) || typeof schema.maximum === "number" && !Number.isSafeInteger(schema.maximum)) throw codegenError();
    let min: bigint; let max: bigint;
    try { min = BigInt(schema.minimum); max = BigInt(schema.maximum); } catch { throw codegenError(); }
    const bounds: readonly [bigint, bigint] | null = schema.format === "int64" ? [MIN_I64, MAX_I64] : schema.format === "uint64" ? [0n, MAX_U64] : schema.format === "int32" ? [-(1n << 31n), (1n << 31n) - 1n] : schema.format === "uint32" ? [0n, (1n << 32n) - 1n] : null;
    if (bounds === null || min > max || min < bounds[0] || max > bounds[1]) throw codegenError();
  } else if (schema.type === "string") {
    if (Object.keys(schema).some((key) => !new Set(["type", "enum", "format", "minLength", "maxLength", "pattern"]).has(key)) || schema.format !== undefined && !["uuid", "uri", "date-time"].includes(schema.format)) throw codegenError();
    if (schema.enum && (schema.enum.length === 0 || new Set(schema.enum).size !== schema.enum.length || schema.enum.some((item) => typeof item !== "string"))) throw codegenError();
    if (schema.minLength !== undefined && (!Number.isSafeInteger(schema.minLength) || schema.minLength < 0)) throw codegenError();
    if (schema.maxLength !== undefined && (!Number.isSafeInteger(schema.maxLength) || schema.maxLength < 0)) throw codegenError();
    if (schema.minLength !== undefined && schema.maxLength !== undefined && schema.maxLength < schema.minLength) throw codegenError();
    if (schema.pattern !== undefined) { try { compiledPattern(schema, schema.pattern); } catch { throw codegenError(); } }
  } else if (schema.type === "boolean" || schema.type === "number" || schema.type === "null") {
    if (Object.keys(schema).length !== 1) throw codegenError();
  } else throw codegenError();
}

/** Şema nesnesi başına bir kez derlenen `pattern` regex'leri; global/sticky bayrak yok, `test` durumsuzdur. */
const COMPILED_PATTERNS = new WeakMap<object, RegExp>();
const MAX_PATTERN_LENGTH = 1024;

/**
 * JSON-schema `pattern` değerini ECMAScript `u` bayrağıyla derler ve şema nesnesine bağlı saklar.
 * @throws Error `pattern` string değilse, boşsa, 1024 karakteri aşarsa veya geçerli bir ECMAScript regex'i değilse.
 */
function compiledPattern(schema: object, pattern: unknown): RegExp {
  const cached = COMPILED_PATTERNS.get(schema);
  if (cached) return cached;
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) throw new Error();
  const compiled = new RegExp(pattern, "u");
  COMPILED_PATTERNS.set(schema, compiled);
  return compiled;
}

function validateSchemaReferences(schema: PluginSchema, schemas: Readonly<Record<string, PluginSchema>>, refs: Set<string>, depth: number): void {
  if (depth > 64) throw codegenError();
  if ("$ref" in schema) {
    const name = schema.$ref.startsWith("#/components/schemas/") ? schema.$ref.slice("#/components/schemas/".length) : schema.$ref;
    if (!IDENTIFIER.test(name) || !Object.hasOwn(schemas, name) || refs.has(name)) throw codegenError();
    const target = schemas[name];
    if (!target) throw codegenError();
    const next = new Set(refs); next.add(name);
    validateSchemaReferences(target, schemas, next, depth + 1);
    return;
  }
  if ("oneOf" in schema) { for (const variant of schema.oneOf) validateSchemaReferences(variant, schemas, refs, depth + 1); return; }
  if ("x-crx-json-value" in schema) return;
  if (schema.type === "object") {
    for (const child of Object.values(schema.properties)) validateSchemaReferences(child, schemas, refs, depth + 1);
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) validateSchemaReferences(schema.additionalProperties, schemas, refs, depth + 1);
  } else if (schema.type === "array") validateSchemaReferences(schema.items, schemas, refs, depth + 1);
}

function validateOperation(_pluginId: string, name: string, operation: PluginOperationDefinition, kind: "query" | "command", schemas: Readonly<Record<string, PluginSchema>>): void {
  if (!IDENTIFIER.test(name) || !isPlainRecord(operation) || operation.name !== name || operation.kind !== kind || !validArtifactPath(operation.path) || !["GET", "POST", "PATCH"].includes(operation.method) || !IDENTIFIER.test(operation.requestSchema) || !IDENTIFIER.test(operation.responseSchema) || !Object.hasOwn(schemas, operation.requestSchema) || !Object.hasOwn(schemas, operation.responseSchema) || !Number.isSafeInteger(operation.schemaVersion) || operation.schemaVersion < 1) throw codegenError();
  if (!MESSAGE.test(operation.requestMessageType) || !MESSAGE.test(operation.responseMessageType) ||
      !operation.requestMessageType.startsWith(`${_pluginId}.`) || !operation.responseMessageType.startsWith(`${_pluginId}.`)) throw codegenError();
  if (typeof operation.idempotencyRequired !== "boolean") throw codegenError();
  if (operation.deprecated !== undefined) validateDeprecation(operation.deprecated);
  if (operation.receiptRetentionSeconds !== undefined &&
      (!Number.isSafeInteger(operation.receiptRetentionSeconds) || operation.receiptRetentionSeconds < 1)) throw codegenError();
  if (operation.access !== undefined && operation.access !== "public" && operation.access !== "player" && operation.access !== "server") throw codegenError();
  if (operation.access === "public" && (kind !== "query" || operation.method !== "GET" || operation.journal !== "none")) throw codegenError();
  if ((kind === "query" && (operation.retry !== "read" || !["GET", "POST"].includes(operation.method))) || (kind === "command" && operation.retry === "read")) throw codegenError();
  if (kind === "query" && (operation.idempotencyRequired || operation.receiptRetentionSeconds !== undefined)) throw codegenError();
  if (kind === "command" && (!operation.idempotencyRequired || operation.receiptRetentionSeconds === undefined)) throw codegenError();
  if (operation.journal !== "none" && operation.journal !== "full" && operation.journal !== "reference") throw codegenError();
  if (operation.resource !== undefined && !IDENTIFIER.test(operation.resource)) throw codegenError();
  if (operation.resultPath !== undefined && (kind !== "command" || !validArtifactPath(operation.resultPath))) throw codegenError();
  if (operation.success !== undefined && (!Number.isSafeInteger(operation.success) || operation.success < 200 || operation.success > 299)) throw codegenError();
  // Operations are already scoped by the artifact map. Message identities,
  // unlike map keys, carry the plugin namespace and are checked separately.
}

/** `deprecated` işaretinin şekli: `since` sürüm metni, `sinceUnixS` güvenli tamsayı, `replacement` 1…200 karakter ve kontrol karakteri yok. */
function validateDeprecation(value: unknown): void {
  if (!isPlainRecord(value) || Object.keys(value).some((key) => key !== "since" && key !== "sinceUnixS" && key !== "replacement")) throw codegenError();
  const { since, sinceUnixS, replacement } = value as { since?: unknown; sinceUnixS?: unknown; replacement?: unknown };
  if (typeof since !== "string" || !/^\d+\.\d+\.\d+$/.test(since) || !Number.isSafeInteger(sinceUnixS)) throw codegenError();
  if (typeof replacement !== "string" || replacement.length < 1 || Array.from(replacement).length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(replacement)) throw codegenError();
}

function validateModule(pluginId: string, module: PluginModuleDefinition, schemas: Readonly<Record<string, PluginSchema>>): void {
  if (!isPlainRecord(module) || !MESSAGE.test(module.moduleId) || !module.moduleId.startsWith(`${pluginId}.`)) throw codegenError();
  if (![
    "server_authoritative",
    "client_cosmetic",
  ].includes(module.authorityMode) || ![
    "ephemeral_snapshot",
    "ephemeral_signal",
  ].includes(module.deliveryClass) || ![
    "player_self",
    "authorized_room",
    "authorized_scene",
    "interest_set",
  ].includes(module.interestPolicy) || !["strict", "latest"].includes(module.sequencePolicy) ||
      !Number.isSafeInteger(module.stateTtlMs) || module.stateTtlMs < 1 || module.stateTtlMs > 5 * 60 * 1_000) throw codegenError();
  validateStateKeepalive(module);
  if (module.events !== undefined && !isPlainRecord(module.events)) throw codegenError();
  if (module.signals !== undefined && !isPlainRecord(module.signals)) throw codegenError();
  for (const [name] of Object.entries(module.events ?? {})) if (!IDENTIFIER.test(name)) throw codegenError();
  for (const [name] of Object.entries(module.signals ?? {})) if (!IDENTIFIER.test(name)) throw codegenError();
  if (module.input !== undefined) validateMessage(pluginId, module.moduleId, module.input, "strict_input", schemas);
  if (module.state !== undefined) validateMessage(pluginId, module.moduleId, module.state, "latest_state", schemas);
  for (const descriptor of Object.values(module.events ?? {})) validateMessage(pluginId, module.moduleId, descriptor, undefined, schemas);
  for (const descriptor of Object.values(module.signals ?? {})) validateMessage(pluginId, module.moduleId, descriptor, "best_effort_signal", schemas);
  const descriptors = [module.input, module.state, ...Object.values(module.events ?? {}), ...Object.values(module.signals ?? {})].filter((descriptor): descriptor is PluginMessageDefinition => descriptor !== undefined);
  const messageTypes = new Set<string>();
  for (const descriptor of descriptors) {
    if (messageTypes.has(descriptor.messageType)) throw codegenError();
    messageTypes.add(descriptor.messageType);
  }
  if (module.authorityMode === "server_authoritative" && (module.input === undefined || module.state === undefined)) throw codegenError();
  if (module.deliveryClass === "ephemeral_snapshot" && module.state === undefined) throw codegenError();
  if (module.deliveryClass === "ephemeral_signal" && (module.state !== undefined || Object.keys(module.events ?? {}).length === 0)) throw codegenError();
}

/**
 * Rust `RealtimeModuleDescriptor::validate_state_keepalive` kuralının SDK eşi (SPEC-0148 K20).
 * @throws CrxError(Codegen) Bilinmeyen keep-alive, tamsayı olmayan ya da `stateTtlMs..=900 000` dışı saklama veya
 * state mesajı olmayan modülde `lease_heartbeat`.
 */
function validateStateKeepalive(module: PluginModuleDefinition): void {
  if (Object.hasOwn(module, "stateKeepalive") && module.stateKeepalive !== "input_only" && module.stateKeepalive !== "lease_heartbeat") throw codegenError();
  if (module.stateKeepalive === "lease_heartbeat" && module.state === undefined) throw codegenError();
  if (Object.hasOwn(module, "stateRetentionMs") &&
      (!Number.isSafeInteger(module.stateRetentionMs) || (module.stateRetentionMs as number) < module.stateTtlMs || (module.stateRetentionMs as number) > MAX_STATE_RETENTION_MS)) throw codegenError();
}

function validateMessage(pluginId: string, moduleId: string, descriptor: PluginMessageDefinition, expected: PluginMessageDefinition["delivery"] | undefined, schemas: Readonly<Record<string, PluginSchema>>): void {
  const allowed = new Set(["messageType", "schema", "schemaVersion", "delivery", "maxBytes", "ratePerSecond", "burst"]);
  if (!isPlainRecord(descriptor) || Object.keys(descriptor).some((key) => !allowed.has(key)) || !MESSAGE.test(descriptor.messageType) || !descriptor.messageType.startsWith(`${moduleId}.`) || !descriptor.messageType.startsWith(`${pluginId}.`) || !IDENTIFIER.test(descriptor.schema) || !Object.hasOwn(schemas, descriptor.schema) || !Number.isSafeInteger(descriptor.schemaVersion) || descriptor.schemaVersion < 1) throw codegenError();
  if (!["strict_input", "latest_state", "best_effort_signal"].includes(descriptor.delivery) || expected !== undefined && descriptor.delivery !== expected) throw codegenError();
    if (descriptor.maxBytes !== undefined && (!Number.isSafeInteger(descriptor.maxBytes) || descriptor.maxBytes < 1 || descriptor.maxBytes > 64 * 1024)) throw codegenError();
    if (descriptor.ratePerSecond !== undefined && (!Number.isSafeInteger(descriptor.ratePerSecond) || descriptor.ratePerSecond < 1 || descriptor.ratePerSecond > 1_000)) throw codegenError();
    if (descriptor.burst !== undefined && (!Number.isSafeInteger(descriptor.burst) || descriptor.burst < 1 || descriptor.burst > 4_096)) throw codegenError();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.getOwnPropertySymbols(value).length > 0) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function validArtifactPath(path: unknown): path is string {
  if (typeof path !== "string" || !/^\/v1\/[A-Za-z0-9_./{}-]+$/.test(path) || path.includes("//")) return false;
  return path.split("/").every((segment) => segment !== "." && segment !== "..");
}

function buildOperations(pluginId: string, input: Readonly<Record<string, PluginOperationDefinition>>, kind: "query" | "command", schemas: Readonly<Record<string, PluginSchema>>, codec: PluginCodec): Record<string, PluginOperationDefinition> {
  const result: Record<string, PluginOperationDefinition> = Object.create(null) as Record<string, PluginOperationDefinition>;
  for (const [name, operation] of Object.entries(input)) {
    validateOperation(pluginId, name, operation, kind, schemas);
    result[name] = Object.freeze({ ...operation, name, kind, pluginId, codec, access: operation.access ?? "player" });
  }
  return Object.freeze(result);
}

function capabilityUnavailable(operation: string): CrxError {
  return new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { operation });
}

function buildModules(pluginId: string, input: Readonly<Record<string, PluginModuleDefinition>>, codec: PluginCodec, schemas: Readonly<Record<string, PluginSchema>>): Record<string, TypedPluginModule> {
  const result: Record<string, TypedPluginModule> = Object.create(null) as Record<string, TypedPluginModule>;
  for (const [name, module] of Object.entries(input)) {
    validateModule(pluginId, module, schemas);
    const message = (definition: PluginMessageDefinition): PluginMessageDescriptor => Object.freeze({ pluginId, moduleId: module.moduleId, ...definition, codec });
    const events: Record<string, PluginMessageDescriptor> = Object.create(null) as Record<string, PluginMessageDescriptor>;
    for (const [eventName, definition] of Object.entries(module.events ?? {})) events[eventName] = message(definition);
    const signals: Record<string, PluginMessageDescriptor> = Object.create(null) as Record<string, PluginMessageDescriptor>;
    for (const [signalName, definition] of Object.entries(module.signals ?? {})) signals[signalName] = message(definition);
    const typed: TypedPluginModule = {
      moduleId: module.moduleId,
      pluginId,
      events: Object.freeze(events),
      signals: Object.freeze(signals),
      authorityMode: module.authorityMode,
      deliveryClass: module.deliveryClass,
      interestPolicy: module.interestPolicy,
      stateTtlMs: module.stateTtlMs,
      sequencePolicy: module.sequencePolicy,
      ...(module.stateKeepalive === undefined ? {} : { stateKeepalive: module.stateKeepalive }),
      ...(module.stateRetentionMs === undefined ? {} : { stateRetentionMs: module.stateRetentionMs }),
      codec,
      ...(module.input === undefined ? {} : { input: message(module.input) }),
      ...(module.state === undefined ? {} : { state: message(module.state) }),
    };
    void codec;
    result[name] = Object.freeze(typed);
  }
  return Object.freeze(result);
}

function cloneArtifactSchemas(schemas: Readonly<Record<string, PluginSchema>>): Record<string, PluginSchema> {
  const copied = copyJson(schemas as unknown);
  if (!isPlainRecord(copied)) throw codegenError();
  return copied as Record<string, PluginSchema>;
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

function normalizeError(error: unknown, operation: string, deliveryState: CommandState): CrxError {
  if (error instanceof CrxError) return new CrxError(error.kind, error.status, error.attempts, { code: error.code, reason: error.reason, operation, deliveryState });
  return new CrxError(ErrorKind.Contract, null, 0, { operation, deliveryState });
}

function normalizeLookupResult(value: PluginCommandLookup): PluginCommandLookup {
  try {
    const record = dataRecord(value);
    const status = record.status;
    if (status === "committed" && Object.keys(record).length === 2 && Object.hasOwn(record, "body")) {
      return { status, body: copyJson(record.body) };
    }
    if ((status === "pending" || status === "rejected" || status === "notFound" || status === "expired") && Object.keys(record).length === 1) {
      return { status };
    }
  } catch { /* fail closed below */ }
  throw contractError();
}

function lookupFailureAllowsReplay(error: CrxError): boolean {
  return error.kind === ErrorKind.Network || error.kind === ErrorKind.Timeout;
}

function commandError(kind: ErrorKind, operation: string, state: CommandState | JournalStateForRecord, reference?: string): CrxError {
  const options: CrxErrorOptions = reference === undefined
    ? { operation, deliveryState: state === "notSent" ? "notSent" : state }
    : { operation, deliveryState: state === "notSent" ? "notSent" : state, reference };
  return new CrxError(kind, null, 0, options);
}

function withDelivery(error: CrxError, state: Exclude<CommandState, "notSent" | "prepared">): CrxError {
  return new CrxError(error.kind, error.status, error.attempts, { code: error.code, reason: error.reason, operation: error.operation, deliveryState: state, reference: error.reference });
}

function contractError(): CrxError { return new CrxError(ErrorKind.Contract); }
function codegenError(): CrxError { return new CrxError(ErrorKind.Codegen); }

/** Reload kaydının aynı origin/actor/plugin/schema lane'inde olduğunu doğrular. */
function sameJournalScope(left: JournalScope, right: JournalScope): boolean {
  return left.origin === right.origin && left.environmentId === right.environmentId && left.playerId === right.playerId &&
    left.pluginId === right.pluginId && left.schemaHash === right.schemaHash;
}

/** Canonical command girdisini secret-free, karşılaştırılabilir SHA-256 özetine çevirir. */
async function sha256Text(value: string): Promise<string> {
  try {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) throw new Error();
    const digest = await subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch { throw new CrxError(ErrorKind.Configuration); }
}

/** Web Locks adının slash/URL karakteri içermemesini sağlar; credential taşımaz. */
function lockPart(value: string): string {
  if (!value || value.length > 512) throw new CrxError(ErrorKind.Configuration);
  let hash = 14_695_981_039_346_656_037n;
  for (const character of value) {
    hash ^= BigInt(character.codePointAt(0) ?? 0);
    hash = (hash * 1_099_511_628_211n) & ((1n << 64n) - 1n);
  }
  return hash.toString(16).padStart(16, "0");
}
