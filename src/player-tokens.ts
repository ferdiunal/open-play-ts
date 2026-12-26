/**
 * Jeton kipinde oyuncu oturum jetonlarının istemci tarafında saklanması.
 *
 * **Neden var:** Oyun müşterinin kendi alan adında, oyuncu API'si stüdyonun adresindedir: iki taraf farklı
 * site olduğundan `SameSite` çerez gitmez. Jeton kipi oturumu çerez yerine `Authorization: Bearer` ile taşır; bunun için
 * sunucunun giriş yanıtında verdiği oturum ve yenileme jetonlarının sayfa yenilemesinden sonra da bulunması gerekir.
 * **Kapsam:** Depo arayüzü (`PlayerTokenStorage`), ortam `localStorage` seçimi, ölçekli anahtar üretimi ve `PlayerClient`'ın
 * kullandığı hata-yutan `PlayerTokenVault` (bellek yedeği dahil). Hangi yanıtın jetonları yazdığı, 401'de yenileme ve
 * çıkışta silme `player.ts`'tedir.
 * **Sahip olduğu tipler:** `PlayerTokenStorage`, `PlayerTokenSet`, `PlayerTokenVault`.
 *
 * Ham jetonlar yalnız bu modülün özel alanlarında ve saklama arka ucunda yaşar; `SessionState`, `CrxError`, günlük, JSON ve
 * `util.inspect` çıktısına hiçbir yoldan girmez. Yalnız oturum ve yenileme jetonu saklanır: oyun sunucuları için üretilen
 * kısa ömürlü erişim jetonu (`access_token`) SDK'nın bir yüzeyi değildir.
 */

import { CrxError, ErrorKind } from "./error.js";

/** Tarayıcı deposundaki anahtarın öneki; sürüm eki biçim değişirse eski kayıtları yok saymayı sağlar. */
const STORAGE_KEY_PREFIX = "crx-player-tokens:v1:";

/** Bir jetonun kabul edilen biçimi: yazdırılabilir ASCII, 1..4096 karakter (`player.ts` `SAFE_TOKEN` ile aynı küme). */
const SAFE_TOKEN = /^[\x21-\x7e]{1,4096}$/;

/**
 * Jeton deposunun SDK'nın kullandığı dar yüzeyi; `localStorage` ve `sessionStorage` doğrudan uyar.
 *
 * **Neden yazıldı:** Varsayılan depo tarayıcıda `localStorage`'dır; Electron, React Native ya da sunucu tarafı oyunlar kendi
 * güvenli deposunu (Keychain, şifreli dosya) verebilmelidir. Senkron olması bilinçlidir: 401'de yenileme ve yeniden deneme,
 * iki çağrının aynı yenileme jetonunu harcamaması için jetonu anında görmek zorundadır. Asenkron bir depo (AsyncStorage)
 * uygulamanın kendi bellek önbelleğiyle sarılır.
 * **Sözleşme:** Üç metot da hata fırlatabilir (SDK yutar ve o istemci için belleğe düşer). Anahtar SDK'nın ürettiği
 * opaque metindir; depo değeri yorumlamamalıdır. Depodaki değer uygulamanın JS'inden okunabilir bir yetenektir (capability):
 * aynı origin'deki bir XSS oturumu çalabilir.
 */
export interface PlayerTokenStorage {
  /** Anahtarın değerini döndürür; yoksa `null`. */
  getItem(key: string): string | null;
  /** Anahtara değer yazar (varsa üzerine); kota/izin hatasında fırlatabilir. */
  setItem(key: string, value: string): void;
  /** Anahtarı siler; anahtar yoksa hata vermez. */
  removeItem(key: string): void;
}

/** Saklanan jeton çifti; ikisi de varsa oturum vardır. */
export interface PlayerTokenSet {
  /** `Authorization: Bearer` ile gönderilen opaque oturum jetonu. */
  readonly sessionToken: string;
  /** Yalnız `POST /v1/auth/refresh` ve `POST /v1/auth/logout` gövdesinde sunulan yenileme jetonu. */
  readonly refreshToken: string;
}

/**
 * Jeton deposu için ölçekli anahtar üretir: sürümlü önek + API kökü + küçük harfli ortam kimliği.
 *
 * **Neden yazıldı:** Bir tarayıcı birden çok ortamla (production/staging) ve birden çok stüdyo köküyle konuşabilir; bir
 * ortamın jetonu başka ortamın istekleriyle gönderilmemelidir. Kök, yol önekini de içerir (`/api`, `/api/<kısa ad>`).
 *
 * # Parametreler
 * - `root: string` — doğrulanmış, sonda `/` olmayan API kökü.
 * - `environmentId: string` — ortam kimliği (UUID dizgesi).
 * - `profile: string | undefined` — verilirse aynı makinedeki ikinci kopyayı ayıran ek; verilmezse anahtar değişmez.
 *
 * # Dönüş
 * - `string` — `crx-player-tokens:v1:<kök>:<ortam>[:<profil>]` biçiminde depo anahtarı.
 */
export function playerTokenStorageKey(root: string, environmentId: string, profile?: string): string {
  return `${STORAGE_KEY_PREFIX}${root}:${environmentId.toLowerCase()}${profile === undefined ? "" : `:${profile}`}`;
}

/** Bir nesnenin üç depo metodunu da işlev olarak taşıyıp taşımadığını denetler. */
function isStorageLike(value: unknown): value is PlayerTokenStorage {
  const candidate = value as Partial<PlayerTokenStorage> | null | undefined;
  return candidate !== null && candidate !== undefined && typeof candidate.getItem === "function" &&
    typeof candidate.setItem === "function" && typeof candidate.removeItem === "function";
}

