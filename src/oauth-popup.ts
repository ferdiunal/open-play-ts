/**
 * OAuth açılır pencere (popup) akışının tarayıcı ve şifreleme yardımcıları.
 *
 * **Neden var:** Oyun müşterinin alan adında, sağlayıcı dönüşü stüdyonun adresindedir; sonuç oyun sekmesine
 * sunucu üzerinden, talep sırrını bilen tarafa verilir. Sağlayıcının `Cross-Origin-Opener-Policy`'si `window.opener` bağını
 * keser, bu yüzden pencere mesajı ya da `popup.closed` kullanılmaz; pencere yalnız açılır, yönlendirilir ve kapatılmaya çalışılır.
 * **Kapsam:** Pencereyi kullanıcı hareketinin içinde eşzamanlı açma, 32 baytlık talep sırrı (claim secret) ve SHA-256
 * özeti üretimi, base64url kodlama ve iptal edilebilir bekleme. Ağ çağrıları, durum makinesi ve jeton saklama `player.ts`'tedir.
 * **Sahip olduğu tipler:** `OAuthPopupCode`, `OAuthPopupIntent`, `OAuthPopupOptions`, `OAuthPopupWindow`.
 *
 * Her tarayıcı yüzeyi (`window`, `crypto`, zamanlayıcılar) çağrı anında `globalThis`'ten okunur: testler ve gömülü ortamlar
 * onları import sırasına bağlı kalmadan değiştirebilir.
 */

import { CrxError, ErrorKind } from "./error.js";

/** `window.open`'a verilen pencere adı; aynı adlı pencere yeniden kullanılır, çift tıklama ikinci pencere açmaz. */
const POPUP_NAME = "crx-oauth";

/** Açılır pencere özellikleri; `noopener` KONMAZ (konursa `window.open` `null` döner ve pencere yönlendirilemez). */
const POPUP_FEATURES = "popup,width=480,height=640";

/** Talep sırrının bayt uzunluğu (sunucu `claim_secret` için 32 bayt bekler). */
const CLAIM_SECRET_BYTES = 32;

/** base64url alfabesi (RFC 4648 §5); dolgu karakteri yoktur. */
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * Açılır pencere akışının `CrxError.code` değerleri; UI hangi ekranı göstereceğini bununla seçer.
 *
 * **Neden yazıldı:** Engellenen pencere ile yanlış adres türü farklı çözülür (yönlendirmeli girişe düş / geliştiriciye
 * stüdyo adresini kullandır). Makine kodu enum'dadır, metin karşılaştırması değildir.
 *
 * # Varyantlar
 * - `Blocked` — tarayıcı pencereyi engelledi (`window.open` `null` döndü ya da fırlattı); `ErrorKind.CapabilityUnavailable`,
 *   `status === null`, `attempts === 0`, ağ isteği gönderilmedi. Çağrı bir tıklama işleyicisinden yapılmamış olabilir.
 * - `HandlerUnavailable` — sunucunun `409` hata gövdesindeki kod: istemci stüdyo adresini (`https://<kısa ad>.open-play.tech/api`)
 *   kullanmıyor, dönüş sayfası sunulamaz. SDK bu kodu üretmez; `CrxError(Http, 409).code` olarak sunucudan gelir.
 */
export enum OAuthPopupCode {
  /** Pencere engellendi. */ Blocked = "popup_blocked",
  /** İstemci stüdyo adresinde değil (sunucu kodu). */ HandlerUnavailable = "oauth_handler_unavailable",
}

/**
 * Açılır pencere başlatma isteğindeki `intent` alanının tel değerleri.
 *
 * **Neden yazıldı:** Tel biçimi (`sign_in`) saklanan bağ kaydının niyetinden (`OAuthIntent`, `signin`) farklıdır; iki küme
 * karışmasın diye ayrı enum'dur. Metin yalnız enum'un serileştirilmiş temsilidir.
 *
 * # Varyantlar
 * - `SignIn` — pencereyle giriş (`signInWithPopup`).
 * - `Link` — oturumdaki oyuncuya sağlayıcı kimliği bağlama (`linkWithPopup`).
 */
export enum OAuthPopupIntent {
  /** Giriş. */ SignIn = "sign_in",
  /** Bağlama. */ Link = "link",
}

