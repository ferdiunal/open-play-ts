/**
 * Misafir bootstrap yeteneğinin (capability) istemci tarafında saklanması.
 *
 * **Neden var:** Misafir kimliği, istemcinin ürettiği 32 baytlık bootstrap sırrının sunucuda
 * SHA-256 özetiyle eşlenmesine dayanır. Sır her `signInGuest` çağrısında yeniden üretilirse
 * kaybedilen oturum (çerez silindi, süre doldu) her seferinde yeni bir oyuncu doğurur. Sır
 * saklanıp yeniden sunulursa dönen misafir aynı oyuncuya ulaşır.
 * **Kapsam:** Saklama arayüzü (`GuestBootstrapStore`), bellek ve tarayıcı (`localStorage`)
 * uygulamaları ve `PlayerClient`'ın kullandığı hata-yutan `GuestBootstrapVault`. Oturum açma
 * mantığı (`signInGuest`, temizlik kancaları) `player.ts`'tedir; bu modül ona bağlı değildir.
 * **Sahip olduğu tipler:** `GuestBootstrapScope`, `GuestBootstrapStore`, `GuestBootstrapVault`.
 *
 * Ham sır yalnız bu modülün özel alanlarında ve saklama arka ucunda yaşar; `SessionState`,
 * `CrxError`, JSON ve `util.inspect` çıktısına hiçbir yoldan girmez.
 * Asenkron bir depo hiç yanıt vermese de oturum açma kilitlenmez: her depo işlemi `STORE_TIMEOUT_MS` ile
 * yarıştırılır, aşımda sahip o istemci için belleğe düşer.
 */

import { CrxError, ErrorKind } from "./error.js";

/** Sunucunun kabul ettiği tek biçim: 32 CSPRNG baytın 64 küçük harf hex gösterimi. */
const BOOTSTRAP_TOKEN = /^[0-9a-f]{64}$/;

/** Tarayıcı deposundaki anahtarın öneki; sürüm eki biçim değişirse eski kayıtları yok saymayı sağlar. */
const STORAGE_KEY_PREFIX = "crx-guest-bootstrap:v1:";

/**
 * Asenkron bir depo işleminin en çok bekleneceği süre (ms); aşımda sahip belleğe düşer.
 *
 * **Neden yazıldı:** Çözülmeyen bir `get` (kilitlenen Keychain/IndexedDB) `signInGuest`'i süresiz
 * bekletirdi; 3 sn, sağlıklı bir yerel deponun çok üstünde ve oyuncunun sabredeceği sürenin altındadır.
 */
const STORE_TIMEOUT_MS = 3_000;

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
  /** The profile of the client, only when the game set one. A custom store must keep profiles apart. */
  readonly profile?: string;
}

/**
 * Misafir bootstrap sırrını kalıcılaştıran depo sözleşmesi.
 *
 * **Neden yazıldı:** Varsayılan tarayıcı deposu `localStorage`'dır; React Native, Electron ya da
 * sunucu tarafı oyunlar kendi güvenli deposunu (Keychain, IndexedDB, dosya) verebilmelidir.
 * **Sözleşme:** Üç metot da senkron ya da `Promise` döndürebilir; hata fırlatabilir (SDK yutar ve
 * o istemci için belleğe düşer). Depo yalnız verilen ölçek için tek bir sır tutar; `get`
 * bilinmeyen ölçek için `null`/`undefined` döndürür. Sır uygulamanın JS'inden okunabilir bir
 * yetenektir: kayıtlı hesaba geçildiğinde (`isGuest: false` oturum, `logout`) SDK `clear` çağırır.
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
  return `${scope.origin}\n${scope.environmentId}${scope.profile === undefined ? "" : `\n${scope.profile}`}`;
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
  const key = `${STORAGE_KEY_PREFIX}${scope.origin}:${scope.environmentId}`;
  return scope.profile === undefined ? key : `${key}:${scope.profile}`;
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
 * Pencere olmayan ortamlarda (SSR) süreç genelinde paylaşılan bir `localStorage` oyuncular arasında
 * sızıntıya yol açacağından hiç kullanılmaz.
 *
 * # Dönüş
 * - `GuestBootstrapStorageLike | undefined` — pencere bağlamında üç metodu da işlev olan depo; aksi halde `undefined`.
 */
