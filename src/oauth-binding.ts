/**
 * OAuth akışının tarayıcıya bağlanması (SPEC-0196 G10).
 *
 * **Neden var:** Giriş niyetinde sunucu `state`'i yalnız bir kez tüketir ama onu başlatan tarayıcıyı
 * bilmez; saldırganın kendi `code`/`state` çiftini kurbanın tarayıcısına tamamlatması (login CSRF)
 * ancak istemcinin "bu `state`'i ben başlattım" kaydıyla engellenir. Bu modül o kaydı `sessionStorage`'da
 * tutar: `startOAuth`/`linkOAuth`/`startIdentityTransfer` yazar, `completeOAuth` ağa çıkmadan önce
 * tek kullanımlık okur ve siler.
 * **Kapsam:** Bekleyen kaydın biçimi, ömrü (10 dk, sunucu state TTL'si), erişilebilir depo seçimi,
 * yazma, uyuşmazlık denetimi ve tek kullanımlık tüketim. Ağ, oturum durumu ve CSRF `player.ts`'tedir.
 * **Sahip olduğu tipler:** `OAuthIntent`, `OAuthBindingCode`, `OAuthPendingStorage`.
 *
 * Fail-closed: depo erişilemezse (SSR/Node, izin reddi, gizli pencere) bağ kanıtlanamaz; tamamlama
 * reddedilir ve ağ isteği gönderilmez. Kayıt yalnız `state`, `provider`, `intent` ve `startedAt` taşır;
 * kimlik devri kodu, `code` ve her türlü sır kayda girmez.
 */

import { CrxError, ErrorKind } from "./error.js";

/**
 * `sessionStorage` anahtarı; tek ve sabittir, en son başlatılan akışın kaydı bu anahtarda yaşar.
 *
 * **Neden yazıldı:** Test ve tüketici kodu aynı anahtarı adıyla bilmelidir; elle yazılmış bir anahtar
 * sessizce ayrışırsa bağ denetimi boşa düşer. Sürüm eki kayıt biçimi değişirse eski kayıtların yok
 * sayılmasını sağlar.
 */
export const OAUTH_PENDING_STORAGE_KEY = "crx-oauth-pending:v1";

/**
 * Bekleyen kaydın ömrü (ms); sunucunun OAuth `state` TTL'siyle aynıdır (10 dk).
 *
 * **Neden yazıldı:** Daha eski bir kayıt sunucuda zaten tüketilmiş ya da süresi dolmuştur; onu kabul
 * etmek yalnız bayat bir akışın tamamlanmasına izin verirdi.
 */
export const OAUTH_PENDING_TTL_MS = 600_000;

/**
 * Bekleyen akışın niyeti: hangi başlangıç çağrısı kaydı yazdı.
 *
 * **Neden yazıldı:** Aynı callback ucu üç akışı tamamlar; SDK hata durumunu niyete göre ayırır
 * (link reddi mevcut oturumu düşürmez). Tek tanım yeri bu enum'dur; depodaki metin yalnız
 * serileştirilmiş temsildir ve sınırda `parseOAuthIntent` ile enum'a çevrilir (AGENTS §11).
 *
 * # Varyantlar
 * - `SignIn` — `startOAuth`: giriş (oturumsuz ya da misafir).
 * - `Link` — `linkOAuth`: oturumdaki oyuncuya sağlayıcı kimliği bağlama.
 * - `Transfer` — `startIdentityTransfer`: operatörün verdiği tek kullanımlık kodla kimlik devri.
 */
export enum OAuthIntent {
  /** Giriş niyeti. */ SignIn = "signin",
  /** Bağlama niyeti. */ Link = "link",
  /** Kimlik devri niyeti. */ Transfer = "transfer",
}