/** `signInWithPopup` ve `linkWithPopup` seçenekleri. */
export interface OAuthPopupOptions {
  /** Akışı iptal eder: pencere kapatılmaya çalışılır ve çağrı `CrxError(Cancelled)` ile biter. */
  readonly signal?: AbortSignal;
  /** Oyuncunun pencerede işi bitirmesi için toplam bekleme (ms); 1..600000, varsayılan 300000. Dolarsa `CrxError(Timeout)`. */
  readonly timeoutMs?: number;
  /** Sonuç sorgulama aralığı (ms); 1..60000, varsayılan 1000. */
  readonly pollIntervalMs?: number;
}

/** Açılır pencerenin SDK'nın kullandığı dar yüzeyi (`window.open` çıktısı). */
export interface OAuthPopupWindow {
  /** Pencerenin adresi; sağlayıcı adresine gitmek için `href` yazılır. */
  readonly location: { href: string };
  /** Pencereyi kapatmayı dener. */
  close(): void;
}

/**
 * Boş bir açılır pencere açar; kullanıcı hareketinin içinde, ilk `await`'ten ÖNCE çağrılmalıdır.
 *
 * **Neden yazıldı:** Tarayıcılar açılır pencereye yalnız tıklama gibi bir kullanıcı hareketinin eşzamanlı yığınında izin verir;
 * başlatma isteği beklendikten sonra açılan pencere engellenir. Bu yüzden pencere önce boş açılır, adres sonra yazılır.
 * **Davranış:** `window.open("", "crx-oauth", özellikler)`. `null` dönmesi ya da fırlatması (sandbox'lı iframe) engelleme sayılır.
 *
 * # Dönüş
 * - `OAuthPopupWindow` — açılmış boş pencere.
 *
 * # Hatalar
 * - `CrxError(Configuration)` — ortamda `window.open` yok (SSR/Node).
 * - `CrxError(CapabilityUnavailable, code: popup_blocked)` — tarayıcı pencereyi engelledi.
 */
export function openOAuthPopup(): OAuthPopupWindow {
  const host = (globalThis as { window?: { open?: unknown } | null }).window;
  if (host === undefined || host === null || typeof host.open !== "function") throw new CrxError(ErrorKind.Configuration, null, 0, { operation: "oauth_popup" });
  let opened: OAuthPopupWindow | null | undefined;
  try {
    opened = (host.open as (url: string, name: string, features: string) => OAuthPopupWindow | null).call(host, "", POPUP_NAME, POPUP_FEATURES);
  } catch { opened = null; }
  if (opened === null || opened === undefined) {
    throw new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { code: OAuthPopupCode.Blocked, operation: "oauth_popup" });
  }
  return opened;
}

/**
 * Açılır pencereyi sağlayıcı adresine götürür.
 *
 * **Neden yazıldı:** Pencere açıldığı anla yönlendirildiği an arasında başlatma isteği beklenir; bu sürede kullanıcı ya da bir
 * engelleyici pencereyi kapatmış olabilir. Adres yazılamayan pencere kullanılamaz: akış `popup_blocked` ile biter, SDK boşuna
 * sonuç beklemez.
 *
 * # Parametreler
 * - `popup: OAuthPopupWindow` — `openOAuthPopup` çıktısı.
 * - `url: string` — doğrulanmış (HTTPS) sağlayıcı adresi.
 *
 * # Hatalar
 * - `CrxError(CapabilityUnavailable, code: popup_blocked)` — adres yazılamadı.
 */
export function navigateOAuthPopup(popup: OAuthPopupWindow, url: string): void {
  try { popup.location.href = url; } catch {
    throw new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { code: OAuthPopupCode.Blocked, operation: "oauth_popup" });
  }
}

/**
 * Açılır pencereyi kapatmayı dener; hata (zaten kapalı, COOP) yutulur.
 *
 * # Parametreler
 * - `popup: OAuthPopupWindow` — kapatılacak pencere.
 */
export function closeOAuthPopup(popup: OAuthPopupWindow): void {
  try { popup.close(); } catch { /* kapatılamadıysa dönüş sayfası zaten window.close() dener */ }
}

