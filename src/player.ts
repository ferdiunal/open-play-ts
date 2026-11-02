/**
 * Cookie tabanlı oyuncu istemcisi ve generic plugin HTTP bağlayıcısı.
 *
 * **Neden var:** Oyuncu session'ı, developer API anahtarı ve realtime ticket'ı
 * birbirinin yerine kullanılamaz. Bu modül mevcut OpenPlay auth uçlarını
 * `credentials: include` ile tüketir; token gövdesini public state'e taşımaz.
 * **Kapsam:** Misafir (guest) girişi, e-posta + parola girişi/kaydı, misafir→e-posta
 * terfisi, parola değiştirme ve parola sıfırlama (forgot/reset)
 * (CHG-0774: SPEC-0196 S3/S4 iptal edildi, e-posta/parola seçeneği kullanıcı kararıyla
 * korunur), Google OAuth giriş/bağlama/kimlik devri akışları (başlangıç + callback
 * tamamlama, tarayıcıya bağ: SPEC-0196 G10), bağlı kimlik listesi, session restore,
 * CSRF rotation, refresh/logout lifecycle'ı, scope generation fence'i ve
 * `PluginBinding` için güvenli HTTP executor.
 */

import { canonicalJson, dataRecord, parseJson, type JsonValue } from "./json.js";
import {
  asEnvironmentId,
  asPlayerId,
  asSessionId,
  type EnvironmentId,
  type PlayerId,
  type SessionId,
} from "./ids.js";
import { ACCOUNT_BANNED_CODE, CrxError, ErrorKind, readErrorEnvelope } from "./error.js";
import { GuestBootstrapVault, type AcquiredGuestBootstrap, type GuestBootstrapStore } from "./guest-bootstrap.js";
import {
  createBoundPlugin,
  createPublicBoundPlugin,
  type BoundPlugin,
  type BoundPluginOptions,
  type PluginBinding,
  type PluginCommandAttempt,
  type PluginCommandLookup,
  type PluginCommandMap,
  type PluginExecuteOptions,
  type PluginLogicalCommandExecutor,
  type PluginModuleMap,
  type PluginOperationDefinition,
  type PluginQueryMap,
  type PluginRequestExecutor,
  type PublicBoundPlugin,
} from "./plugin.js";
import {
  OAuthIntent,
  assertOAuthStorageAvailable,
  consumePendingOAuth,
  writePendingOAuth,
} from "./oauth-binding.js";
import {
  MemoryJournalStore,
  type BrowserAdapter,
  type LockCoordinator,
} from "./browser.js";
import type { RequestOptions } from "./transport.js";
import { createPlayerCatalog, type PlayerCatalog } from "./catalog.js";
import { createPlayerNotifications, type PlayerNotifications, type PlayerNotificationsController } from "./notifications.js";
import {
  decodePlayerLeaderboardView,
  PLAYER_LEADERBOARD_MAX_LIMIT,
  PLAYER_LEADERBOARD_MIN_LIMIT,
  type PlayerLeaderboardOptions,
  type PlayerLeaderboardView,
} from "./leaderboard.js";
import { createPlayerStore, type PlayerStore } from "./store.js";
import {
  RealtimeClient,
  type RealtimeClientOptions,
  type RealtimeCsrfExchangeContext,
  type RealtimeCsrfResponse,
  type RealtimeSession,
} from "./realtime.js";

export { createPluginBinding, PluginCodec } from "./plugin.js";
export { ACCOUNT_BANNED_CODE } from "./error.js";
export { OAUTH_PENDING_STORAGE_KEY, OAUTH_PENDING_TTL_MS, OAuthBindingCode, OAuthIntent } from "./oauth-binding.js";
export type {
  BoundCommandMap,
  BoundPlugin,
  BoundPluginOptions,
  BoundQueryMap,
  CommandLookupResult,
  CommandHandle,
  CommandInput,
  CommandOutput,
  PluginArtifact,
  PluginAuthorityMode,
  PluginBinding,
  PluginCodecProfile,
  PluginCommandDefinition,
  PluginCommandAttempt,
  PluginCommandLookup,
  PluginCommandMap,
  PluginExecuteOptions,
  PluginLogicalCommandExecutor,
  PluginDeliveryClass,
  PluginInterestPolicy,
  PluginModuleDefinition,
  PluginModuleMap,
  PluginDeprecation,
  PluginOperationDefinition,
  PluginQueryDefinition,
  PluginQueryMap,
  PluginRequestExecutor,
  PluginMessageDefinition,
  PluginMessageDescriptor,
  PluginSchema,
  PluginSequencePolicy,
  PluginStateKeepalive,
  PublicBoundPlugin,
  PublicBoundQueryMap,
  PublicQueryKeys,
  PublicQueryMap,
  QueryInput,
  QueryOutput,
  TypedPluginModule,
} from "./plugin.js";

/** Cookie auth'ın P0'da desteklenen tek modu. */
export interface PlayerCookieAuth {
  /** Browser cookie jar'ını kullanır; session/refresh JS store'a alınmaz. */
  readonly mode: "cookie";
}

/** Sekmeler arası CSRF token paylaşımı ayarı. */
export interface PlayerCsrfOptions {
  /**
   * `true` ise döndürülen her CSRF token'ı `crx-csrf:<origin>:<environmentId>`
   * adlı `BroadcastChannel` ile aynı origin'deki diğer sekmelere yayınlanır ve
   * onlardan gelen token benimsenir; string verilirse kanal adı odur. Token asla
   * `localStorage`'a yazılmaz. `BroadcastChannel` yoksa sessizce devre dışıdır.
   */
  readonly channel?: boolean | string;
}

/** Oyuncu client kurulumu; immutable environment ve API kökü taşır. */
export interface PlayerClientOptions {
  /** HTTPS API kökü; geliştirmede yalnız localhost/loopback HTTP kabul edilir. */
  readonly baseUrl: string;
  /** Tenant/environment kimliği; UUID olarak doğrulanır. */
  readonly environmentId: string;
  /** P0 cookie auth; bearer/server key bu façade'a alınmaz. */
  readonly auth?: PlayerCookieAuth;
  /** Fetch injection; browser global'i factory çağrısından önce okunmaz. */
  readonly fetch?: typeof globalThis.fetch;
  /** Browser journal ve origin lock'ı; verilmezse process-local memory adapter kullanılır. */
  readonly browser?: BrowserAdapter;
  /** Varsayılan toplam request süresi. */
  readonly timeoutMs?: number;
  /** Başarılı plugin yanıtları için üst byte sınırı. */
  readonly maxResponseBytes?: number;
  /** Aynı origin sekmeleri arasında strict CSRF token rotasyonunu eşitler (TD-42). */
  readonly csrf?: PlayerCsrfOptions;
  /**
   * Misafir bootstrap sırrının saklanması (SPEC-0159 K8g). Verilmezse tarayıcıda `localStorage`
   * (erişilemezse bellek), SSR/Node'da bellek kullanılır; `false` hiç saklamaz (her `signInGuest`
   * yeni misafir doğurur); `GuestBootstrapStore` özel depodur. Sır `SessionState`'e, hatalara ve
   * JSON/inspect çıktısına girmez; kayıtlı hesaba geçişte (e-posta girişi/kaydı, `upgradeGuest`,
   * `isGuest: false` oturum, `logout`) silinir.
   */
  readonly guestBootstrap?: false | GuestBootstrapStore;
  /**
   * Realtime transport ayarları; WebSocket factory/clock yalnız test edilebilirlik içindir. Ticket'ın
   * CSRF şeridi (`csrfExchange`) ve auth kancaları PlayerClient'a aittir, dışarıdan verilemez.
   */
  readonly realtime?: Omit<RealtimeClientOptions, "baseUrl" | "environmentId" | "fetch" | "getSession" | "getCsrfToken" | "refreshCsrfToken" | "onCsrfToken" | "csrfExchange" | "onAuthFailure">;
}

/** Doğrulanmış, public auth state; secret/token içermez. */
export interface AuthenticatedSession {
  /** Ayrıştırıcı durum. */
  readonly status: "authenticated";
  /** Client'ın sabit environment'ı. */
  readonly environmentId: EnvironmentId;
  /** Server'ın doğruladığı oyuncu kimliği. */
  readonly playerId: PlayerId;
  /** Server'ın doğruladığı opaque session kimliği. */
  readonly sessionId: SessionId;
  /** Scope değişimlerini fence eden process-local generation. */
  readonly generation: bigint;
  /** Yalnız backend açıkça bildirirse guest işareti. */
  readonly isGuest?: boolean;
  /**
   * Oyuncunun sunucuda kayıtlı görünen adı (display name), `GET /v1/auth/session` yanıtından.
   * Sunucu bildirmezse veya değer bozuksa yoktur; aynı oyuncunun `refresh`'inde son geçerli değer
   * korunur (SPEC-0147 D3).
   */
  readonly displayName?: string;
  /**
   * Credential hesabının e-postası; misafir ve e-postasız OAuth hesabı için `null`. Sunucu bildirmezse
   * veya değer bozuksa yoktur; aynı oyuncunun `refresh`'inde son geçerli değer korunur. Yalnız
   * oyuncunun kendi UI'ı içindir; log'a ve telemetriye yazılmamalıdır (SPEC-0147 D3).
   */
  readonly email?: string | null;
}

/** Oyuncu auth yaşam döngüsünün typed ayrıştırılmış durumu. */
export type SessionState =
  | { readonly status: "signedOut" }
  | { readonly status: "authenticating" }
  | AuthenticatedSession
  | { readonly status: "refreshing" }
  | { readonly status: "reauthRequired" }
  | { readonly status: "signingOut" }
  | { readonly status: "logoutUncertain" }
  /**
   * Sunucu hesabı banlı olarak reddetti (HTTP 403 + `account_banned`, SPEC-0159 K9). Yeni misafir
   * açılmaz ve kayıtlı bootstrap silinmez; yalnız `signInEmail`, `signUpEmail`, `upgradeGuest`, `signInGuest` ve
   * `refresh` bu duruma düşürür.
   */
  | { readonly status: "banned" }
  | { readonly status: "disposed" };

/** Session state dinleyicisi. */
export type SessionListener = (state: SessionState) => void;

/** Email ile kayıt isteği. */
export interface SignUpEmailInput {
  /** Kullanıcının email adresi; server normalize eder. */
  readonly email: string;
  /** Ham parola; log/journal/error içine yazılmaz. */
  readonly password: string;
  /** Oyun içi görünen ad. */
  readonly displayName: string;
}

/** Email ile giriş isteği. */
export interface SignInEmailInput {
  /** Kullanıcının email adresi. */
  readonly email: string;
  /** Ham parola; log/journal/error içine yazılmaz. */
  readonly password: string;
}

/** Guest oturumunu aynı PlayerId üzerinde kalıcı email kimliğine yükseltme isteği. */
export interface UpgradeGuestInput {
  /** Yeni email adresi; server normalize eder ve çakışmayı transaction'da reddeder. */
  readonly email: string;
  /** Ham parola; log/journal/error içine yazılmaz. */
  readonly password: string;
  /** Guest profilinde korunacak veya güncellenecek görünen ad. */
  readonly displayName: string;
}

/** Oturum sahibinin görünen adını değiştirme isteği. */
export interface RenameInput {
  /**
   * İstenen ham görünen ad. NFC, kırpma, iç boşluk tekleme ve 2..24 karakter kuralı
   * sunucudadır; SDK yalnız taşıma sınırını (1..256 UTF-16 birimi, C0/DEL yok) uygular.
   */
  readonly displayName: string;
}

/** Görünen ad değişikliğinin sonucu; gerçek değişiklik ve aynı ad (no-op) için aynıdır. */
export interface RenameResult {
  /** Sunucunun kaydettiği normalize ad; arayüz yalnız bunu göstermelidir. */
  readonly displayName: string;
}

/** Oturum sahibinin parolasını değiştirme isteği. */
export interface ChangePasswordInput {
  /** Mevcut parola; sunucu doğrular. Log/state/error/journal içine yazılmaz. */
  readonly currentPassword: string;
  /** Yeni parola; politika (8..128 karakter) sunucudadır. Log/state/error/journal içine yazılmaz. */
  readonly newPassword: string;
}

/** Parola sıfırlama bağlantısı isteği (`requestPasswordReset`). */
export interface PasswordResetRequestInput {
  /** Bağlantının gönderileceği adres; sunucu normalize eder, bilinmeyen adres de aynı yanıtı alır. */
  readonly email: string;
}

/** Parola sıfırlama tamamlama isteği (`resetPassword`). */
export interface ResetPasswordInput {
  /** E-postadaki tek kullanımlık sıfırlama token'ı (gerçek biçim 64 küçük hex); log/state/error içine yazılmaz. */
  readonly token: string;
  /** Yeni parola; politika (8..128 karakter) sunucudadır. Log/state/error içine yazılmaz. */
  readonly newPassword: string;
}

/** Public auth operation seçenekleri. */
export interface SessionOperationOptions extends RequestOptions {}

/**
 * OAuth başlangıç yanıtı (`startOAuth`, `linkOAuth`, `startIdentityTransfer`).
 *
 * **Neden yazıldı:** Çağıran tarayıcıyı `url`'e yönlendirir; dönüşte callback'in `state`'i SDK'nın
 * `sessionStorage` kaydıyla eşleşmek zorundadır (G10), bu yüzden çağıranın `state`'i ayrıca saklaması gerekmez.
 */
export interface OAuthStartResult {
  /** Provider authorize URL'i; backend üretir ve URL'e client secret konmaz. */
  readonly url: string;
  /** Callback'e geri gönderilecek opaque state; SDK aynı değeri `sessionStorage`'a da yazmıştır. */
  readonly state: string;
}

/**
 * Oyuncuya bağlı tek bir sağlayıcı kimliği.
 *
 * **Neden yazıldı:** "Hesabım" ekranı hangi sağlayıcıların bağlı olduğunu göstermelidir; e-posta, ad,
 * avatar ya da sağlayıcı `sub`'ı döndürülmez ve saklanmaz (SPEC-0196).
 */
export interface LinkedIdentity {
  /** Sağlayıcı adı (`google` gibi); `[a-z][a-z0-9-]{0,63}` desenine uyar. */
  readonly provider: string;
  /** Kimliğin bağlandığı an; RFC 3339 metni, sunucudan olduğu gibi. */
  readonly linkedAt: string;
}

/**
 * `listIdentities` sonucu: oturumdaki oyuncu ve bağlı kimlikleri.
 *
 * **Neden yazıldı:** Link/unlink kararı (son sağlayıcıyı koruma, "zaten bağlı" uyarısı) UI'da bu
 * listeye bakılarak verilir; yanıt sıkı biçimde doğrulanır.
 */
export interface PlayerIdentities {
  /** Oturumdaki oyuncunun UUID'si. */
  readonly playerId: string;
  /** Bağlı sağlayıcı kimlikleri; misafirde boş olabilir. */
  readonly identities: ReadonlyArray<LinkedIdentity>;
}