/**
 * Yerel bağ reddinin `CrxError.code` değeri; UI hangi ekranı göstereceğini bununla seçer.
 *
 * **Neden yazıldı:** Üç ret nedeni de ağa çıkmadan olur ve `status` taşımaz; kullanıcıya söylenecek şey
 * farklıdır (yeniden dene / başka sekme / site verisini aç). Makine kodu enum'dadır, metin değildir.
 *
 * # Varyantlar
 * - `Missing` — bekleyen kayıt yok, süresi dolmuş (10 dk) ya da bozuk. `ErrorKind.Auth`.
 * - `Mismatch` — `provider` ya da `state` bekleyen kayıtla eşleşmiyor. `ErrorKind.Auth`.
 * - `StorageUnavailable` — `sessionStorage` erişilemez ya da yazılamıyor; bağ kanıtlanamaz. `ErrorKind.Storage`.
 */
export enum OAuthBindingCode {
  /** Kayıt yok/süresi dolmuş/bozuk. */ Missing = "oauth_binding_missing",
  /** Provider ya da state uyuşmuyor. */ Mismatch = "oauth_binding_mismatch",
  /** Depo erişilemez/yazılamaz. */ StorageUnavailable = "oauth_storage_unavailable",
}

/** `sessionStorage`'ın bu modülün kullandığı dar yüzeyi. */
export interface OAuthPendingStorage {
  /** Anahtarın değerini döndürür; yoksa `null`. */
  getItem(key: string): string | null;
  /** Anahtara değer yazar; kota/izin hatasında fırlatabilir. */
  setItem(key: string, value: string): void;
  /** Anahtarı siler. */
  removeItem(key: string): void;
}

/** Bekleyen akışın depodaki tam biçimi; başka alan taşımaz. */
interface OAuthPending {
  /** Sunucunun döndürdüğü opaque `state`. */
  readonly state: string;
  /** Normalize edilmiş provider adı. */
  readonly provider: string;
  /** Kaydı yazan akışın niyeti. */
  readonly intent: OAuthIntent;
  /** Kaydın yazıldığı an (`Date.now()`, ms). */
  readonly startedAt: number;
}

/**
 * Depodan okunan ham değeri `OAuthIntent` enum'una çevirir; bilinmeyen değer `undefined` verir.
 *
 * **Neden yazıldı:** Depo dış dünyadır; elle `switch` yazmak yerine enum'un kendi değer kümesine
 * karşı doğrulanır (AGENTS §11: sınırda parse).
 *
 * # Parametreler
 * - `value: unknown` — depodan çözülmüş JSON alanı.
 *
 * # Dönüş
 * - `OAuthIntent | undefined` — tanınan niyet; aksi halde `undefined`.
 */
function parseOAuthIntent(value: unknown): OAuthIntent | undefined {
  return (Object.values(OAuthIntent) as unknown[]).includes(value) ? (value as OAuthIntent) : undefined;
}

/**
 * Yerel bağ reddini üretir; ağ yoktur, mesaj sabittir ve hiçbir girdi değeri hataya girmez.
 *
 * # Parametreler
 * - `kind: ErrorKind` — `Auth` (kayıt/uyuşma) ya da `Storage` (depo).
 * - `code: OAuthBindingCode` — makine kodu.
 * - `operation: string` — güvenli işlem etiketi (`oauth_callback` / `oauth_start`).
 *
 * # Dönüş
 * - `CrxError` — `status === null`, `attempts === 0`.
 */
function refusal(kind: ErrorKind, code: OAuthBindingCode, operation: string): CrxError {
  return new CrxError(kind, null, 0, { code, operation });
}

/**
 * Ortamdaki `sessionStorage`'ı güvenle bulur; SSR/Node'da, gizli pencerede ya da izin reddinde `undefined`.
 *
 * **Neden yazıldı:** `globalThis.sessionStorage` erişimi bazı ortamlarda (sandbox iframe, çerez engeli)
 * fırlatır ya da yarım nesne döndürür. Pencere olmayan ortamlarda (Node `--experimental-webstorage`)
 * süreç genelinde paylaşılan bir depo oyuncular arasında `state` kaydı sızdırır ve bağı anlamsızlaştırır;
 * bu yüzden yalnız pencere bağlamında kullanılır (`guest-bootstrap.ts` ile aynı kural).
 *
 * # Dönüş
 * - `OAuthPendingStorage | undefined` — pencere bağlamında üç metodu da işlev olan depo; aksi halde `undefined`.
 */
