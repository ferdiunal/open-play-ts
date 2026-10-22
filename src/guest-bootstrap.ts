/**
 * Misafir bootstrap yeteneğinin (capability) istemci tarafında saklanması.
 *
 * **Neden var:** Misafir kimliği, istemcinin ürettiği 32 baytlık bootstrap sırrının sunucuda
 * SHA-256 özetiyle eşlenmesine dayanır. Sır her `signInGuest` çağrısında yeniden üretilirse
 * kaybedilen oturum (çerez silindi, süre doldu) her seferinde yeni bir oyuncu doğurur. Sır
 * saklanıp yeniden sunulursa dönen misafir aynı oyuncuya ulaşır (SPEC-0372, Open Play SPEC-0159 K8g).
 * **Kapsam:** Saklama arayüzü (`GuestBootstrapStore`), bellek ve tarayıcı (`localStorage`)
 * uygulamaları ve `PlayerClient`'ın kullandığı hata-yutan `GuestBootstrapVault`. Oturum açma
 * mantığı (`signInGuest`, temizlik kancaları) `player.ts`'tedir; bu modül ona bağlı değildir.
 * **Sahip olduğu tipler:** `GuestBootstrapScope`, `GuestBootstrapStore`, `GuestBootstrapVault`.
 *
 * Ham sır yalnız bu modülün özel alanlarında ve saklama arka ucunda yaşar; `SessionState`,
 * `CrxError`, JSON ve `util.inspect` çıktısına hiçbir yoldan girmez (SPEC-0372, Open Play SPEC-0159 Invariant 15).
 */

import { CrxError, ErrorKind } from "./error.js";

/** Sunucunun kabul ettiği tek biçim: 32 CSPRNG baytın 64 küçük harf hex gösterimi. */
const BOOTSTRAP_TOKEN = /^[0-9a-f]{64}$/;

/** Tarayıcı deposundaki anahtarın öneki; sürüm eki biçim değişirse eski kayıtları yok saymayı sağlar. */
const STORAGE_KEY_PREFIX = "crx-guest-bootstrap:v1:";

/** Bir değerin ya kendisi ya da onu çözen `Promise` olması. */
type MaybePromise<T> = T | Promise<T>;

/**
 * Bootstrap sırrının ait olduğu ölçek: sır yalnız aynı API kökünde ve aynı ortamda geçerlidir.
 *
 * **Neden yazıldı:** Bir tarayıcı birden çok ortamla (production/staging) konuşabilir; farklı
 * ortamın sırrı sunucuda tanınmaz ve yanlışlıkla sızmamalıdır.
 */
export interface GuestBootstrapScope {
  /** API kökünün origin'i (`https://api.example.test`); yol ve sorgu içermez. */
  readonly origin: string;
  /** Ortam (tenant) kimliği; UUID dizgesi. */
  readonly environmentId: string;
}

/**
 * Misafir bootstrap sırrını kalıcılaştıran depo sözleşmesi.
 *
 * **Neden yazıldı:** Varsayılan tarayıcı deposu `localStorage`'dır; React Native, Electron ya da
 * sunucu tarafı oyunlar kendi güvenli deposunu (Keychain, IndexedDB, dosya) verebilmelidir.
 * **Sözleşme:** Üç metot da senkron ya da `Promise` döndürebilir; hata fırlatabilir (SDK yutar ve
 * o istemci için belleğe düşer). Depo yalnız verilen ölçek için tek bir sır tutar; `get`
 * bilinmeyen ölçek için `null`/`undefined` döndürür. Sır uygulamanın JS'inden okunabilir bir
 * yetenektir: kayıtlı hesaba geçildiğinde (e-posta girişi/kaydı, `logout`) SDK `clear` çağırır.
 */
export interface GuestBootstrapStore {
  /**
   * Ölçek için saklı sırrı okur.
   *
   * # Parametreler
   * - `scope: GuestBootstrapScope` — origin + ortam kimliği.
   *
   * # Dönüş
   * - `string | null | undefined` — saklı sır; yoksa `null`/`undefined`. Biçimi bozuk değer yok sayılır.
   */
  get(scope: GuestBootstrapScope): MaybePromise<string | null | undefined>;
  /**
   * Ölçek için sırrı yazar (varsa üzerine).
   *
   * # Parametreler
   * - `scope: GuestBootstrapScope` — origin + ortam kimliği.
   * - `token: string` — 64 küçük harf hex bootstrap sırrı.
   */
  set(scope: GuestBootstrapScope, token: string): MaybePromise<void>;
  /**
   * Ölçek için saklı sırrı siler; sır yoksa hata vermez.
   *
   * # Parametreler
   * - `scope: GuestBootstrapScope` — origin + ortam kimliği.
   */
  clear(scope: GuestBootstrapScope): MaybePromise<void>;
}

