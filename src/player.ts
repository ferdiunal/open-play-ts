/**
 * Cookie tabanlı oyuncu istemcisi ve generic plugin HTTP bağlayıcısı.
 *
 * **Neden var:** Oyuncu session'ı, developer API anahtarı ve realtime ticket'ı
 * birbirinin yerine kullanılamaz. Bu modül mevcut OpenPlay auth uçlarını
 * `credentials: include` ile tüketir; token gövdesini public state'e taşımaz.
 * **Kapsam:** Email auth, session restore, CSRF rotation, refresh/logout
 * lifecycle'ı, scope generation fence'i ve `PluginBinding` için güvenli HTTP
 * executor. Guest bootstrap sırrı saklanıp kayıp oturumda yeniden sunulur
 * (`guest-bootstrap.ts`, SPEC-0372); sır yalnız mutation gövdesine girer. Cookie
 * session, bootstrap sırrı ve provider credential'ları public state'e taşınmaz.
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
  MemoryJournalStore,
  type BrowserAdapter,
  type LockCoordinator,
} from "./browser.js";
import type { RequestOptions } from "./transport.js";
import {
  RealtimeClient,
  type RealtimeClientOptions,
  type RealtimeCsrfExchangeContext,
  type RealtimeCsrfResponse,
  type RealtimeSession,
} from "./realtime.js";

export { createPluginBinding, PluginCodec } from "./plugin.js";
export { ACCOUNT_BANNED_CODE } from "./error.js";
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
   * Misafir bootstrap sırrının saklanması (SPEC-0372, Open Play SPEC-0159 K8g). Verilmezse tarayıcıda
   * `localStorage` (erişilemezse bellek), SSR/Node'da bellek kullanılır; `false` hiç saklamaz (her
   * `signInGuest` yeni misafir doğurur); `GuestBootstrapStore` özel depodur. Sır `SessionState`'e,
   * hatalara ve JSON/inspect çıktısına girmez; kayıtlı hesaba geçişte (e-posta girişi/kaydı,
   * `upgradeGuest`, `logout`) silinir.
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
   * Oyuncunun sunucuda kayıtlı görünen adı (display name); `GET /v1/auth/session` yanıtından veya
   * başarılı `rename` sonucundan. Sunucu bildirmezse veya değer bozuksa yoktur; aynı oyuncunun
   * `refresh`'inde son geçerli değer korunur (SPEC-0370, Open Play SPEC-0147 D3).
   */
  readonly displayName?: string;
  /**
   * Credential hesabının e-postası; misafir ve e-postasız OAuth hesabı için `null`. Sunucu bildirmezse
   * veya değer bozuksa yoktur; aynı oyuncunun `refresh`'inde son geçerli değer korunur. Yalnız
   * oyuncunun kendi UI'ı içindir; log'a ve telemetriye yazılmamalıdır (SPEC-0370).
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
   * Sunucu hesabı banlı olarak reddetti (HTTP 403 + `account_banned`, SPEC-0372, Open Play SPEC-0159 K9).
   * Yeni misafir açılmaz ve kayıtlı bootstrap silinmez; `signInEmail`, `signUpEmail`, `upgradeGuest`,
   * `signInGuest` ve `refresh` bu duruma düşürebilir. Terminaldir: `scopeInvalidated` bu durumu
   * `reauthRequired`'a çevirmez.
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

/** Public auth operation seçenekleri. */
export interface SessionOperationOptions extends RequestOptions {}

/** OAuth başlangıç yanıtı; state credential değildir ama callback için caller'da tutulur. */
export interface OAuthStartResult {
  /** Provider authorize URL'i; backend üretir ve URL'e client secret konmaz. */
  readonly url: string;
  /** Callback'e geri gönderilecek opaque state. */
  readonly state: string;
}