/** Oyuncu session façade'ı. */
export interface PlayerSession {
  /** Güncel auth state; token veya cookie değeri taşımaz. */
  readonly state: SessionState;
  /** Güncel state'i dinler; unsubscribe idempotent'tir. */
  subscribe(listener: SessionListener): () => void;
  /** Cookie session'ı probe eder; guest yaratmaz. Banlı hesap burada `banned` değil `signedOut` görünür (sunucu 401 verir). */
  restore(options?: SessionOperationOptions): Promise<SessionState>;
  /**
   * Tenant-scoped, replay-safe guest bootstrap ile cookie session açar. Bootstrap sırrı saklanır ve
   * kaybedilen oturumdan sonra yeniden sunulur (aynı misafir); sunucu reddederse (süresi dolmuş/emekli)
   * sır bir kez silinip yeni sırla tek yeniden deneme yapılır; `account_banned` durumu `banned` olur.
   */
  signInGuest(options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /**
   * Email + parola ile kayıt olur (`POST /v1/auth/sign-up/email`) ve cookie session açar. Parolalar yalnız istek
   * gövdesine yazılır; başarıda kayıtlı misafir bootstrap sırrı silinir. `account_banned` durumu `banned` olur.
   */
  signUpEmail(input: SignUpEmailInput, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /**
   * Email + parola ile giriş yapar (`POST /v1/auth/sign-in/email`). Yanlış parola (CSRF katmanı geçilmiş 403) ikinci
   * kez denenmez; başarıda kayıtlı misafir bootstrap sırrı silinir. `account_banned` durumu `banned` olur.
   */
  signInEmail(input: SignInEmailInput, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /**
   * Oturumdaki misafiri aynı PlayerId üzerinde email kimliğine yükseltir (`POST /v1/auth/guest/upgrade/email`);
   * sunucu eski session'ları iptal edip yenisini verir, başarıda kayıtlı bootstrap sırrı silinir. SDK `authenticated`
   * değilse ağsız `CrxError(Auth)`; sunucunun kesin retleri (400/409/422/429) oturumu düşürmez.
   */
  upgradeGuest(input: UpgradeGuestInput, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /** Oturum sahibinin görünen adını değiştirir; sunucunun adı state'in `displayName`'ine yazılır, scope ve generation değişmez. */
  rename(input: RenameInput, options?: SessionOperationOptions): Promise<RenameResult>;
  /** Parolayı değiştirir (`POST /v1/auth/change-password`); sunucu tüm oturumları düşürür, başarıda state `signedOut` olur. */
  changePassword(input: ChangePasswordInput, options?: SessionOperationOptions): Promise<SessionState>;
  /**
   * Parola sıfırlama bağlantısı ister (`POST /v1/auth/forgot-password`); sunucu hesabın varlığını sızdırmaz, aynı 200'ü
   * verir. Oturum gerekmez ve oturum durumu değişmez.
   */
  requestPasswordReset(input: PasswordResetRequestInput, options?: SessionOperationOptions): Promise<void>;
  /**
   * E-postadaki token ile yeni parola yazar (`POST /v1/auth/reset-password`); token tek kullanımlıktır ve sunucu o
   * oyuncunun TÜM oturumlarını iptal eder. Oturum gerekmez; SDK oturum durumunu değiştirmez, bu istemci o oyuncuyla
   * girişliyse gerçek durumu `restore()` belirler.
   */
  resetPassword(input: ResetPasswordInput, options?: SessionOperationOptions): Promise<void>;
  /**
   * OAuth giriş başlangıcı; provider credential'ı SDK'ya aktarılmaz. Dönen `state`, `{state, provider,
   * intent: signin, startedAt}` kaydıyla `sessionStorage`'a bağlanır (G10); depo yoksa ağ isteği
   * gönderilmeden `CrxError(Storage)` fırlatılır.
   */
  startOAuth(provider: string, callbackUrl: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /** Google authorize başlangıcı; generic provider string'ini caller'dan kaldırır. */
  startGoogleOAuth(callbackUrl: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /**
   * Oturumdaki oyuncuya (misafir ya da kayıtlı) bir sağlayıcı kimliği bağlama başlangıcı
   * (`POST /v1/auth/link/{provider}`). SDK `authenticated` değilse ağsız `CrxError(Auth)`; kayıt niyeti `link`.
   */
  linkOAuth(provider: string, callbackUrl: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /**
   * Operatörün verdiği tek kullanımlık kodla kimlik devri başlangıcı
   * (`POST /v1/auth/identity-transfer/start/{provider}`); oturum gerekmez, kayıt niyeti `transfer`.
   * Kod hiçbir hataya, duruma ya da kayda girmez.
   */
  startIdentityTransfer(provider: string, callbackUrl: string, code: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /**
   * OAuth callback kodunu cookie session'a çevirir ve yalnız doğrulanmış session döndürür. `provider` ve
   * `state` bekleyen `sessionStorage` kaydıyla eşleşmezse ağ isteği gönderilmeden `CrxError` fırlatılır
   * (G10); kayıt ağdan önce silinir (tek kullanım).
   */
  completeOAuth(input: { provider: string; code: string; state: string }, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /** Google callback için generic completion yardımcısı. */
  completeGoogleOAuth(code: string, state: string, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /**
   * Oturumdaki oyuncunun bağlı sağlayıcı kimliklerini okur (`GET /v1/auth/identities`); durum makinesini
   * değiştirmez. Yanıt sıkı doğrulanır (bozuk tip `Contract`); çağrı sürerken oturum değişirse `ScopeChanged`.
   */
  listIdentities(options?: SessionOperationOptions): Promise<PlayerIdentities>;
  /** Refresh rotation; kayıp yanıtta eski refresh ile kör retry yapılmaz. */
  refresh(options?: SessionOperationOptions): Promise<SessionState>;
  /** Server logout; response kaybı logoutUncertain olarak görünür. */
  logout(options?: SessionOperationOptions): Promise<SessionState>;
}

/** Oyuncu client'ının yalnız public, generic yüzeyi. */
export interface PlayerClient {
  /** Cookie/session yaşam döngüsü. */
  readonly session: PlayerSession;
  /** Generic plugin binding'i current authenticated scope'a bağlar. */
  plugin<
    TQueries extends PluginQueryMap,
    TCommands extends PluginCommandMap,
    TModules extends PluginModuleMap,
  >(binding: PluginBinding<TQueries, TCommands, TModules>): BoundPlugin<TQueries, TCommands, TModules>;
  /** Anonymous/public query binding'i credentials olmadan bağlar. */
  publicPlugin<
    TQueries extends PluginQueryMap,
    TCommands extends PluginCommandMap,
    TModules extends PluginModuleMap,
  >(binding: PluginBinding<TQueries, TCommands, TModules>): PublicBoundPlugin<TQueries, TCommands, TModules>;
  /** Authenticated native realtime transport; connect öncesi session gerekir. */
  readonly realtime: RealtimeClient;
  /**
   * Katalog okuması (SPEC-0197 S3b): oyuncu kitlesi, çerez oturumuyla; yalnız oyuncu satırları, `contentRevision` ve `visibility` yoktur.
   * Oturum yoksa 401 (`CrxError`, `Auth`). Koşullu GET: `ifNoneMatch` eşitse `{ status: 304 }`. `catalog.groups`: operatörün yayınladığı içerik grupları (SPEC-0221).
   */
  readonly catalog: PlayerCatalog;
  /**
   * Bildirimler (SPEC-0224 S6): cihaz kaydı, tarayıcı web push açma/kapama ve gelen kutusu. `session.logout()` bu sayfada kayıtlı web
   * cihazını oturumu kapatmadan ÖNCE sunucuda kapatır (hata çıkışı engellemez).
   */
  readonly notifications: PlayerNotifications;
  /**
   * Çekirdek leaderboard okuması (SPEC-0225 K5): oyuncu oturumuyla tablonun ilk sayfası ve oyuncunun kendi satırı.
   *
   * **Neden yazıldı:** Oyun HUD'u günlük sıralamayı sunucu anahtarı olmadan okur. Yalnız oyuncuya açık (`player_visible`)
   * tablolar görünür; yasaklı/silinmiş oyuncular süzülür. `rank` ve `score` kayıpsız `bigint`'tir.
   *
   * # Parametreler
   * - `key: string` — tablo anahtarı (örn. `my-game.daily-earnings`); URL'e kaçırılarak yazılır
   * - `options.limit?: number` — satır sayısı, 1…50 (aksi `CrxError(Contract)`, istek gönderilmez)
   * - `options.signal?: AbortSignal` — iptal
   *
   * # Dönüş
   * - `Promise<PlayerLeaderboardView>` — özet, satırlar ve `me` (`null`: bu sezonda puanı yok)
   *
   * # Hatalar
   * - `CrxError(Auth)` — oturum yok (401); `CrxError(Http)` — tablo yok/görünmez/modül kapalı (404);
   *   `CrxError(Network|Timeout|Cancelled)`; `CrxError(Contract)` — bozuk gövde
   */
  leaderboard(key: string, options?: PlayerLeaderboardOptions): Promise<PlayerLeaderboardView>;
  /**
   * Mağaza (SPEC-0222): oyuncunun görebildiği vitrinler (`store.catalog`) ve kendi oturumuyla satın alma (`store.buy`). Kimlik yalnız çerez oturumundan gelir; tutarlar `bigint`'tir.
   * Satın alma `Idempotency-Key` taşır (verilmezse SDK üretir) ve tipli retleri `storeBuyErrorCode(error)` ile ayrışır.
   */
  readonly store: PlayerStore;
  /** Local client kaynaklarını kapatır; server logout değildir. */
  dispose(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const SAFE_IDENTIFIER = /^[A-Za-z0-9._:-]{1,256}$/;
const SAFE_PROVIDER = /^[a-z][a-z0-9-]{0,63}$/;
const TRANSFER_CODE = /^[A-Za-z0-9_-]{1,128}$/;
const RFC3339_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_LINKED_IDENTITIES = 64;
const SAFE_HEADER = /^[\x21-\x7e]{1,256}$/;
const MAX_DEFAULT_RESPONSE = 2_097_152;
const MAX_REQUEST = 2_097_152;
const MAX_I64 = (1n << 63n) - 1n;
const LOOKUP_ACCEPTED_STATUSES = [202, 404, 409, 410, 422] as const;
/** E-postayla gelen tek kullanımlık token'ın (gerçek biçim 64 küçük hex) yerelde kabul edilen kümesi; URL-güvenli. */
const EMAIL_LINK_TOKEN = /^[A-Za-z0-9_-]{1,512}$/;

/** Oturum sahibinin görünen adını değiştiren Open Play ucu (SPEC-0130 B). */
const RENAME_PATH = "/v1/auth/session/display-name";
/** `rename` hatalarının güvenli operasyon etiketi. */
const RENAME_OPERATION = "rename";
/** Oturum sahibinin parolasını değiştiren ve tüm oturumları düşüren Open Play ucu. */
const CHANGE_PASSWORD_PATH = "/v1/auth/change-password";
/** Misafiri aynı PlayerId üzerinde e-posta kimliğine yükselten Open Play ucu. */
const UPGRADE_GUEST_PATH = "/v1/auth/guest/upgrade/email";
/** Parola sıfırlama bağlantısı isteyen Open Play ucu (SPEC-0049). */
const FORGOT_PASSWORD_PATH = "/v1/auth/forgot-password";
/** Parolayı e-postadaki token ile sıfırlayan Open Play ucu (SPEC-0049). */
const RESET_PASSWORD_PATH = "/v1/auth/reset-password";

/** Hata etiketleri (`CrxError.operation`); `safeMetadata` desenine uyan sabit değerlerdir. */
const SIGN_UP_EMAIL_OPERATION = "sign_up_email";
const SIGN_IN_EMAIL_OPERATION = "sign_in_email";
const UPGRADE_GUEST_OPERATION = "upgrade_guest";
const CHANGE_PASSWORD_OPERATION = "change_password";
const FORGOT_PASSWORD_OPERATION = "forgot_password";
const RESET_PASSWORD_OPERATION = "reset_password";
/** CSRF katmanınca kabul edilmiş 403'ün parola değiştirme akışındaki SDK türevi nedeni. */
const CURRENT_PASSWORD_REJECTED = "current_password_rejected";
/** CSRF katmanınca kabul edilmiş 403'ün parola sıfırlama akışındaki SDK türevi nedeni (token geçersiz/kullanılmış/süresi dolmuş). */
const RESET_TOKEN_REJECTED = "reset_token_rejected";

/** `#mutation` için çağrı başına politika; boş nesne mevcut davranıştır. */
interface MutationPolicy {
  /**
   * Origin lock içinde, her HTTP denemesinden önce (ve deneme için CSRF grant'i
   * alındıysa gönderimden hemen önce bir kez daha) çalışır; atarsa istek gönderilmez.
   */
  readonly beforeAttempt?: () => void;
  /**
   * Origin lock içinde, CSRF token'ı elde edildikten ve son `beforeAttempt`'ten sonra, isteği
   * `#request`'e vermeden hemen önce çalışır; atarsa istek gönderilmez. Bu nokta ile `fetch` arasında
   * `await` yoktur, bu yüzden çağıran "istek gönderildi mi" bilgisini burada kesin olarak işaretler.
   */
  readonly beforeSend?: () => void;
  /**
   * Origin lock içinde, 2xx yanıt alındıktan hemen sonra ve lock bırakılmadan çalışır. Bir state
   * geçişi burada yapılırsa sıradaki mutation'ın `beforeAttempt` kontrolü onu görür.
   */
  readonly afterResponse?: (result: HttpResult) => void;
  /**
   * `true` ise 403 yalnız CSRF katmanının reddiyse taze grant ile yeniden gönderilir: rotated
   * `x-csrf-token` taşıyan (CSRF katmanınca kabul edilmiş) ya da JSON makine kodu (`code`) taşıyan
   * 403 uç işleyicisinin kararıdır ve yeniden denenmez (`isCsrfRejection`).
   */
  readonly retryOnlyCsrfRejected?: boolean;
  /**
   * `true` ise gövdesiz ve içerik türsüz `200` başarı sayılır (`body: null`): forgot/reset uçları
   * sabit, gövdesiz 200 döner. Gövde varsa ve JSON değilse sözleşme ihlalidir; JSON ve `204` her zamanki gibi kabul edilir.
   */
  readonly acceptEmptyOk?: boolean;
}

/**
 * Kimlik uçlarının (e-posta girişi/kaydı, misafir girişi, `upgradeGuest`, kimlik devri) mutation politikası.
 *
 * **Neden yazıldı:** Yanlış parola ya da reddedilen bootstrap sırrı uç işleyicisinin 403'üdür; her 403
 * yeniden gönderilirse kimlik bilgisi ikinci kez denenir ve sunucu tarafı sınırlar yarıya iner
 * (SPEC-0159 B7). Yalnız CSRF katmanı reddi bir kez yeniden gönderilir.
 */
const IDENTITY_MUTATION: MutationPolicy = Object.freeze({ retryOnlyCsrfRejected: true });

function configuration(): CrxError { return new CrxError(ErrorKind.Configuration); }
function contract(): CrxError { return new CrxError(ErrorKind.Contract); }
function disposed(): CrxError { return new CrxError(ErrorKind.Disposed); }
function scopeChanged(): CrxError { return new CrxError(ErrorKind.ScopeChanged); }

function rootUrl(raw: string): string {
  try {
    if (typeof raw !== "string" || raw.trim() !== raw || /[\u0000-\u001f\u007f\\]/.test(raw)) throw new Error();
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) throw new Error();
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error();
    return url.href.replace(/\/+$/, "");
  } catch { throw configuration(); }
}

function bounded(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < minimum || selected > maximum) throw configuration();
  return selected;
}

function safeToken(value: unknown, maximum = 4096): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || !SAFE_TOKEN.test(value)) throw contract();
  return value;
}

function validateBindingReference(binding: { readonly pluginId: string; readonly schemaSha256: string } | null | undefined): void {
  if (!binding || !SAFE_IDENTIFIER.test(binding.pluginId) || typeof binding.schemaSha256 !== "string" || !/^[a-f0-9]{64}$/.test(binding.schemaSha256)) throw contract();
}

function safeProvider(value: string): string {
  if (!SAFE_PROVIDER.test(value)) throw contract();
  return value;
}

function safeOAuthPart(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 4096 || value.trim() !== value || !SAFE_TOKEN.test(value)) throw contract();
  return value;
}

/**
 * Operatörün verdiği kimlik devri kodunu yerelde doğrular ve olduğu gibi döndürür.
 *
 * **Neden yazıldı:** Kod bir sırdır; geçersiz biçimin ağa çıkmasına gerek yoktur ve doğrulama hatası kodu
 * göstermemelidir (sabit mesajlı `Contract`). Gerçek biçim base64url/hex'tir.
 *
 * # Parametreler
 * - `value: unknown` — çağıranın verdiği kod.
 *
 * # Dönüş
 * - `string` — 1..128 karakter `[A-Za-z0-9_-]` kodu.
 *
 * # Hatalar
 * - `CrxError(Contract)` — tip, uzunluk ya da karakter kümesi uymuyorsa (kod hataya girmez).
 */
function safeTransferCode(value: unknown): string {
  if (typeof value !== "string" || !TRANSFER_CODE.test(value)) throw contract();
  return value;
}

/**
 * E-postayla gelen tek kullanımlık sıfırlama token'ını yerelde doğrular ve olduğu gibi döndürür.
 *
 * **Neden yazıldı:** Token bir sırdır; geçersiz biçimin ağa çıkmasına gerek yoktur ve
 * doğrulama hatası token'ı göstermemelidir (sabit mesajlı `Contract`). Kümeyi dar tutmak query/başlık enjeksiyonunu da
 * engeller. Gerçek biçim 64 küçük hex'tir; sunucu biçimi değişirse SDK'nın kırılmaması için `[A-Za-z0-9_-]` kabul edilir.
 *
 * # Parametreler
 * - `value: unknown` — çağıranın verdiği token.
 *
 * # Dönüş
 * - `string` — 1..512 karakter `[A-Za-z0-9_-]` token'ı.
 *
 * # Hatalar
 * - `CrxError(Contract)` — tip, uzunluk ya da karakter kümesi uymuyorsa (token hataya girmez).
 */
function safeEmailLinkToken(value: unknown): string {
  if (typeof value !== "string" || !EMAIL_LINK_TOKEN.test(value)) throw contract();
  return value;
}

function safeCallbackUrl(value: string): string {
  try {
    if (typeof value !== "string" || value.trim() !== value || value.length > 2048) throw new Error();
    const url = new URL(value);
    if (url.username || url.password || url.hash || url.search) throw new Error();
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error();
    return url.href;
  } catch { throw contract(); }
}

function safeOAuthUrl(value: unknown): string {
  try {
    if (typeof value !== "string" || value.trim() !== value || value.length > 4096) throw new Error();
    const url = new URL(value);
    if (url.username || url.password || url.hash || url.protocol !== "https:") throw new Error();
    return url.href;
  } catch { throw contract(); }
}

function originLockName(origin: string): string {
  if (!origin || origin.length > 512) throw configuration();
  let hash = 14_695_981_039_346_656_037n;
  for (const character of origin) {
    hash ^= BigInt(character.codePointAt(0) ?? 0);
    hash = (hash * 1_099_511_628_211n) & ((1n << 64n) - 1n);
  }
  const name = `auth-origin-${hash.toString(16).padStart(16, "0")}`;
  if (!SAFE_IDENTIFIER.test(name)) throw configuration();
  return name;
}

function validateHeaderToken(value: string | null): string | undefined {
  if (value === null) return undefined;
  return SAFE_HEADER.test(value) ? value : undefined;
}

function isAuthStatus(status: number): boolean { return status === 401 || status === 403; }

async function readResponseBody(response: Response, maximum: number, signal: AbortSignal): Promise<string> {
  if (!response.body) throw contract();
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    void response.body.cancel().catch(() => undefined);
    throw contract();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let complete = false;
  let result = "";
  try {
    while (true) {
      if (signal.aborted) throw new CrxError(ErrorKind.Cancelled);
      const chunk = await reader.read();
      if (chunk.done) { complete = true; return result + decoder.decode(); }
      bytes += chunk.value.byteLength;
      if (bytes > maximum) throw contract();
      result += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function abortError(signal: AbortSignal, timeout: boolean): CrxError {
  return new CrxError(signal.aborted ? (timeout ? ErrorKind.Timeout : ErrorKind.Cancelled) : ErrorKind.Network);
}

interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly body: JsonValue | null;
}

interface SessionWire {
  readonly environmentId: EnvironmentId;
  readonly playerId: PlayerId;
  readonly sessionId: SessionId;
  readonly isGuest?: boolean;
  readonly displayName?: string;
  readonly email?: string | null;
}

/**
 * Bir oyuncunun son doğrulanmış profil alanları (SPEC-0147 D3).
 *
 * **Neden yazıldı:** Oturum okuması alanları taşımadığında veya bozuk taşıdığında aynı oyuncunun
 * son geçerli değerleri korunur; başka oyuncuya ya da çıkıştan sonraki oturuma taşınmaz.
 */
interface SessionProfile {
  /** Profilin ait olduğu oyuncu; yalnız aynı oyuncunun yeni oturumunda kullanılır. */
  readonly playerId: PlayerId;
  /** Son geçerli görünen ad; hiç bilinmiyorsa yoktur. */
  readonly displayName?: string;
  /** Son geçerli e-posta veya `null`; hiç bilinmiyorsa yoktur. */
  readonly email?: string | null;
}

interface SessionControllerPort {
  getState(): SessionState;
  subscribe(listener: SessionListener): () => void;
  restore(options: SessionOperationOptions): Promise<SessionState>;
  signInGuest(options: SessionOperationOptions): Promise<AuthenticatedSession>;
  signUpEmail(input: SignUpEmailInput, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  signInEmail(input: SignInEmailInput, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  upgradeGuest(input: UpgradeGuestInput, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  rename(input: RenameInput, options: SessionOperationOptions): Promise<RenameResult>;
  changePassword(input: ChangePasswordInput, options: SessionOperationOptions): Promise<SessionState>;
  requestPasswordReset(input: PasswordResetRequestInput, options: SessionOperationOptions): Promise<void>;
  resetPassword(input: ResetPasswordInput, options: SessionOperationOptions): Promise<void>;
  startOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  startGoogleOAuth(callbackUrl: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  linkOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  startIdentityTransfer(provider: string, callbackUrl: string, code: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  completeOAuth(input: { provider: string; code: string; state: string }, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  completeGoogleOAuth(code: string, state: string, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  listIdentities(options: SessionOperationOptions): Promise<PlayerIdentities>;
  refresh(options: SessionOperationOptions): Promise<SessionState>;
  logout(options: SessionOperationOptions): Promise<SessionState>;
}

class SessionFacade implements PlayerSession {
  readonly #port: SessionControllerPort;
  constructor(port: SessionControllerPort) { this.#port = port; }
  get state(): SessionState { return this.#port.getState(); }
  subscribe(listener: SessionListener): () => void { return this.#port.subscribe(listener); }
  restore(options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.restore(options); }
  signInGuest(options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.signInGuest(options); }
  signUpEmail(input: SignUpEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.signUpEmail(input, options); }
  signInEmail(input: SignInEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.signInEmail(input, options); }
  upgradeGuest(input: UpgradeGuestInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.upgradeGuest(input, options); }
  rename(input: RenameInput, options: SessionOperationOptions = {}): Promise<RenameResult> { return this.#port.rename(input, options); }
  changePassword(input: ChangePasswordInput, options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.changePassword(input, options); }
  requestPasswordReset(input: PasswordResetRequestInput, options: SessionOperationOptions = {}): Promise<void> { return this.#port.requestPasswordReset(input, options); }
  resetPassword(input: ResetPasswordInput, options: SessionOperationOptions = {}): Promise<void> { return this.#port.resetPassword(input, options); }
  startOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.startOAuth(provider, callbackUrl, options); }
  startGoogleOAuth(callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.startGoogleOAuth(callbackUrl, options); }
  linkOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.linkOAuth(provider, callbackUrl, options); }
  startIdentityTransfer(provider: string, callbackUrl: string, code: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.startIdentityTransfer(provider, callbackUrl, code, options); }
  completeOAuth(input: { provider: string; code: string; state: string }, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.completeOAuth(input, options); }
  completeGoogleOAuth(code: string, state: string, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.completeGoogleOAuth(code, state, options); }
  listIdentities(options: SessionOperationOptions = {}): Promise<PlayerIdentities> { return this.#port.listIdentities(options); }
  refresh(options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.refresh(options); }
  logout(options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.logout(options); }
}

/** Cookie tabanlı, scope-fenced oyuncu client'ı. */
export class PlayerClientImpl implements PlayerClient, SessionControllerPort {
  readonly #root: string;
  readonly #origin: string;
  readonly #environmentId: EnvironmentId;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #browser: BrowserAdapter;
  readonly #ownsBrowser: boolean;
  readonly #locks: LockCoordinator;
  readonly #listeners = new Set<SessionListener>();
  readonly #controllers = new Set<AbortController>();
  readonly #plugins = new Set<BoundPlugin<PluginQueryMap, PluginCommandMap, PluginModuleMap>>();
  readonly #publicPlugins = new Set<{ dispose(): void }>();
  readonly #realtimeClient: RealtimeClient;
  readonly #guestBootstrap: GuestBootstrapVault;
  readonly session: PlayerSession;
  #browserUnsubscribe: (() => void) | undefined;
  #csrfChannel: CsrfChannelPort | undefined;
  #state: SessionState = { status: "signedOut" };
  #generation = 0n;
  #profile: SessionProfile | undefined;
  #csrfToken: string | undefined;
  #refreshFlight: Promise<SessionState> | undefined;
  #authAttempt = 0n;
  #disposed = false;

  /** Client config'ini validate eder; ağ isteğini constructor'da başlatmaz. */
  constructor(options: PlayerClientOptions) {
    this.#root = rootUrl(options.baseUrl);
    this.#origin = new URL(this.#root).origin;
    this.#environmentId = asEnvironmentId(options.environmentId);
    if (options.auth !== undefined && options.auth.mode !== "cookie") throw configuration();
    const fetcher = options.fetch ?? globalThis.fetch;
    if (typeof fetcher !== "function") throw configuration();
    this.#fetch = fetcher.bind(globalThis);
    this.#timeoutMs = bounded(options.timeoutMs, 15_000, 1, 120_000);
    this.#maxResponseBytes = bounded(options.maxResponseBytes, MAX_DEFAULT_RESPONSE, 1, 16_777_216);
    this.#guestBootstrap = new GuestBootstrapVault(options.guestBootstrap, { origin: this.#origin, environmentId: this.#environmentId as string });
    if (options.browser) {
      this.#browser = options.browser;
      this.#ownsBrowser = false;
    } else {
      this.#browser = createLocalBrowserAdapter();
      this.#ownsBrowser = true;
    }
    this.#locks = this.#browser.locks;
    this.#browserUnsubscribe = this.#browser.subscribe((event) => this.#onCoordination(event));
    this.#csrfChannel = openCsrfChannel(options.csrf, this.#origin, this.#environmentId, (token) => this.#adoptCsrfToken(token));
    const realtimeOptions: RealtimeClientOptions = {
      ...(options.realtime ?? {}),
      baseUrl: this.#root,
      environmentId: this.#environmentId,
      fetch: this.#fetch,
      getSession: (): RealtimeSession | null => {
        const state = this.#state;
        if (state.status !== "authenticated") return null;
        return { environmentId: state.environmentId, playerId: state.playerId, generation: state.generation };
      },
      csrfExchange: <R extends RealtimeCsrfResponse>(
        send: (csrfToken: string | undefined) => Promise<R>,
        context: RealtimeCsrfExchangeContext,
      ): Promise<R> => this.#csrfExchange(send, context),
      onAuthFailure: (): void => { if (!this.#disposed) this.#setState({ status: "reauthRequired" }); },
    };
    this.#realtimeClient = new RealtimeClient(realtimeOptions);
    this.session = new SessionFacade(this);
  }

  /** Realtime façade; aynı PlayerClient için tek soket sahibi. */
  get realtime(): RealtimeClient { return this.#realtimeClient; }

  /** Katalog yüzeyi; her okuma çerez oturumuyla `#request` üzerinden gider ve 304'ü kabul eder. */
  readonly catalog: PlayerCatalog = createPlayerCatalog({
    resolve: (path: string): string => {
      if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) throw contract();
      return this.#root + path;
    },
    conditional: async (path, options) => {
      const headers: Record<string, string> = {};
      if (options.ifNoneMatch !== undefined) headers["If-None-Match"] = options.ifNoneMatch;
      try {
        const result = await this.#request(path, "GET", undefined, {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        }, undefined, headers, "include", [304]);
        const etag = result.headers.get("etag");
        if (result.status === 304) return { status: 304, etag, body: null };
        if (result.status !== 200) throw contract();
        return { status: 200, etag, body: result.body };
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
  });

  readonly #notificationsController: PlayerNotificationsController = createPlayerNotifications({
    origin: (): string => this.#origin,
    environmentId: (): string => this.#environmentId as string,
    read: async (path, options) => {
      const result = await this.#request(path, "GET", undefined, options);
      return { status: result.status, body: result.body };
    },
    write: async (path, method, body, options) => {
      const result = await this.#mutation(path, body, options, {}, method);
      return { status: result.status, body: result.body };
    },
  });

  /** Bildirim yüzeyi (cihaz kaydı, web push, gelen kutusu); çıkış kancası `logout` içindedir. */
  get notifications(): PlayerNotifications { return this.#notificationsController; }

  /** Çekirdek leaderboard okuması; `catalog` gibi çerez oturumuyla tek `#request` GET'idir. */
  async leaderboard(key: string, options: PlayerLeaderboardOptions = {}): Promise<PlayerLeaderboardView> {
    if (typeof key !== "string" || key.length < 1 || key.length > 200 || /[\u0000-\u001f\u007f]/.test(key)) throw contract();
    const limit = options.limit;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < PLAYER_LEADERBOARD_MIN_LIMIT || limit > PLAYER_LEADERBOARD_MAX_LIMIT)) throw contract();
    const path = `/v1/player/leaderboards/${encodeURIComponent(key)}${limit === undefined ? "" : `?limit=${limit}`}`;
    try {
      const result = await this.#request(path, "GET", undefined, options.signal === undefined ? {} : { signal: options.signal });
      if (result.status !== 200) throw contract();
      return decodePlayerLeaderboardView(result.body);
    } catch (error: unknown) {
      throw normalizePlayerError(error);
    }
  }

  /** Mağaza yüzeyi; okuma çerez oturumuyla `#request`, satın alma CSRF şeridi (`#mutation`) üzerinden gider. */
  readonly store: PlayerStore = createPlayerStore({
    resolve: (path: string): string => {
      if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) throw contract();
      return this.#root + path;
    },
    get: async (path, options) => {
      try {
        return (await this.#request(path, "GET", undefined, options)).body;
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
    post: async (path, body, headers, options) => {
      try {
        return (await this.#mutation(path, body, options, headers)).body;
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
  });

  /** Current generation'ı internal transport fence'i için verir. */
  get generation(): bigint { return this.#generation; }

  /** Binding'i doğrulanmış player/session scope'una bağlar. */
  plugin<TQueries extends PluginQueryMap, TCommands extends PluginCommandMap, TModules extends PluginModuleMap>(
    binding: PluginBinding<TQueries, TCommands, TModules>,
  ): BoundPlugin<TQueries, TCommands, TModules> {
    this.#assertAlive();
    const state = this.#state;
    if (state.status !== "authenticated") throw new CrxError(ErrorKind.Auth);
    validateBindingReference(binding);
    const ownerGeneration = this.#generation;
    const executor = this.#pluginExecutor(binding, ownerGeneration);
    const scope = {
      origin: this.#origin,
      environmentId: state.environmentId as string,
      playerId: state.playerId as string,
      pluginId: binding.pluginId,
      schemaHash: binding.schemaSha256,
    };
    const pluginOptions: BoundPluginOptions = {
      scope,
      journal: this.#browser.journal,
      locks: this.#locks,
    };
    const bound = createBoundPlugin(binding, executor, pluginOptions);
    this.#plugins.add(bound as unknown as BoundPlugin<PluginQueryMap, PluginCommandMap, PluginModuleMap>);
    return bound;
  }

  /**
   * Generated binding'in yalnız anonim/public query yüzeyini bağlar.
   *
   * **Neden yazıldı:** Public şehir/katalog/paylaşım okumaları authenticated
   * player scope'una veya legacy bearer'a ihtiyaç duymamalıdır. Bu metot
   * session signed-out iken de çalışır; command/module/private query erişimi
   * binding ve runtime capability katmanında reddedilir.
   *
   * # Parametreler
   * - `binding: PluginBinding<TQueries, PluginCommandMap, PluginModuleMap>` —
   *   backend artifact'ından üretilmiş plugin binding'i.
   *
   * # Dönüş
   * - `PublicBoundPlugin<TQueries>` — credential'sız public query façade'ı.
   *
   * # Hatalar
   * - `CrxError(CapabilityUnavailable)` — private query çalıştırılmaya
   *   çalışılırsa.
   * - `CrxError(Contract)` — binding metadata'sı geçersizse.
   */
  publicPlugin<
    TQueries extends PluginQueryMap,
    TCommands extends PluginCommandMap,
    TModules extends PluginModuleMap,
  >(binding: PluginBinding<TQueries, TCommands, TModules>): PublicBoundPlugin<TQueries, TCommands, TModules> {
    this.#assertAlive();
    validateBindingReference(binding);
    const bound = createPublicBoundPlugin(binding, this.#publicPluginExecutor());
    this.#publicPlugins.add(bound);
    return bound;
  }

  /** Client'i kapatır; local socket/journal adapter'ı dışında server logout çağırmaz. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    ++this.#authAttempt;
    ++this.#generation;
    for (const controller of this.#controllers) controller.abort();
    this.#controllers.clear();
    this.#realtimeClient.dispose();
    for (const plugin of this.#plugins) plugin.dispose();
    this.#plugins.clear();
    for (const plugin of this.#publicPlugins) plugin.dispose();
    this.#publicPlugins.clear();
    this.#browserUnsubscribe?.();
    this.#browserUnsubscribe = undefined;
    try { this.#csrfChannel?.close(); } catch { /* channel close is best-effort local cleanup */ }
    this.#csrfChannel = undefined;
    this.#setState({ status: "disposed" });
    if (this.#ownsBrowser) await this.#browser.dispose();
  }

  /** SessionControllerPort: state'i ve listener'ları yönetir. */
  getState(): SessionState { return this.#state; }
  subscribe(listener: SessionListener): () => void {
    this.#assertAlive();
    if (typeof listener !== "function") throw configuration();
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async restore(options: SessionOperationOptions = {}): Promise<SessionState> {
    this.#assertAlive();
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    this.#setState({ status: "authenticating" });
    try {
      const result = await this.#request("/v1/auth/session", "GET", undefined, options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = decodeSession(result.body, this.#environmentId);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (safe.status !== null && isAuthStatus(safe.status)) {
        this.#setState({ status: "signedOut" });
        return this.#state;
      }
      this.#setState({ status: "reauthRequired" });
      throw safe;
    }
  }

  async signInGuest(options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    this.#assertAlive();
    // The secret is acquired before the auth lane starts: a missing CSPRNG, a store that never answers
    // (bounded by the call's own timeout and signal) or a cancel is a local failure and leaves the state untouched.
    const acquired = await awaitWithin(this.#guestBootstrap.acquire(), options.timeoutMs ?? this.#timeoutMs, options.signal);
    this.#assertAlive();
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    this.#setState({ status: "authenticating" });
    try {
      await this.#postGuestBootstrap(acquired, owner, authAttempt, options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = await this.#readSession(options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      if (!session) throw new CrxError(ErrorKind.Auth);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (isAccountBanned(safe)) { this.#setState({ status: "banned" }); throw safe; }
      if (safe.kind === ErrorKind.Network || safe.kind === ErrorKind.Timeout || safe.kind === ErrorKind.Cancelled) {
        try {
          const session = await this.#readSession(options);
          if (session) { this.#assertAuthAttempt(authAttempt); return this.#establish(session); }
        } catch { /* response loss remains uncertain; the persisted capability is replayed only by the next explicit call */ }
        this.#setState({ status: "reauthRequired" });
        throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation: "/v1/auth/sign-in/guest", deliveryState: "uncertain" });
      }
      this.#setState(safe.kind === ErrorKind.Auth ? { status: "signedOut" } : { status: "reauthRequired" });
      throw safe;
    }
  }

  /**
   * Misafir bootstrap sırrını sunucuya gönderir; saklı sır reddedilirse bir kez yenisiyle dener.
   *
   * **Neden yazıldı:** Sır saklanıp yeniden sunulduğunda (SPEC-0159 K8g) sunucu onu süresi dolmuş
   * ya da emekli diye reddedebilir; bu durumda misafir kimliği kurtarılamaz ve oyuncunun yeni bir
   * misafirle devam edebilmesi gerekir. Sır istekten **önce** depoya yazıldığı için kayıp yanıt aynı
   * misafire döner.
   * **Kullanım:** Yalnız `signInGuest` çağırır. `account_banned` reddi yeniden denenmez ve sır silinmez
   * (banlı oyuncu yeni misafir açamaz, K9h). Yalnız **depodan gelen** sır reddi yeni sır üretir;
   * bu çağrıda üretilen sırrın reddi çağırana döner. Yalnız uç işleyicisinin 403'ü (CSRF kapısı
   * geçilmiş, döndürülmüş token taşıyor, `account_banned` değil) sırrı döndürür; 401 (`x-crx-env`
   * eksik ya da bozuk) ve CSRF/origin katmanı 403'ü hatayı olduğu gibi çağırana verir ve saklı sır
   * değişmez. Döngü yoktur: en çok iki istek. Döndürme karşılaştır-ve-değiştirdir: başka bir sekme
   * sırrı çoktan döndürdüyse onun değeri kullanılır (tek misafir). Döndürmedeki depo beklemesi yalnız
   * deponun kendi zaman aşımıyla sınırlıdır; ardından giden istek çağrının `timeoutMs` ve `signal` değerine uyar.
   *
   * # Parametreler
   * - `acquired: AcquiredGuestBootstrap` — `signInGuest`'in oturum hattı başlamadan edindiği sır ve depodan gelip gelmediği.
   * - `owner: bigint` — çağrının başındaki scope generation'ı; değişirse yeniden deneme yapılmaz.
   * - `authAttempt: bigint` — çağrının auth deneme sayacı; yeni bir deneme başladıysa yeniden deneme yapılmaz.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Hatalar
   * - `CrxError` — ikinci denemenin ya da yeniden denenmeyen ilk denemenin hatası.
   */
  async #postGuestBootstrap(acquired: AcquiredGuestBootstrap, owner: bigint, authAttempt: bigint, options: SessionOperationOptions): Promise<void> {
    const send = (token: string): Promise<HttpResult> => this.#mutation("/v1/auth/sign-in/guest", { bootstrap_token: token }, options, {}, "POST", IDENTITY_MUTATION);
    try {
      await send(acquired.token);
    } catch (error: unknown) {
      if (!acquired.stored || !isEndpointGuestRejection(error)) throw error;
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const fresh = await this.#guestBootstrap.rotate(acquired.token);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      await send(fresh);
    }
  }

  /**
   * Email + parola ile kayıt olur ve cookie session açar (`POST /v1/auth/sign-up/email`).
   *
   * **Neden yazıldı:** SPEC-0196 S3/S4 iptal edildi; e-posta/parola seçeneği kullanıcı kararıyla (2026-10-30) oyuncuya
   * açık kalır ve SDK sunucunun gerçekten sunduğu bu ucu tüketir (CHG-0774).
   * **Kullanım:** Parola yalnız istek gövdesine yazılır; state, listener, `BroadcastChannel`, journal ya da hata içine
   * girmez. 403 yalnız CSRF katmanı reddiyse bir kez taze grant ile yeniden gönderilir (kimlik denemesi ikinci kez
   * yapılmaz). Başarıda kayıtlı misafir bootstrap sırrı silinir. Yanıt kaybında kör tekrar yoktur: en çok bir session
   * probe'u yapılır. `account_banned` (403 + makine kodu) durumu `banned` yapar, yeniden gönderilmez ve sır silinmez.
   * İstek hiç gönderilmeden (CSRF grant hatası, iptal) biten çağrı durumu çağrıdan önceki haline döndürür.
   *
   * # Parametreler
   * - `input: SignUpEmailInput` — email (3..320), parola (1..1024) ve görünen ad (1..256); C0/DEL yok. Politika sunucudadır.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış, token içermeyen session.
   *
   * # Hatalar
   * Her hata `operation: "sign_up_email"` taşır; parola ve ham sunucu metni taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında (istek yok).
   * - `CrxError(Auth)` — 401/403 (state `signedOut`); `code: account_banned` ise state `banned`.
   * - `CrxError(Http)` — 400 (politika), 409 (adres kayıtlı), 429 ve diğer retler (state `reauthRequired`).
   * - `CrxError(UnknownOutcome)` — yanıt kaybı ve session probe'u da sonuçsuz (`deliveryState: "uncertain"`).
   * - `CrxError(ScopeChanged|Disposed)` — çağrı sürerken oturum ya da client değişti.
   */
  async signUpEmail(input: SignUpEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.#labelled(SIGN_UP_EMAIL_OPERATION, () => {
      this.#assertAlive();
      const credentials = readEmailCredentials(input);
      const displayName = (input as { readonly displayName?: unknown }).displayName;
      if (!validDisplayNameText(displayName)) throw contract();
      return this.#emailAuth("/v1/auth/sign-up/email", SIGN_UP_EMAIL_OPERATION, { ...credentials, display_name: displayName }, options);
    });
  }

  /**
   * Email + parola ile giriş yapar ve cookie session açar (`POST /v1/auth/sign-in/email`).
   *
   * **Neden yazıldı:** `signUpEmail` ile aynı karar (CHG-0774); kayıtlı e-posta hesabıyla dönen oyuncu için giriş kapısı.
   * **Kullanım:** `signUpEmail` ile aynı kurallar: yanlış parola (CSRF katmanı geçilmiş 403) ikinci kez denenmez,
   * başarıda misafir bootstrap sırrı silinir, `account_banned` `banned` yapar. Parolası doğru banlı hesap dışında
   * ret ayrımı sızmaz (düz metin 403).
   *
   * # Parametreler
   * - `input: SignInEmailInput` — email (3..320) ve parola (1..1024); C0/DEL yok.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış, token içermeyen session.
   *
   * # Hatalar
   * Her hata `operation: "sign_in_email"` taşır; `signUpEmail` ile aynı eşleme (409 yoktur).
   */
  async signInEmail(input: SignInEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.#labelled(SIGN_IN_EMAIL_OPERATION, () => {
      this.#assertAlive();
      return this.#emailAuth("/v1/auth/sign-in/email", SIGN_IN_EMAIL_OPERATION, readEmailCredentials(input), options);
    });
  }

  /**
   * Oturumdaki misafiri aynı PlayerId üzerinde email kimliğine yükseltir (`POST /v1/auth/guest/upgrade/email`).
   *
   * **Neden yazıldı:** Misafir ilerlemesi korunarak kalıcı hesap açılır; sunucu tek transaction'da credential ekler,
   * oyuncuyu `is_guest = false` yapar, eski session'ları iptal eder ve replacement session verir (CHG-0774).
   * **Kullanım:** SDK durumu `authenticated` olmalıdır (aksi halde ağsız `CrxError(Auth)`). Parola yalnız gövdeye girer.
   * Başarıda kayıtlı bootstrap sırrı silinir. Sunucunun kesin retleri (400/409/422/429: adres kayıtlı, politika, oran)
   * ve hiç gönderilmeyen istek (CSRF grant hatası, iptal) oturumu düşürmez: durum çağrıdan önceki haline döner
   * (`linkOAuth` ile aynı ilke). 401/403 durumu `signedOut`, `account_banned` `banned` yapar (sır silinmez). Yanıt
   * kaybında VE 5xx'te (sunucu commit'ten sonra da 500 verebilir, geçidin 502/504'ü commit edilmiş yanıtı yutabilir)
   * en çok bir session probe'u yapılır: `is_guest = false` oturum başarıdır; hâlâ misafir oturum
   * `UnknownOutcome` ile döner (oturum canlı kalır); oturum yoksa `reauthRequired` (yeni giriş `signInEmail` iledir).
   *
   * # Parametreler
   * - `input: UpgradeGuestInput` — email (3..320), parola (1..1024), görünen ad (1..256); C0/DEL yok.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — aynı `playerId`, yeni `sessionId`, `isGuest: false`.
   *
   * # Hatalar
   * Her hata `operation: "upgrade_guest"` taşır; parola ve ham sunucu metni taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında (istek yok).
   * - `CrxError(Auth)` — SDK `authenticated` değil (`status: null`, istek yok) ya da 401/403.
   * - `CrxError(Http)` — 400/409/422/429 ve diğer 4xx retleri (oturum olduğu gibi kalır).
   * - `CrxError(UnknownOutcome)` — yanıt kaybı ya da 5xx, sonuç belirsiz (`status` 5xx ise görünür kalır).
   * - `CrxError(ScopeChanged|Disposed)` — çağrı sürerken oturum ya da client değişti.
   */
  async upgradeGuest(input: UpgradeGuestInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.#labelled(UPGRADE_GUEST_OPERATION, () => {
      this.#assertAlive();
      const credentials = readEmailCredentials(input);
      const displayName = (input as { readonly displayName?: unknown }).displayName;
      if (!validDisplayNameText(displayName)) throw contract();
      this.#requireAuthenticated();
      const body: JsonValue = { ...credentials, display_name: displayName };
      return this.#authenticateWithMutation(
        UPGRADE_GUEST_OPERATION,
        async (policy) => {
          await this.#mutation(UPGRADE_GUEST_PATH, body, options, {}, "POST", policy);
          // The upgrade was accepted: the player owns a registered identity now, so the guest capability is dropped.
          void this.#guestBootstrap.clear();
        },
        options,
        { registeredOnly: true, keepSessionOnRejection: true },
      );
    });
  }

  /**
   * Oturum sahibinin görünen adını Open Play'de değiştirir ve sunucunun kaydettiği adı döndürür.
   *
   * **Neden yazıldı:** Consumer'lar `POST /v1/auth/session/display-name` ucunu SDK'nın origin
   * lock'u, CSRF token'ı ve tek retry politikası dışında ham `fetch` ile çağırıyordu; bu, SDK'nın
   * elindeki strict CSRF token'ını habersizce eskitiyordu (SPEC-0367).
   * **Kullanım:** Yalnız `authenticated` state'te çağrılır. Başarıda sunucunun döndürdüğü ad, aynı
   * oyuncunun güncel `AuthenticatedSession`'ına `displayName` olarak yazılır ve dinleyiciler bir kez
   * bildirilir (ad değişmediyse yeni state yayınlanmaz; SPEC-0370). Scope (oyuncu, session),
   * generation, plugin binding'leri ve realtime bağlantısı değişmez; SDK adı normalize etmez — arayüz
   * dönen veya state'teki `displayName`'i göstermelidir. Aynı ad sunucuda no-op'tur, aynı çağrı güvenle tekrarlanır.
   * Rotated CSRF token'ı taşıyan 403 (CSRF katmanı isteği kabul etmiş, ret handler'dan) yeniden
   * denenmez; yalnız token'sız 403 tek bir taze grant ile bir kez yeniden denenir.
   *
   * # Parametreler
   * - `input: RenameInput` — ham görünen ad (1..256 UTF-16 birimi, C0/DEL yok); asıl kural sunucudadır.
   * - `options: SessionOperationOptions` — her HTTP isteği için ayrı deadline (`timeoutMs`) ve caller
   *   iptali; lock bekleyişi ve CSRF grant isteği caller sinyaliyle kesilmez (bekleyişte gelen iptal,
   *   lock alınınca istek gönderilmeden `Cancelled` olur).
   *
   * # Dönüş
   * - `RenameResult` — sunucunun döndürdüğü normalize görünen ad.
   *
   * # Hatalar
   * Her hata `operation: "rename"` taşır; ham sunucu metni ve girdi taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışındaysa (istek yok), 200 gövdesi bozuksa veya
   *   yanıt 200 dışında bir 2xx ise (`status` ile).
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce ya da origin lock beklenirken iptal edilmişse (istek yok).
   * - `CrxError(Auth)` — state `authenticated` değilse (`status: null`), 401 (isteği gönderen session hâlâ
   *   güncelse state `reauthRequired`) veya 403.
   * - `CrxError(ScopeChanged)` — istek öncesinde oturum başka oyuncuya geçmişse (istek yok) ya da yanıt
   *   geldiğinde state artık aynı oyuncu için `authenticated` değilse (başka oyuncu ya da aynı oyuncunun
   *   uçuştaki `refresh`/`restore`'u); ikinci durumda ad sunucuda kaydedilmiş olabilir, aynı adla tekrar no-op'tur.
   * - `CrxError(Http)` — 400 (ad kuralı), 422, 429 (saatlik sınır), 5xx ve diğer HTTP retleri.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra yanıt kaybı/timeout/iptal;
   *   `deliveryState: "uncertain"`.
   * - POST gönderilmeden CSRF grant isteği başarısız olursa o isteğin hatası (`Network`/`Timeout`/`Http`)
   *   olduğu gibi döner; ad gönderilmemiştir, state değişmez.
   * - `CrxError(Disposed)` — client kapalıysa veya uçuşta kapatıldıysa.
   */
  async rename(input: RenameInput, options: SessionOperationOptions = {}): Promise<RenameResult> {
    return this.#labelled(RENAME_OPERATION, () => this.#rename(input, options));
  }

  /**
   * Parolayı değiştirir; başarıda sunucunun tüm oturumları düşürdüğünü yansıtıp `signedOut` döner.
   *
   * **Neden yazıldı:** `POST /v1/auth/change-password` başarısında Open Play çağıranınki dahil oyuncunun tüm session
   * ailelerini iptal eder ve session/refresh cookie'lerini siler. SDK dışı ham çağrı, SDK state'ini ölü bir session
   * ile `authenticated` bırakır ve CSRF reddini "mevcut parola yanlış" ile karıştırır (CHG-0774).
   * **Kullanım:** Yalnız `authenticated` state'te çağrılır; misafir/parolasız hesapta sunucu reddeder. Başarıda `logout`
   * ile aynı geçiş uygulanır (generation +1, `scopeInvalidated` yayını, realtime fence'i, CSRF token temizliği, state
   * `signedOut`); uygulama oyuncuyu yeni parolayla yeniden giriş ekranına götürür. Parolalar yalnız bu isteğin gövdesine
   * yazılır; state, listener, journal, `BroadcastChannel` ya da hata içine girmez. Yanlış mevcut parola K2 kilidine
   * sayılır: CSRF katmanı geçilmiş 403 asla yeniden gönderilmez. Belirsiz sonuçta kör tekrar ve otomatik session probe'u
   * yoktur; gerçek durumu uygulamanın `restore()` çağrısı belirler.
   *
   * # Parametreler
   * - `input: ChangePasswordInput` — mevcut ve yeni parola (her biri 1..1024, C0/DEL yok); politika (8..128) sunucudadır.
   * - `options: SessionOperationOptions` — her HTTP isteği için ayrı deadline ve caller iptali; lock bekleyişi ve CSRF
   *   grant isteği caller sinyaliyle kesilmez (bekleyişte gelen iptal, lock alınınca istek gönderilmeden `Cancelled` olur).
   *
   * # Dönüş
   * - `SessionState` — her zaman `{ status: "signedOut" }`.
   *
   * # Hatalar
   * Her hata `operation: "change_password"` taşır; parola ve ham sunucu metni taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında (istek yok).
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce ya da lock beklenirken iptal edildi (istek yok, state değişmez).
   * - `CrxError(Http, 403, reason: "current_password_rejected")` — CSRF katmanı isteği kabul etti, sunucu mevcut parolayı
   *   ya da credential hesabını reddetti; parola bir kez gönderildi, state değişmez.
   * - `CrxError(Http)` — 400 (yeni parola politikası), 429 ve diğer 4xx; state değişmez.
   * - `CrxError(Auth)` — state `authenticated` değil (`status: null`, istek yok), 401 (isteği gönderen session hâlâ
   *   güncelse state `reauthRequired`) ya da iki kez CSRF reddi (403, `reason: null`).
   * - `CrxError(ScopeChanged)` — istek gönderilmeden önce oturum başka oyuncuya geçmişti.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra 5xx, yanıt kaybı/timeout/iptal ya da 204 olmayan 2xx;
   *   `deliveryState: "uncertain"`, state aynı oyuncu için hâlâ `authenticated` ise `reauthRequired`.
   * - POST gönderilmeden CSRF grant isteği başarısız olursa o isteğin hatası olduğu gibi döner; parola gönderilmemiştir.
   * - `CrxError(Disposed)` — client kapalıysa ya da uçuşta kapatıldıysa (state `disposed` kalır).
   */
  async changePassword(input: ChangePasswordInput, options: SessionOperationOptions = {}): Promise<SessionState> {
    return this.#labelled(CHANGE_PASSWORD_OPERATION, () => this.#changePassword(input, options));
  }

  /**
   * Parola sıfırlama bağlantısı ister (`POST /v1/auth/forgot-password`).
   *
   * **Neden yazıldı:** Parolasını unutan oyuncunun oturumu yoktur; sunucu SPEC-0049'a göre hesabın varlığını sızdırmayan
   * sabit bir 200 verir (CHG-0774).
   * **Kullanım:** Oturum gerekmez ve oturum durumu değişmez. Yanıt gövdesizdir. 403 yalnız CSRF katmanı reddiyse bir kez
   * taze grant ile yeniden gönderilir. Yanıt kaybında kör tekrar yoktur (`UnknownOutcome`); bağlantı e-postayla gelir.
   *
   * # Parametreler
   * - `input: PasswordResetRequestInput` — email (3..320, C0/DEL yok).
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `void` — sunucu isteği kabul etti (adres kayıtlı olmasa da aynı yanıt).
   *
   * # Hatalar
   * Her hata `operation: "forgot_password"` taşır.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında ya da yanıt beklenmeyen gövde taşıyor.
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce iptal edildi (istek yok).
   * - `CrxError(Http)` — 429 (oran sınırı) ve diğer retler; `CrxError(Auth)` — 403.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra yanıt kaybı.
   */
  async requestPasswordReset(input: PasswordResetRequestInput, options: SessionOperationOptions = {}): Promise<void> {
    return this.#labelled(FORGOT_PASSWORD_OPERATION, () => {
      this.#assertAlive();
      const email = (input as { readonly email?: unknown } | null | undefined)?.email;
      if (!validEmailText(email)) throw contract();
      return this.#recoveryMutation(FORGOT_PASSWORD_PATH, { email }, FORGOT_PASSWORD_OPERATION, options, undefined);
    });
  }

  /**
   * E-postadaki token ile yeni parola yazar (`POST /v1/auth/reset-password`).
   *
   * **Neden yazıldı:** Parola sıfırlama akışının ikinci yarısı; token tek kullanımlıktır ve başarıda sunucu o oyuncunun
   * TÜM oturumlarını iptal eder (CHG-0774).
   * **Kullanım:** Oturum gerekmez. SDK oturum durumunu değiştirmez: sıfırlanan hesap bu istemcinin oturumundaki oyuncu
   * olabilir de olmayabilir de; gerçek durumu `restore()` belirler. Token ve parola yalnız gövdeye girer (URL'ye, state'e,
   * hataya, günlüğe girmez). Politika reddi (400) token'ı yakmaz; aynı bağlantı yeniden denenebilir. CSRF katmanı geçilmiş
   * 403 token'ın geçersiz/kullanılmış/süresi dolmuş olduğudur (ayrım sızmaz) ve yeniden gönderilmez. Yanıt kaybında token
   * harcanmış olabilir: `UnknownOutcome`, kör tekrar yok.
   *
   * # Parametreler
   * - `input: ResetPasswordInput` — token (1..512, `[A-Za-z0-9_-]`) ve yeni parola (1..1024, C0/DEL yok).
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `void` — parola değişti, tüm oturumlar düştü.
   *
   * # Hatalar
   * Her hata `operation: "reset_password"` taşır; token, parola ve ham sunucu metni taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında ya da yanıt beklenmeyen gövde taşıyor (istek yok / yanıt).
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce iptal edildi (istek yok).
   * - `CrxError(Http, 403, reason: "reset_token_rejected")` — CSRF katmanı isteği kabul etti, sunucu token'ı reddetti.
   * - `CrxError(Http)` — 400 (parola politikası), 429 ve diğer retler.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra yanıt kaybı.
   */
  async resetPassword(input: ResetPasswordInput, options: SessionOperationOptions = {}): Promise<void> {
    return this.#labelled(RESET_PASSWORD_OPERATION, () => {
      this.#assertAlive();
      const record = input as { readonly token?: unknown; readonly newPassword?: unknown } | null | undefined;
      const token = safeEmailLinkToken(record?.token);
      const newPassword = record?.newPassword;
      if (!validPasswordText(newPassword)) throw contract();
      return this.#recoveryMutation(RESET_PASSWORD_PATH, { token, new_password: newPassword }, RESET_PASSWORD_OPERATION, options, RESET_TOKEN_REJECTED);
    });
  }

  /**
   * E-posta kimlik uçlarının ortak gövdesi (sign-in, sign-up): mutation'ı gönderir, session'ı doğrular.
   *
   * **Neden yazıldı:** İki uç aynı yaşam döngüsünü paylaşır (generation fence'i, tek session probe'u, `banned`
   * eşlemesi); yalnız gövde ve yol değişir.
   * **Kullanım:** Yalnız `signUpEmail`/`signInEmail` çağırır. 403 yalnız CSRF katmanı reddiyse yeniden gönderilir
   * (`IDENTITY_MUTATION`). Sunucu kimlik bilgisini kabul ettiği an kayıtlı misafir bootstrap sırrı silinir.
   *
   * # Parametreler
   * - `path: string` — kimlik ucunun yolu.
   * - `operation: string` — hata etiketi.
   * - `body: JsonValue` — istek gövdesi (parola içerir; hata yoluna taşınmaz).
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış yeni state.
   *
   * # Hatalar
   * - `CrxError` — `#authenticateWithMutation` ile aynı.
   */
  async #emailAuth(path: string, operation: string, body: JsonValue, options: SessionOperationOptions): Promise<AuthenticatedSession> {
    return this.#authenticateWithMutation(
      operation,
      async (policy) => {
        await this.#mutation(path, body, options, {}, "POST", policy);
        // The server accepted the e-mail credential: the player now owns a registered identity, so the guest capability is dropped.
        void this.#guestBootstrap.clear();
      },
      options,
    );
  }

  /**
   * Public metodun hatalarını sabit bir operasyon etiketiyle döndürür.
   *
   * **Neden yazıldı:** Hesap işlemlerinin hataları `CrxError.operation` ile hangi çağrıdan geldiğini söylemelidir; iç
   * katmanların ürettiği hata nesneleri etiketsizdir.
   * **Kullanım:** Yalnız public e-posta/parola metotlarının en dış sarmalayıcısı. Etiket yalnız `CrxError`'a eklenir.
   *
   * # Parametreler
   * - `operation: string` — `safeMetadata` desenine uyan sabit etiket.
   * - `run: () => Promise<T>` — çağrının gövdesi (eşzamanlı fırlatma da yakalanır).
   *
   * # Dönüş
   * - `Promise<T>` — gövdenin sonucu.
   *
   * # Hatalar
   * - `CrxError` — gövdenin hatası, `operation` etiketiyle.
   */
  async #labelled<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error: unknown) {
      throw withOperation(normalizePlayerError(error), operation);
    }
  }

  /**
   * Oturum açan bir kimlik mutation'ını çalıştırır, cookie session'ı doğrulayıp state'e yükseltir.
   *
   * **Neden yazıldı:** E-posta girişi/kaydı ve `upgradeGuest` aynı yaşam döngüsünü paylaşır (generation
   * fence'i, yanıt kaybında tek session probe'u, `banned` eşlemesi); yalnız gönderilen istek değişir.
   * **Kullanım:** Çağrı `authenticating` ile başlar. `send` verilen politikayı `#mutation`'a geçirir: istek hiç
   * gönderilmeden biten çağrı (CSRF grant hatası, iptal) sunucuda hiçbir şeyi değiştirmemiştir ve durum çağrıdan önceki
   * haline döner (önceki durum başka bir akışın geçici durumuysa — `authenticating`, `refreshing`, `signingOut` — o akış
   * bu çağrıyla fence'lenmiştir ve dönülecek yer `reauthRequired` olur). Politika `IDENTITY_MUTATION`'ı taşır.
   * `account_banned` (403 + makine kodu) `banned` yapar ve yeniden denenmez. Ağ/zaman aşımı/iptal sonrası (ve
   * `keepSessionOnRejection` kipinde 5xx sonrası) en çok bir session probe'u yapılır, kimlik bilgisi ikinci kez
   * gönderilmez. Dispose, çağrı sürerken kazanır.
   *
   * # Parametreler
   * - `operation: string` — `UnknownOutcome` için hata etiketi.
   * - `send: (policy: MutationPolicy) => Promise<void>` — mutation'ı verilen politikayla gönderen ve başarıda gerekli
   *   saklama temizliğini yapan adım.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   * - `mode.registeredOnly: boolean` — `true` ise (`upgradeGuest`) probe'un bulduğu misafir oturum başarı sayılmaz.
   * - `mode.keepSessionOnRejection: boolean` — `true` ise (`upgradeGuest`) sunucunun 4xx `Http` retleri durumu değiştirmez;
   *   5xx kesin ret sayılmaz (commit sonrası da üretilebilir) ve yanıt kaybı gibi tek probe ile çözülür.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış yeni state.
   *
   * # Hatalar
   * - `CrxError(ScopeChanged|Disposed)` — çağrı sürerken scope/auth denemesi değişti ya da client kapandı.
   * - `CrxError(Auth)` — banlı hesap (`code: ACCOUNT_BANNED_CODE`), reddedilen kimlik bilgisi veya session yok.
   * - `CrxError(UnknownOutcome)` — yanıt kaybı ve session probe'u da sonuçsuz.
   */
  async #authenticateWithMutation(
    operation: string,
    send: (policy: MutationPolicy) => Promise<void>,
    options: SessionOperationOptions,
    mode: { readonly registeredOnly?: boolean; readonly keepSessionOnRejection?: boolean } = {},
  ): Promise<AuthenticatedSession> {
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    // An in-flight flow's transient state is not a place to return to: this attempt just fenced that flow, nobody would settle it.
    const before = this.#state;
    const previous: SessionState = before.status === "authenticating" || before.status === "refreshing" || before.status === "signingOut"
      ? { status: "reauthRequired" }
      : before;
    // `sent` is true only while the latest attempt's request has been handed to `fetch` (a CSRF re-send resets it).
    let sent = false;
    const policy: MutationPolicy = {
      ...IDENTITY_MUTATION,
      beforeAttempt: () => { sent = false; },
      beforeSend: () => {
        // An already-aborted signal never reaches the network: nothing was sent, so nothing is uncertain.
        if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
        sent = true;
      },
    };
    this.#setState({ status: "authenticating" });
    try {
      await send(policy);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = await this.#readSession(options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      if (!session) throw new CrxError(ErrorKind.Auth);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (isAccountBanned(safe)) { this.#setState({ status: "banned" }); throw safe; }
      if (!sent) { this.#setState(previous); throw safe; }
      if (isTransportLoss(safe) || (mode.keepSessionOnRejection === true && isServerFault(safe))) {
        // The credential may have been applied (a lost answer, or a 5xx the server raised after its commit, or a gateway
        // 502/504 that swallowed a committed answer); probe the cookie jar once and never re-send it.
        let probed: SessionWire | null = null;
        try { probed = await this.#readSession(options); } catch { /* response loss stays uncertain */ }
        if (this.#disposed) throw disposed();
        if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
        if (probed !== null && (mode.registeredOnly !== true || probed.isGuest === false)) return this.#establish(probed);
        if (probed !== null) this.#establish(probed); else this.#setState({ status: "reauthRequired" });
        throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation, deliveryState: "uncertain" });
      }
      // Only a 4xx is a definite refusal that proves nothing changed on the server (5xx took the probe branch above).
      if (mode.keepSessionOnRejection === true && safe.kind === ErrorKind.Http) { this.#setState(previous); throw safe; }
      this.#setState(safe.kind === ErrorKind.Auth ? { status: "signedOut" } : { status: "reauthRequired" });
      throw safe;
    }
  }

  /**
   * Oturumsuz kurtarma isteklerinin (forgot, reset) ortak gövdesi.
   *
   * **Neden yazıldı:** İki uç da gövdesiz sabit 200 döner, oturum durumunu değiştirmez ve aynı CSRF/yeniden gönderim
   * kurallarını ister; kör tekrarın token ya da posta kotası yakacağı yerde "belirsiz" sonuç tek yerde işaretlenir.
   * **Kullanım:** Yalnız `requestPasswordReset`/`resetPassword` çağırır. 403 yalnız CSRF katmanı
   * reddiyse bir kez taze grant ile yeniden gönderilir. Gönderimden sonra ağ/zaman aşımı/iptal kaybı `UnknownOutcome`
   * olur. Gönderimden önce biten çağrı (iptal, CSRF grant hatası) olduğu gibi döner.
   *
   * # Parametreler
   * - `path: string` — ucun yolu.
   * - `body: JsonValue` — istek gövdesi (sır içerebilir; hata yoluna taşınmaz).
   * - `operation: string` — hata etiketi.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   * - `rejectedReason: string | undefined` — verilirse CSRF katmanı geçilmiş 403 bu `reason` ile `Http` olur.
   *
   * # Hatalar
   * - `CrxError` — yukarıdaki eşleme; etiket public sarmalayıcıdadır.
   */
  async #recoveryMutation(path: string, body: JsonValue, operation: string, options: SessionOperationOptions, rejectedReason: string | undefined): Promise<void> {
    if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    let sent = false;
    try {
      await this.#mutation(path, body, options, {}, "POST", {
        retryOnlyCsrfRejected: true,
        acceptEmptyOk: true,
        beforeSend: () => {
          if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
          sent = true;
        },
      });
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      const safe = normalizePlayerError(error);
      if (!sent) throw safe;
      if (rejectedReason !== undefined && safe.status === 403 && ENDPOINT_REJECTIONS.has(safe) && !isAccountBanned(safe)) {
        throw new CrxError(ErrorKind.Http, 403, safe.attempts, { reason: rejectedReason });
      }
      if (isTransportLoss(safe)) throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation, deliveryState: "uncertain" });
      throw safe;
    }
  }

  /** `rename` akışı; hata etiketlemesi public sarmalayıcıdadır. */
  async #rename(input: RenameInput, options: SessionOperationOptions): Promise<RenameResult> {
    this.#assertAlive();
    const displayName: unknown = input?.displayName;
    if (!validDisplayNameText(displayName)) throw contract();
    if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    const owner = this.#requireAuthenticated();
    const guard = (): void => this.#assertSamePlayer(owner.playerId);
    // True only once the current attempt's POST is handed to `#request`, which reaches `fetch` without awaiting.
    let sent = false;
    let result: HttpResult;
    try {
      result = await this.#mutation(RENAME_PATH, { displayName }, options, {}, "POST", {
        beforeAttempt: () => { sent = false; guard(); },
        beforeSend: () => {
          if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
          sent = true;
        },
        retryOnlyCsrfRejected: true,
      });
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      const safe = normalizePlayerError(error);
      // Nothing left the client (cancelled in the lock queue, CSRF grant failed, scope moved): no outcome to doubt.
      if (!sent) throw safe;
      if (safe.kind === ErrorKind.Auth && safe.status === 401) this.#markReauthRequired(owner);
      // The name may already be stored; the SDK never resends it on its own.
      if (isTransportLoss(safe)) throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { deliveryState: "uncertain" });
      throw safe;
    }
    guard();
    if (result.status !== 200) throw new CrxError(ErrorKind.Contract, result.status);
    const confirmed = dataRecord(result.body).displayName;
    if (!validDisplayNameText(confirmed)) throw contract();
    // SPEC-0370 (Open Play SPEC-0147 D3): `guard()` above proved the state is still this player's session.
    const current = this.#requireAuthenticated();
    if (current.displayName !== confirmed) {
      const renamed: AuthenticatedSession = { ...current, displayName: confirmed };
      this.#profile = {
        playerId: renamed.playerId,
        displayName: confirmed,
        ...(renamed.email === undefined ? {} : { email: renamed.email }),
      };
      this.#setState(renamed);
    }
    return { displayName: confirmed };
  }

  /** `changePassword` akışı; hata etiketlemesi public sarmalayıcıdadır. */
  async #changePassword(input: ChangePasswordInput, options: SessionOperationOptions): Promise<SessionState> {
    this.#assertAlive();
    const record = input as { readonly currentPassword?: unknown; readonly newPassword?: unknown } | null | undefined;
    const currentPassword = record?.currentPassword;
    const newPassword = record?.newPassword;
    if (!validPasswordText(currentPassword) || !validPasswordText(newPassword)) throw contract();
    if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    const owner = this.#requireAuthenticated();
    let ended: SessionState | undefined;
    // True only once the current attempt's POST is handed to `#request`, which reaches `fetch` without awaiting.
    let sent = false;
    let result: HttpResult;
    try {
      result = await this.#mutation(
        CHANGE_PASSWORD_PATH,
        { old_password: currentPassword, new_password: newPassword },
        options,
        {},
        "POST",
        {
          beforeAttempt: () => { sent = false; this.#assertSamePlayer(owner.playerId); },
          beforeSend: () => {
            if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
            sent = true;
          },
          // Every session of this player is gone once the server answers 204. Publish that
          // before the origin lock is released so no queued mutation runs on the dead session.
          afterResponse: (response) => { if (response.status === 204 && !this.#disposed) ended = this.#endAllSessions(); },
          retryOnlyCsrfRejected: true,
        },
      );
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      const safe = normalizePlayerError(error);
      if (safe.kind === ErrorKind.ScopeChanged || safe.kind === ErrorKind.Disposed) throw safe;
      // Nothing left the client (cancelled in the lock queue or the CSRF grant failed): the password is unchanged.
      if (!sent) throw safe;
      if (safe.status === 403 && ENDPOINT_REJECTIONS.has(safe) && !isAccountBanned(safe)) {
        // CSRF accepted the request and the session is valid (otherwise 401): the
        // handler refused the current password or the account has no credential.
        throw new CrxError(ErrorKind.Http, 403, safe.attempts, { reason: CURRENT_PASSWORD_REJECTED });
      }
      if (safe.status !== null && safe.status >= 400 && safe.status <= 499) {
        if (safe.status === 401) this.#markReauthRequired(owner);
        throw safe;
      }
      // 5xx, transport loss or an unreadable reply: the password and the session
      // revocation may have committed (they are separate server calls), so a newer
      // session of the same player may be gone as well.
      this.#markReauthRequired(owner, false);
      throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { deliveryState: "uncertain" });
    }
    if (this.#disposed) throw disposed();
    if (result.status !== 204 || ended === undefined) {
      this.#markReauthRequired(owner, false);
      throw new CrxError(ErrorKind.UnknownOutcome, result.status, 0, { deliveryState: "uncertain" });
    }
    return ended;
  }

  /**
   * OAuth giriş akışını başlatır ve dönen `state`'i bu tarayıcıya bağlar (SPEC-0196 G10).
   *
   * **Neden yazıldı:** Giriş niyetinde sunucu `state`'i yalnız bir kez tüketir ama başlatan tarayıcıyı
   * bilmez; `{state, provider, intent: signin, startedAt}` kaydı `sessionStorage`'a yazılmadan
   * `completeOAuth` bu `state`'i kabul etmez (saldırganın `code`/`state` çiftini kurbana tamamlatma
   * saldırısı, login CSRF).
   * **Kullanım:** Dönen `url`'e tarayıcıyı yönlendirmeden önce çağrılır; aynı sekmede `completeOAuth` ile
   * tamamlanır. Yalnız en son başlatılan akış tamamlanabilir (yeni başlatma eskisinin kaydını ezer);
   * kayıt 10 dakika sonra geçersizdir. `sessionStorage` yoksa (SSR/Node, izin reddi) ağ isteği
   * gönderilmez; sunucuda boşa `state` üretilmez ve tamamlanamayacak bir akışa girilmez. Oturum durumu değişmez.
   *
   * # Parametreler
   * - `provider: string` — `[a-z][a-z0-9-]{0,63}` sağlayıcı adı (`google`).
   * - `callbackUrl: string` — oyun domaininde HTTPS (ya da loopback HTTP) callback adresi; sorgu/fragment yok.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — güvenli authorize URL'i ve opaque `state`.
   *
   * # Hatalar
   * - `CrxError(Storage, code: oauth_storage_unavailable)` — `sessionStorage` erişilemez ya da yazılamıyor.
   * - `CrxError(Contract)` — provider/callback ya da sunucu yanıtı sözleşmeye uymuyor.
   * - `CrxError(Http|Auth|Network|Timeout|Cancelled|Disposed)` — istek hataları (örn. 429 oran sınırı).
   */
  async startOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> {
    this.#assertAlive();
    const normalizedProvider = safeProvider(provider);
    const callback = safeCallbackUrl(callbackUrl);
    return this.#startBrowserFlow(OAuthIntent.SignIn, `/v1/auth/sign-in/oauth/${encodeURIComponent(normalizedProvider)}`, normalizedProvider, { callback_url: callback }, options);
  }

  /**
   * Oturumdaki oyuncuya bir sağlayıcı kimliği bağlama akışını başlatır (`POST /v1/auth/link/{provider}`).
   *
   * **Neden yazıldı:** Misafir ilerlemesini koruyarak Google'a bağlanmak için sunucu callback'i, linki
   * başlatan oturumla eşler; bu yüzden başlangıç mevcut oturum çerezini kullanır ve SDK oturumsuzken hiç denemez.
   * **Kullanım:** `startOAuth` ile aynı biçim ve aynı `sessionStorage` bağı; kayıt niyeti `link`.
   * Başlangıçta 422 `provider_already_linked` (oyuncuda bu sağlayıcı zaten bağlı) ve 429 `CrxError(Http)` olarak
   * döner; `message` SDK'da taşınmaz, ayrım HTTP durumuyladır. Oturum durumu değişmez.
   *
   * # Parametreler
   * - `provider: string` — sağlayıcı adı.
   * - `callbackUrl: string` — oyun domaininde callback adresi.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — authorize URL'i ve opaque `state`.
   *
   * # Hatalar
   * - `CrxError(Auth)` — SDK durumu `authenticated` değil (ağ isteği gönderilmez, durum değişmez).
   * - `CrxError(Storage, code: oauth_storage_unavailable)` — `sessionStorage` erişilemez ya da yazılamıyor.
   * - `CrxError(Contract|Http|Auth|Network|Timeout|Cancelled|Disposed)` — `startOAuth` ile aynı.
   */
  async linkOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> {
    this.#assertAlive();
    const normalizedProvider = safeProvider(provider);
    const callback = safeCallbackUrl(callbackUrl);
    if (this.#state.status !== "authenticated") throw new CrxError(ErrorKind.Auth);
    return this.#startBrowserFlow(OAuthIntent.Link, `/v1/auth/link/${encodeURIComponent(normalizedProvider)}`, normalizedProvider, { callback_url: callback }, options);
  }

  /**
   * Operatörün verdiği tek kullanımlık kodla kimlik devri akışını başlatır
   * (`POST /v1/auth/identity-transfer/start/{provider}`).
   *
   * **Neden yazıldı:** E-postasız kurtarmada operatör oyuncuya bir devir kodu verir; oyuncu yeni
   * sağlayıcı kimliğini o koda bağlayarak eski sürücüsüne girer. Oturum gerekmez.
   * **Kullanım:** `startOAuth` ile aynı biçim ve aynı `sessionStorage` bağı; kayıt niyeti `transfer`.
   * Kod yalnız istek gövdesine girer: hata mesajına, `CrxError` alanlarına, oturum durumuna, `sessionStorage`
   * kaydına ya da günlüğe yazılmaz. Yerel doğrulama: 1..128 karakter `[A-Za-z0-9_-]`.
   * Tamamlama aynı `completeOAuth` ile yapılır. Oturum durumu değişmez.
   *
   * # Parametreler
   * - `provider: string` — sağlayıcı adı.
   * - `callbackUrl: string` — oyun domaininde callback adresi.
   * - `code: string` — operatörün verdiği tek kullanımlık devir kodu (base64url/hex); sır olarak ele alınır.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — authorize URL'i ve opaque `state`.
   *
   * # Hatalar
   * - `CrxError(Contract)` — `code` biçimi geçersiz (ağ isteği gönderilmez; mesajda kod yoktur) ya da diğer sözleşme ihlalleri.
   * - `CrxError(Storage, code: oauth_storage_unavailable)` — `sessionStorage` erişilemez ya da yazılamıyor.
   * - `CrxError(Http|Auth|Network|Timeout|Cancelled|Disposed)` — istek hataları (yanlış/tüketilmiş kod, 429).
   */
  async startIdentityTransfer(provider: string, callbackUrl: string, code: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> {
    this.#assertAlive();
    const normalizedProvider = safeProvider(provider);
    const callback = safeCallbackUrl(callbackUrl);
    const transferCode = safeTransferCode(code);
    return this.#startBrowserFlow(OAuthIntent.Transfer, `/v1/auth/identity-transfer/start/${encodeURIComponent(normalizedProvider)}`, normalizedProvider, { callback_url: callback, code: transferCode }, options);
  }

  /**
   * Üç OAuth başlangıcının ortak gövdesi: depo denetimi, istek, yanıt doğrulaması, bağ kaydı.
   *
   * **Neden yazıldı:** Giriş, bağlama ve devir aynı biçimi paylaşır; bağ kaydının yazılmadan sonuç
   * döndürülmemesi tek yerde garanti edilir.
   * **Kullanım:** Yalnız `startOAuth`/`linkOAuth`/`startIdentityTransfer` çağırır. Depo, ağdan önce
   * denetlenir; kayıt, sunucu yanıtı doğrulandıktan sonra ve çağırana dönmeden önce yazılır. Kayıt yazılamazsa
   * sonuç döndürülmez. Devir kodu bir kimlik bilgisidir: devir başlangıcında 403 yalnız gerçek bir CSRF
   * reddiyse (`#mutation` `IDENTITY_MUTATION`) taze grant ile yeniden gönderilir, yanlış kod ikinci kez denenmez.
   *
   * # Parametreler
   * - `intent: OAuthIntent` — kayda yazılacak niyet.
   * - `path: string` — başlangıç ucunun yolu.
   * - `provider: string` — normalize edilmiş provider.
   * - `body: JsonValue` — istek gövdesi (devirde kodu içerir; hata yoluna taşınmaz).
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — doğrulanmış authorize URL'i ve `state`.
   *
   * # Hatalar
   * - `CrxError(Storage)` — depo erişilemez/yazılamaz; `CrxError(Contract)` — yanıt sözleşmeye uymuyor; istek hataları.
   */
  async #startBrowserFlow(intent: OAuthIntent, path: string, provider: string, body: JsonValue, options: SessionOperationOptions): Promise<OAuthStartResult> {
    assertOAuthStorageAvailable();
    const result = await this.#mutation(path, body, options, {}, "POST", intent === OAuthIntent.Transfer ? IDENTITY_MUTATION : {});
    this.#assertAlive();
    const record = dataRecord(result.body);
    const started: OAuthStartResult = { url: safeOAuthUrl(record.url), state: safeToken(record.state, 512) };
    writePendingOAuth(started.state, provider, intent);
    return started;
  }

  /**
   * Google OAuth başlangıcını generic provider yüzeyine güvenli biçimde bağlar.
   *
   * **Neden yazıldı:** Oyunlar provider adını serbest metin olarak tekrar
   * etmeden aynı OAuth sözleşmesini kullanabilmelidir.
   * **Kullanım:** Backend'in döndürdüğü authorize URL'i browser'a yönlendirmeden
   * önce çağrılır; callback/session exchange bu SDK'nın dışında, backend'e aittir.
   *
   * # Parametreler
   * - `callbackUrl: string` — backend callback'inin HTTPS veya loopback adresi.
   * - `options: SessionOperationOptions` — timeout ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — güvenli authorize URL'i ve opaque state.
   *
   * # Hatalar
   * - `CrxError` — client kapalı, callback sözleşmesi veya backend yanıtı geçersizse.
   */
  startGoogleOAuth(callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> {
    return this.startOAuth("google", callbackUrl, options);
  }

  /**
   * OAuth callback kodunu backend callback endpoint'ine teslim eder ve session'ı
   * yalnız `/v1/auth/session` probe'u ile doğrular.
   *
   * **Neden yazıldı:** OAuth provider cevabındaki token/secret SDK public
   * state'ine taşınmadan, browser cookie session'ı ile tamamlanabilmelidir.
   * **Kullanım:** Uygulamanın callback route'u `code` ve `state` değerlerini
   * aldıktan sonra, akışı başlatan **aynı sekmede** çağırır; nonce/PKCE ve replay kontrolü
   * backend'e aittir. Ağdan önce `provider`/`state`, `startOAuth`/`linkOAuth`/`startIdentityTransfer`'in
   * yazdığı `sessionStorage` kaydıyla eşleştirilir (SPEC-0196 G10): kayıt yok, 10 dakikadan eski,
   * bozuk ya da farklıysa veya depo erişilemezse `CrxError` fırlatılır, **ağ isteği gönderilmez ve
   * oturum durumu değişmez**. Eşleşen kayıt ağ isteğinden ÖNCE silinir (tek kullanım): aynı çağrının
   * tekrarı yerelde reddedilir. Eşleşmeyen çağrı gerçek kaydı silmez. Callback yanıtı
   * kaybolursa SDK aynı code'u körlemesine tekrar göndermez, en fazla bir kontrollü session probe'u yapar.
   * Link niyetinde sunucunun kesin ret cevabı (409 `account_already_linked`: kimlik başka sürücüde,
   * birleştirme yok; 422 `provider_already_linked`; 429) mevcut oturumu düşürmez: durum çağrıdan önceki
   * haline döner (diğer niyetlerde ret `signedOut`/`reauthRequired` olur). `message` SDK'da taşınmaz; ayrım HTTP durumuyladır.
   *
   * # Parametreler
   * - `input: { provider: string; code: string; state: string }` — doğrulama
   *   için backend'e iletilecek bounded OAuth callback değerleri.
   * - `options: SessionOperationOptions` — toplam deadline ve caller iptali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış, token içermeyen session.
   *
   * # Hatalar
   * - `CrxError(Auth, code: oauth_binding_missing)` — bekleyen kayıt yok/süresi dolmuş/bozuk (ağsız).
   * - `CrxError(Auth, code: oauth_binding_mismatch)` — provider ya da state kayıtla uyuşmuyor (ağsız).
   * - `CrxError(Storage, code: oauth_storage_unavailable)` — `sessionStorage` erişilemez; bağ kanıtlanamaz (ağsız).
   * - `CrxError(UnknownOutcome)` — callback uygulanmış olabilir ancak session
   *   probe'u kesinleşmemişse.
   * - `CrxError(Auth|Http|Contract|Network|Timeout|Cancelled)` — callback veya
   *   session sözleşmesi başarısızsa.
   */
  async completeOAuth(
    input: { provider: string; code: string; state: string },
    options: SessionOperationOptions = {},
  ): Promise<AuthenticatedSession> {
    this.#assertAlive();
    const provider = safeProvider(input?.provider);
    const code = safeOAuthPart(input?.code);
    const state = safeOAuthPart(input?.state);
    // G10: the binding is proven (and the record spent) before any state change or network request.
    const intent = consumePendingOAuth(provider, state);
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    const callbackPath = `/v1/auth/callback/${encodeURIComponent(provider)}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    let callbackReturned = false;
    const previous = this.#state;
    this.#setState({ status: "authenticating" });
    try {
      // The response body is intentionally ignored. It may contain a provider
      // credential or implementation-specific secret; only the cookie session
      // probe below is promoted to the SDK's public state.
      await this.#request(callbackPath, "GET", undefined, options);
      callbackReturned = true;
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = await this.#readSession(options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      if (!session) throw new CrxError(ErrorKind.Auth);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (!callbackReturned && (safe.kind === ErrorKind.Network || safe.kind === ErrorKind.Timeout)) {
        // A lost callback response can still mean the provider exchange committed.
        // Probe the current cookie jar once; never resend code/state.
        try {
          const session = await this.#readSession(options);
          if (session) { this.#assertAuthAttempt(authAttempt); return this.#establish(session); }
        } catch { /* The callback outcome remains unknown. */ }
        this.#setState({ status: "reauthRequired" });
        throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation: "oauth_callback", deliveryState: "uncertain" });
      }
      // A refused link (409/422/429) never touched the cookie session: the player stays where they were.
      if (intent === OAuthIntent.Link && !callbackReturned && safe.kind === ErrorKind.Http) {
        this.#setState(previous);
        throw safe;
      }
      this.#setState(safe.kind === ErrorKind.Auth ? { status: "signedOut" } : { status: "reauthRequired" });
      throw safe;
    }
  }

  /** Google callback'ini generic provider completion sözleşmesine bağlar. */
  completeGoogleOAuth(code: string, state: string, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.completeOAuth({ provider: "google", code, state }, options);
  }

  /**
   * Oturumdaki oyuncunun bağlı sağlayıcı kimliklerini okur (`GET /v1/auth/identities`).
   *
   * **Neden yazıldı:** "Hesabım" ekranı ve link kararı (zaten bağlı mı, son sağlayıcı mı) sunucunun
   * tek doğruluk kaynağına bakmalıdır; liste yalnız sağlayıcı adı ve bağlanma anını taşır.
   * **Kullanım:** Salt okunur; oturum durumunu değiştirmez (401 yalnız çağırana `CrxError(Auth)` olarak döner).
   * Sunucu bu yanıtı `private, no-store` verir; SDK de `cache: no-store` ile ister. Çağrı sürerken oturum
   * çıkış/yenileme/başka oyuncuyla değişirse sonuç eski scope'a ait sayılır ve atılır.
   *
   * # Parametreler
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `PlayerIdentities` — `playerId` ve `identities` (`provider` + `linkedAt`), camelCase.
   *
   * # Hatalar
   * - `CrxError(Contract)` — yanıt biçimi beklenenden farklı (tip, UUID, sağlayıcı adı, RFC 3339, uzunluk).
   * - `CrxError(ScopeChanged)` — çağrı sürerken oturum scope'u değişti.
   * - `CrxError(Auth|Http|Network|Timeout|Cancelled|Disposed)` — istek hataları.
   */
  async listIdentities(options: SessionOperationOptions = {}): Promise<PlayerIdentities> {
    this.#assertAlive();
    const owner = this.#generation;
    const result = await this.#request("/v1/auth/identities", "GET", undefined, options);
    this.#assertGeneration(owner);
    return decodeIdentities(result.body);
  }

  refresh(options: SessionOperationOptions = {}): Promise<SessionState> {
    this.#assertAlive();
    if (this.#refreshFlight) return this.#refreshFlight;
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    const operation = this.#refreshOnce(owner, authAttempt, options);
    this.#refreshFlight = operation;
    void operation.finally(() => { if (this.#refreshFlight === operation) this.#refreshFlight = undefined; }).catch(() => undefined);
    return operation;
  }

  async logout(options: SessionOperationOptions = {}): Promise<SessionState> {
    this.#assertAlive();
    if (this.#state.status === "signedOut") return this.#state;
    if (this.#state.status === "disposed") throw disposed();
    // SPEC-0224 T23: the registered web push device is released BEFORE the session ends (the delete needs the session).
    // Only awaited when a device exists, so the logout timing is unchanged otherwise; no failure here can block the exit.
    if (this.#notificationsController.hasRegisteredDevice) await this.#notificationsController.releaseForLogout(options);
    // A banned player leaves through logout without the stored guest secret: dropping it would let the same
    // player open a fresh guest and walk around the ban (SPEC-0159 K9h).
    const wasBanned = this.#state.status === "banned";
    const authAttempt = ++this.#authAttempt;
    const previousGeneration = this.#generation;
    ++this.#generation;
    const owner = this.#generation;
    this.#browser.publish({ type: "scopeInvalidated", generation: previousGeneration });
    this.#setState({ status: "signingOut" });
    this.#realtimeClient.invalidate();
    try {
      await this.#mutation("/v1/auth/logout", {}, options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      this.#csrfToken = undefined;
      if (!wasBanned) void this.#guestBootstrap.clear();
      this.#setState({ status: "signedOut" });
      return this.#state;
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (safe.status !== null && isAuthStatus(safe.status)) {
        this.#csrfToken = undefined;
        // 401 = oturum sunucuda zaten yok (çıkış tamam); 403 belirsizdir (CSRF/yetki), misafir kimliği silinmez.
        if (safe.status === 401 && !wasBanned) void this.#guestBootstrap.clear();
        this.#setState({ status: "signedOut" });
        return this.#state;
      }
      this.#setState({ status: "logoutUncertain" });
      throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation: "logout", deliveryState: "uncertain" });
    }
  }

  /** Auth state değişiminde realtime ve eski plugin işleri için fence noktası. */
  invalidate(): void { if (!this.#disposed) this.#realtimeClient.invalidate(); }

  async #refreshOnce(owner: bigint, authAttempt: bigint, options: SessionOperationOptions): Promise<SessionState> {
    this.#setState({ status: "refreshing" });
    try {
      await this.#mutation("/v1/auth/refresh", {}, options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = await this.#readSession(options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      if (!session) throw new CrxError(ErrorKind.Auth);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (isAccountBanned(safe)) { this.#setState({ status: "banned" }); throw safe; }
      if (safe.kind === ErrorKind.Network || safe.kind === ErrorKind.Timeout || safe.kind === ErrorKind.Cancelled || safe.kind === ErrorKind.UnknownOutcome) {
        // Refresh rotation may have committed. Probe once with the browser's current
        // cookie jar; the old refresh token is never sent a second time by this path.
        try {
          const session = await this.#readSession(options);
          if (session) { this.#assertAuthAttempt(authAttempt); return this.#establish(session); }
        } catch { /* reauthRequired is the honest state */ }
      }
      this.#setState({ status: "reauthRequired" });
      throw safe.kind === ErrorKind.Auth ? safe : new CrxError(ErrorKind.Auth, safe.status, safe.attempts);
    }
  }

  async #readSession(options: RequestOptions): Promise<SessionWire | null> {
    try {
      const result = await this.#request("/v1/auth/session", "GET", undefined, options);
      return decodeSession(result.body, this.#environmentId);
    } catch (error: unknown) {
      const safe = normalizePlayerError(error);
      if (safe.status !== null && isAuthStatus(safe.status)) return null;
      throw safe;
    }
  }

  #establish(session: SessionWire): AuthenticatedSession {
    // A registered (non-guest) identity must not stay reachable through the stored guest capability (SPEC-0159 K8g).
    if (session.isGuest === false) void this.#guestBootstrap.clear();
    const previousGeneration = this.#generation;
    const generation = ++this.#generation;
    this.#browser.publish({ type: "scopeInvalidated", generation: previousGeneration });
    this.#realtimeClient.invalidate();
    // SPEC-0147 D3: an omitted or malformed profile field keeps the same player's last valid value.
    const known = this.#profile?.playerId === session.playerId ? this.#profile : undefined;
    const displayName = session.displayName ?? known?.displayName;
    const email = session.email !== undefined ? session.email : known?.email;
    const profile: SessionProfile = {
      playerId: session.playerId,
      ...(displayName === undefined ? {} : { displayName }),
      ...(email === undefined ? {} : { email }),
    };
    this.#profile = profile;
    const state: AuthenticatedSession = { status: "authenticated", ...session, ...profile, generation };
    this.#setState(state);
    return state;
  }

  #setState(state: SessionState): void {
    // A signed-out, banned or disposed client forgets the profile; a later session never resurrects the email.
    if (state.status === "signedOut" || state.status === "banned" || state.status === "disposed") this.#profile = undefined;
    this.#state = state;
    for (const listener of this.#listeners) {
      try { listener(state); } catch { /* one UI listener cannot kill the session owner */ }
    }
  }

  #assertAlive(): void { if (this.#disposed || this.#state.status === "disposed") throw disposed(); }
  #assertGeneration(owner: bigint, throwOnChange = true): void {
    if (this.#disposed) throw disposed();
    if (this.#generation !== owner && throwOnChange) throw scopeChanged();
  }
  #assertAuthAttempt(attempt: bigint): void { if (this.#authAttempt !== attempt) throw scopeChanged(); }

  /** Hesap işlemleri için güncel `authenticated` state'i döndürür; yoksa yerel `Auth` reddi (istek yok). */
  #requireAuthenticated(): AuthenticatedSession {
    const state = this.#state;
    if (state.status !== "authenticated") throw new CrxError(ErrorKind.Auth);
    return state;
  }

  /** Origin lock içindeki kapsam kilidi: client canlı ve state hâlâ aynı oyuncu için `authenticated`. */
  #assertSamePlayer(playerId: PlayerId): void {
    this.#assertAlive();
    const state = this.#state;
    if (state.status !== "authenticated" || state.playerId !== playerId) throw scopeChanged();
  }

  /**
   * İsteği gönderen session hâlâ `authenticated` ise `reauthRequired` yapar; başka akışın state'ini ezmez.
   *
   * **Neden yazıldı:** `restore()` origin lock almaz; uçuştaki eski bir isteğin 401'i, yanıt gelmeden
   * kurulan yeni session'ı düşürmemelidir. Diğer session akışlarındaki generation fence'inin karşılığıdır.
   *
   * # Parametreler
   * - `owner: AuthenticatedSession` — çağrı anında yakalanan session (oyuncu ve generation).
   * - `sameSession: boolean` — `true` (varsayılan): yalnız aynı generation işaretlenir (401 yalnız o
   *   session'ı geçersiz kılar). `false`: aynı oyuncunun uçuşta kurulmuş daha yeni session'ı da işaretlenir
   *   (belirsiz parola sonucunda sunucu oyuncunun tüm session'larını düşürmüş olabilir).
   */
  #markReauthRequired(owner: AuthenticatedSession, sameSession = true): void {
    const state = this.#state;
    if (this.#disposed || state.status !== "authenticated" || state.playerId !== owner.playerId) return;
    if (sameSession && state.generation !== owner.generation) return;
    this.#setState({ status: "reauthRequired" });
  }

  /**
   * Sunucu oyuncunun tüm oturumlarını düşürdüğünde `logout` başarısıyla aynı geçişi uygular.
   *
   * **Neden yazıldı:** Parola değişimi çağıranın session'ını da iptal eder; SDK ölü session'ı
   * `authenticated` gösteremez. `#authAttempt` artışı uçuştaki eski `refresh`/`restore`
   * sonuçlarının `signedOut`'u ezmesini engeller (onlar `ScopeChanged` ile biter).
   *
   * # Dönüş
   * - `SessionState` — `{ status: "signedOut" }`.
   */
  #endAllSessions(): SessionState {
    ++this.#authAttempt;
    const previousGeneration = this.#generation;
    ++this.#generation;
    this.#browser.publish({ type: "scopeInvalidated", generation: previousGeneration });
    this.#realtimeClient.invalidate();
    this.#csrfToken = undefined;
    this.#setState({ status: "signedOut" });
    return this.#state;
  }

  #setCsrfToken(value: string): void {
    const token = safeToken(value, 512);
    const changed = token !== this.#csrfToken;
    this.#csrfToken = token;
    if (changed && this.#csrfChannel) {
      try { this.#csrfChannel.postMessage(token); } catch { /* another tab will recover through the single 403 retry */ }
    }
  }

  /** Başka sekmenin döndürdüğü token'ı yeniden yayınlamadan benimser. */
  #adoptCsrfToken(value: unknown): void {
    if (this.#disposed || typeof value !== "string" || value.length > 512 || !SAFE_TOKEN.test(value)) return;
    this.#csrfToken = value;
  }

  /**
   * CSRF korumalı tek mutation kanalı; 403'te taze grant ile tam bir kez yeniden dener.
   *
   * **Neden yazıldı:** Strict CSRF her başarılı mutation'da token'ı döndürür. Başka
   * sekme veya yanıtı kaybolan bir mutation token'ı eskitmişse sunucu 403 döner ve
   * isteği uygulamaz; auth refresh dahil her mutation tek bir taze-token denemesiyle
   * kurtulur (TD-42/TD-43). İkinci 403 gerçek yetki reddidir ve çağırana iletilir.
   * Yeniden denemede token temizlenir, taze grant (`GET /v1/auth/csrf`, tek kullanımlık değildir)
   * alınır ve istek **aynı** kilit bölümünde gönderilir; grant ile yeniden gönderim arasında başka sekme
   * kendi grant'ini alıp tek CSRF çerezini değiştiremez (SPEC-0147 inceleme bulgusu). Yanıtı kaybolan
   * bir command'ın yeniden denemesi aynı idempotency key ile yapılır; business mutation körlemesine
   * yeniden çalıştırılmaz.
   *
   * # Parametreler
   * - `path: string` — API köküne göre göreli mutation yolu.
   * - `body: JsonValue` — canonical JSON gövdesi.
   * - `options: RequestOptions` — deadline ve iptal sinyali.
   * - `extraHeaders: Record<string, string>` — plugin sözleşme/idempotency başlıkları.
   * - `method: string` — HTTP metodu; varsayılan `POST`.
   * - `policy: MutationPolicy` — çağrı başına opt-in politika (lock içi kapsam kontrolü, gönderim anının işaretlenmesi,
   *   lock bırakılmadan yapılan başarı geçişi, gövdesiz 200 kabulü ve yalnız CSRF katmanı reddini yeniden gönderme:
   *   misafir/e-posta kimlik uçları, kimlik devri kodu, parola akışları); boş nesne mevcut davranıştır.
   *   Politikadan bağımsız olarak `account_banned` 403'ü hiçbir modda yeniden gönderilmez.
   *
   * # Dönüş
   * - `HttpResult` — 2xx yanıtın durum, başlık ve gövdesi.
   *
   * # Hatalar
   * - `CrxError` — ikinci 403 dahil `#request`'in, `policy.beforeAttempt`'in ve `policy.beforeSend`'in
   *   ürettiği her hata.
   */
  async #mutation(
    path: string,
    body: JsonValue | undefined,
    options: RequestOptions,
    extraHeaders: Record<string, string> = {},
    method = "POST",
    policy: MutationPolicy = {},
  ): Promise<HttpResult> {
    const attempt = (freshGrant: boolean): Promise<HttpResult> => this.#locks.runExclusive(originLockName(this.#origin), async () => {
      policy.beforeAttempt?.();
      if (freshGrant) this.#csrfToken = undefined;
      let token = this.#csrfToken;
      if (token === undefined) {
        token = await this.#issueCsrf();
        // The grant fetch awaited inside the lock; a lock-free `restore()` may have moved the scope.
        policy.beforeAttempt?.();
      }
      policy.beforeSend?.();
      const result = await this.#request(path, method, body, options, token, extraHeaders, "include", [], policy.acceptEmptyOk === true);
      policy.afterResponse?.(result);
      return result;
    });
    try {
      return await attempt(false);
    } catch (error: unknown) {
      if (!(error instanceof CrxError) || error.status !== 403) throw error;
      // A banned answer is a definitive endpoint decision, never a stale-CSRF symptom.
      if (isAccountBanned(error)) throw error;
      if (policy.retryOnlyCsrfRejected === true && !isCsrfRejection(error)) throw error;
      // Fresh grant and resend in ONE lane section: no other tab can replace the single CSRF cookie in between.
      return attempt(true);
    }
  }

  /**
   * Realtime ticket isteğini mutation şeridinde çalıştırır; `RealtimeCsrfExchange` sözleşmesinin uygulamasıdır.
   *
   * **Neden yazıldı:** Ticket isteği kilit dışında token okuyunca eşzamanlı bir mutation ile aynı tek
   * kullanımlık token'ı harcıyor, kaybettiği 403'ü oturum reddi sayıp oyuncuyu `reauthRequired`'a
   * düşürüyordu (SPEC-0147 D1). Ticket burada `#mutation` ile aynı origin kilidini alır ve dönen token kilit
   * bırakılmadan benimsenir; böylece arkadaki istek her zaman taze token görür.
   * **Kullanım:** Yalnız realtime client'ı `csrfExchange` kancasıyla çağırır. 403'te token temizlenir,
   * taze grant alınır ve istek **aynı** kilit bölümünde tam bir kez yeniden gönderilir: grant ile yeniden
   * gönderim arasında başka sekme kendi grant'ini alıp tek CSRF çerezini değiştiremez. 401 yeniden
   * denenmez; ikinci 403 çağırana döner ve realtime onu `reauthRequired` yoluna eşler. Her kilit
   * bölümünün başında ve grant'ten sonra deadline ve scope denetlenir; dolmuş/değişmişse ağa çıkılmaz.
   * Başlamış bir grant isteği kendi istek deadline'ıyla biter; ardından ticket gönderilmez.
   *
   * # Parametreler
   * - `send: (csrfToken: string | undefined) => Promise<R>` — ticket isteğini verilen token ile gönderen tek deneme.
   * - `context: RealtimeCsrfExchangeContext` — ticket deadline sinyali ve ticket'ın ait olduğu generation.
   *
   * # Dönüş
   * - `R` — son denemenin yanıtı; 2xx değilse eşleme realtime'dadır.
   *
   * # Hatalar
   * - `CrxError(Timeout)` — ticket deadline'ı kilit beklenirken veya grant sırasında doldu (istek yok).
   * - `CrxError(ScopeChanged)` — oturum çıkış/yenileme/başka oyuncu ile değişti (istek yok).
   * - `CrxError(Disposed)` — client kapalıysa.
   * - `CrxError` — `GET /v1/auth/csrf` grant hatası veya `send`'in hatası.
   */
  async #csrfExchange<R extends RealtimeCsrfResponse>(
    send: (csrfToken: string | undefined) => Promise<R>,
    context: RealtimeCsrfExchangeContext,
  ): Promise<R> {
    const assertCurrent = (): void => {
      if (context.signal.aborted) throw new CrxError(ErrorKind.Timeout);
      this.#assertAlive();
      const state = this.#state;
      if (state.status !== "authenticated" || state.generation !== context.generation) throw scopeChanged();
    };
    const attempt = (freshGrant: boolean): Promise<R> => this.#locks.runExclusive(originLockName(this.#origin), async () => {
      assertCurrent();
      if (freshGrant) this.#csrfToken = undefined;
      let token = this.#csrfToken;
      if (token === undefined) {
        token = await this.#issueCsrf();
        // The grant awaited inside the lane; the deadline or a lock-free logout/restore may have landed meanwhile.
        assertCurrent();
      }
      const response = await send(token);
      const rotated = validateHeaderToken(response.headers.get("x-csrf-token"));
      if (rotated !== undefined) this.#setCsrfToken(rotated);
      return response;
    });
    const first = await attempt(false);
    if (first.status !== 403) return first;
    void first.body?.cancel().catch(() => undefined);
    return attempt(true);
  }

  async #issueCsrf(): Promise<string> {
    const result = await this.#request("/v1/auth/csrf", "GET", undefined, {});
    const record = dataRecord(result.body);
    const token = safeToken(record.token, 512);
    this.#setCsrfToken(result.headers.get("x-csrf-token") ?? token);
    if (this.#csrfToken === undefined) throw configuration();
    return this.#csrfToken;
  }

  #publicPluginExecutor(): PluginRequestExecutor {
    const request = async (
      operation: PluginOperationDefinition,
      payload: JsonValue,
      options: PluginExecuteOptions,
    ): Promise<JsonValue> => {
      this.#assertAlive();
      if (operation.kind !== "query" || operation.access !== "public" || operation.method !== "GET") {
        throw new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { operation: operation.name });
      }
      const result = await this.#pluginRequest(operation, payload, options, "omit");
      this.#assertAlive();
      return result.body;
    };
    return { request };
  }

  #pluginExecutor<TQueries extends PluginQueryMap, TCommands extends PluginCommandMap, TModules extends PluginModuleMap>(
    binding: PluginBinding<TQueries, TCommands, TModules>, ownerGeneration: bigint,
  ): PluginRequestExecutor {
    const request = async (operation: PluginOperationDefinition, payload: JsonValue, options: PluginExecuteOptions): Promise<JsonValue> => {
      this.#assertOwner(ownerGeneration);
      const result = await this.#pluginRequest(operation, payload, options);
      this.#assertOwner(ownerGeneration);
      return result.body;
    };
    const execute: PluginLogicalCommandExecutor["execute"] = async (attempt: PluginCommandAttempt, options: RequestOptions): Promise<JsonValue> => {
      this.#assertOwner(ownerGeneration);
      if (attempt.definition.kind !== "command" || attempt.moduleId !== undefined) throw contract();
      const result = await this.#pluginRequest(attempt.definition, attempt.payload, {
        ...options,
        idempotencyKey: attempt.idempotencyKey,
        ...(attempt.expectedVersion === undefined ? {} : { expectedVersion: attempt.expectedVersion }),
        requestId: attempt.requestId,
      });
      this.#assertOwner(ownerGeneration);
      return result.body;
    };
    const lookup = async (operation: PluginOperationDefinition, key: import("./ids.js").IdempotencyKey, options: RequestOptions): Promise<PluginCommandLookup> => {
      this.#assertOwner(ownerGeneration);
      if (!operation.resultPath) throw new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { operation: operation.name });
      const params = new URLSearchParams({
        idempotency_key: key,
        output_message_type: operation.responseMessageType,
        output_schema_version: String(operation.schemaVersion),
      });
      const path = `${operation.resultPath}?${params.toString()}`;
      try {
        const result = await this.#request(path, "GET", undefined, options, undefined, {}, "include", LOOKUP_ACCEPTED_STATUSES);
        this.#assertOwner(ownerGeneration);
        if (result.status === 200) return { status: "committed", body: result.body };
        if (result.status === 202 || result.status === 409) return { status: "pending" };
        if (result.status === 404) return { status: "notFound" };
        if (result.status === 410) return { status: "expired" };
        if (result.status === 422) return { status: "rejected" };
        throw contract();
      } catch (error: unknown) {
        const safe = normalizePlayerError(error);
        throw safe;
      }
    };
    void binding;
    return { request, execute, lookup };
  }

  async #pluginRequest(
    operation: PluginOperationDefinition,
    payload: JsonValue,
    options: PluginExecuteOptions,
    credentials: "omit" | "include" = "include",
  ): Promise<HttpResult> {
    if (!validPluginPath(operation.path)) throw contract();
    if (operation.kind === "command" && options.idempotencyKey === undefined) throw contract();
    const headers: Record<string, string> = {
      "x-crx-schema-version": String(operation.schemaVersion),
      "x-crx-message-type": operation.requestMessageType,
    };
    if (options.idempotencyKey !== undefined) headers["Idempotency-Key"] = safeToken(options.idempotencyKey, 200);
    if (options.expectedVersion !== undefined) {
      if (typeof options.expectedVersion !== "bigint" || options.expectedVersion < 0n || options.expectedVersion > MAX_I64) throw contract();
      headers["If-Match"] = `"${options.expectedVersion.toString()}"`;
    }
    if (options.requestId !== undefined) headers["x-request-id"] = safeToken(options.requestId, 128);
    if (operation.method === "GET") {
      const url = new URL(this.#root + operation.path);
      appendQuery(url, payload);
      // `#request` resolves relative paths against the configured API root.
      // Keep the descriptor path relative here; passing `url.pathname` would
      // prepend a base path such as `/api/openplay` a second time.
      const result = await this.#request(operation.path + url.search, "GET", undefined, options, undefined, headers, credentials);
      return this.#checkPluginStatus(operation, result);
    }
    if (credentials === "omit") throw new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { operation: operation.name });
    // `#mutation` owns the single stale-CSRF retry; the command carries an immutable
    // idempotency key, so that retry is safe even after a lost committed response.
    const result = await this.#mutation(operation.path, payload, options, headers, operation.method);
    return this.#checkPluginStatus(operation, result);
  }

  #checkPluginStatus(operation: PluginOperationDefinition, result: HttpResult): HttpResult {
    const expected = operation.success ?? 200;
    if (result.status !== expected) throw new CrxError(ErrorKind.Contract, result.status);
    return result;
  }

  async #request(
    path: string,
    method: string,
    body: JsonValue | undefined,
    options: RequestOptions,
    csrfToken?: string,
    extraHeaders: Record<string, string> = {},
    credentials: "omit" | "include" = "include",
    acceptedStatuses: readonly number[] = [],
    acceptEmptyOk = false,
  ): Promise<HttpResult> {
    this.#assertAlive();
    if (!path.startsWith("/") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) throw contract();
    const url = new URL(this.#root + path);
    if (url.origin !== this.#origin || url.username || url.password || url.hash) throw contract();
    const timeout = bounded(options.timeoutMs, this.#timeoutMs, 1, 120_000);
    const controller = new AbortController();
    const external = options.signal;
    // Keep the caller signal coupled to the signal handed to fetch even after
    // this method has finished its own bookkeeping. Public query flights use
    // that property to make their last-consumer abort observable to the
    // underlying transport without retaining a listener in this client.
    const requestSignal = external === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, external]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const abort = (): void => { if (!controller.signal.aborted) controller.abort(); };
    if (external?.aborted) abort();
    external?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => { timedOut = true; abort(); }, timeout);
    this.#controllers.add(controller);
    try {
      if (controller.signal.aborted) throw new CrxError(timedOut ? ErrorKind.Timeout : ErrorKind.Cancelled);
      const headers = new Headers({ Accept: "application/json", "x-crx-env": this.#environmentId as string });
      if (csrfToken !== undefined) headers.set("x-csrf-token", safeToken(csrfToken, 512));
      for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, safeHeader(name, value));
      let payload: string | undefined;
      if (body !== undefined) {
        payload = canonicalJson(body);
        if (new TextEncoder().encode(payload).byteLength > MAX_REQUEST) throw contract();
        headers.set("Content-Type", "application/json");
      }
      let response: Response;
      try {
        response = await this.#fetch(url.href, {
          method,
          headers,
          ...(payload === undefined ? {} : { body: payload }),
          redirect: "error",
          credentials,
          cache: "no-store",
          referrerPolicy: "no-referrer",
          signal: requestSignal,
        });
      } catch {
        throw abortError(requestSignal, timedOut);
      }
      const rotated = validateHeaderToken(response.headers.get("x-csrf-token"));
      if (rotated !== undefined) this.#setCsrfToken(rotated);
      if (response.redirected || response.status === 0) {
        void response.body?.cancel().catch(() => undefined);
        throw new CrxError(ErrorKind.Contract, response.status || null);
      }
      const accepted = acceptedStatuses.includes(response.status);
      if (accepted && response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        return { status: response.status, headers: response.headers, body: null };
      }
      if (response.status < 200 || response.status > 299) {
        const envelope = await readErrorEnvelope(response, requestSignal);
        const failure = new CrxError(isAuthStatus(response.status) ? ErrorKind.Auth : response.status === 426 ? ErrorKind.UpgradeRequired : ErrorKind.Http, response.status, 0, envelope);
        // The CSRF guard rotates the token only after it accepted the request, so a rotated token on a failure means the endpoint itself refused.
        if (rotated !== undefined) ENDPOINT_REJECTIONS.add(failure);
        throw failure;
      }
      if (response.status === 204) {
        void response.body?.cancel().catch(() => undefined);
        return { status: response.status, headers: response.headers, body: null };
      }
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        // The recovery endpoints answer a bare 200 (no body, no content type); any other body is a contract breach.
        if (acceptEmptyOk && response.status === 200) {
          const leftover = response.body ? await readResponseBody(response, 0, requestSignal) : "";
          if (leftover.length !== 0) throw contract();
          return { status: response.status, headers: response.headers, body: null };
        }
        void response.body?.cancel().catch(() => undefined);
        throw contract();
      }
      const text = await readResponseBody(response, this.#maxResponseBytes, requestSignal);
      return { status: response.status, headers: response.headers, body: parseJson(text, this.#maxResponseBytes) };
    } catch (error: unknown) {
      if (error instanceof CrxError) throw error;
      throw new CrxError(ErrorKind.Contract);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener("abort", abort);
      this.#controllers.delete(controller);
    }
  }

  #assertOwner(owner: bigint): void {
    this.#assertAlive();
    if (this.#generation !== owner || this.#state.status !== "authenticated") throw scopeChanged();
  }

  /** Başka bir tab aynı origin lane'inde scope'u devre dışı bıraktığında fence uygular. */
  #onCoordination(event: import("./browser.js").BrowserCoordinationEvent): void {
    if (this.#disposed || event.type !== "scopeInvalidated" || event.generation !== this.#generation || this.#state.status === "signedOut" || this.#state.status === "banned" || this.#state.status === "disposed") return;
    ++this.#authAttempt;
    ++this.#generation;
    this.#csrfToken = undefined;
    this.#realtimeClient.invalidate();
    this.#setState({ status: "reauthRequired" });
  }
}

/** Cookie mode için public factory; config doğrulaması constructor'dadır. */
export function createPlayerClient(options: PlayerClientOptions): PlayerClient {
  return new PlayerClientImpl(options);
}

/**
 * Yanıtı döndürülmüş CSRF token'ı taşıyan başarısız istekler (CSRF kapısı geçildi, ret uç işleyicisinden).
 *
 * **Neden yazıldı:** Sunucunun CSRF katmanı token'ı yalnız isteği kabul ettikten sonra döndürür; 403 CSRF
 * reddinde başlık yoktur. Kimlik uçlarında "emekli bootstrap/yanlış devir kodu/yanlış parola/geçersiz token" 403'ü ile CSRF 403'ünü
 * ayırmak için `CrxError` kimliği burada işaretlenir; işaret dışarı sızmaz ve hata nesnesini değiştirmez.
 */
const ENDPOINT_REJECTIONS = new WeakSet<CrxError>();

/**
 * Bir işin sonucunu çağrının süresi ve iptal sinyaliyle sınırlar; iş arka planda sürer.
 *
 * **Neden yazıldı:** Misafir sırrını edinirken depo beklemesi (`GuestBootstrapVault`) çağrının
 * `timeoutMs` ve `signal` değerini yok saymamalıdır: çözülmeyen bir özel depo `signInGuest`'i
 * kilitlememeli, iptal ve süre dolumu beklemeyi hemen bitirmelidir (SPEC-0159 K8g).
 * **Kullanım:** Yalnız henüz ağa istek gitmeden önceki yerel beklemeler için; iş reddedilirse ya da
 * sonradan biterse sonucu atılır, unhandled rejection oluşmaz.
 *
 * # Parametreler
 * - `work: Promise<T>` — sınırlanacak iş.
 * - `timeoutMs: number` — en çok bekleme süresi; `RequestOptions.timeoutMs` ile aynı 1..120000 aralığı.
 * - `signal: AbortSignal | undefined` — çağıranın iptal sinyali.
 *
 * # Dönüş
 * - `Promise<T>` — işin sonucu.
 *
 * # Hatalar
 * - `CrxError(Configuration)` — `timeoutMs` aralık dışıysa.
 * - `CrxError(Timeout)` — süre doldu; `CrxError(Cancelled)` — sinyal iptal edildi (iş reddedildiyse onun hatası).
 */
function awaitWithin<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal | undefined): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    void work.catch(() => undefined);
    return Promise.reject(configuration());
  }
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = (): void => finish(() => reject(new CrxError(ErrorKind.Cancelled)));
    if (signal?.aborted) {
      void work.catch(() => undefined);
      reject(new CrxError(ErrorKind.Cancelled));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(() => reject(new CrxError(ErrorKind.Timeout))), timeoutMs);
    work.then((value) => finish(() => resolve(value)), (error: unknown) => finish(() => reject(error)));
  });
}

