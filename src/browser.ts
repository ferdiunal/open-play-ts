/**
 * Opt-in browser yaşam döngüsü, tab koordinasyonu ve scoped command journal'ı.
 *
 * **Neden var:** Player client'ın cookie/session state'i ile durable command kaydı
 * birbirine karıştırılmamalıdır. Bu modül credential saklamayan bir IndexedDB
 * adaptörü, test/SSR için açıkça seçilen memory adaptörü ve Web Locks üzerinden
 * origin seviyesinde kritik bölge sağlar.
 * **Kullanım:** Browser global'leri yalnız factory çağrısında okunur; import etmek
 * SSR sürecine DOM veya IndexedDB yan etkisi getirmez.
 */

import { canonicalJson, copyJson, dataRecord, parseJson, type JsonValue } from "./json.js";
import { CrxError, ErrorKind } from "./error.js";

/** Journal'da taşınabilen command teslim durumları. */
export type JournalDeliveryState = "prepared" | "sending" | "confirmed" | "rejected" | "uncertain";

/** Journal kayıtlarını tenant/oyuncu/plugin/schema/resource scope'una bağlayan kimlik. */
export interface JournalScope {
  /** API origin'i; cookie lane bu değere göre paylaşılır. */
  readonly origin: string;
  /** Doğrulanmış environment kimliği. */
  readonly environmentId: string;
  /** Doğrulanmış oyuncu kimliği. */
  readonly playerId: string;
  /** Plugin namespace'i. */
  readonly pluginId: string;
  /** Exact schema hash pin'i. */
  readonly schemaHash: string;
  /** Aynı plugin içindeki kaynak/aggrege etiketi. */
  readonly resource?: string;
}

/** Send öncesi persistence ve reload recovery için güvenli kayıt. */
export interface JournalRecord {
  /** Scope + logical key birleşiminden türetilen storage anahtarı. */
  readonly storageKey: string;
  /** Aynı payload için değişmeyen logical command key'i. */
  readonly key: string;
  /** Kayıt scope'u; başka actor/environment ile açılamaz. */
  readonly scope: JournalScope;
  /** Plugin operation adı; URL veya ham kullanıcı metni değildir. */
  readonly operation: string;
  /** Plugin schema version. */
  readonly schemaVersion: number;
  /** Canonical payload saklanabiliyorsa tam değer; sensitive işlerde null olabilir. */
  readonly payload: JsonValue | null;
  /** Payload ve optimistic version canonical girdisinin secret-free özeti. */
  readonly fingerprint: string;
  /** Reference-only recovery için opaque, secret'sız backend referansı. */
  readonly recoveryReference?: string;
  /** Optimistic version; logical command retry boyunca değişmez. */
  readonly expectedVersion?: bigint;
  /** Durable command state. */
  readonly state: JournalDeliveryState;
  /** Kayıt zamanı epoch milliseconds. */
  readonly createdAtMs: number;
  /** Retention sonu; geçmiş kaydı sonsuza kadar tutmaz. */
  readonly expiresAtMs: number;
}

/** Journal'ın taşıdığı current-scope filtresi. */
export type JournalScopeFilter = Pick<JournalScope, "origin" | "environmentId" | "playerId" | "pluginId" | "schemaHash"> &
  Partial<Pick<JournalScope, "resource">>;

/** IndexedDB/Memory adaptörlerinin ortak, credential'sız storage sözleşmesi. */
export interface JournalStore {
  /** Aynı scope+key yoksa pending kaydı ekler; farklı fingerprint üstüne yazmaz. */
  put(record: JournalRecord): Promise<void>;
  /** Kayıt yoksa null; expired kayıtlar okunmaz. */
  get(scope: JournalScopeFilter, key: string): Promise<JournalRecord | null>;
  /** Kayıt state veya güvenli recovery alanlarıyla atomik güncellenir. */
  update(scope: JournalScopeFilter, key: string, update: JournalUpdate): Promise<JournalRecord>;
  /** Scope filtresine uyan kayıtları bounded biçimde döndürür. */
  list(scope: JournalScopeFilter, options?: { readonly includeTerminal?: boolean; readonly nowMs?: number }): Promise<readonly JournalRecord[]>;
  /** Yalnız tam scope+key kaydını kaldırır. */
  remove(scope: JournalScopeFilter, key: string): Promise<void>;
  /** Kaynak sahipliği sona erdiğinde storage bağlantısını kapatır. */
  close?(): Promise<void>;
}