function ambientSessionStorage(): OAuthPendingStorage | undefined {
  try {
    if (typeof (globalThis as { window?: unknown }).window === "undefined") return undefined;
    const candidate = (globalThis as { sessionStorage?: Partial<OAuthPendingStorage> | null }).sessionStorage;
    if (candidate && typeof candidate.getItem === "function" && typeof candidate.setItem === "function" && typeof candidate.removeItem === "function") {
      return candidate as OAuthPendingStorage;
    }
  } catch { /* erişilemez: bağ kanıtlanamaz */ }
  return undefined;
}

/**
 * İki metnin eşitliğini ilk farkta durmadan karşılaştırır.
 *
 * **Neden yazıldı:** `state` tahmin edilemez bir sırra yakındır; erken çıkışlı `===` farkın konumunu
 * zamanlamayla sızdırabilir. Uzunluk farkı da sonuca katılır.
 *
 * # Parametreler
 * - `left: string`, `right: string` — karşılaştırılacak metinler.
 *
 * # Dönüş
 * - `boolean` — yalnız tamamen eşitse `true`.
 */
function sameText(left: string, right: string): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index++) difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  return difference === 0;
}

/**
 * Akış başlamadan önce `sessionStorage`'ın kullanılabilir olduğunu doğrular.
 *
 * **Neden yazıldı:** Bağ yazılamayacaksa sunucuda `state` üretmenin ve oyuncuyu sağlayıcıya göndermenin
 * anlamı yoktur: dönüşte tamamlama zaten reddedilirdi. Okuma dışında depoya dokunmaz (önceki geçerli
 * kaydı bozmaz).
 * **Kullanım:** `startOAuth`/`linkOAuth`/`startIdentityTransfer` ağ isteğinden önce çağırır.
 *
 * # Hatalar
 * - `CrxError(Storage, code: oauth_storage_unavailable)` — depo yok ya da `getItem` fırlattı.
 */
export function assertOAuthStorageAvailable(): void {
  const storage = ambientSessionStorage();
  if (storage === undefined) throw refusal(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable, "oauth_start");
  try { storage.getItem(OAUTH_PENDING_STORAGE_KEY); } catch { throw refusal(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable, "oauth_start"); }
}

/**
 * Sunucunun döndürdüğü `state`'i başlatan akışa bağlayan kaydı yazar; önceki kaydın üzerine yazar.
 *
 * **Neden yazıldı:** Yalnız en son başlatılan akış tamamlanabilir; ikinci bir başlatma birincinin
 * kaydını ezer. Kayıt yalnız `{state, provider, intent, startedAt}` taşır.
 * **Kullanım:** Sunucu `{url, state}` döndürdükten sonra, çağırana dönmeden önce.
 *
 * # Parametreler
 * - `state: string` — sunucunun opaque `state`'i.
 * - `provider: string` — normalize edilmiş provider adı.
 * - `intent: OAuthIntent` — başlatan akışın niyeti.
 *
 * # Hatalar
 * - `CrxError(Storage, code: oauth_storage_unavailable)` — depo yok ya da yazma fırlattı (kota, izin).
 */
export function writePendingOAuth(state: string, provider: string, intent: OAuthIntent): void {
  const storage = ambientSessionStorage();
  if (storage === undefined) throw refusal(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable, "oauth_start");
  const record: OAuthPending = { state, provider, intent, startedAt: Date.now() };
  try { storage.setItem(OAUTH_PENDING_STORAGE_KEY, JSON.stringify(record)); } catch { throw refusal(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable, "oauth_start"); }
}