/**
 * Hatanın misafir bootstrap uç işleyicisinin saklı sırrı geçersiz sayan reddi olup olmadığını söyler.
 *
 * **Neden yazıldı:** Saklı sır yalnız sunucu onu emekli, süresi dolmuş ya da silinmiş sahipli diye
 * reddettiğinde (işleyicinin 403'ü) atılmalıdır. CSRF/origin katmanı 403'ü ya da 401 gibi sırla ilgisiz
 * bir ret sırrı kalıcı olarak kaybettirirse oyuncu kurtarılabilir misafir kimliğini yitirir.
 * **Kullanım:** Yalnız `#postGuestBootstrap` çağırır. CSRF kapısı yanıta `x-csrf-token` başlığını yalnız
 * isteği kabul ettikten sonra ekler (`ENDPOINT_REJECTIONS` işareti); reddinde eklemez.
 *
 * # Parametreler
 * - `error: unknown` — `#mutation` hatası.
 *
 * # Dönüş
 * - `boolean` — `true` ise saklı sır döndürülüp bir kez yenisiyle denenebilir.
 */
function isEndpointGuestRejection(error: unknown): boolean {
  return error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403 &&
    ENDPOINT_REJECTIONS.has(error) && !isAccountBanned(error);
}

/** Hatanın sunucunun banlı hesap reddi olup olmadığını (`Auth` + `account_banned`) söyler (SPEC-0159 K9h). */
function isAccountBanned(error: CrxError): boolean {
  return error.kind === ErrorKind.Auth && error.code === ACCOUNT_BANNED_CODE;
}