/** Journal state geçişinde değiştirilebilen güvenli alanlar. */
export interface JournalUpdate {
  /** Yeni teslim durumu. */
  readonly state: JournalDeliveryState;
  /** Reference-only recovery sonucu; secret değerler reddedilir. */
  readonly recoveryReference?: string;
  /** Payload'ı sonradan genişletmeye izin verilmez; yalnız null'dan null kalabilir. */
  readonly payload?: JsonValue | null;
}

/** Browser capability'lerini uygulamaya açıkça bildiren durum. */
export interface BrowserCapabilities {
  /** IndexedDB seçildi ve açılabilir durumda mı? */
  readonly indexedDb: boolean;
  /** Web Locks API ile cross-tab kritik bölge var mı? */
  readonly crossTabLocks: boolean;
  /** Secret taşımayan BroadcastChannel kullanılabilir mi? */
  readonly broadcast: boolean;
}

/** Origin seviyesinde tek kritik bölge sağlayan lock portu. */
export interface LockCoordinator {
  /** Aynı ad için callback'leri sıraya alır; callback hata verirse lock bırakılır. */
  runExclusive<T>(name: string, callback: () => Promise<T> | T): Promise<T>;
  /** Cross-tab güvenliğinin gerçekten mevcut olup olmadığını bildirir. */
  readonly crossTab: boolean;
  /** Lock kaynaklarını kapatır. */
  close?(): Promise<void>;
}

/** Browser tarafında yayınlanabilen secret'sız lifecycle olayı. */
export interface BrowserCoordinationEvent {
  /** Olay türü. */
  readonly type: "scopeInvalidated";
  /** Eski owner generation; token değildir. */
  readonly generation: bigint;
}

/** Browser adapter'ın public yüzeyi. */
export interface BrowserAdapter {
  /** Journal store; credential alanlarını kabul etmez. */
  readonly journal: JournalStore;
  /** CSRF/refresh ve tab koordinasyonu için origin lock'u. */
  readonly locks: LockCoordinator;
  /** Runtime capability raporu. */
  readonly capabilities: BrowserCapabilities;
  /** Secret taşımayan başka tab invalidation olayını yayınlar. */
  publish(event: BrowserCoordinationEvent): void;
  /** Lifecycle olayına abone olur; unsubscribe idempotent'tir. */
  subscribe(listener: (event: BrowserCoordinationEvent) => void): () => void;
  /** Journal/lock/channel kaynaklarını bounded şekilde kapatır. */
  dispose(): Promise<void>;
}

/** Browser adapter factory seçenekleri. */
export interface BrowserAdapterOptions {
  /** Varsayılan memory; IndexedDB explicit opt-in'dir. */
  readonly journal?: "memory" | "indexeddb" | JournalStore;
  /** IndexedDB adı; uygulama başına açıkça ayrılabilir. */
  readonly databaseName?: string;
  /** Test/SSR injection; verilmezse factory çağrısında globalThis okunur. */
  readonly indexedDB?: IDBFactory | null;
  /** Test/SSR Web Locks injection; an explicit object disables global fallback. */
  readonly navigator?: { readonly locks?: LockManager };
  /** Test/SSR BroadcastChannel injection. */
  readonly BroadcastChannel?: typeof globalThis.BroadcastChannel | null;
  /** IndexedDB yoksa açıkça tek-tab memory kullanmaya izin verir. */
  readonly allowMemoryFallback?: boolean;
}

