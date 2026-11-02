/**
 * Oyuncu bildirimleri (SPEC-0224 S6): cihaz kaydı, tarayıcı web push açma/kapama ve gelen kutusu.
 *
 * **Neden var:** Tarayıcı oyunları panelden bağlanan FCM ya da OneSignal ile web push alabilsin; SDK izin, yapılandırma, token ve kayıt
 * sırasını tek yerde (ve hep aynı sırayla) yürütür. Firebase/OneSignal kütüphanesini SDK yüklemez (yeni bağımlılık yok): token'ı oyunun
 * kendi `tokenSource` işlevi üretir, SDK yalnız `GET /v1/push/config` değerlerini ona verir.
 * **Kapsam:** tipler, sıkı çözücüler, `createPlayerNotifications` (mevcut `POST /v1/devices`, `DELETE /v1/devices/{token}`,
 * `GET /v1/notifications`, `POST /v1/notifications/{id}/read` ve `GET /v1/push/config` uçları; üretilen dilim dışı, el yazımı).
 * **Sözleşme:** POST/DELETE çağrıları mevcut tek-şeritli CSRF yolundan (`port.write`) gider; okumalar çerez oturumuyla `port.read`
 * üzerinden. Ham token yalnız bellekte ve kayıt isteğinde bulunur; `localStorage`'a yalnız SHA-256 parmak izi yazılır ve erişilemezse
 * (özel pencere, engelli depo) her açılışta yeniden kayıt yapılır. Tarayıcı bağlamı çağrı anında okunur (SSR'de import güvenlidir).
 */
import { CrxError, ErrorKind, contractError } from "./error.js";
import { dataRecord, type JsonValue } from "./json.js";
import type { RequestOptions } from "./transport.js";

/** Push sağlayıcısının tel adı (sunucudaki `PushProviderKind::as_str`). */
export type PushProvider = "apns" | "fcm" | "one_signal";
/** Cihaz platformunun tel adı. */
export type DevicePlatform = "ios" | "android" | "web";
/** Gelen kutusu satırının durum süzgeci/değeri. */
export type NotificationStatus = "queued" | "sent" | "delivered" | "failed" | "read";
/** Bildirimin kanalı. */
export type NotificationChannelKind = "in_game" | "push" | "both";

/** FCM web istemci değerleri (hiçbiri sır değildir; `firebase.initializeApp` girdisidir). */
export interface FcmPushConfig {
  /** Firebase web API anahtarı. */ readonly apiKey: string;
  /** Firebase proje kimliği. */ readonly projectId: string;
  /** Firebase uygulama kimliği. */ readonly appId: string;
  /** Firebase gönderici kimliği. */ readonly messagingSenderId: string;
  /** Web push açık VAPID anahtarı. */ readonly vapidPublicKey: string;
}
/** OneSignal web istemci değeri. */
export interface OneSignalPushConfig {
  /** OneSignal uygulama kimliği. */ readonly appId: string;
}
/** `GET /v1/push/config` yanıtı: ortamda açık ve web'e hazır sağlayıcılar; yoksa `null`. */
export interface PushConfig {
  /** FCM web yapılandırması. */ readonly fcm: FcmPushConfig | null;
  /** OneSignal web yapılandırması. */ readonly oneSignal: OneSignalPushConfig | null;
}

/** Cihaz kaydı girdisi. */
export interface RegisterDeviceInput {
  /** Sağlayıcı. */ readonly provider: PushProvider;
  /** Platform. */ readonly platform: DevicePlatform;
  /** Sağlayıcının cihaz/tarayıcı token'ı. */ readonly token: string;
  /** Çok uygulamalı ortamlarda uygulama anahtarı. */ readonly appKey?: string;
}
/** Cihaz kaydı sonucu (token geri yankılanmaz). */
export interface DeviceRegistration {
  /** Cihaz satırı kimliği. */ readonly id: string;
  /** Yazım dalı: yeni, yeniden canlanan ya da yenilenen kayıt. */ readonly registration: "created" | "revived" | "refreshed";
  /** Sağlayıcı. */ readonly provider: PushProvider;
  /** Platform. */ readonly platform: DevicePlatform;
  /** Efektif uygulama anahtarı. */ readonly appKey: string | null;
  /** Kayıt anı (RFC 3339). */ readonly createdAt: string;
}
/** Cihaz kaydını kapatma girdisi. */
export interface UnregisterDeviceInput {
  /** Sağlayıcı. */ readonly provider: PushProvider;
  /** Kayıtlı token. */ readonly token: string;
}