/**
 * 403'ün CSRF katmanı reddi olup olmadığına karar verir (kimlik uçlarında yeniden gönderim kapısı).
 *
 * **Neden yazıldı:** Eskiden her 403 taze CSRF grant'iyle yeniden gönderiliyordu; yanlış parola da
 * ikinci kez deneniyor ve sunucu tarafı sınırlar yarıya iniyordu (B7). CSRF reddi düz metindir ve
 * döndürülmüş token taşımaz; makine kodlu (JSON) ya da döndürülmüş token'lı 403 uç kararıdır.
 * Başlık CORS ile gizliyse ayrım yapılamaz ve eski davranış (tek yeniden gönderim) korunur.
 *
 * # Parametreler
 * - `error: CrxError` — 403 durumlu `#request` hatası.
 *
 * # Dönüş
 * - `boolean` — `true` ise CSRF reddi sayılır ve taze grant ile bir kez yeniden gönderilebilir.
 */
function isCsrfRejection(error: CrxError): boolean {
  return error.code === null && !ENDPOINT_REJECTIONS.has(error);
}

function decodeSession(value: JsonValue | null, environmentId: EnvironmentId): SessionWire {
  const record = dataRecord(value);
  const environment = asEnvironmentId(safeUuid(record.environment_id ?? record.environmentId));
  const player = asPlayerId(safeUuid(record.player_id ?? record.playerId));
  const session = asSessionId(safeUuid(record.session_id ?? record.sessionId));
  if (environment !== environmentId) throw new CrxError(ErrorKind.Auth);
  const isGuest = record.is_guest ?? record.isGuest;
  if (isGuest !== undefined && typeof isGuest !== "boolean") throw contract();
  // SPEC-0147 D3: profile fields are optional display data; a malformed value is dropped, never fatal.
  const displayName = optionalProfileText(record.displayName, 1, 256);
  const email = record.email === null ? null : optionalProfileText(record.email, 3, 320);
  return {
    environmentId: environment,
    playerId: player,
    sessionId: session,
    ...(isGuest === undefined ? {} : { isGuest }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(email === undefined ? {} : { email }),
  };
}

/**
 * `GET /v1/auth/identities` yanıtını sıkı biçimde `PlayerIdentities`'e çözer (snake_case → camelCase).
 *
 * **Neden yazıldı:** Yanıt UI'ın link kararını belirler; beklenmeyen tip sessizce kabul edilirse yanlış
 * "bağlı değil" gösterilip link denenebilir. Bilinmeyen ek alanlar yok sayılır (ileri uyum), beklenen
 * alanların tipi, uzunluğu ve biçimi sapmaz.
 *
 * # Parametreler
 * - `value: JsonValue | null` — ayrıştırılmış yanıt gövdesi.
 *
 * # Dönüş
 * - `PlayerIdentities` — doğrulanmış oyuncu kimliği ve sağlayıcı kimlikleri.
 *
 * # Hatalar
 * - `CrxError(Contract)` — kök/alan tipi, `player_id` UUID'si, sağlayıcı adı deseni, RFC 3339 `linked_at` ya da
 *   liste uzunluğu (en çok 64) uymuyorsa.
 */
function decodeIdentities(value: JsonValue | null): PlayerIdentities {
  const record = dataRecord(value);
  const playerId = safeUuid(record.player_id);
  const list = record.identities;
  if (!Array.isArray(list) || list.length > MAX_LINKED_IDENTITIES) throw contract();
  const identities: LinkedIdentity[] = [];
  for (const entry of list as unknown[]) {
    const item = dataRecord(entry);
    const provider = item.provider;
    const linkedAt = item.linked_at;
    if (typeof provider !== "string" || !SAFE_PROVIDER.test(provider)) throw contract();
    if (typeof linkedAt !== "string" || linkedAt.length > 64 || !RFC3339_INSTANT.test(linkedAt) || Number.isNaN(Date.parse(linkedAt))) throw contract();
    identities.push({ provider, linkedAt });
  }
  return { playerId, identities };
}

/**
 * Oturum okumasındaki isteğe bağlı profil metnini sınırlı-metin kuralıyla doğrular (SPEC-0147 D3).
 *
 * **Neden yazıldı:** `displayName`/`email` yalnız gösterim verisidir; bozuk bir değer oturumu
 * düşürmemeli, yalnız yok sayılmalıdır. Sınırlar kayıt/giriş girdisinin sınırlarıyla aynıdır
 * (uzunluk aralığı ve kontrol karakteri yasağı).
 *
 * # Parametreler
 * - `value: unknown` — yanıt gövdesindeki ham alan.
 * - `minimum: number` — kabul edilen en kısa uzunluk (UTF-16 birimi).
 * - `maximum: number` — kabul edilen en uzun uzunluk (UTF-16 birimi).
 *
 * # Dönüş
 * - `string | undefined` — geçerli metin; tip, uzunluk veya kontrol karakteri uymazsa `undefined`.
 */
function optionalProfileText(value: unknown, minimum: number, maximum: number): string | undefined {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  return value;
}

function safeUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw contract();
  return value;
}