/**
 * Baytları dolgusuz base64url metne çevirir (RFC 4648 §5).
 *
 * # Parametreler
 * - `bytes: Uint8Array` — kodlanacak baytlar.
 *
 * # Dönüş
 * - `string` — `[A-Za-z0-9_-]` metni; 32 bayt için 43 karakter.
 */
export function base64UrlEncode(bytes: Uint8Array): string {
  let result = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1] ?? 0;
    const third = bytes[index + 2] ?? 0;
    const block = (first << 16) | (second << 8) | third;
    result += BASE64URL.charAt((block >> 18) & 63) + BASE64URL.charAt((block >> 12) & 63);
    if (index + 1 < bytes.length) result += BASE64URL.charAt((block >> 6) & 63);
    if (index + 2 < bytes.length) result += BASE64URL.charAt(block & 63);
  }
  return result;
}

/**
 * Yeni bir talep sırrı (claim secret) üretir: 32 CSPRNG bayt.
 *
 * **Neden yazıldı:** Jetonlar yalnız bu sırrı bilen oyun sekmesine verilir; sır pencerenin adresinde ya da sağlayıcıda hiç
 * görünmez, sunucuya başlatmada yalnız özeti gider.
 *
 * # Dönüş
 * - `Uint8Array` — 32 rastgele bayt.
 *
 * # Hatalar
 * - `CrxError(Configuration)` — ortamda `crypto.getRandomValues` yoksa.
 */
export function createClaimSecret(): Uint8Array {
  const source = (globalThis as { crypto?: { getRandomValues?: unknown } }).crypto;
  if (source === undefined || source === null || typeof source.getRandomValues !== "function") throw new CrxError(ErrorKind.Configuration, null, 0, { operation: "oauth_popup" });
  const bytes = new Uint8Array(CLAIM_SECRET_BYTES);
  (source.getRandomValues as (array: Uint8Array) => Uint8Array).call(source, bytes);
  return bytes;
}

/**
 * Talep sırrının başlatma isteğine giden özetini üretir: `base64url(SHA-256(sır baytları))`, dolgusuz.
 *
 * **Neden yazıldı:** Sunucu başlatmada yalnız özeti saklar ve talepte `SHA-256(claim_secret)` ile sabit zamanlı karşılaştırır.
 * Özet, SHA-256 girdisi olarak sırrın 32 ham baytını kullanır; talep isteğine giden `claim_secret` aynı baytların base64url gösterimidir.
 *
 * # Parametreler
 * - `secret: Uint8Array` — `createClaimSecret` çıktısı.
 *
 * # Dönüş
 * - `Promise<string>` — 43 karakterlik base64url özet.
 *
 * # Hatalar
 * - `CrxError(Configuration)` — ortamda `crypto.subtle` yok (güvenli olmayan bağlam, HTTP sayfası).
 */
export async function claimSecretDigest(secret: Uint8Array): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: { digest?: unknown } } }).crypto?.subtle;
  if (subtle === undefined || subtle === null || typeof subtle.digest !== "function") throw new CrxError(ErrorKind.Configuration, null, 0, { operation: "oauth_popup" });
  const digest = await (subtle.digest as (algorithm: string, data: Uint8Array) => Promise<ArrayBuffer>).call(subtle, "SHA-256", secret);
  return base64UrlEncode(new Uint8Array(digest));
}

/**
 * Verilen süre kadar bekler; sinyal iptal edilirse hemen biter.
 *
 * **Neden yazıldı:** Sorgulama döngüsü iptal ve zaman aşımında bir sonraki aralığı beklememeli; bekleme biterken zamanlayıcı
 * ve dinleyici sızmamalıdır.
 *
 * # Parametreler
 * - `milliseconds: number` — bekleme (ms).
 * - `signal: AbortSignal` — iptal sinyali.
 *
 * # Hatalar
 * - `CrxError(Cancelled)` — sinyal beklerken ya da önceden iptal edildi (çağıran gerçek nedeni zaman aşımına çevirebilir).
 */
export function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(new CrxError(ErrorKind.Cancelled)); return; }
    const onAbort = (): void => { clearTimeout(timer); reject(new CrxError(ErrorKind.Cancelled)); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