/** `enableWebPush` sonucu; hata değil durumdur (oyun kullanıcıya uygun metni seçer). */
export interface WebPushResult {
  /** `registered` kayıt yapıldı; `unchanged` aynı token zaten kayıtlı; diğerleri neden: tarayıcı desteği yok, izin reddedildi,
   * izin istemek için kullanıcı dokunuşu gerekir, ortamda sağlayıcı yok, ikisi birden açık ve `provider` verilmedi. */
  readonly status: "registered" | "unchanged" | "unsupported" | "permission_denied" | "needs_user_gesture" | "not_configured" | "provider_required";
}
/** `enableWebPush` girdisi. */
export interface EnableWebPushInput {
  /** Oyunun token üreticisi: `GET /v1/push/config` değerini alır, sağlayıcının web token'ını döndürür (service worker kaydı oyundadır). */
  readonly tokenSource: (config: PushConfig) => Promise<string>;
  /** Yalnız ortamda iki sağlayıcı da açıksa gerekir; tek açıksa kendiliğinden seçilir. */
  readonly provider?: "fcm" | "one_signal";
}

/** Gelen kutusu sorgusu. */
export interface InboxQuery {
  /** Durum süzgeci. */ readonly status?: NotificationStatus;
  /** Önceki sayfanın `nextCursor`'ı. */ readonly cursor?: string;
  /** Sayfa boyu, 1..100. */ readonly limit?: number;
}
/** Gelen kutusu satırı. */
export interface InboxNotification {
  /** Bildirim kimliği. */ readonly id: string;
  /** Şablon anahtarı; ad-hoc gönderimde `null`. */ readonly templateKey: string | null;
  /** Şablon sürümü; ad-hoc gönderimde `null`. */ readonly templateVersion: number | null;
  /** Başlık. */ readonly title: string;
  /** Gövde. */ readonly body: string;
  /** Oyunun okuyacağı serbest veri. */ readonly data: JsonValue;
  /** Kanal. */ readonly channel: NotificationChannelKind;
  /** Durum. */ readonly status: NotificationStatus;
  /** Oluşturulma anı (RFC 3339). */ readonly createdAt: string;
  /** Gönderim anı; gönderilmediyse `null`. */ readonly sentAt: string | null;
  /** Okunma anı; okunmadıysa `null`. */ readonly readAt: string | null;
}
/** Gelen kutusu sayfası (en yeni önce). */
export interface InboxPage {
  /** Sayfadaki satırlar. */ readonly items: readonly InboxNotification[];
  /** Sonraki sayfanın imleci; son sayfada `null`. */ readonly nextCursor: string | null;
}