function safeHeader(name: string, value: string): string {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || typeof value !== "string" || !SAFE_HEADER.test(value)) throw contract();
  return value;
}

function appendQuery(url: URL, payload: JsonValue): void {
  if (payload === null) return;
  const record = dataRecord(payload);
  for (const [key, value] of Object.entries(record)) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(key)) throw contract();
    if (value === null) { url.searchParams.set(key, "null"); continue; }
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number" || typeof value === "bigint") url.searchParams.set(key, value.toString());
    else url.searchParams.set(key, canonicalJson(value as JsonValue));
  }
}

function validPluginPath(path: unknown): path is string {
  if (typeof path !== "string" || !/^\/v1\/[A-Za-z0-9_./{}-]+$/.test(path) || path.includes("//")) return false;
  return path.split("/").every((segment) => segment !== "." && segment !== "..");
}

function normalizePlayerError(error: unknown): CrxError {
  if (error instanceof CrxError) return error;
  return contract();
}

/**
 * Bir `CrxError`'ı aynı güvenli alanlarla ve verilen operasyon etiketiyle yeniden kurar.
 *
 * **Neden yazıldı:** Hesap işlemleri (e-posta girişi/kaydı, `upgradeGuest`, parola akışları) her hatayı
 * kendi etiketiyle döndürür; iç katmanların ürettiği hata nesneleri etiketsizdir.
 * **Kullanım:** Yalnız public metodun en dış sarmalayıcısı (`#labelled`).
 *
 * # Parametreler
 * - `error: CrxError` — iç katmanın ürettiği güvenli hata.
 * - `operation: string` — `safeMetadata` desenine uyan sabit etiket.
 *
 * # Dönüş
 * - `CrxError` — aynı `kind/status/attempts/code/reason/deliveryState/reference` ve yeni `operation`.
 */