const SAFE_IDENTIFIER = /^[A-Za-z0-9._:-]{1,256}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const SENSITIVE_KEY = /(?:password|passwd|secret|token|ticket|resume|credential|authorization|cookie|service.?code)/i;
const MAX_I64 = (1n << 63n) - 1n;
/** Journal fiziksel payload'ı bilinçli olarak küçük tutulur; offline kuyruk değildir. */
export const MAX_JOURNAL_PAYLOAD_BYTES = 256 * 1024;

function scopePart(value: unknown, required: boolean): value is string {
  return typeof value === "string" && value.length <= 512 && (required ? value.length > 0 : true) && !/[\u0000-\u001f\u007f]/.test(value);
}

function validateScope(scope: JournalScope): void {
  try {
    const candidate = dataRecord(scope);
    const allowed = new Set(["origin", "environmentId", "playerId", "pluginId", "schemaHash", "resource"]);
    if (Object.keys(candidate).some((key) => !allowed.has(key)) ||
        !scopePart(candidate.origin, true) || !scopePart(candidate.environmentId, true) ||
        !scopePart(candidate.playerId, true) || !scopePart(candidate.pluginId, true) || !SHA256.test(candidate.schemaHash as string) ||
        candidate.resource !== undefined && (!scopePart(candidate.resource, true) || !SAFE_IDENTIFIER.test(candidate.resource as string))) throw new Error();
  } catch { throw storageError(); }
}

/** Scope anahtarını path/URL üretmeden deterministik biçimde oluşturur. */
export function journalStorageKey(scope: JournalScope, key: string): string {
  validateScope(scope);
  if (!SAFE_IDENTIFIER.test(key) || key.includes("/")) throw storageError();
  const parts = [scope.origin, scope.environmentId, scope.playerId, scope.pluginId, scope.schemaHash, scope.resource ?? "", key];
  if (parts.some((part) => typeof part !== "string" || part.includes("\u0000"))) throw storageError();
  return parts.map((part) => `${part.length}:${part}`).join("|");
}

/** Journal scope değerlerini ve storage key tutarlılığını doğrular. */
export function validateJournalRecord(record: JournalRecord): void {
  try {
    const candidate = dataRecord(record);
    const allowed = new Set(["storageKey", "key", "scope", "operation", "schemaVersion", "payload", "fingerprint", "recoveryReference", "expectedVersion", "state", "createdAtMs", "expiresAtMs"]);
    if (Object.keys(candidate).some((key) => !allowed.has(key)) || !SAFE_IDENTIFIER.test(candidate.key as string) || (candidate.key as string).includes("/")) throw new Error();
    const scope = candidate.scope as JournalScope;
    validateScope(scope);
    if (candidate.storageKey !== journalStorageKey(scope, candidate.key as string)) throw new Error();
    if (!SAFE_IDENTIFIER.test(candidate.operation as string) || !Number.isSafeInteger(candidate.schemaVersion) || (candidate.schemaVersion as number) < 1) throw new Error();
    if (!Number.isSafeInteger(candidate.createdAtMs) || (candidate.createdAtMs as number) < 0 || !Number.isSafeInteger(candidate.expiresAtMs) || (candidate.expiresAtMs as number) < (candidate.createdAtMs as number)) throw new Error();
    if (!["prepared", "sending", "confirmed", "rejected", "uncertain"].includes(candidate.state as string)) throw new Error();
    if (candidate.payload !== null) validateSafePayload(candidate.payload as JsonValue);
    if (candidate.payload !== null && new TextEncoder().encode(canonicalJson(candidate.payload as JsonValue)).byteLength > MAX_JOURNAL_PAYLOAD_BYTES) throw new Error();
    if (!SHA256.test(candidate.fingerprint as string)) throw new Error();
    if (candidate.expectedVersion !== undefined && (typeof candidate.expectedVersion !== "bigint" || candidate.expectedVersion < 0n || candidate.expectedVersion > 9_223_372_036_854_775_807n)) throw new Error();
    if (candidate.recoveryReference !== undefined && (!SAFE_IDENTIFIER.test(candidate.recoveryReference as string) || SENSITIVE_KEY.test(candidate.recoveryReference as string))) throw new Error();
  } catch { throw storageError(); }
}