/** Oyuncu bildirim yüzeyi (`PlayerClient.notifications`). */
export interface PlayerNotifications {
  /** Ortamın istemciye açık push yapılandırmasını okur (`GET /v1/push/config`); oturum gerekmez. */
  getPushConfig(options?: RequestOptions): Promise<PushConfig>;
  /** Cihazı idempotent kaydeder (`POST /v1/devices`); oturum gerekir. */
  registerDevice(input: RegisterDeviceInput, options?: RequestOptions): Promise<DeviceRegistration>;
  /** Cihaz kaydını kapatır (`DELETE /v1/devices/{token}?provider=`); kayıt yoksa 404 `CrxError`. */
  unregisterDevice(input: UnregisterDeviceInput, options?: RequestOptions): Promise<void>;
  /**
   * Tarayıcı web push'unu açar: destek → izin → yapılandırma → `tokenSource` → parmak izi karşılaştırması → kayıt.
   * Durumlar `WebPushResult`'tadır; ağ/sunucu hataları `CrxError` olarak fırlar.
   */
  enableWebPush(input: EnableWebPushInput, options?: RequestOptions): Promise<WebPushResult>;
  /** Bu sayfada kaydedilen web cihazını kapatır; kayıt yoksa işlem yapmaz. */
  disableWebPush(options?: RequestOptions): Promise<void>;
  /** Gelen kutusunu okur (`GET /v1/notifications`). */
  inbox(query?: InboxQuery, options?: RequestOptions): Promise<InboxPage>;
  /** Bildirimi okundu işaretler (`POST /v1/notifications/{id}/read`). */
  markRead(id: string, options?: RequestOptions): Promise<void>;
}

/** Bir HTTP yanıtının bildirim yüzeyinin ihtiyacı olan kısmı. */
export interface NotificationsHttpResult {
  /** Durum kodu. */ readonly status: number;
  /** Çözülmüş JSON gövde (204'te `null`). */ readonly body: JsonValue | null;
}
/** Bildirim yüzeyinin `PlayerClientImpl` ile konuştuğu dar port. */
export interface NotificationsPort {
  /** İstemcinin origin'i (parmak izi anahtarı için). */ origin(): string;
  /** İstemcinin ortam kimliği (parmak izi anahtarı için). */ environmentId(): string;
  /** Çerez oturumuyla okuma (GET). */
  read(path: string, options: RequestOptions): Promise<NotificationsHttpResult>;
  /** CSRF şeridinden yazma (POST/DELETE); `body` yoksa gövde gönderilmez. */
  write(path: string, method: "POST" | "DELETE", body: JsonValue | undefined, options: RequestOptions): Promise<NotificationsHttpResult>;
}
/** `PlayerClientImpl` iç yüzeyi: genel arayüz + çıkış kancası. */
export interface PlayerNotificationsController extends PlayerNotifications {
  /** Bu sayfada kayıtlı web cihazı var mı (çıkış kancası yalnız o zaman bekler). */
  readonly hasRegisteredDevice: boolean;
  /** Çıkıştan önce cihazı kapatır; hatayı yutar ve bellek + parmak izini her durumda unutur. */
  releaseForLogout(options: RequestOptions): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RFC3339_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_TOKEN = 4096;
const MAX_TEXT = 4096;
const MAX_ITEMS = 100;
const MAX_CURSOR = 512;
const PROVIDERS: readonly PushProvider[] = ["apns", "fcm", "one_signal"];
const PLATFORMS: readonly DevicePlatform[] = ["ios", "android", "web"];
const STATUSES: readonly NotificationStatus[] = ["queued", "sent", "delivered", "failed", "read"];
const CHANNELS: readonly NotificationChannelKind[] = ["in_game", "push", "both"];
const REGISTRATIONS = ["created", "revived", "refreshed"] as const;
/** Parmak izi depo anahtarının öneki: `crx-webpush:<origin>:<environmentId>`. */
const STORAGE_PREFIX = "crx-webpush";

/** Sunucu hatalarını `CrxError`'a indirger; başka her şey sözleşme ihlalidir. */
function normalize(error: unknown): CrxError {
  return error instanceof CrxError ? error : contractError();
}

function text(value: unknown, maximum = MAX_TEXT): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maximum || CONTROL.test(value)) throw contractError();
  return value;
}
/** Boş olabilen düz metin (başlık/gövde); yalnız tip ve uzunluk denetlenir. */
function plainText(value: unknown, maximum: number): string {
  if (typeof value !== "string" || value.length > maximum) throw contractError();
  return value;
}
function optionalText(value: unknown, maximum = MAX_TEXT): string | null {
  return value === null || value === undefined ? null : text(value, maximum);
}
function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw contractError();
  return value;
}
function instant(value: unknown): string {
  if (typeof value !== "string" || value.length > 64 || !RFC3339_INSTANT.test(value) || Number.isNaN(Date.parse(value))) throw contractError();
  return value;
}
function optionalInstant(value: unknown): string | null {
  return value === null || value === undefined ? null : instant(value);
}
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw contractError();
  return value as T;
}