function withOperation(error: CrxError, operation: string): CrxError {
  return new CrxError(error.kind, error.status, error.attempts, {
    code: error.code,
    reason: error.reason,
    deliveryState: error.deliveryState ?? null,
    reference: error.reference,
    operation,
  });
}

/** Gönderim sırasında bağlantı/deadline/iptal ile biten (sunucuda uygulanmış olabilecek) hata. */
function isTransportLoss(error: CrxError): boolean {
  return error.kind === ErrorKind.Network || error.kind === ErrorKind.Timeout || error.kind === ErrorKind.Cancelled;
}

/**
 * Sunucunun (ya da önündeki geçidin) 5xx ile bitirdiği, ama işlemi commit etmiş olabileceği hata.
 *
 * **Neden yazıldı:** `upgrade_guest_to_email` commit'ten sonra olay yayını ve JWT imzalama yapar; bunlar 500 üretirse
 * eski session'lar zaten iptal edilmiştir, bir geçidin 502/504'ü de commit edilmiş yanıtı yutabilir. 5xx bu yüzden
 * kesin ret değil, yanıt kaybı gibi belirsizdir; yalnız 4xx sunucuda hiçbir şeyin değişmediğini kanıtlar.
 * **Kullanım:** Yalnız `#authenticateWithMutation` `keepSessionOnRejection` kipinde çağırır.
 *
 * # Parametreler
 * - `error: CrxError` — normalize edilmiş güvenli hata.
 *
 * # Dönüş
 * - `boolean` — `Http` türünde ve durumu 500 ya da üstü ise `true`.
 */