function ambientStorage(): GuestBootstrapStorageLike | undefined {
  try {
    // Yalnız bir pencere bağlamı oyuncuya ait tarayıcı profilidir. Sunucu çalışma zamanları (Node
    // `--localstorage-file`, Deno) süreç genelinde paylaşılan bir `localStorage` sunabilir: orada sır
    // başka oyuncuların istemcilerine sızar, bu yüzden SSR'de ortam deposu kullanılmaz.
    if (typeof (globalThis as { window?: unknown }).window === "undefined") return undefined;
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
 * hiç saklamamalıdır. Bu üç davranış tek yerde, `player.ts`'ten bağımsız durur (K8g).
 * **Davranış:** Tüm işlemler tek bir söz zincirinde sıralanır. Depo herhangi bir işlemde
 * fırlatırsa ya da `STORE_TIMEOUT_MS` içinde yanıt vermezse sahip o istemcinin ömrü boyunca belleğe
 * düşer (bayatlamış sırrı depodan yeniden okumamak için `clear` hatası da düşürür). `enabled === false`
 * iken hiçbir şey saklanmaz: her `acquire` yeni sır üretir. Ortam kimliği küçük harfe çevrilir: kimlik
 * UUID'si büyük harfle verilse de aynı oyuncu aynı depo girdisini görür.
 */
export class GuestBootstrapVault {
  readonly #scope: GuestBootstrapScope;
  readonly #enabled: boolean;
  readonly #store: GuestBootstrapStore;
  readonly #memory = new MemoryGuestBootstrapStore();
  readonly #storeTimeoutMs: number;
  #degraded = false;
  #queue: Promise<void> = Promise.resolve();

  /**
   * Seçeneği doğrulayıp sahibi kurar; ağ ya da depo erişimi yapmaz.
   *
   * # Parametreler
   * - `option: false | GuestBootstrapStore | undefined` — `false` saklamayı kapatır, `undefined`
   *   varsayılan depoyu (tarayıcıda `localStorage`, aksi halde bellek) seçer, nesne özel depodur.
   * - `scope: GuestBootstrapScope` — origin + ortam kimliği (kimlik küçük harfe çevrilerek saklanır).
   * - `storeTimeoutMs: number` — bir depo işleminin en çok bekleneceği süre; varsayılan `STORE_TIMEOUT_MS`
   *   (testler kısaltır).
   *
   * # Hatalar
   * - `CrxError(Configuration)` — `option` bool/`undefined` değil ve üç metodu da işlev değilse.
   */
  constructor(option: false | GuestBootstrapStore | undefined, scope: GuestBootstrapScope, storeTimeoutMs: number = STORE_TIMEOUT_MS) {
    this.#scope = { origin: scope.origin, environmentId: scope.environmentId.toLowerCase(), ...(scope.profile === undefined ? {} : { profile: scope.profile }) };
    this.#storeTimeoutMs = storeTimeoutMs;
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
   * Reddedilen sırrı karşılaştır-ve-değiştir ile döndürür: yenisini üretir, istekten önce yazar.
   *
   * **Neden yazıldı:** İki sekme aynı eski sırrı sunup ikisi de reddedilirse her biri kendi sırrını
   * üretseydi iki ayrı misafir doğardı. Sıranın içinde depo yeniden okunur; saklı değer reddedilenden
   * farklıysa başka bir sekme çoktan döndürmüştür ve o değer olduğu gibi kullanılır (tek misafir).
   * Karşılaştırma sıra içinde yapılır, ama depo tek bir atomik işlem sunmadığından iki sekmenin aynı
   * anda okuyup yazdığı dar pencere kalır; bu en iyi çabadır.
   *
   * # Parametreler
   * - `rejected: string` — sunucunun reddettiği, depodan gelmiş sır.
   *
   * # Dönüş
   * - `string` — yeniden denenecek sır: başka bir sekmenin döndürdüğü geçerli değer ya da yeni, henüz
   *   sunulmamış sır.
   *
   * # Hatalar
   * - `CrxError(Configuration)` — yeni sır gerekiyor ve ortamda `crypto.getRandomValues` yoksa.
   */
  rotate(rejected: string): Promise<string> {
    return this.#run(async () => {
      if (!this.#enabled) return createGuestBootstrapToken();
      const current = await this.#read();
      if (current !== null && current !== rejected) return current;
      const token = createGuestBootstrapToken();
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

  /**
   * Depo işlemini çağırır; asenkron sonuç `storeTimeoutMs` ile yarıştırılır.
   *
   * **Neden yazıldı:** Çözülmeyen bir depo sıradaki tüm işlemleri (ve `signInGuest`'i) süresiz bekletirdi.
   * Senkron sonuçta zamanlayıcı kurulmaz. Aşımda reddeder; çağıran bunu depo hatası sayıp belleğe düşer,
   * geç gelen sonuç yok sayılır.
   *
   * # Parametreler
   * - `operation: () => MaybePromise<T>` — deponun tek bir çağrısı; senkron fırlatma çağırana geçer.
   *
   * # Hatalar
   * - `Error` — işlem süre içinde bitmediyse ya da depo reddettiyse.
   */
  async #bounded<T>(operation: () => MaybePromise<T>): Promise<T> {
    const result = operation();
    if (typeof (result as { then?: unknown } | null)?.then !== "function") return result as T;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("guest bootstrap store timed out")), this.#storeTimeoutMs);
      (result as Promise<T>).then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error: unknown) => { clearTimeout(timer); reject(error); },
      );
    });
  }

  /** Saklı sırrı okur; biçimi bozuk, hatalı ya da zaman aşımlı okuma `null` sayılır (hata belleğe düşürür). */
  async #read(): Promise<string | null> {
    try {
      const backend = this.#backend();
      const value = await this.#bounded(() => backend.get(this.#scope));
      return isGuestBootstrapToken(value) ? value : null;
    } catch {
      this.#degraded = true;
      return null;
    }
  }

  /** Sırrı yazar; depo hatasında ya da zaman aşımında belleğe düşer ve sırrı orada tutar. */
  async #write(token: string): Promise<void> {
    if (!this.#degraded) {
      try { await this.#bounded(() => this.#store.set(this.#scope, token)); return; } catch { this.#degraded = true; }
    }
    this.#memory.set(this.#scope, token);
  }

  /** Bellekten ve (bozulmadıysa) depodan siler; depo silinemezse bayat sır okunmasın diye belleğe düşer. */
  async #discard(): Promise<void> {
    this.#memory.clear(this.#scope);
    if (this.#degraded) return;
    try { await this.#bounded(() => this.#store.clear(this.#scope)); } catch { this.#degraded = true; }
  }
}