function decodePushConfig(value: JsonValue | null): PushConfig {
  const record = dataRecord(value);
  let fcm: FcmPushConfig | null = null;
  if (record.fcm !== null && record.fcm !== undefined) {
    const raw = dataRecord(record.fcm);
    fcm = {
      apiKey: text(raw.apiKey, 512),
      projectId: text(raw.projectId, 256),
      appId: text(raw.appId, 256),
      messagingSenderId: text(raw.messagingSenderId, 64),
      vapidPublicKey: text(raw.vapidPublicKey, 512),
    };
  }
  let oneSignal: OneSignalPushConfig | null = null;
  if (record.oneSignal !== null && record.oneSignal !== undefined) {
    oneSignal = { appId: text(dataRecord(record.oneSignal).appId, 256) };
  }
  return { fcm, oneSignal };
}

function decodeDevice(value: JsonValue | null): DeviceRegistration {
  const record = dataRecord(value);
  return {
    id: uuid(record.id),
    registration: oneOf(record.registration, REGISTRATIONS),
    provider: oneOf(record.provider, PROVIDERS),
    platform: oneOf(record.platform, PLATFORMS),
    appKey: optionalText(record.app_key, 256),
    createdAt: instant(record.created_at),
  };
}

function decodeNotification(value: unknown): InboxNotification {
  const record = dataRecord(value);
  const version = record.template_version;
  let templateVersion: number | null = null;
  if (version !== null && version !== undefined) {
    const numeric = typeof version === "bigint" ? Number(version) : typeof version === "number" ? version : Number(String(version));
    if (!Number.isSafeInteger(numeric) || numeric < 0) throw contractError();
    templateVersion = numeric;
  }
  const data = record.data;
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw contractError();
  return {
    id: uuid(record.id),
    templateKey: optionalText(record.template_key, 256),
    templateVersion,
    title: plainText(record.title, MAX_TEXT),
    body: plainText(record.body, 65_536),
    data: data as JsonValue,
    channel: oneOf(record.channel, CHANNELS),
    status: oneOf(record.status, STATUSES),
    createdAt: instant(record.created_at),
    sentAt: optionalInstant(record.sent_at),
    readAt: optionalInstant(record.read_at),
  };
}

function decodePage(value: JsonValue | null): InboxPage {
  const record = dataRecord(value);
  const list = record.items;
  if (!Array.isArray(list) || list.length > MAX_ITEMS) throw contractError();
  const cursor = record.next_cursor;
  return {
    items: (list as unknown[]).map(decodeNotification),
    nextCursor: cursor === null || cursor === undefined ? null : text(cursor, MAX_CURSOR),
  };
}

function checkToken(token: unknown): string {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN || CONTROL.test(token)) throw contractError();
  return token;
}

/** Tarayıcı deposuna güvenli erişim; erişim hata verirse ya da depo yoksa `undefined`. */
function browserStorage(): { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void } | undefined {
  try {
    const candidate = (globalThis as { localStorage?: unknown }).localStorage;
    return candidate !== null && typeof candidate === "object" ? candidate as ReturnType<typeof browserStorage> : undefined;
  } catch {
    return undefined;
  }
}

/** Token'ın SHA-256 parmak izi (hex); SubtleCrypto yoksa küçük deterministik 2x32-bit FNV-1a özeti. */
async function fingerprint(token: string): Promise<string> {
  try {
    const subtle = (globalThis as { crypto?: { subtle?: { digest(algorithm: string, data: Uint8Array): Promise<ArrayBuffer> } } }).crypto?.subtle;
    if (subtle) {
      const digest = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(token)));
      return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
  } catch {
    // Düşülür: aşağıdaki özet kullanılır.
  }
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ token.length;
  for (let index = 0; index < token.length; index++) {
    const code = token.charCodeAt(index);
    a = Math.imul(a ^ code, 0x01000193) >>> 0;
    b = Math.imul(b ^ ((code << 7) | (code >>> 9)), 0x85ebca6b) >>> 0;
  }
  return `fnv-${a.toString(16).padStart(8, "0")}${b.toString(16).padStart(8, "0")}`;
}