/** Payload içinde credential gibi görünen alan adlarını reference-only policy ile reddeder. */
function validateSafePayload(value: JsonValue): void {
  const seen = new Set<object>();
  function visit(current: JsonValue, depth: number): void {
    if (depth > 64) throw storageError();
    if (current === null || typeof current === "string" || typeof current === "boolean" || typeof current === "number" || typeof current === "bigint") return;
    if (typeof current !== "object") throw storageError();
    if (seen.has(current)) throw storageError();
    seen.add(current);
    try {
      if (Array.isArray(current)) {
        for (let index = 0; index < current.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(current, String(index));
          if (!descriptor || !("value" in descriptor)) throw storageError();
          visit(descriptor.value as JsonValue, depth + 1);
        }
        return;
      }
      for (const [key, child] of Object.entries(dataRecord(current))) {
        if (SENSITIVE_KEY.test(key)) throw storageError();
        visit(child as JsonValue, depth + 1);
      }
    } finally { seen.delete(current); }
  }
  try { visit(value, 0); } catch { throw storageError(); }
}

/** Journal update'ini mevcut kaydın immutable alanlarıyla birleştirir. */
function mergeRecord(record: JournalRecord, update: JournalUpdate): JournalRecord {
  if (!update || !["prepared", "sending", "confirmed", "rejected", "uncertain"].includes(update.state)) throw storageError();
  if (update.payload !== undefined && update.payload !== null) throw storageError();
  if (!validTransition(record.state, update.state)) throw storageError();
  const next: JournalRecord = {
    ...record,
    state: update.state,
    ...(update.recoveryReference === undefined ? {} : { recoveryReference: update.recoveryReference }),
  };
  validateJournalRecord(next);
  return next;
}

/** Journal teslim FSM'i; terminal kayıtlar yanlışlıkla prepared'a dönemez. */
function validTransition(current: JournalDeliveryState, next: JournalDeliveryState): boolean {
  if (current === next) return true;
  switch (current) {
    case "prepared": return next === "sending" || next === "rejected" || next === "uncertain";
    case "sending": return next === "confirmed" || next === "rejected" || next === "uncertain";
    case "uncertain": return next === "sending" || next === "confirmed" || next === "rejected";
    case "confirmed":
    case "rejected": return false;
  }
}