/**
 * Ortamdaki `localStorage`'ı güvenle bulur; SSR/Node'da, gizli pencerede ya da izin reddinde `undefined`.
 *
 * **Neden yazıldı:** `globalThis.localStorage` erişimi bazı ortamlarda (Safari çerez engeli, sandbox iframe) fırlatır ya da
 * yarım nesne döndürür. Pencere olmayan ortamlarda (Node `--localstorage-file`, Deno) süreç genelinde paylaşılan bir depo
 * oyuncuların jetonlarını birbirine sızdırır; bu yüzden yalnız pencere bağlamında kullanılır (`guest-bootstrap.ts` ile aynı kural).
 *
 * # Dönüş
 * - `PlayerTokenStorage | undefined` — pencere bağlamında üç metodu da işlev olan depo; aksi halde `undefined`.
 */
function ambientLocalStorage(): PlayerTokenStorage | undefined {
  try {
    if (typeof (globalThis as { window?: unknown }).window === "undefined") return undefined;
    const candidate = (globalThis as { localStorage?: unknown }).localStorage;
    if (isStorageLike(candidate)) return candidate;
  } catch { /* erişilemez: bellek deposuna düşülür */ }
  return undefined;
}

/**
 * Depodaki ham metni sıkı biçimde jeton çiftine çözer; herhangi bir sapma `undefined` verir.
 *
 * # Parametreler
 * - `raw: string` — `getItem` çıktısı.
 *
 * # Dönüş
 * - `PlayerTokenSet | undefined` — iki jetonu da geçerli biçimde taşıyan kayıt; aksi halde `undefined` (bozuk kayıt silinmez).
 */
function decodeTokens(raw: string): PlayerTokenSet | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const fields = value as Record<string, unknown>;
    const { session_token: session, refresh_token: refresh } = fields;
    if (typeof session !== "string" || typeof refresh !== "string" || !SAFE_TOKEN.test(session) || !SAFE_TOKEN.test(refresh)) return undefined;
    return { sessionToken: session, refreshToken: refresh };
  } catch { return undefined; }
}

/**
 * Seçilen depoyu hata-yutan, ölçekli tek bir yüzeye saran sahip.
 *
 * **Neden yazıldı:** `PlayerClient` depo hatasında oturumu kesmemeli (gizli pencere, kota, izin reddi); ortam deposu yokken
 * (SSR/Node) de jeton kipi çalışmalıdır. Bu iki davranış tek yerde, `player.ts`'ten bağımsız durur.
 * **Davranış:** Depo çalışırken tek doğruluk kaynağıdır: her `read` depoyu yeniden okur, böylece başka sekmenin döndürdüğü
 * yeni yenileme jetonu bu sekmede de görülür (rotasyonlu jetonda eski jetonu yeniden sunmak ailenin düşmesine yol açar).
 * Depo herhangi bir işlemde fırlatırsa sahip o istemcinin ömrü boyunca belleğe düşer; bellek her `write`'ta güncellenir, bu
 * yüzden düşüş anında elde olan jetonlar kaybolmaz. Depo verilmezse ve ortam `localStorage`'ı yoksa yalnız bellek kullanılır.
 */
export class PlayerTokenVault {
  readonly #key: string;
  readonly #storage: PlayerTokenStorage | undefined;
  #memory: PlayerTokenSet | undefined;
  #degraded = false;

  /**
   * Seçeneği doğrulayıp sahibi kurar; depoya erişmez.
   *
   * # Parametreler
   * - `option: PlayerTokenStorage | undefined` — özel depo; `undefined` ortam `localStorage`'ını (yoksa belleği) seçer.
   * - `key: string` — `playerTokenStorageKey` çıktısı.
   *
   * # Hatalar
   * - `CrxError(Configuration)` — `option` verilmiş ama üç depo metodunu da işlev olarak taşımıyorsa.
   */
  constructor(option: PlayerTokenStorage | undefined, key: string) {
    if (option !== undefined && !isStorageLike(option)) throw new CrxError(ErrorKind.Configuration);
    this.#key = key;
    this.#storage = option ?? ambientLocalStorage();
  }

  /**
   * Güncel jeton çiftini okur.
   *
   * # Dönüş
   * - `PlayerTokenSet | undefined` — oturum varsa jetonlar; yoksa ya da kayıt bozuksa `undefined`. Depo fırlatırsa belleğe düşülür.
   */
  read(): PlayerTokenSet | undefined {
    if (this.#storage === undefined || this.#degraded) return this.#memory;
    try {
      const raw = this.#storage.getItem(this.#key);
      return raw === null || raw === undefined ? undefined : decodeTokens(raw);
    } catch {
      this.#degraded = true;
      return this.#memory;
    }
  }

  /**
   * Jeton çiftini yazar (varsa üzerine); depo fırlatırsa bellekte kalır.
   *
   * # Parametreler
   * - `tokens: PlayerTokenSet` — yeni oturum ve yenileme jetonu; çağıran biçimi doğrulamıştır.
   */
  write(tokens: PlayerTokenSet): void {
    this.#memory = tokens;
    if (this.#storage === undefined || this.#degraded) return;
    try {
      this.#storage.setItem(this.#key, JSON.stringify({ session_token: tokens.sessionToken, refresh_token: tokens.refreshToken }));
    } catch { this.#degraded = true; }
  }

  /** Jetonları siler (çıkış, başarısız yenileme); depo fırlatırsa bellek yine de boşaltılır. */
  clear(): void {
    this.#memory = undefined;
    if (this.#storage === undefined || this.#degraded) return;
    try { this.#storage.removeItem(this.#key); } catch { this.#degraded = true; }
  }
}