/** Tarayıcının web push için gereken yüzeyleri var mı? */
function webPushSupported(): boolean {
  try {
    const scope = globalThis as { navigator?: object; PushManager?: unknown; Notification?: unknown };
    return scope.navigator !== undefined && "serviceWorker" in scope.navigator
      && typeof scope.PushManager !== "undefined" && typeof scope.Notification !== "undefined";
  } catch {
    return false;
  }
}

interface NotificationApi {
  permission: string;
  requestPermission(): Promise<string>;
}

/**
 * Bildirim yüzeyini kurar.
 *
 * **Neden yazıldı:** `PlayerClientImpl` büyük bir sınıf; bildirim akışı (izin, parmak izi, çıkış kancası) kendi modülünde yaşar.
 *
 * # Parametreler
 * - `port: NotificationsPort` — çerez oturumlu okuma ve CSRF şeritli yazma
 *
 * # Dönüş
 * - `PlayerNotificationsController` — genel arayüz + çıkış kancası
 */
export function createPlayerNotifications(port: NotificationsPort): PlayerNotificationsController {
  /** Bu sayfada son kayıt edilen web cihazı (yalnız bellek). */
  let current: { provider: PushProvider; token: string } | undefined;

  const storageKey = (): string => `${STORAGE_PREFIX}:${port.origin()}:${port.environmentId()}`;
  const forgetFingerprint = (): void => {
    try { browserStorage()?.removeItem(storageKey()); } catch { /* erişilemeyen depo: yeniden kayıt zaten yapılır */ }
  };

  const getPushConfig = async (options: RequestOptions = {}): Promise<PushConfig> => {
    try {
      const result = await port.read("/v1/push/config", options);
      if (result.status !== 200) throw contractError();
      return decodePushConfig(result.body);
    } catch (error: unknown) {
      throw normalize(error);
    }
  };

  const registerDevice = async (input: RegisterDeviceInput, options: RequestOptions = {}): Promise<DeviceRegistration> => {
    try {
      const body: { [key: string]: JsonValue } = {
        provider: oneOf(input.provider, PROVIDERS),
        platform: oneOf(input.platform, PLATFORMS),
        token: checkToken(input.token),
      };
      if (input.appKey !== undefined) body.app_key = text(input.appKey, 256);
      const result = await port.write("/v1/devices", "POST", body, options);
      if (result.status !== 200) throw contractError();
      return decodeDevice(result.body);
    } catch (error: unknown) {
      throw normalize(error);
    }
  };

  const unregisterDevice = async (input: UnregisterDeviceInput, options: RequestOptions = {}): Promise<void> => {
    try {
      const provider = oneOf(input.provider, PROVIDERS);
      const token = checkToken(input.token);
      const result = await port.write(`/v1/devices/${encodeURIComponent(token)}?provider=${provider}`, "DELETE", undefined, options);
      if (result.status !== 204) throw contractError();
    } catch (error: unknown) {
      throw normalize(error);
    }
  };

  const enableWebPush = async (input: EnableWebPushInput, options: RequestOptions = {}): Promise<WebPushResult> => {
    if (!webPushSupported()) return { status: "unsupported" };
    const api = (globalThis as { Notification: NotificationApi }).Notification;
    if (api.permission === "denied") return { status: "permission_denied" };
    let permission = api.permission;
    if (permission === "default") {
      const activation = (globalThis as { navigator: { userActivation?: { isActive?: boolean } } }).navigator.userActivation;
      if (activation?.isActive === false) return { status: "needs_user_gesture" };
      permission = await api.requestPermission();
    }
    if (permission !== "granted") return { status: "permission_denied" };
    const config = await getPushConfig(options);
    const configured: Array<"fcm" | "one_signal"> = [];
    if (config.fcm !== null) configured.push("fcm");
    if (config.oneSignal !== null) configured.push("one_signal");
    if (configured.length === 0) return { status: "not_configured" };
    let provider: "fcm" | "one_signal";
    if (input.provider !== undefined) {
      if (!configured.includes(input.provider)) return { status: "not_configured" };
      provider = input.provider;
    } else if (configured.length === 1) {
      provider = configured[0] as "fcm" | "one_signal";
    } else {
      return { status: "provider_required" };
    }
    let token: string;
    try {
      token = checkToken(await input.tokenSource(config));
    } catch (error: unknown) {
      if (error instanceof CrxError) throw error;
      // Oyunun token üreticisi başarısız oldu: ham hata taşınmaz (token/anahtar sızmasın), sözleşme ihlali olarak bildirilir.
      throw new CrxError(ErrorKind.Contract, null, 0, { operation: "web_push_token_source" });
    }
    const print = `${provider}:${await fingerprint(token)}`;
    let stored: string | null = null;
    try { stored = browserStorage()?.getItem(storageKey()) ?? null; } catch { stored = null; }
    if (stored !== null && stored === print) {
      current = { provider, token };
      return { status: "unchanged" };
    }
    await registerDevice({ provider, platform: "web", token }, options);
    current = { provider, token };
    try { browserStorage()?.setItem(storageKey(), print); } catch { /* erişilemeyen depo: her açılışta yeniden kayıt */ }
    return { status: "registered" };
  };

  const disableWebPush = async (options: RequestOptions = {}): Promise<void> => {
    const device = current;
    if (device === undefined) return;
    // Sunucu satırı kapanmış ya da kapanacak: parmak izi her durumda unutulur ki sonraki açılış yeniden kayıt yapsın.
    forgetFingerprint();
    try {
      await unregisterDevice(device, options);
    } catch (error: unknown) {
      // 404: satır zaten kapalı, hedefe ulaşıldı. Başka hata: bellek korunur, çağıran yeniden deneyebilir.
      if (!(error instanceof CrxError) || error.status !== 404) throw error;
    }
    current = undefined;
  };

  const inbox = async (query: InboxQuery = {}, options: RequestOptions = {}): Promise<InboxPage> => {
    try {
      const params = new URLSearchParams();
      if (query.status !== undefined) params.set("status", oneOf(query.status, STATUSES));
      if (query.limit !== undefined) {
        if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > MAX_ITEMS) throw contractError();
        params.set("limit", String(query.limit));
      }
      if (query.cursor !== undefined) params.set("cursor", text(query.cursor, MAX_CURSOR));
      const search = params.toString();
      const result = await port.read(`/v1/notifications${search === "" ? "" : `?${search}`}`, options);
      if (result.status !== 200) throw contractError();
      return decodePage(result.body);
    } catch (error: unknown) {
      throw normalize(error);
    }
  };

  const markRead = async (id: string, options: RequestOptions = {}): Promise<void> => {
    try {
      const result = await port.write(`/v1/notifications/${uuid(id)}/read`, "POST", undefined, options);
      if (result.status !== 200) throw contractError();
      decodeNotification(result.body);
    } catch (error: unknown) {
      throw normalize(error);
    }
  };

  return {
    getPushConfig,
    registerDevice,
    unregisterDevice,
    enableWebPush,
    disableWebPush,
    inbox,
    markRead,
    get hasRegisteredDevice(): boolean { return current !== undefined; },
    async releaseForLogout(options: RequestOptions): Promise<void> {
      try {
        await disableWebPush(options);
      } catch {
        // Çıkışı hiçbir şey engellemez (ağ, 401, zaman aşımı).
      } finally {
        current = undefined;
        forgetFingerprint();
      }
    },
  };
}