function isServerFault(error: CrxError): boolean {
  return error.kind === ErrorKind.Http && error.status !== null && error.status >= 500;
}

/**
 * E-posta adresinin SDK taşıma sınırını denetler: 3..320 UTF-16 birimi, C0 kontrol karakteri ve DEL yok.
 *
 * **Neden yazıldı:** Kayıt, giriş, terfi ve parola sıfırlama aynı sınırı paylaşır; adres biçimi ve
 * normalizasyonu sunucunundur ve SDK'da kopyalanmaz.
 *
 * # Parametreler
 * - `value: unknown` — doğrulanacak değer.
 *
 * # Dönüş
 * - `boolean` — değer sınır içinde bir string ise `true`.
 */
function validEmailText(value: unknown): value is string {
  return typeof value === "string" && value.length >= 3 && value.length <= 320 && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Parolanın SDK taşıma sınırını denetler: 1..1024 UTF-16 birimi, C0 kontrol karakteri ve DEL yok.
 *
 * **Neden yazıldı:** E-posta girişi/kaydı, `upgradeGuest`, `changePassword` ve `resetPassword` aynı sınırı paylaşır;
 * parola politikası (8..128) sunucunundur ve SDK'da kopyalanmaz.
 *
 * # Parametreler
 * - `value: unknown` — doğrulanacak değer.
 *
 * # Dönüş
 * - `boolean` — değer sınır içinde bir string ise `true`.
 */
function validPasswordText(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Görünen adın SDK taşıma sınırını denetler: 1..256 UTF-16 birimi, C0 kontrol karakteri ve DEL yok.
 *
 * **Neden yazıldı:** Kayıt ve terfi aynı sınırı paylaşır; NFC, kırpma ve uzunluk kuralı sunucunundur.
 *
 * # Parametreler
 * - `value: unknown` — doğrulanacak değer.
 *
 * # Dönüş
 * - `boolean` — değer sınır içinde bir string ise `true`.
 */
function validDisplayNameText(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * E-posta + parola çiftini yerelde doğrular ve gövdeye hazır döndürür.
 *
 * **Neden yazıldı:** Giriş, kayıt ve terfi aynı kimlik bilgisi sınırını paylaşır; geçersiz girdi ağa çıkmaz ve
 * hata girdiyi göstermez (sabit mesajlı `Contract`).
 *
 * # Parametreler
 * - `input: unknown` — çağıranın verdiği `{ email, password, ... }` nesnesi.
 *
 * # Dönüş
 * - `{ email: string; password: string }` — doğrulanmış çift (başka alan taşınmaz).
 *
 * # Hatalar
 * - `CrxError(Contract)` — nesne, e-posta ya da parola taşıma sınırı dışındaysa.
 */
function readEmailCredentials(input: unknown): { readonly email: string; readonly password: string } {
  const record = input as { readonly email?: unknown; readonly password?: unknown } | null | undefined;
  if (!record || !validEmailText(record.email) || !validPasswordText(record.password)) throw contract();
  return { email: record.email, password: record.password };
}

/** `BroadcastChannel`'ın SDK'nın kullandığı dar yüzeyi. */
interface CsrfChannelPort {
  postMessage(message: string): void;
  close(): void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
}

/**
 * Ayar açıksa ve ortamda `BroadcastChannel` varsa CSRF kanalını açar.
 *
 * **Neden yazıldı:** Aynı origin'in sekmeleri aynı CSRF çerezini paylaşır; strict
 * rotasyonda her sekme kendi bellek token'ını tutarsa diğerinin sonraki mutation'ı
 * 403 alır (TD-42). Kanal adı origin + environment'a bağlıdır; token kalıcı
 * depolamaya yazılmaz.
 *
 * # Parametreler
 * - `options: PlayerCsrfOptions | undefined` — `channel` kapalı/yoksa kanal açılmaz.
 * - `origin: string` — client'ın API origin'i.
 * - `environmentId: EnvironmentId` — client'ın sabit environment'ı.
 * - `adopt: (token: unknown) => void` — gelen token'ı doğrulayıp benimseyen geri çağrı.
 *
 * # Dönüş
 * - `CsrfChannelPort | undefined` — açılmış kanal; kapalı ayar veya global yoksa `undefined`.
 *
 * # Hatalar
 * - `CrxError(Configuration)` — `channel` geçersiz bir string veya tip ise.
 */
function openCsrfChannel(
  options: PlayerCsrfOptions | undefined,
  origin: string,
  environmentId: EnvironmentId,
  adopt: (token: unknown) => void,
): CsrfChannelPort | undefined {
  if (options === undefined) return undefined;
  if (!options || typeof options !== "object") throw configuration();
  const setting = options.channel;
  if (setting === undefined || setting === false) return undefined;
  if (setting !== true && (typeof setting !== "string" || setting.length < 1 || setting.length > 256 || /[\u0000-\u001f\u007f]/.test(setting))) throw configuration();
  const Channel = (globalThis as { BroadcastChannel?: new (name: string) => CsrfChannelPort }).BroadcastChannel;
  if (typeof Channel !== "function") return undefined;
  const channel = new Channel(setting === true ? `crx-csrf:${origin}:${environmentId as string}` : setting);
  channel.onmessage = (event) => { adopt(event?.data); };
  return channel;
}

/** Player default'u için browser global'i okumayan process-local lock. */
class PlayerLocalLock implements LockCoordinator {
  readonly crossTab = false;
  readonly #tails = new Map<string, Promise<void>>();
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

/** Browser adapter verilmediğinde SSR-safe, credential'sız memory adapter. */
function createLocalBrowserAdapter(): BrowserAdapter {
  const listeners = new Set<(event: import("./browser.js").BrowserCoordinationEvent) => void>();
  const journal = new MemoryJournalStore();
  const locks = new PlayerLocalLock();
  return {
    journal,
    locks,
    capabilities: { indexedDb: false, crossTabLocks: false, broadcast: false },
    publish(event) {
      if (event.type !== "scopeInvalidated" || typeof event.generation !== "bigint" || event.generation < 0n) throw configuration();
      for (const listener of [...listeners]) {
        try { listener(event); } catch { /* one tab listener cannot stop local auth fencing */ }
      }
    },
    subscribe(listener) {
      if (typeof listener !== "function") throw configuration();
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async dispose() { listeners.clear(); await journal.close(); await locks.close(); },
  };
}