/** Memory journal; yalnız test/SSR için açıkça seçilen, process-local adaptördür. */
export class MemoryJournalStore implements JournalStore {
  readonly #records = new Map<string, JournalRecord>();
  /** Yeni memory store oluşturur; başka client state'i paylaşmaz. */
  constructor() {}
  /** Kayıt ekler; aynı key'in farklı payload ile ezilmesine izin vermez. */
  async put(record: JournalRecord): Promise<void> {
    validateJournalRecord(record);
    const current = this.#records.get(record.storageKey);
    if (current && canonicalRecord(current) !== canonicalRecord(record)) throw storageError();
    if (current) return;
    this.#records.set(record.storageKey, cloneRecord(record));
  }
  /** Scope'lu kaydı bulur; expired kayıt okunmaz. */
  async get(scope: JournalScopeFilter, key: string): Promise<JournalRecord | null> {
    const record = this.#records.get(journalStorageKey(scope, key));
    if (!record) return null;
    if (record.expiresAtMs <= Date.now()) { this.#records.delete(record.storageKey); return null; }
    return cloneRecord(record);
  }
  /** State geçişini atomik map işlemi gibi uygular. */
  async update(scope: JournalScopeFilter, key: string, update: JournalUpdate): Promise<JournalRecord> {
    const storageKey = journalStorageKey(scope, key);
    const current = this.#records.get(storageKey);
    if (!current || !scopeMatches(current.scope, scope)) throw storageError();
    const next = mergeRecord(current, update);
    this.#records.set(storageKey, cloneRecord(next));
    return cloneRecord(next);
  }
  /** Scope kayıtlarını terminal policy'ye göre listeler. */
  async list(scope: JournalScopeFilter, options: { readonly includeTerminal?: boolean; readonly nowMs?: number } = {}): Promise<readonly JournalRecord[]> {
    const now = options.nowMs ?? Date.now();
    const result: JournalRecord[] = [];
    for (const [key, record] of this.#records) {
      if (record.expiresAtMs <= now) { this.#records.delete(key); continue; }
      if (!scopeMatches(record.scope, scope)) continue;
      if (!options.includeTerminal && (record.state === "confirmed" || record.state === "rejected")) continue;
      result.push(cloneRecord(record));
    }
    return result.sort((left, right) => left.createdAtMs - right.createdAtMs || left.key.localeCompare(right.key));
  }
  /** Scope'lu tek kaydı siler. */
  async remove(scope: JournalScopeFilter, key: string): Promise<void> { this.#records.delete(journalStorageKey(scope, key)); }
  /** Memory close no-op; interface yaşam döngüsüyle uyumludur. */
  async close(): Promise<void> {}
}

/** Browser Web Locks yoksa kullanılan process-local queue; capability false olarak raporlanır. */
class LocalLockCoordinator implements LockCoordinator {
  readonly #tails = new Map<string, Promise<void>>();
  readonly crossTab = false;
  async runExclusive<T>(name: string, callback: () => Promise<T> | T): Promise<T> {
    const previous = this.#tails.get(name) ?? Promise.resolve();
    let release = (): void => undefined;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.#tails.set(name, current);
    await previous;
    try { return await callback(); }
    finally { release(); if (this.#tails.get(name) === current) this.#tails.delete(name); }
  }
  async close(): Promise<void> { this.#tails.clear(); }
}

/** Web Locks API adapter'ı; lock adı credential değil origin etiketi taşımalıdır. */
class WebLockCoordinator implements LockCoordinator {
  readonly crossTab = true;
  readonly #locks: LockManager;
  constructor(locks: LockManager) { this.#locks = locks; }
  async runExclusive<T>(name: string, callback: () => Promise<T> | T): Promise<T> {
    if (!SAFE_IDENTIFIER.test(name)) throw new CrxError(ErrorKind.Configuration);
    return this.#locks.request(`openplay:${name}`, { mode: "exclusive" }, callback);
  }
  async close(): Promise<void> {}
}

interface StoredJournalRecord {
  readonly storageKey: string;
  readonly key: string;
  readonly scope: JournalScope;
  readonly operation: string;
  readonly schemaVersion: number;
  readonly payloadText: string | null;
  readonly fingerprint: string;
  readonly expectedVersionText?: string;
  readonly recoveryReference?: string;
  readonly state: JournalDeliveryState;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

/** IndexedDB işlemini request ve completion handler'ları kurulmadan başlatır. */
function completeTransaction<T>(
  database: IDBDatabase,
  mode: IDBTransactionMode,
  action: (transaction: IDBTransaction, setResult: (value: T) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let transaction: IDBTransaction;
    try { transaction = database.transaction("commands", mode); } catch { reject(storageError()); return; }
    let result: T | undefined;
    let failed = false;
    const fail = (): void => {
      if (failed) return;
      failed = true;
      reject(storageError());
      try { transaction.abort(); } catch { /* already completed */ }
    };
    transaction.oncomplete = () => { if (!failed) resolve(result as T); };
    transaction.onerror = fail;
    transaction.onabort = fail;
    try { action(transaction, (value) => { result = value; }); } catch { fail(); }
  });
}

/** Kayıtsız/expired fiziksel satırı güvenli JournalRecord'e çevirir. */
function fromStored(record: StoredJournalRecord): JournalRecord {
  try {
    if (!record || typeof record !== "object" || typeof record.payloadText !== "string" && record.payloadText !== null || typeof record.fingerprint !== "string") throw new Error();
    const payload = record.payloadText === null ? null : parseJson(record.payloadText);
    let expectedVersion: bigint | undefined;
    if (record.expectedVersionText !== undefined) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(record.expectedVersionText)) throw new Error();
      expectedVersion = BigInt(record.expectedVersionText);
    }
    const result: JournalRecord = {
      storageKey: record.storageKey,
      key: record.key,
      scope: { ...record.scope },
      operation: record.operation,
      schemaVersion: record.schemaVersion,
      payload,
      fingerprint: record.fingerprint,
      ...(record.recoveryReference === undefined ? {} : { recoveryReference: record.recoveryReference }),
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      state: record.state,
      createdAtMs: record.createdAtMs,
      expiresAtMs: record.expiresAtMs,
    };
    validateJournalRecord(result);
    return result;
  } catch { throw storageError(); }
}

/** IDB'ye secret-free canonical payload olarak yazılacak fiziksel satırı üretir. */
function toStored(record: JournalRecord): StoredJournalRecord {
  validateJournalRecord(record);
  return {
    storageKey: record.storageKey,
    key: record.key,
    scope: { ...record.scope },
    operation: record.operation,
    schemaVersion: record.schemaVersion,
    payloadText: record.payload === null ? null : canonicalJson(record.payload),
    fingerprint: record.fingerprint,
    ...(record.recoveryReference === undefined ? {} : { recoveryReference: record.recoveryReference }),
    ...(record.expectedVersion === undefined ? {} : { expectedVersionText: record.expectedVersion.toString() }),
    state: record.state,
    createdAtMs: record.createdAtMs,
    expiresAtMs: record.expiresAtMs,
  };
}

/** IndexedDB-backed journal; schema/version ve payload byte sınırı factory policy'sidir. */
export class IndexedDbJournalStore implements JournalStore {
  readonly #factory: IDBFactory;
  readonly #databaseName: string;
  #database: IDBDatabase | undefined;
  #opening: Promise<IDBDatabase> | undefined;
  /** IndexedDB factory ve bounded database adıyla store kurar; henüz ağ/DB açmaz. */
  constructor(factory: IDBFactory, databaseName = "openplay-sdk") {
    if (!factory || !SAFE_IDENTIFIER.test(databaseName)) throw new CrxError(ErrorKind.Configuration);
    this.#factory = factory; this.#databaseName = databaseName;
  }
  async #open(): Promise<IDBDatabase> {
    if (this.#database) return this.#database;
    if (!this.#opening) {
      this.#opening = new Promise<IDBDatabase>((resolve, reject) => {
        let request: IDBOpenDBRequest;
        try { request = this.#factory.open(this.#databaseName, 1); } catch { reject(storageError()); return; }
        request.onupgradeneeded = () => {
          const database = request.result;
          if (!database.objectStoreNames.contains("commands")) {
            database.createObjectStore("commands", { keyPath: "storageKey" });
          }
        };
        request.onsuccess = () => { this.#database = request.result; this.#database.onversionchange = () => { this.#database?.close(); this.#database = undefined; }; resolve(request.result); };
        request.onerror = () => reject(storageError());
        request.onblocked = () => reject(storageError());
      }).catch(() => { this.#opening = undefined; throw storageError(); });
    }
    return this.#opening;
  }
  async put(record: JournalRecord): Promise<void> {
    validateJournalRecord(record);
    const database = await this.#open();
    await completeTransaction<void>(database, "readwrite", (transaction, setResult) => {
      const store = transaction.objectStore("commands");
      const request = store.get(record.storageKey);
      request.onsuccess = () => {
        try {
          const existing = request.result as StoredJournalRecord | undefined;
          if (existing) {
            const existingRecord = fromStored(existing);
            if (canonicalRecord(existingRecord) !== canonicalRecord(record)) throw storageError();
          } else store.add(toStored(record));
          setResult(undefined);
        } catch { try { transaction.abort(); } catch { /* completion handler redacts it */ } }
      };
      request.onerror = () => { try { transaction.abort(); } catch { /* completion handler redacts it */ } };
    });
  }
  async get(scope: JournalScopeFilter, key: string): Promise<JournalRecord | null> {
    const database = await this.#open();
    const physical = await completeTransaction<StoredJournalRecord | undefined>(database, "readonly", (transaction, setResult) => {
      const request = transaction.objectStore("commands").get(journalStorageKey(scope, key));
      request.onsuccess = () => setResult(request.result as StoredJournalRecord | undefined);
      request.onerror = () => { try { transaction.abort(); } catch { /* completion handler redacts it */ } };
    });
    if (!physical) return null;
    const record = fromStored(physical as StoredJournalRecord);
    if (record.expiresAtMs <= Date.now()) { await this.remove(scope, key); return null; }
    return cloneRecord(record);
  }
  async update(scope: JournalScopeFilter, key: string, update: JournalUpdate): Promise<JournalRecord> {
    const database = await this.#open();
    const storageKey = journalStorageKey(scope, key);
    const next = await completeTransaction<JournalRecord>(database, "readwrite", (transaction, setResult) => {
      const store = transaction.objectStore("commands");
      const request = store.get(storageKey);
      request.onsuccess = () => {
        try {
          const raw = request.result as StoredJournalRecord | undefined;
          if (!raw) throw storageError();
          const current = fromStored(raw);
          if (current.expiresAtMs <= Date.now() || !scopeMatches(current.scope, scope)) throw storageError();
          const changed = mergeRecord(current, update);
          store.put(toStored(changed));
          setResult(changed);
        } catch {
          try { transaction.abort(); } catch { /* completion handler redacts it */ }
        }
      };
      request.onerror = () => { try { transaction.abort(); } catch { /* completion handler redacts it */ } };
    });
    return cloneRecord(next);
  }
  async list(scope: JournalScopeFilter, options: { readonly includeTerminal?: boolean; readonly nowMs?: number } = {}): Promise<readonly JournalRecord[]> {
    const database = await this.#open();
    const now = options.nowMs ?? Date.now();
    if (!Number.isSafeInteger(now) || now < 0) throw storageError();
    const all = await completeTransaction<readonly JournalRecord[]>(database, "readwrite", (transaction, setResult) => {
      const store = transaction.objectStore("commands");
      const request = store.getAll();
      request.onsuccess = () => {
        try {
          const result: JournalRecord[] = [];
          for (const raw of request.result as StoredJournalRecord[]) {
            const record = fromStored(raw);
            if (record.expiresAtMs <= now) {
              store.delete(record.storageKey);
              continue;
            }
            if (!scopeMatches(record.scope, scope)) continue;
            if (!options.includeTerminal && (record.state === "confirmed" || record.state === "rejected")) continue;
            result.push(cloneRecord(record));
          }
          setResult(result);
        } catch { try { transaction.abort(); } catch { /* completion handler redacts it */ } }
      };
      request.onerror = () => { try { transaction.abort(); } catch { /* completion handler redacts it */ } };
    });
    return [...all].sort((left, right) => left.createdAtMs - right.createdAtMs || left.key.localeCompare(right.key));
  }
  async remove(scope: JournalScopeFilter, key: string): Promise<void> {
    const database = await this.#open();
    await completeTransaction<void>(database, "readwrite", (transaction, setResult) => {
      transaction.objectStore("commands").delete(journalStorageKey(scope, key));
      setResult(undefined);
    });
  }
  async close(): Promise<void> { this.#database?.close(); this.#database = undefined; this.#opening = undefined; }
}

/** Browser adapter; global objeler yalnız bu factory'nin içinde çözülür. */
export function createBrowserAdapter(options: BrowserAdapterOptions = {}): BrowserAdapter {
  const factory = options.indexedDB !== undefined ? options.indexedDB : typeof globalThis !== "undefined" ? globalThis.indexedDB : undefined;
  const selected = options.journal ?? "memory";
  let journal: JournalStore;
  let indexedDb = false;
  if (typeof selected === "object") journal = selected;
  else if (selected === "indexeddb") {
    if (!factory) {
      if (!options.allowMemoryFallback) throw storageError();
      journal = new MemoryJournalStore();
    } else { journal = new IndexedDbJournalStore(factory, options.databaseName); indexedDb = true; }
  } else journal = new MemoryJournalStore();

  const selectedNavigator = options.navigator !== undefined
    ? options.navigator
    : typeof globalThis !== "undefined" && "navigator" in globalThis
      ? globalThis.navigator
      : undefined;
  const locks = selectedNavigator?.locks
    ? new WebLockCoordinator(selectedNavigator.locks)
    : new LocalLockCoordinator();
  const Channel = options.BroadcastChannel !== undefined ? options.BroadcastChannel : typeof globalThis !== "undefined" ? globalThis.BroadcastChannel : undefined;
  let channel: BroadcastChannel | undefined;
  const listeners = new Set<(event: BrowserCoordinationEvent) => void>();
  if (Channel) {
    try {
      channel = new Channel("openplay-sdk-coordination");
      channel.onmessage = (message: MessageEvent<unknown>) => {
        const data = message.data;
        if (!data || typeof data !== "object") return;
        const candidate = data as { type?: unknown; generation?: unknown };
        if (candidate.type !== "scopeInvalidated" || typeof candidate.generation !== "bigint" || candidate.generation < 0n || candidate.generation > MAX_I64) return;
        for (const listener of [...listeners]) {
          try { listener({ type: "scopeInvalidated", generation: candidate.generation }); } catch { /* one tab listener cannot stop the channel */ }
        }
      };
    } catch { channel = undefined; }
  }
  const adapter: BrowserAdapter = {
    journal,
    locks,
    capabilities: { indexedDb, crossTabLocks: locks.crossTab, broadcast: channel !== undefined },
    publish(event) {
      if (event.type !== "scopeInvalidated" || typeof event.generation !== "bigint" || event.generation < 0n || event.generation > MAX_I64) throw new CrxError(ErrorKind.Configuration);
      try { channel?.postMessage(event); } catch { /* Broadcast failure is observable through capability, never a credential failure. */ }
      for (const listener of [...listeners]) {
        try { listener(event); } catch { /* one tab listener cannot stop local auth fencing */ }
      }
    },
    subscribe(listener) {
      if (typeof listener !== "function") throw new CrxError(ErrorKind.Configuration);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async dispose() {
      listeners.clear();
      channel?.close(); channel = undefined;
      await journal.close?.();
      await locks.close?.();
    },
  };
  return adapter;
}

/** İki scope'un aynı actor/pin lane'inde olup olmadığını karşılaştırır. */
function scopeMatches(scope: JournalScope, filter: JournalScopeFilter): boolean {
  return scope.origin === filter.origin && scope.environmentId === filter.environmentId && scope.playerId === filter.playerId &&
    scope.pluginId === filter.pluginId && scope.schemaHash === filter.schemaHash && (filter.resource === undefined || scope.resource === filter.resource);
}

/** Journal record'ünü payload'ı güvenli copy ile ayrıştırarak dışarı verir. */
function cloneRecord(record: JournalRecord): JournalRecord {
  return {
    ...record,
    scope: { ...record.scope },
    payload: record.payload === null ? null : copyJson(record.payload),
  };
}

/** Journal immutable eşitliği; sıraya değil canonical data'ya bakar. */
function canonicalRecord(record: JournalRecord): string {
  return canonicalJson({
    storageKey: record.storageKey,
    key: record.key,
    scope: record.scope as unknown as JsonValue,
    operation: record.operation,
    schemaVersion: record.schemaVersion,
    payload: record.payload,
    fingerprint: record.fingerprint,
    recoveryReference: record.recoveryReference ?? null,
    expectedVersion: record.expectedVersion ?? null,
  });
}

/** Storage katmanındaki ham hatayı güvenli CrxError'a çevirir. */
function storageError(): CrxError { return new CrxError(ErrorKind.Storage); }