/** Oyuncu session façade'ı. */
export interface PlayerSession {
  /** Güncel auth state; token veya cookie değeri taşımaz. */
  readonly state: SessionState;
  /** Güncel state'i dinler; unsubscribe idempotent'tir. */
  subscribe(listener: SessionListener): () => void;
  /** Cookie session'ı probe eder; guest yaratmaz. Banlı hesap burada `banned` değil `signedOut` görünür (sunucu 401 verir). */
  restore(options?: SessionOperationOptions): Promise<SessionState>;
  /** Email + parola ile kayıt olur. */
  signUpEmail(input: SignUpEmailInput, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /** Email + parola ile giriş yapar. */
  signInEmail(input: SignInEmailInput, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /**
   * CSPRNG guest bootstrap ile cookie session açar; ham sır public state'e taşınmaz. Sır saklanır ve
   * kaybedilen oturumdan sonra yeniden sunulur (aynı misafir); sunucu reddederse (süresi dolmuş/emekli)
   * sır bir kez silinip yeni sırla tek yeniden deneme yapılır; `account_banned` durumu `banned` olur.
   */
  signInGuest(options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /** Guest'i aynı PlayerId üzerinde email kimliğine yükseltir; başarıda kayıtlı bootstrap sırrı silinir. */
  upgradeGuest(input: UpgradeGuestInput, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /** Oturum sahibinin görünen adını değiştirir; sunucunun adı state'in `displayName`'ine yazılır, scope ve generation değişmez. */
  rename(input: RenameInput, options?: SessionOperationOptions): Promise<RenameResult>;
  /** Parolayı değiştirir; sunucu tüm oturumları düşürür, başarıda state `signedOut` olur. */
  changePassword(input: ChangePasswordInput, options?: SessionOperationOptions): Promise<SessionState>;
  /** OAuth authorize başlangıcı; provider credential'ı SDK'ya aktarılmaz. */
  startOAuth(provider: string, callbackUrl: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /** Google authorize başlangıcı; generic provider string'ini caller'dan kaldırır. */
  startGoogleOAuth(callbackUrl: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /** OAuth callback kodunu cookie session'a çevirir ve yalnız doğrulanmış session döndürür. */
  completeOAuth(input: { provider: string; code: string; state: string }, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /** Google callback için generic completion yardımcısı. */
  completeGoogleOAuth(code: string, state: string, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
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
  /** Local client kaynaklarını kapatır; server logout değildir. */
  dispose(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const SAFE_IDENTIFIER = /^[A-Za-z0-9._:-]{1,256}$/;
const SAFE_PROVIDER = /^[a-z][a-z0-9-]{0,63}$/;
const SAFE_HEADER = /^[\x21-\x7e]{1,256}$/;
const MAX_DEFAULT_RESPONSE = 2_097_152;
const MAX_REQUEST = 2_097_152;
const MAX_I64 = (1n << 63n) - 1n;
const LOOKUP_ACCEPTED_STATUSES = [202, 404, 409, 410, 422] as const;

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

/** Oturum sahibinin görünen adını değiştiren Open Play ucu (SPEC-0130 B). */
const RENAME_PATH = "/v1/auth/session/display-name";
/** Oturum sahibinin parolasını değiştiren ve tüm oturumları düşüren Open Play ucu. */
const CHANGE_PASSWORD_PATH = "/v1/auth/change-password";
/** `rename` hatalarının güvenli operasyon etiketi. */
const RENAME_OPERATION = "rename";
/** `changePassword` hatalarının güvenli operasyon etiketi. */
const CHANGE_PASSWORD_OPERATION = "change_password";
/** CSRF katmanınca kabul edilmiş 403'ün parola akışındaki SDK türevi nedeni. */
const CURRENT_PASSWORD_REJECTED = "current_password_rejected";
/** Misafir bootstrap ile oturum açan Open Play ucu (SPEC-0372). */
const GUEST_SIGN_IN_PATH = "/v1/auth/sign-in/guest";
/** Misafiri aynı PlayerId üzerinde e-posta kimliğine yükselten Open Play ucu. */
const UPGRADE_GUEST_PATH = "/v1/auth/guest/upgrade/email";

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
}

/**
 * Kimlik uçlarının (e-posta girişi/kaydı, misafir girişi, `upgradeGuest`) mutation politikası.
 *
 * **Neden yazıldı:** Yanlış parola ya da reddedilen bootstrap sırrı uç işleyicisinin 403'üdür; eskiden
 * her 403 yeniden gönderildiği için kimlik bilgisi ikinci kez deneniyor ve sunucu tarafı sınırlar
 * yarıya iniyordu (SPEC-0372, Open Play SPEC-0159 B7; SPEC-0367 borç notu).
 */
const IDENTITY_MUTATION: MutationPolicy = Object.freeze({ retryOnlyCsrfRejected: true });

/**
 * CSRF katmanını geçip handler'dan dönen (rotated token taşıyan) başarısız yanıtların hataları.
 *
 * **Neden var:** Open Play `csrf_guard`'ı doğrulamayı geçen her yanıta, handler hata dönse bile,
 * yeni `x-csrf-token` ekler; CSRF/origin reddi ise rotated token taşımaz. `CrxError`'ın public
 * şekli değişmeden bu ayrım yalnız SDK içinde, nesne kimliğiyle taşınır.
 */
const csrfAcceptedFailures = new WeakSet<CrxError>();

/**
 * Bir `CrxError`'ı aynı güvenli alanlarla ve verilen operasyon etiketiyle yeniden kurar.
 *
 * **Neden yazıldı:** Session hesap işlemleri (`rename`, `changePassword`) her hatayı kendi
 * etiketiyle döndürür; iç katmanların ürettiği hata nesneleri etiketsizdir.
 * **Kullanım:** Yalnız public metodun en dış `catch` bloğunda çağrılır.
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
 * Bir oyuncunun son doğrulanmış profil alanları (SPEC-0370, Open Play SPEC-0147 D3).
 *
 * **Neden yazıldı:** Oturum okuması alanları taşımadığında veya bozuk taşıdığında aynı oyuncunun
 * son geçerli değerleri korunur; başka oyuncuya ya da çıkış/parola değişiminden sonraki oturuma taşınmaz.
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
  signUpEmail(input: SignUpEmailInput, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  signInEmail(input: SignInEmailInput, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  signInGuest(options: SessionOperationOptions): Promise<AuthenticatedSession>;
  upgradeGuest(input: UpgradeGuestInput, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  rename(input: RenameInput, options: SessionOperationOptions): Promise<RenameResult>;
  changePassword(input: ChangePasswordInput, options: SessionOperationOptions): Promise<SessionState>;
  startOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  startGoogleOAuth(callbackUrl: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  completeOAuth(input: { provider: string; code: string; state: string }, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  completeGoogleOAuth(code: string, state: string, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  refresh(options: SessionOperationOptions): Promise<SessionState>;
  logout(options: SessionOperationOptions): Promise<SessionState>;
}

class SessionFacade implements PlayerSession {
  readonly #port: SessionControllerPort;
  constructor(port: SessionControllerPort) { this.#port = port; }
  get state(): SessionState { return this.#port.getState(); }
  subscribe(listener: SessionListener): () => void { return this.#port.subscribe(listener); }
  restore(options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.restore(options); }
  signUpEmail(input: SignUpEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.signUpEmail(input, options); }
  signInEmail(input: SignInEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.signInEmail(input, options); }
  signInGuest(options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.signInGuest(options); }
  upgradeGuest(input: UpgradeGuestInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.upgradeGuest(input, options); }
  rename(input: RenameInput, options: SessionOperationOptions = {}): Promise<RenameResult> { return this.#port.rename(input, options); }
  changePassword(input: ChangePasswordInput, options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.changePassword(input, options); }
  startOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.startOAuth(provider, callbackUrl, options); }
  startGoogleOAuth(callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.startGoogleOAuth(callbackUrl, options); }
  completeOAuth(input: { provider: string; code: string; state: string }, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.completeOAuth(input, options); }
  completeGoogleOAuth(code: string, state: string, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.completeGoogleOAuth(code, state, options); }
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
    // Invalid option throws here, before the browser adapter, CSRF channel or realtime client exist.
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

  async signUpEmail(input: SignUpEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.#emailAuth("/v1/auth/sign-up/email", input, options);
  }

  async signInEmail(input: SignInEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.#emailAuth("/v1/auth/sign-in/email", input, options);
  }

  async signInGuest(options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    this.#assertAlive();
    // The secret is acquired before the auth lane starts: a missing CSPRNG, a store that never answers
    // (bounded by the call's own timeout and signal) or a cancel is a local failure and leaves the state untouched.
    const acquired = await awaitWithin(this.#guestBootstrap.acquire(), options.timeoutMs ?? this.#timeoutMs, options.signal);
    this.#assertAlive();
    return this.#authenticateWithMutation(
      GUEST_SIGN_IN_PATH,
      (owner, authAttempt) => this.#postGuestBootstrap(acquired, owner, authAttempt, options),
      options,
    );
  }

  async upgradeGuest(input: UpgradeGuestInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    this.#assertAlive();
    validateEmailInput(input);
    const body: JsonValue = { email: input.email, password: input.password, display_name: input.displayName };
    return this.#authenticateWithMutation(
      UPGRADE_GUEST_PATH,
      async () => {
        await this.#mutation(UPGRADE_GUEST_PATH, body, options, {}, "POST", IDENTITY_MUTATION);
        // The upgrade was accepted: the player owns a registered identity now, so the guest capability is dropped (SPEC-0372, K8g).
        void this.#guestBootstrap.clear();
      },
      options,
    );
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
    try {
      return await this.#rename(input, options);
    } catch (error: unknown) {
      throw withOperation(normalizePlayerError(error), RENAME_OPERATION);
    }
  }

  /**
   * Parolayı değiştirir; başarıda sunucunun tüm oturumları düşürdüğünü yansıtıp `signedOut` döner.
   *
   * **Neden yazıldı:** `POST /v1/auth/change-password` başarısında Open Play çağıranınki dahil
   * oyuncunun tüm session ailelerini iptal eder ve session/refresh cookie'lerini siler. SDK dışı
   * ham çağrı, SDK state'ini ölü bir session ile `authenticated` bırakıyor ve CSRF reddini "mevcut
   * parola yanlış" ile karıştırıyordu (SPEC-0367).
   * **Kullanım:** Yalnız `authenticated` state'te çağrılır; guest/OAuth-only hesaplarda sunucu
   * reddeder. Başarıda `logout` ile aynı geçiş uygulanır (generation +1, `scopeInvalidated` yayını,
   * realtime fence'i, CSRF token temizliği, state `signedOut`); uygulama oyuncuyu yeni parolayla
   * yeniden giriş ekranına götürür. Parolalar yalnız bu isteğin gövdesine yazılır; state, listener,
   * journal, `BroadcastChannel` veya hata içine girmez. Belirsiz sonuçta kör tekrar ve otomatik
   * session probe'u yoktur; gerçek durumu uygulamanın `restore()` çağrısı belirler.
   *
   * # Parametreler
   * - `input: ChangePasswordInput` — mevcut ve yeni parola (her biri 1..1024, C0/DEL yok);
   *   yeni parola politikası (8..128) sunucudadır.
   * - `options: SessionOperationOptions` — her HTTP isteği için ayrı deadline (`timeoutMs`) ve caller
   *   iptali; lock bekleyişi ve CSRF grant isteği caller sinyaliyle kesilmez (bekleyişte gelen iptal,
   *   lock alınınca istek gönderilmeden `Cancelled` olur).
   *
   * # Dönüş
   * - `SessionState` — her zaman `{ status: "signedOut" }`.
   *
   * # Hatalar
   * Her hata `operation: "change_password"` taşır; parola ve ham sunucu metni taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışındaysa (istek yok).
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce ya da origin lock beklenirken iptal edilmişse
   *   (istek yok, state değişmez).
   * - `CrxError(Http, 403, reason: "current_password_rejected")` — CSRF katmanı isteği kabul etti,
   *   sunucu mevcut parolayı veya credential hesabını reddetti; parola bir kez gönderildi, state değişmez.
   * - `CrxError(Http)` — 400 (yeni parola politikası) ve diğer 4xx; state değişmez.
   * - `CrxError(Auth)` — state `authenticated` değilse (`status: null`), 401 (isteği gönderen session
   *   hâlâ güncelse state `reauthRequired`) veya iki kez CSRF reddi (403, `reason: null`).
   * - `CrxError(ScopeChanged)` — istek gönderilmeden önce oturum başka oyuncuya geçmişse.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra 5xx, yanıt kaybı/timeout/iptal, 204 olmayan
   *   veya okunamayan 2xx; `deliveryState: "uncertain"`, state aynı oyuncu için hâlâ `authenticated` ise
   *   `reauthRequired` (sunucu oyuncunun tüm session'larını düşürmüş olabilir).
   * - POST gönderilmeden CSRF grant isteği başarısız olursa o isteğin hatası (`Network`/`Timeout`/`Http`)
   *   olduğu gibi döner; parola gönderilmemiştir, state değişmez.
   * - `CrxError(Disposed)` — client kapalıysa veya uçuşta kapatıldıysa (state `disposed` kalır).
   */
  async changePassword(input: ChangePasswordInput, options: SessionOperationOptions = {}): Promise<SessionState> {
    try {
      return await this.#changePassword(input, options);
    } catch (error: unknown) {
      throw withOperation(normalizePlayerError(error), CHANGE_PASSWORD_OPERATION);
    }
  }

  async startOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> {
    this.#assertAlive();
    const normalizedProvider = safeProvider(provider);
    const callback = safeCallbackUrl(callbackUrl);
    const body: JsonValue = { callback_url: callback };
    const result = await this.#mutation(`/v1/auth/sign-in/oauth/${encodeURIComponent(normalizedProvider)}`, body, options);
    const record = dataRecord(result.body);
    return { url: safeOAuthUrl(record.url), state: safeToken(record.state, 512) };
  }

  /**
   * Google OAuth başlangıcını generic provider yüzeyine güvenli biçimde bağlar.
   *
   * **Neden yazıldı:** Farklı consumer'lar provider adını serbest metin olarak
   * tekrar etmeden aynı OAuth sözleşmesini kullanabilmelidir.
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
   * aldıktan sonra çağırır; state/nonce/PKCE ve replay kontrolü backend'e aittir.
   * Callback yanıtı kaybolursa SDK aynı code'u körlemesine tekrar göndermez,
   * en fazla bir kontrollü session probe'u yapar.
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
   * - `CrxError(UnknownOutcome)` — callback uygulanmış olabilir ancak session
   *   probe'u kesinleşmemişse.
   * - `CrxError(Auth|Contract|Network|Timeout|Cancelled)` — callback veya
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
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    const callbackPath = `/v1/auth/callback/${encodeURIComponent(provider)}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    let callbackReturned = false;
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
      this.#setState(safe.kind === ErrorKind.Auth ? { status: "signedOut" } : { status: "reauthRequired" });
      throw safe;
    }
  }

  /** Google callback'ini generic provider completion sözleşmesine bağlar. */
  completeGoogleOAuth(code: string, state: string, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.completeOAuth({ provider: "google", code, state }, options);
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
        // 401 = the session is already gone on the server (logout complete); 403 is ambiguous (CSRF/permission), so the guest identity is kept.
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
    const currentPassword: unknown = input?.currentPassword;
    const newPassword: unknown = input?.newPassword;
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
      if (safe.status === 403 && csrfAcceptedFailures.has(safe)) {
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

  async #emailAuth(path: string, input: SignUpEmailInput | SignInEmailInput, options: SessionOperationOptions): Promise<AuthenticatedSession> {
    this.#assertAlive();
    validateEmailInput(input);
    const body: JsonValue = "displayName" in input
      ? { email: input.email, password: input.password, display_name: input.displayName }
      : { email: input.email, password: input.password };
    return this.#authenticateWithMutation(
      path,
      async () => {
        await this.#mutation(path, body, options, {}, "POST", IDENTITY_MUTATION);
        // The server accepted the e-mail credential: the player now owns a registered identity, so the guest capability is dropped.
        void this.#guestBootstrap.clear();
      },
      options,
    );
  }

  /**
   * Kimlik mutation'ını çalıştırır, cookie session'ı doğrulayıp state'e yükseltir.
   *
   * **Neden yazıldı:** E-posta girişi/kaydı, misafir girişi ve `upgradeGuest` aynı yaşam döngüsünü
   * paylaşır (generation fence'i, yanıt kaybında tek session probe'u, `banned` eşlemesi); yalnız
   * gönderilen istek değişir (SPEC-0372).
   * **Kullanım:** Yalnız `signInGuest`, `upgradeGuest` ve `#emailAuth` çağırır. `account_banned` reddi
   * (HTTP 403 + makine kodu) state'i `banned` yapar ve hata olduğu gibi döner; yeniden denenmez.
   *
   * # Parametreler
   * - `path: string` — hata etiketi için kimlik ucunun yolu.
   * - `send: (owner: bigint, authAttempt: bigint) => Promise<void>` — mutation'ı gönderen ve başarıda
   *   gerekli saklama temizliğini yapan adım; çağrının generation ve auth deneme sayacını alır.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış yeni state.
   *
   * # Hatalar
   * - `CrxError(ScopeChanged)` — çağrı sürerken scope ya da auth denemesi değiştiyse.
   * - `CrxError(Auth)` — banlı hesap (`code: ACCOUNT_BANNED_CODE`), reddedilen kimlik bilgisi veya session yok.
   * - `CrxError(UnknownOutcome)` — yanıt kaybı ve session probe'u da sonuçsuz.
   */
  async #authenticateWithMutation(
    path: string,
    send: (owner: bigint, authAttempt: bigint) => Promise<void>,
    options: SessionOperationOptions,
  ): Promise<AuthenticatedSession> {
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    this.#setState({ status: "authenticating" });
    try {
      await send(owner, authAttempt);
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
        } catch { /* response loss remains uncertain; no blind second auth mutation, a persisted guest capability is replayed only by the next explicit call */ }
        this.#setState({ status: "reauthRequired" });
        throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation: path, deliveryState: "uncertain" });
      }
      this.#setState(safe.kind === ErrorKind.Auth ? { status: "signedOut" } : { status: "reauthRequired" });
      throw safe;
    }
  }

  /**
   * Misafir bootstrap sırrını sunucuya gönderir; saklı sır reddedilirse bir kez yenisiyle dener.
   *
   * **Neden yazıldı:** Sır saklanıp yeniden sunulduğunda (SPEC-0372, Open Play SPEC-0159 K8g) sunucu onu
   * süresi dolmuş ya da emekli diye reddedebilir; bu durumda misafir kimliği kurtarılamaz ve oyuncunun
   * yeni bir misafirle devam edebilmesi gerekir. Sır istekten **önce** depoya yazıldığı için kayıp yanıt
   * aynı misafire döner.
   * **Kullanım:** Yalnız `signInGuest` çağırır. `account_banned` reddi yeniden denenmez ve sır silinmez
   * (banlı oyuncu yeni misafir açamaz, K9h). Yalnız **depodan gelen** sır reddi yeni sır üretir;
   * bu çağrıda üretilen sırrın reddi çağırana döner. Yalnız uç işleyicisinin 403'ü (CSRF kapısı
   * geçilmiş, döndürülmüş token taşıyor, `account_banned` değil) sırrı döndürür; 401 (`x-crx-env`
   * eksik ya da bozuk) ve CSRF/origin katmanı 403'ü hatayı olduğu gibi çağırana verir ve saklı sır
   * değişmez. Döngü yoktur: en çok iki istek (CSRF katmanının tek taze-grant yeniden gönderimi hariç).
   * Döndürme karşılaştır-ve-değiştirdir: başka bir sekme sırrı çoktan döndürdüyse onun değeri kullanılır
   * (tek misafir). Döndürmedeki depo beklemesi yalnız deponun kendi zaman aşımıyla sınırlıdır; ardından
   * giden istek çağrının `timeoutMs` ve `signal` değerine uyar.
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
    const send = (token: string): Promise<HttpResult> => this.#mutation(GUEST_SIGN_IN_PATH, { bootstrap_token: token }, options, {}, "POST", IDENTITY_MUTATION);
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
    // A registered (non-guest) identity must not stay reachable through the stored guest capability (SPEC-0372, K8g).
    if (session.isGuest === false) void this.#guestBootstrap.clear();
    const previousGeneration = this.#generation;
    const generation = ++this.#generation;
    this.#browser.publish({ type: "scopeInvalidated", generation: previousGeneration });
    this.#realtimeClient.invalidate();
    // SPEC-0370 (Open Play SPEC-0147 D3): an omitted or malformed profile field keeps the same player's last valid value.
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
    // A signed-out (logout, changePassword), banned or disposed client forgets the profile; a later session never resurrects the email.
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

  /** Hesap işlemleri için güncel `authenticated` state'i döndürür; yoksa yerel `Auth` reddi. */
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
   * kendi grant'ini alıp tek CSRF çerezini değiştiremez (SPEC-0370 inceleme bulgusu). Yanıtı kaybolan
   * bir command'ın yeniden denemesi aynı idempotency key ile yapılır; business mutation körlemesine
   * yeniden çalıştırılmaz.
   *
   * # Parametreler
   * - `path: string` — API köküne göre göreli mutation yolu.
   * - `body: JsonValue` — canonical JSON gövdesi.
   * - `options: RequestOptions` — deadline ve iptal sinyali.
   * - `extraHeaders: Record<string, string>` — plugin sözleşme/idempotency başlıkları.
   * - `method: string` — HTTP metodu; varsayılan `POST`.
   * - `policy: MutationPolicy` — çağrı başına opt-in politika (lock içi kapsam kontrolü, gönderim
   *   anının işaretlenmesi, lock bırakılmadan yapılan başarı geçişi ve yalnız CSRF katmanı reddini
   *   yeniden gönderme); boş nesne mevcut davranıştır. Politikadan bağımsız olarak `account_banned`
   *   403'ü hiçbir modda yeniden gönderilmez (SPEC-0372).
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
    body: JsonValue,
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
      const result = await this.#request(path, method, body, options, token, extraHeaders);
      policy.afterResponse?.(result);
      return result;
    });
    try {
      return await attempt(false);
    } catch (error: unknown) {
      if (!(error instanceof CrxError) || error.status !== 403) throw error;
      // A banned answer is a definitive endpoint decision, never a stale-CSRF symptom (SPEC-0372).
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
   * düşürüyordu (SPEC-0370, Open Play SPEC-0147 D1). Ticket burada `#mutation` ile aynı origin kilidini alır ve dönen token kilit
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
        // A rotated token proves the CSRF layer accepted this request and the refusal came from the handler.
        if (rotated !== undefined) csrfAcceptedFailures.add(failure);
        throw failure;
      }
      if (response.status === 204) {
        void response.body?.cancel().catch(() => undefined);
        return { status: response.status, headers: response.headers, body: null };
      }
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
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

function validateEmailInput(input: SignUpEmailInput | SignInEmailInput | UpgradeGuestInput): void {
  if (!input || typeof input.email !== "string" || input.email.length < 3 || input.email.length > 320 || /[\u0000-\u001f\u007f]/.test(input.email) ||
      !validPasswordText(input.password)) throw contract();
  if ("displayName" in input && !validDisplayNameText(input.displayName)) throw contract();
}

/**
 * Görünen adın SDK taşıma sınırını denetler: 1..256 UTF-16 birimi, C0 kontrol karakteri ve DEL yok.
 *
 * **Neden yazıldı:** Sign-up, guest upgrade ve `rename` aynı sınırı paylaşır; NFC, kırpma ve
 * 2..24 karakter kuralı sunucunundur ve SDK'da kopyalanmaz.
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
 * Parolanın SDK taşıma sınırını denetler: 1..1024 UTF-16 birimi, C0 kontrol karakteri ve DEL yok.
 *
 * **Neden yazıldı:** Email auth, guest upgrade ve `changePassword` aynı sınırı paylaşır; parola
 * politikası (8..128) sunucunundur ve SDK'da kopyalanmaz.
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
 * Bir işin sonucunu çağrının süresi ve iptal sinyaliyle sınırlar; iş arka planda sürer.
 *
 * **Neden yazıldı:** Misafir sırrını edinirken depo beklemesi (`GuestBootstrapVault`) çağrının
 * `timeoutMs` ve `signal` değerini yok saymamalıdır: çözülmeyen bir özel depo `signInGuest`'i
 * kilitlememeli, iptal ve süre dolumu beklemeyi hemen bitirmelidir (SPEC-0372).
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
 * bir ret sırrı kalıcı olarak kaybettirirse oyuncu kurtarılabilir misafir kimliğini yitirir (SPEC-0372).
 * **Kullanım:** Yalnız `#postGuestBootstrap` çağırır. CSRF kapısı yanıta `x-csrf-token` başlığını yalnız
 * isteği kabul ettikten sonra ekler (`csrfAcceptedFailures` işareti); reddinde eklemez.
 *
 * # Parametreler
 * - `error: unknown` — `#mutation` hatası.
 *
 * # Dönüş
 * - `boolean` — `true` ise saklı sır döndürülüp bir kez yenisiyle denenebilir; banlı hesap hiçbir zaman.
 */
function isEndpointGuestRejection(error: unknown): boolean {
  return error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403 &&
    csrfAcceptedFailures.has(error) && !isAccountBanned(error);
}

/** Hatanın sunucunun banlı hesap reddi olup olmadığını (`Auth` + `account_banned`) söyler (SPEC-0372, K9h). */
function isAccountBanned(error: CrxError): boolean {
  return error.kind === ErrorKind.Auth && error.code === ACCOUNT_BANNED_CODE;
}

/**
 * 403'ün CSRF katmanı reddi olup olmadığına karar verir (`retryOnlyCsrfRejected` yeniden gönderim kapısı).
 *
 * **Neden yazıldı:** Eskiden her 403 taze CSRF grant'iyle yeniden gönderiliyordu; yanlış parola da
 * ikinci kez deneniyor ve sunucu tarafı sınırlar yarıya iniyordu (B7). CSRF reddi düz metindir ve
 * döndürülmüş token taşımaz; makine kodlu (JSON) ya da döndürülmüş token'lı 403 uç kararıdır.
 * Başlık CORS ile gizliyse token ayrımı yapılamaz; makine kodu ayrımı yine de çalışır, kodsuz 403 için
 * eski davranış (tek yeniden gönderim) korunur.
 *
 * # Parametreler
 * - `error: CrxError` — 403 durumlu `#request` hatası.
 *
 * # Dönüş
 * - `boolean` — `true` ise CSRF reddi sayılır ve taze grant ile bir kez yeniden gönderilebilir.
 */
function isCsrfRejection(error: CrxError): boolean {
  return error.code === null && !csrfAcceptedFailures.has(error);
}

function decodeSession(value: JsonValue | null, environmentId: EnvironmentId): SessionWire {
  const record = dataRecord(value);
  const environment = asEnvironmentId(safeUuid(record.environment_id ?? record.environmentId));
  const player = asPlayerId(safeUuid(record.player_id ?? record.playerId));
  const session = asSessionId(safeUuid(record.session_id ?? record.sessionId));
  if (environment !== environmentId) throw new CrxError(ErrorKind.Auth);
  const isGuest = record.is_guest ?? record.isGuest;
  if (isGuest !== undefined && typeof isGuest !== "boolean") throw contract();
  // SPEC-0370 (Open Play SPEC-0147 D3): profile fields are optional display data; a malformed value is dropped, never fatal.
  const displayName = validDisplayNameText(record.displayName) ? record.displayName : undefined;
  const email = record.email === null ? null : validSessionEmail(record.email) ? record.email : undefined;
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
 * Oturum okumasındaki e-postanın taşıma sınırını denetler: 3..320 UTF-16 birimi, C0 ve DEL yok
 * (SPEC-0370, Open Play SPEC-0147 D3).
 *
 * **Neden yazıldı:** E-posta yalnız gösterim verisidir; bozuk değer oturumu düşürmemeli, yok
 * sayılmalıdır. Sınır, giriş/kayıt girdisinin (`validateEmailInput`) e-posta sınırıyla aynıdır.
 *
 * # Parametreler
 * - `value: unknown` — `GET /v1/auth/session` yanıtındaki ham `email` alanı.
 *
 * # Dönüş
 * - `boolean` — değer sınır içinde bir string ise `true`.
 */
function validSessionEmail(value: unknown): value is string {
  return typeof value === "string" && value.length >= 3 && value.length <= 320 && !/[\u0000-\u001f\u007f]/.test(value);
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