/**
 * Tamamlanmak istenen `provider`/`state` çiftini bekleyen kayıtla eşler ve eşleşirse kaydı siler.
 *
 * **Neden yazıldı:** G10'un tek zorlayıcısı budur: `completeOAuth` ağa çıkmadan önce bunu çağırır, bu
 * yüzden eşleşmeyen bir callback sunucuya hiç ulaşmaz. Okuma ile silme arasında `await` yoktur (tek
 * iş parçacığı): aynı çiftin eşzamanlı ikinci çağrısı kaydı bulamaz, kayıt tek kullanımlıktır.
 * **Davranış:** Kayıt yoksa, süresi dolmuşsa (> 10 dk ya da gelecekte), biçimi bozuksa → `Missing`
 * (süresi dolmuş ve bozuk kayıt ayrıca silinir). `provider` ya da `state` farklıysa → `Mismatch` ve
 * kayıt **silinmez** (sahte bir callback oyuncunun gerçek akışını yakmasın). Eşleşmede kayıt ağdan
 * ÖNCE silinir; silme başarısızsa tek kullanım garanti edilemez, tamamlama reddedilir.
 *
 * # Parametreler
 * - `provider: string` — callback'in provider'ı (normalize edilmiş).
 * - `state: string` — callback'in `state`'i.
 *
 * # Dönüş
 * - `OAuthIntent` — kaydı yazan akışın niyeti.
 *
 * # Hatalar
 * - `CrxError(Storage, code: oauth_storage_unavailable)` — depo yok, `getItem`/`removeItem` fırlattı.
 * - `CrxError(Auth, code: oauth_binding_missing)` — kayıt yok/süresi dolmuş/bozuk.
 * - `CrxError(Auth, code: oauth_binding_mismatch)` — provider ya da state uyuşmuyor.
 */
export function consumePendingOAuth(provider: string, state: string): OAuthIntent {
  const operation = "oauth_callback";
  const storage = ambientSessionStorage();
  if (storage === undefined) throw refusal(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable, operation);
  let raw: string | null;
  try { raw = storage.getItem(OAUTH_PENDING_STORAGE_KEY); } catch { throw refusal(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable, operation); }
  if (raw === null) throw refusal(ErrorKind.Auth, OAuthBindingCode.Missing, operation);
  const discard = (): void => { try { storage.removeItem(OAUTH_PENDING_STORAGE_KEY); } catch { /* en iyi çaba temizlik */ } };
  const record = decodePending(raw);
  const age = record === undefined ? -1 : Date.now() - record.startedAt;
  if (record === undefined || age < 0 || age > OAUTH_PENDING_TTL_MS) {
    discard();
    throw refusal(ErrorKind.Auth, OAuthBindingCode.Missing, operation);
  }
  const providerMatches = sameText(record.provider, provider);
  const stateMatches = sameText(record.state, state);
  if (!providerMatches || !stateMatches) throw refusal(ErrorKind.Auth, OAuthBindingCode.Mismatch, operation);
  try { storage.removeItem(OAUTH_PENDING_STORAGE_KEY); } catch { throw refusal(ErrorKind.Storage, OAuthBindingCode.StorageUnavailable, operation); }
  return record.intent;
}

/**
 * Depodaki ham metni sıkı biçimde `OAuthPending`'e çözer; herhangi bir sapma `undefined` verir.
 *
 * # Parametreler
 * - `raw: string` — `getItem` çıktısı.
 *
 * # Dönüş
 * - `OAuthPending | undefined` — dört alanı da beklenen tipte olan kayıt; aksi halde `undefined`.
 */
function decodePending(raw: string): OAuthPending | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
    const fields = value as Record<string, unknown>;
    const intent = parseOAuthIntent(fields.intent);
    if (intent === undefined || typeof fields.state !== "string" || typeof fields.provider !== "string" ||
        typeof fields.startedAt !== "number" || !Number.isFinite(fields.startedAt)) return undefined;
    return { state: fields.state, provider: fields.provider, intent, startedAt: fields.startedAt };
  } catch { return undefined; }
}