/** `localStorage`'ın SDK'nın kullandığı dar yüzeyi (test edilebilirlik için enjekte edilebilir). */
export interface GuestBootstrapStorageLike {
  /** Anahtarın değerini döndürür; yoksa `null`. */
  getItem(key: string): string | null;
  /** Anahtara değer yazar; kota/izin hatasında fırlatabilir. */
  setItem(key: string, value: string): void;
  /** Anahtarı siler. */
  removeItem(key: string): void;
}

/** Ölçekten depo anahtarı üretir; ayraç `\n` origin/ortam kimliğinde bulunamaz. */
function scopeKey(scope: GuestBootstrapScope): string {
  return `${scope.origin}\n${scope.environmentId}`;
}

/** Süreç-yerel, `Map` tabanlı depo; SSR/Node varsayılanı ve tarayıcı deposu erişilemezken yedektir. */
class MemoryGuestBootstrapStore implements GuestBootstrapStore {
  readonly #tokens = new Map<string, string>();
  get(scope: GuestBootstrapScope): string | undefined { return this.#tokens.get(scopeKey(scope)); }
  set(scope: GuestBootstrapScope, token: string): void { this.#tokens.set(scopeKey(scope), token); }
  clear(scope: GuestBootstrapScope): void { this.#tokens.delete(scopeKey(scope)); }
}

/**
 * Bellek tabanlı depo üretir; her çağrı kendi içinde yalıtılmış yeni bir depodur.
 *
 * **Neden yazıldı:** SSR/Node'da kalıcı depo yoktur; birden çok `PlayerClient` aynı süreçte aynı
 * misafiri paylaşacaksa aynı depo örneği `guestBootstrap` seçeneğine verilir. Testlerde de
 * istemciler arası sızıntıyı önler.
 *
 * # Dönüş
 * - `GuestBootstrapStore` — süreç ömrü boyunca sırrı tutan depo; ham sır özel alandadır.
 */
export function createMemoryGuestBootstrapStore(): GuestBootstrapStore {
  return new MemoryGuestBootstrapStore();
}

/** `localStorage` (ya da verilen benzeri) üzerinde çalışan depo; hataları çağırana bırakır. */
class StorageGuestBootstrapStore implements GuestBootstrapStore {
  readonly #storage: GuestBootstrapStorageLike;
  constructor(storage: GuestBootstrapStorageLike) { this.#storage = storage; }
  get(scope: GuestBootstrapScope): string | null { return this.#storage.getItem(storageKey(scope)); }
  set(scope: GuestBootstrapScope, token: string): void { this.#storage.setItem(storageKey(scope), token); }
  clear(scope: GuestBootstrapScope): void { this.#storage.removeItem(storageKey(scope)); }
}

/** Tarayıcı deposundaki anahtar: sürümlü önek + origin + ortam kimliği. */
function storageKey(scope: GuestBootstrapScope): string {
  return `${STORAGE_KEY_PREFIX}${scope.origin}:${scope.environmentId}`;
}

/**
 * Tarayıcı `localStorage`'ı üzerinde çalışan depo üretir.
 *
 * **Neden yazıldı:** Varsayılan depo budur; açıkça kurmak isteyen (ör. özel bir `Storage` ya da
 * `sessionStorage` veren) uygulama için de dışa açıktır.
 * **Kullanım:** Depo `getItem`/`setItem`/`removeItem` hatalarını yutmaz; SDK bu hatalarda o istemci
 * için belleğe düşer (`GuestBootstrapVault`).
 *
 * # Parametreler
 * - `storage: GuestBootstrapStorageLike` — `localStorage` benzeri anahtar-değer deposu.
 *
 * # Dönüş
 * - `GuestBootstrapStore` — anahtarı `crx-guest-bootstrap:v1:<origin>:<environmentId>` olan depo.
 */
export function createStorageGuestBootstrapStore(storage: GuestBootstrapStorageLike): GuestBootstrapStore {
  return new StorageGuestBootstrapStore(storage);
}

/**
 * Ortamdaki `localStorage`'ı güvenle bulur; SSR/Node'da, gizli pencerede ya da izin reddinde `undefined`.
 *
 * **Neden yazıldı:** `globalThis.localStorage` erişimi bazı ortamlarda (Safari çerez engeli,
 * sandbox iframe, Node bayraksız) fırlatır ya da yarım bir nesne döndürür; SDK bunda çökmemelidir.
 *
 * # Dönüş
 * - `GuestBootstrapStorageLike | undefined` — üç metodu da işlev olan depo; aksi halde `undefined`.
 */
function ambientStorage(): GuestBootstrapStorageLike | undefined {
  try {
    const candidate = (globalThis as { localStorage?: Partial<GuestBootstrapStorageLike> | null }).localStorage;
    if (candidate && typeof candidate.getItem === "function" && typeof candidate.setItem === "function" && typeof candidate.removeItem === "function") {
      return candidate as GuestBootstrapStorageLike;
    }
  } catch { /* erişilemez: bellek deposuna düşülür */ }
  return undefined;
}

/**
 * Varsayılan depoyu seçer: tarayıcıda `localStorage`, aksi halde bellek.
 *
 * # Dönüş
 * - `GuestBootstrapStore` — erişilebilir `localStorage` varsa onun deposu, yoksa yeni bellek deposu.
 */
function createDefaultStore(): GuestBootstrapStore {
  const storage = ambientStorage();
  return storage === undefined ? new MemoryGuestBootstrapStore() : new StorageGuestBootstrapStore(storage);
}

/** Depodan okunan değerin sunucunun kabul ettiği biçimde olup olmadığını denetler. */
export function isGuestBootstrapToken(value: unknown): value is string {
  return typeof value === "string" && BOOTSTRAP_TOKEN.test(value);
}

/**
 * Yeni bir bootstrap sırrı üretir: 32 CSPRNG baytın 64 küçük harf hex gösterimi.
 *
 * # Dönüş
 * - `string` — sunucunun `validate_bootstrap_token` kuralına uyan sır.
 *
 * # Hatalar
 * - `CrxError(Configuration)` — ortamda `crypto.getRandomValues` yoksa.
 */
export function createGuestBootstrapToken(): string {
  const source = globalThis.crypto;
  if (!source || typeof source.getRandomValues !== "function") throw new CrxError(ErrorKind.Configuration);
  const bytes = new Uint8Array(32);
  source.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

/** `acquire` sonucu: sunucuya gönderilecek sır ve onun önceden saklı olup olmadığı. */
export interface AcquiredGuestBootstrap {
  /** Gönderilecek bootstrap sırrı; yalnız çağıran bunu istek gövdesine koyar. */
  readonly token: string;
  /** `true` ise sır depodan geldi (daha önce sunulmuş olabilir); `false` ise bu çağrıda üretildi. */
  readonly stored: boolean;
}

/**
 * Seçilen depoyu hata-yutan, sıralı ve ölçekli tek bir yüzeye saran sahip.
 *
 * **Neden yazıldı:** `PlayerClient` depo hatalarında oturum açmayı kesmemeli; asenkron özel
 * depolarda `clear` ile hemen ardından gelen `get` birbirini geçmemeli; `guestBootstrap: false`
 * hiç saklamamalıdır. Bu üç davranış tek yerde, `player.ts`'ten bağımsız durur (SPEC-0372, K8g).
 * **Davranış:** Tüm işlemler tek bir söz zincirinde sıralanır. Depo herhangi bir işlemde
 * fırlatırsa sahip o istemcinin ömrü boyunca belleğe düşer (bayatlamış sırrı depodan yeniden
 * okumamak için `clear` hatası da düşürür). `enabled === false` iken hiçbir şey saklanmaz: her
 * `acquire` yeni sır üretir.
 */
export class GuestBootstrapVault {
  readonly #scope: GuestBootstrapScope;
  readonly #enabled: boolean;
  readonly #store: GuestBootstrapStore;
  readonly #memory = new MemoryGuestBootstrapStore();
  #degraded = false;
  #queue: Promise<void> = Promise.resolve();

  /**
   * Seçeneği doğrulayıp sahibi kurar; ağ ya da depo erişimi yapmaz.
   *
   * # Parametreler
   * - `option: false | GuestBootstrapStore | undefined` — `false` saklamayı kapatır, `undefined`
   *   varsayılan depoyu (tarayıcıda `localStorage`, aksi halde bellek) seçer, nesne özel depodur.
   * - `scope: GuestBootstrapScope` — origin + ortam kimliği.
   *
   * # Hatalar
   * - `CrxError(Configuration)` — `option` bool/`undefined` değil ve üç metodu da işlev değilse.
   */
  constructor(option: false | GuestBootstrapStore | undefined, scope: GuestBootstrapScope) {
    this.#scope = { origin: scope.origin, environmentId: scope.environmentId };
    if (option === false) {
      this.#enabled = false;
      this.#store = this.#memory;
      return;
    }
    this.#enabled = true;
    if (option === undefined) {
      this.#store = createDefaultStore();
      return;
    }
    if (!option || typeof option !== "object" || typeof option.get !== "function" || typeof option.set !== "function" || typeof option.clear !== "function") {
      throw new CrxError(ErrorKind.Configuration);
    }
    this.#store = option;
  }

  /**
   * Gönderilecek sırrı verir; yoksa üretir ve **istekten önce** depoya yazar.
   *
   * **Neden yazıldı:** Yanıtı kaybolan bir istekte bir sonraki çağrı aynı sırrı yeniden sunar ve
   * aynı oyuncuya ulaşır; yazım istekten sonra olsaydı kayıp yanıt yeni oyuncu doğururdu.
   *
   * # Dönüş
   * - `AcquiredGuestBootstrap` — sır ve depodan gelip gelmediği.
   *
   * # Hatalar
   * - `CrxError(Configuration)` — saklı sır yok ve ortamda `crypto.getRandomValues` yoksa.
   */
  acquire(): Promise<AcquiredGuestBootstrap> {
    return this.#run(async () => {
      if (!this.#enabled) return { token: createGuestBootstrapToken(), stored: false };
      const existing = await this.#read();
      if (existing !== null) return { token: existing, stored: true };
      const token = createGuestBootstrapToken();
      await this.#write(token);
      return { token, stored: false };
    });
  }

  /**
   * Saklı sırrı siler, yenisini üretir ve istekten önce yazar (sunucu eskisini reddetti).
   *
   * # Dönüş
   * - `string` — yeni, henüz sunulmamış sır.
   *
   * # Hatalar
   * - `CrxError(Configuration)` — ortamda `crypto.getRandomValues` yoksa.
   */
  rotate(): Promise<string> {
    return this.#run(async () => {
      const token = createGuestBootstrapToken();
      if (!this.#enabled) return token;
      await this.#discard();
      await this.#write(token);
      return token;
    });
  }

  /** Saklı sırrı siler; hiçbir durumda reddetmez (depo hatası belleğe düşürür). */
  clear(): Promise<void> {
    return this.#run(async () => { if (this.#enabled) await this.#discard(); });
  }

  /** İşlemi önceki işlemlerin ardına ekler; zincir hiçbir zaman reddedilmez. */
  #run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    this.#queue = result.then(() => undefined, () => undefined);
    return result;
  }

  /** Geçerli arka uç: bozulmamışsa depo, aksi halde bellek. */
  #backend(): GuestBootstrapStore { return this.#degraded ? this.#memory : this.#store; }

  /** Saklı sırrı okur; biçimi bozuk ya da hatalı okuma `null` sayılır (hata belleğe düşürür). */
  async #read(): Promise<string | null> {
    try {
      const value = await this.#backend().get(this.#scope);
      return isGuestBootstrapToken(value) ? value : null;
    } catch {
      this.#degraded = true;
      return null;
    }
  }

  /** Sırrı yazar; depo hatasında belleğe düşer ve sırrı orada tutar. */
  async #write(token: string): Promise<void> {
    if (!this.#degraded) {
      try { await this.#store.set(this.#scope, token); return; } catch { this.#degraded = true; }
    }
    this.#memory.set(this.#scope, token);
  }

  /** Bellekten ve (bozulmadıysa) depodan siler; depo silinemezse bayat sır okunmasın diye belleğe düşer. */
  async #discard(): Promise<void> {
    this.#memory.clear(this.#scope);
    if (this.#degraded) return;
    try { await this.#store.clear(this.#scope); } catch { this.#degraded = true; }
  }
}
