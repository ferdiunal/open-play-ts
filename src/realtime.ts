/**
 * Native WebSocket tabanlı, game-neutral OpenPlay realtime istemcisi.
 *
 * **Neden var:** Authenticated ticket, socket protocol fazı, subscription grant,
 * strict input, latest-state ve best-effort signal birbirinden farklı teslim
 * sözleşmeleridir; oyunların her biri kendi reconnect/retry döngüsünü yazmamalıdır.
 * **Kapsam:** protocol major 1 frame'leri, first-frame authentication,
 * bounded reconnect/heartbeat/backpressure, typed module payload doğrulaması,
 * snapshot revision/stream epoch ve lifecycle fence'leri. Oyun kuralları,
 * prediction ve UI projection bu modülün dışındadır.
 */

import { canonicalJson, dataRecord, parseJson, stringifyJson, type JsonValue } from "./json.js";
import { Diagnostics, type DiagnosticListener, type RequestTrace } from "./diagnostics.js";
import { CrxError, ErrorKind, readErrorEnvelope } from "./error.js";
import { createLinkMeter, type LinkMeter, type LinkStatus } from "./link-meter.js";
import { identify } from "./platform.js";
import { FrameRateMeter, type FrameRateWindow } from "./perf.js";
import {
  asInputSeq,
  asIdempotencyKey,
  asCursor,
  asPlayerId,
  asRequestId,
  asRevision,
  asSessionEpoch,
  asStreamEpoch,
  asSubscriptionId,
  newRequestId,
  newIdempotencyKey,
  type EnvironmentId,
  type Cursor,
  type InputSeq,
  type IdempotencyKey,
  type PlayerId,
  type RequestId,
  type Revision,
  type SessionEpoch,
  type StreamEpoch,
  type SubscriptionId,
} from "./ids.js";
import type {
  PluginCommandAttempt,
  PluginCommandDefinition,
  PluginMessageDescriptor,
  PluginCodec,
  PluginLogicalCommandExecutor,
  TypedPluginModule,
} from "./plugin.js";
import type { RequestOptions } from "./transport.js";

export { DIAGNOSTIC_KINDS } from "./diagnostics.js";
export type { DiagnosticEvent, DiagnosticKind, DiagnosticListener } from "./diagnostics.js";
export { LINK_QUALITIES } from "./link-meter.js";
export type { LinkQuality, LinkStatus, LinkTraffic } from "./link-meter.js";

/** Host realtime protocol major; backend contract ile aynı sabit. */
export const REALTIME_PROTOCOL_VERSION = 1;
/** Ticket/auth frame için host üst sınırı. */
export const MAX_REALTIME_AUTH_FRAME_BYTES = 4 * 1024;
/** Authenticated client frame için host üst sınırı. */
export const MAX_REALTIME_FRAME_BYTES = 16 * 1024;
/** Strict input için SDK'nın kendi daha dar payload üst sınırı. */
export const MAX_REALTIME_INPUT_BYTES = 4 * 1024;
/** Ephemeral snapshot için host sözleşme üst sınırı. */
export const MAX_REALTIME_SNAPSHOT_BYTES = 64 * 1024;
/** Socket bufferedAmount + SDK pending frame bütçesi. */
export const MAX_REALTIME_BUFFER_BYTES = 256 * 1024;

/** Client state machine'in gözlemlenebilir fazları. */
export type RealtimeStatus =
  | "idle"
  | "ticketing"
  | "connecting"
  | "authenticating"
  | "ready"
  | "recovering"
  | "live"
  | "backoff"
  | "reauthRequired"
  | "upgradeRequired"
  | "idleClosed"
  | "closed";

/** Realtime state değişiminde UI'ya verilen güvenli hata durumu. */
export interface RealtimeState {
  /** Ayrıştırıcı protocol/lifecycle fazı. */
  readonly status: RealtimeStatus;
  /** Reconnect deneme sayısı. */
  readonly attempt: number;
  /** Ham socket/ticket/cause içermeyen son hata. */
  readonly error: CrxError | null;
}

/**
 * Son soket kapanışının güvenli özeti. Uygulama `recovering`'e geçişte bunu kaydeder ve soketin NEDEN düştüğünü
 * (ağ 1006, sunucu 1011/1012, kendi protokol kapatmamız) ayırt eder. Ham event ve ticket taşımaz.
 */
export interface RealtimeCloseInfo {
  /** WebSocket kapanış kodu (1000..4999); event'te yoksa null. */
  readonly code: number | null;
  /** Kapanış sebebi; kontrol karakterleri silinmiş, en çok 120 karakter; boşsa null. */
  readonly reason: string | null;
  /** Tarayıcının `wasClean`'i; event'te yoksa null. */
  readonly wasClean: boolean | null;
  /** `true` ise soketi bu istemci kapattı (protokol ihlali, auth zaman aşımı vb.), `false` ise uzak uç ya da ağ. */
  readonly local: boolean;
}

/**
 * Sunucunun AFK (boşta) kesmesinin WebSocket kapanış kodu (Rust `RealtimeCloseReason::IdleTimeout::code`).
 * Tipli bir `Error` çerçevesi DEĞİLDİR: 0.1.11 ve öncesi bilinmeyen hata kodunda terminal `upgradeRequired`'a düşerdi; kapanış kodu
 * eski istemci için sıradan bir soket düşmesidir (yeniden bağlanır).
 */
export const REALTIME_IDLE_CLOSE_CODE = 4100;
/** AFK kesmesinin WebSocket kapanış nedeni (Rust `RealtimeCloseReason::IdleTimeout::as_str`); kodla BİRLİKTE eşlenir. */
export const REALTIME_IDLE_CLOSE_REASON = "idle_timeout";

/**
 * Soket kapanışının sunucunun AFK kesmesi olup olmadığını söyler.
 *
 * **Neden yazıldı:** Oyun istemcisi ("Devam et" katmanı) `lastClose`'u sınıflayabilsin; kod ve neden birlikte aranır ki
 * gelecekte 4100 aralığında başka bir neden eklenirse yanlışlıkla AFK sayılmasın. Yerel kapanış (`local: true`, istemcinin kendi
 * protokol/zaman aşımı kapatması) sunucu kapanışı değildir.
 *
 * # Parametreler
 * - `info: RealtimeCloseInfo | null` — `RealtimeClient.lastClose` ya da `onIdleClose`'a verilen özet
 *
 * # Dönüş
 * - `boolean` — `true` ise uzak uç soketi `4100` / `idle_timeout` ile kapattı
 */
export function isIdleClose(info: RealtimeCloseInfo | null): boolean {
  return info !== null && !info.local && info.code === REALTIME_IDLE_CLOSE_CODE && info.reason === REALTIME_IDLE_CLOSE_REASON;
}

/** Host ACK durumları; Rust enum serileştirmesiyle aynı değerlerdir. */
export enum RealtimeAckStatus {
  /** Input authoritative state'i ilerletti. */
  Applied = "Applied",
  /** Aynı sequence/fingerprint daha önce uygulandı. */
  Replayed = "Replayed",
  /** Sequence writer state'inden eski. */
  Stale = "Stale",
  /** Aynı sequence farklı payload ile geldi. */
  Mismatch = "Mismatch",
  /** Client full snapshot/resync almalı. */
  ResyncRequired = "ResyncRequired",
}

/** Host hata kodları; metin karşılaştırması tek enum üzerinden yapılır. */
export enum RealtimeErrorCode {
  /** Frame mevcut socket fazında yasal değil. */
  UnexpectedFrame = "UnexpectedFrame",
  /** Protocol major desteklenmiyor. */
  UnsupportedProtocol = "UnsupportedProtocol",
  /** Frame veya plugin payload'ı bozuk. */
  InvalidPayload = "InvalidPayload",
  /** Ticket/session geçersiz, expired veya revoke edildi. */
  AuthenticationFailed = "AuthenticationFailed",
  /** Join/action grant'i yok. */
  PermissionDenied = "PermissionDenied",
  /** Frame/budget üst sınırı aşıldı. */
  PayloadTooLarge = "PayloadTooLarge",
  /** Host rate/capacity sınırı aşıldı. */
  CapacityExceeded = "CapacityExceeded",
  /** Host bağımlılığı geçici olarak kapalı. */
  Unavailable = "Unavailable",
  /** Subscription yeni authoritative snapshot istemeli. */
  ResyncRequired = "ResyncRequired",
}

/**
 * İstemcinin kendi ürettiği realtime hata kodları (`CrxError.code`).
 *
 * **Neden yazıldı:** `join()` bağlantı hazır değilken kodsuz bir `Realtime` hatasıyla düşüyordu; çağıran "sonra yeniden dene"
 * ile "kalıcı ret"i ayıramıyordu. Bu kodlar telden gelmez, host'un `RealtimeErrorCode` kümesine karışmaz ve
 * `parseErrorCode` onları tanımaz. Karşılaştırma `error.code === RealtimeClientErrorCode.ConnectionNotReady` biçiminde
 * yapılır; metin yalnız enum'un serileştirilmiş temsilidir.
 *
 * # Varyantlar
 * - `ConnectionNotReady` — bağlantı bu işlemi şu an kabul edemez: soket yok ya da henüz kimliği doğrulanmadı (ilk bağlanma,
 *   `backoff`, `reauthRequired`, `idleClosed`), ya da yeniden bağlanma sonrası abonelik kurtarma uçuşu sürüyor. Yalnız yeni
 *   bir aboneliğin ilk anlık görüntüyü beklemesi bu kodu **üretmez**. `ErrorKind.Realtime`, `status === null`, ağ/çerçeve
 *   gönderilmedi; bağlantı `ready`/`live` olunca aynı çağrı yeniden denenebilir.
 */
export enum RealtimeClientErrorCode {
  /** Bağlantı henüz bu işlemi kabul edecek durumda değil. */
  ConnectionNotReady = "connection_not_ready",
}

/**
 * Sunucunun bilet yanıtında (`x-crx-realtime-features`, virgülle ayrılmış liste) duyurduğu isteğe bağlı protokol özellikleri.
 *
 * **Neden yazıldı:** Eski sunucu tanımadığı istemci çerçevesinde soketi kapatır; yeni çerçeve türü yalnız sunucu özelliği
 * açıkça duyurduysa gönderilir. Metin karşılaştırması bu enum üzerinden yapılır, bilinmeyen değerler yok sayılır.
 */
export enum RealtimeFeature {
  /** Sunucu `PerfReport` çerçevesini kabul eder (sayfa FPS raporu). */
  PerfReport = "perf_report",
}

/** Bilet yanıtının özellik başlığı; sunucu CORS `Access-Control-Expose-Headers` listesine ekler. */
const REALTIME_FEATURES_HEADER = "x-crx-realtime-features";
const TICKET_PATH = "/v1/realtime/tickets";
/** How long the server may stay silent after a ping before the connection counts as dead. */
const PONG_TIMEOUT_MS = 10_000;
/** Why a connection without an answer to a ping was closed (`lastClose.reason`). */
const HEARTBEAT_TIMEOUT_REASON = "heartbeat_timeout";
/** The frames of the server, for the names in diagnostic events. */
const INCOMING_FRAMES = ["Ready", "Joined", "Left", "CommandResult", "Ack", "Snapshot", "Event", "DurableRecovery", "DurableEvent", "Pong", "Error"] as const;

/**
 * `x-crx-realtime-features` başlık değerini enum kümesine çevirir.
 *
 * **Neden yazıldı:** Başlık sunucu sürümüne göre büyüyebilir; bilinmeyen değer hata değil, yok sayılır.
 * **Kullanım:** Yalnız bilet yanıtı okunurken çağrılır.
 *
 * # Parametreler
 * - `header: string | null` — ham başlık değeri; başlık yoksa `null`
 *
 * # Dönüş
 * - `ReadonlySet<RealtimeFeature>` — duyurulan ve bu SDK'nın tanıdığı özellikler; başlıksız yanıtta boş
 */
function parseRealtimeFeatures(header: string | null): ReadonlySet<RealtimeFeature> {
  const features = new Set<RealtimeFeature>();
  if (header === null) return features;
  const tokens = new Set(header.split(",").map((token) => token.trim()));
  for (const feature of Object.values(RealtimeFeature)) if (tokens.has(feature)) features.add(feature);
  return features;
}

/** Bilet isteğinin sonucu: tek kullanımlık bilet ve sunucunun duyurduğu özellikler. */
interface IssuedTicket {
  /** `Authenticate` çerçevesinde gönderilecek opak bilet. */
  readonly ticket: string;
  /** Yanıt başlığından okunan, SDK'nın tanıdığı özellikler. */
  readonly features: ReadonlySet<RealtimeFeature>;
}

/** Native WebSocket'in test edilebilir dar alt yüzeyi. */
export interface RealtimeWebSocket {
  /** Browser readyState; native WebSocket.OPEN değeri 1'dir. */
  readonly readyState: number;
  /** Native socket write buffer ölçüsü. */
  readonly bufferedAmount: number;
  /** Text frame gönderir. */
  send(data: string): void;
  /** Socket'i kapatır. */
  close(code?: number, reason?: string): void;
  /** Callback tabanlı native handler'lar. */
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
}

/** Native WebSocket constructor/fake factory. */
export type RealtimeWebSocketFactory = (url: string, protocols: readonly string[]) => RealtimeWebSocket;

/** Gerçek timer yerine deterministic test clock'u enjekte eder. */
export interface RealtimeClock {
  /** Monotonic-ish milliseconds; auth/deadline hesabında kullanılır. */
  readonly now: () => number;
  /** Timer başlatır. */
  readonly setTimeout: (callback: () => void, milliseconds: number) => unknown;
  /** Timer'ı durdurur. */
  readonly clearTimeout: (handle: unknown) => void;
}

/** Player client ile realtime arasında taşınan, token'sız session scope'u. */
export interface RealtimeSession {
  /** Environment tenant kimliği. */
  readonly environmentId: EnvironmentId;
  /** Server'ın doğruladığı player kimliği. */
  readonly playerId: PlayerId;
  /** Auth/session generation fence'i. */
  readonly generation: bigint;
}

/**
 * `csrfExchange` kancasının bir ticket denemesinden okuduğu dar HTTP yanıt yüzeyi.
 *
 * **Neden yazıldı:** Kanca yalnız durum kodunu (403 → tek taze-token denemesi) ve rotate edilmiş
 * `x-csrf-token` başlığını görür; gövde okuma ve hata eşlemesi realtime client'ında kalır. Fetch
 * `Response`'u bu yüzeyi yapısal olarak karşılar.
 */
export interface RealtimeCsrfResponse {
  /** HTTP durum kodu; yalnız 403 tek yeniden denemeyi tetikler, 401 tetiklemez. */
  readonly status: number;
  /** Yanıt başlıkları; kanca yalnız `x-csrf-token`'ı okur. */
  readonly headers: { get(name: string): string | null };
  /** Yeniden denemeden önce okunmayan 403 gövdesini iptal etmek için akış; gövde yoksa `null`. */
  readonly body: { cancel(): Promise<void> } | null;
}

/**
 * Ticket isteğini oyuncu client'ının strict CSRF mutation şeridinde (lane) çalıştıran kanca
 *.
 *
 * **Neden yazıldı:** Strict CSRF token'ı tek kullanımlıktır. Ticket isteği token'ı şerit kilidi
 * dışında okursa eşzamanlı bir mutation ile aynı token'ı harcar, kaybeden 403 alır ve bu 403
 * oyuncu oturumunu `reauthRequired`'a düşürür. Kanca ticket'ı mutation'larla aynı sıraya sokar.
 * **Sözleşme (implementer):** `PlayerClient`'ın mutation'larıyla aynı origin kilidini alır; kilit
 * içinde güncel token'ı (yoksa yeni grant'i) `send`'e verir ve yanıttaki rotate edilmiş
 * `x-csrf-token`'ı kilit bırakılmadan benimser. 403'te aynı kilit bölümünde token'ı temizler, taze grant
 * alır ve `send`'i tam bir kez daha çağırır; 401 hiç yeniden denenmez. Son yanıt (ikinci 403 dahil) olduğu gibi döner;
 * auth eşlemesi realtime client'ındadır. Grant alma veya `send` hatası aynen iletilir.
 * 403 sonrası taze grant ve yeniden gönderim **tek** kilit bölümünde yapılır; araya başka sekmenin
 * grant'i girip tek CSRF çerezini değiştiremez. Kilit alındıktan sonra, grant'ten ve `send`'den önce
 * `context.signal` ve `context.generation` denetlenir; deadline dolmuş ya da scope değişmişse hiçbir
 * ağ isteği (grant dahil) yapılmaz.
 *
 * # Parametreler
 * - `send: (csrfToken: string | undefined) => Promise<R>` — ticket isteğini verilen token ile gönderen
 *   tek deneme; realtime deadline'ı dolmuşsa ağa çıkmadan `CrxError(Timeout)` ile reddeder.
 * - `context: RealtimeCsrfExchangeContext` — ticket deadline sinyali ve ticket'ın ait olduğu generation.
 *
 * # Dönüş
 * - `Promise<R>` — son denemenin HTTP yanıtı.
 *
 * # Hatalar
 * - `CrxError` — grant alma (`GET /v1/auth/csrf`) veya `send` hatası.
 */
export type RealtimeCsrfExchange = <R extends RealtimeCsrfResponse>(
  send: (csrfToken: string | undefined) => Promise<R>,
  context: RealtimeCsrfExchangeContext,
) => Promise<R>;

/**
 * `csrfExchange` kancasına verilen ticket bağlamı.
 *
 * **Neden yazıldı:** Şeritte bekleyen ticket, deadline'ı dolduktan veya oturum değiştikten sonra
 * ağa çıkmamalıdır; kanca bunu kilit içinde denetleyebilmek için sinyali ve scope'u görür.
 */
export interface RealtimeCsrfExchangeContext {
  /** Ticket'ın `authTimeoutMs` deadline sinyali; tetiklenmişse kanca grant ve ticket isteği göndermez. */
  readonly signal: AbortSignal;
  /** Ticket'ın ait olduğu oturum generation'ı; güncel oturumunki değilse kanca istek göndermez. */
  readonly generation: bigint;
}

/** Realtime client kurulumu. */
export interface RealtimeClientOptions {
  /** HTTPS API kökü; WS URL'i bunun path'ine eklenir. */
  readonly baseUrl: string;
  /** Sabit environment header değeri. */
  readonly environmentId: EnvironmentId | string;
  /** Ticket HTTP isteği için Fetch injection. */
  readonly fetch?: typeof globalThis.fetch;
  /** Güncel authenticated scope'u döndürür; null ise connect reddedilir. */
  readonly getSession: () => RealtimeSession | null;
  /**
   * Ticket endpoint CSRF istiyorsa güncel token'ı sağlar (bağımsız kullanım; kilit yoktur).
   * `csrfExchange` verilirse kullanılmaz.
   */
  readonly getCsrfToken?: () => Promise<string | undefined>;
  /**
   * Bağımsız kullanımda ticket 403'ü sonrası stale grant'i yeniler; aynı ticket isteği yalnız bir kez
   * tekrar edilir (kilitsiz). `csrfExchange` verilirse kullanılmaz.
   */
  readonly refreshCsrfToken?: () => Promise<string | undefined>;
  /** HTTP response'tan dönen rotate edilmiş CSRF token'ı geri verir; `csrfExchange` verilirse kullanılmaz. */
  readonly onCsrfToken?: (token: string) => void;
  /**
   * Ticket isteğini çağıranın CSRF mutation şeridinde çalıştıran kanca; verilirse
   * `getCsrfToken`/`refreshCsrfToken`/`onCsrfToken` yerine kullanılır. `PlayerClient` bunu kendisi bağlar.
   */
  readonly csrfExchange?: RealtimeCsrfExchange;
  /** Host auth rejection'ı session façade'ına bildirir. */
  readonly onAuthFailure?: () => void;
  /**
   * Sunucu soketi AFK (boşta) kesmesiyle kapattığında bir kez çağrılır: `4100` / `idle_timeout`. İstemci `idleClosed`
   * durumuna geçer ve OTOMATİK yeniden bağlanmaz; uygulama "Devam et" gösterip kullanıcı onayında `connect()` çağırır (abonelikler
   * cursor'larıyla kurtarılır). Hata fırlatan geri çağrı yutulur. Durum yoklayan uygulama `state.status === "idleClosed"` ve
   * `lastClose` (`isIdleClose`) ile aynı bilgiyi okur.
   *
   * **Park durumu bu geri çağrıya bağlıdır (opt-in):** geri çağrı VERİLMEZSE `4100` kapanışı sıradan bir soket
   * düşmesi gibi işlenir (`backoff`, SDK kendisi yeniden bağlanır; `lastClose` yine kaydedilir). Terminal durumu ele almayan bir
   * tüketici sürüm yükseltince sessizce takılı kalmasın diye böyledir; yalnız durumu yoklayan uygulama da boş bir işlev verebilir.
   */
  readonly onIdleClose?: (info: RealtimeCloseInfo) => void;
  /** Native/fake WebSocket factory. */
  readonly webSocket?: RealtimeWebSocketFactory;
  /** İsimlendirme uyumluluğu için factory alias'ı. */
  readonly webSocketFactory?: RealtimeWebSocketFactory;
  /** Timer/random test injection. */
  readonly clock?: RealtimeClock;
  /** Jitter için [0,1) random kaynağı. */
  readonly random?: () => number;
  /** İlk bağlantı sonrası network recovery açılsın mı? */
  readonly autoReconnect?: boolean;
  /** Backoff denemesi üst sınırı; sonsuz timer zinciri yoktur. */
  readonly maxReconnectAttempts?: number;
  /**
   * Yeniden bağlanma merdiveninin ilk gecikmesi (ms); `n`. deneme `min(reconnectBaseMs · 2^(n−1), 30 000)` + [0, base) jitter.
   * Varsayılan 1000 (eski davranış). 100..10 000; dışı `Configuration`. Oyunlar (20 Hz street) ilk denemeyi 250 ms'e çeker:
   * tek soket düşmesi 1–2 s yerine ~0,3 s, üç deneme 7–14 s yerine ~2–4 s sürer.
   */
  readonly reconnectBaseMs?: number;
  /**
   * Sayfa FPS ölçümünü `PerfReport` çerçevesi olarak raporlar (varsayılan `true`).
   *
   * Yalnız bağlıyken, bilet yanıtı `x-crx-realtime-features: perf_report` duyurduysa ve ortamda `requestAnimationFrame`
   * ile `cancelAnimationFrame` varsa çalışır (tarayıcı sayfası; Node'da kendiliğinden kapalıdır, `requestAnimationFrame` sunan
   * bir işçi ortamında da çalışır). Her 5 sn'lik pencere sonunda `fps` ve en düşük 1 sn'lik kova `fpsLow` gönderilir; sayfa
   * gizliyken ölçüm durur, gizlenme ya da dönüş (`visibilitychange`) yarım pencereyi atar.
   * Değerler istemci beyanıdır: panelde "bildirilen" yazılır, oynanışta ya da hile savunmasında kullanılmaz. `false` ölçümü
   * hiç başlatmaz.
   */
  readonly perfReport?: boolean;
  /** Heartbeat aralığı; default 15 saniye. */
  readonly heartbeatMs?: number;
  /** Auth deadline; backend 5 saniye üst sınırına göre default 5 saniye. */
  readonly authTimeoutMs?: number;
  /** Durable realtime command deadline; cevap kaybında unknown outcome üretir. */
  readonly commandTimeoutMs?: number;
  /** Client frame bütçesi; host'un 16 KiB sınırından genişleyemez. */
  readonly maxFrameBytes?: number;
  /** Pending subscriptions için açık kapasite. */
  readonly maxSubscriptions?: number;
  /**
   * Subscription başına ACK beklemeden uçuşta tutulabilecek strict input sayısı (pipelining penceresi).
   *
   * Tamsayı 1..32 (`MAX_REALTIME_PENDING_INPUTS`), varsayılan 4 (150 ms RTT'de 20 Hz için en az 3, jitter payıyla 4). Geniş
   * pencere kısa bağlantı kesintisinde de girdi göndermeyi sürdürür: 20 Hz'de 24 girdi 1,2 sn'dir.
   * Etkin derinlik `min(maxPendingInputs, descriptor.burst ?? maxPendingInputs)`'tur. Pencere doluysa
   * `input.send` sıra numarası harcamadan `Backpressure` ile reddeder; soket tamponu dolu `Backpressure`,
   * frame boyutu `Contract` ve soket gönderim hatası da sırayı ve bucket token'ını geri verir. `1`, eski
   * "ACK gelmeden ikinci input yok" davranışıdır. Aralık dışı veya tamsayı olmayan değer `Configuration` hatasıdır.
   */
  readonly maxPendingInputs?: number;
  /** Receives an event for every ticket request, state change, frame and closed connection. */
  readonly diagnostics?: DiagnosticListener;
}

/** Host target'ının typed, Redis/topic bağımsız biçimi. */
export type RealtimeJoinTarget =
  | { readonly kind: "PlayerSelf" }
  | { readonly kind: "Room"; readonly roomId: string }
  | { readonly kind: "Scene"; readonly sceneId: string }
  | { readonly kind: "InterestSet"; readonly interestSetId: string }
  | { readonly roomId: string }
  | { readonly sceneId: string }
  | { readonly interestSetId: string }
  | Record<string, never>;

/** Snapshot'ın callback'e verilen ordering metadatası. */
export interface SnapshotMeta {
  /** Shared-audience snapshot'ını üreten per-resource state kimliği. */
  readonly resourceId: string;
  /** Host stream restart/cache epoch'u. */
  readonly streamEpoch: StreamEpoch;
  /** Monotonic stream revision. */
  readonly revision: Revision;
  /** Resume cursor P0 protocol'ünde yoksa null kalır. */
  readonly cursor: Cursor | null;
}

/** Optional settings of one `join()`. */
export interface RealtimeJoinOptions<State = unknown> {
  /**
   * Whether the subscription waits for its first state before it is `live`. Default `true`. A module whose server sends
   * no state for an empty scene needs `false`: inputs can then be sent as soon as the server confirmed the join.
   */
  readonly awaitSnapshot?: boolean;
  /**
   * Called for every state at once and in order. A listener added with `on()` only gets the newest state of each
   * resource when several arrive together.
   */
  readonly onState?: RealtimeMessageListener<State>;
  /**
   * Called once when the subscription ended without `leave()`. With it, any refusal of a rejoin ends the subscription;
   * without it, only a refusal that cannot go away does.
   */
  readonly onLost?: (error: CrxError) => void;
  /** How many inputs of this subscription may wait for their acknowledgement, 1 to 32. Default: the setting of the client. */
  readonly maxPendingInputs?: number;
}

/** Subscription live/recovery fazı. */
export type SubscriptionState = "recovering" | "live" | "stale";

/** Input için ACK sonucu; stale/mismatch error yerine typed sonuçtur. */
export interface RealtimeInputResult {
  /** Host sonucu. */
  readonly status: RealtimeAckStatus;
  /** Acknowledged strict sequence. */
  readonly inputSeq: InputSeq;
  /** Host revision ürettiyse revision, yoksa null. */
  readonly revision: Revision | null;
}

/** Realtime durable command'ının hazırlanma ayarları. */
export interface RealtimeCommandOptions {
  /** Caller vermezse tek kez üretilen ve replay'de korunan logical key. */
  readonly idempotencyKey?: string;
  /** Optimistic domain version; wire'da decimal string olarak taşınır. */
  readonly expectedVersion?: bigint;
  /** Komutu yetkili bir realtime module context'ine bağlar. */
  readonly module?: Pick<TypedPluginModule, "pluginId" | "moduleId">;
}

/** Realtime command'ın send/recovery yaşam döngüsü. */
export type RealtimeCommandState = "prepared" | "sending" | "confirmed" | "rejected" | "uncertain";

/** Generic realtime command'ın typed, aynı-key retry yüzeyi. */
export interface RealtimeCommandHandle<Input, Output> {
  /** Compile-time input markası; runtime'da veri taşımaz. */
  readonly inputType?: Input;
  /** Operation descriptor adı. */
  readonly operation: string;
  /** Retry boyunca değişmeyen logical idempotency key. */
  readonly idempotencyKey: IdempotencyKey;
  /** Son gönderim denemesinin request correlation kimliği. */
  readonly requestId: RequestId | null;
  /** Command delivery state'i. */
  readonly state: RealtimeCommandState;
  /** Güvenli, secret-free son hata. */
  readonly error: CrxError | null;
  /** CommandResult geldiyse decoded typed receipt. */
  readonly result: Output | undefined;
  /** Command'ı yollar; uncertain durumda aynı key ile yeni request ID kullanır. */
  send(options?: RequestOptions): Promise<Output>;
  /** Belirsiz sonucu aynı logical key ile caller-controlled recovery eder. */
  resume(options?: RequestOptions): Promise<Output>;
}

/** Best-effort signal gönderim sonucu; reconnect sonrası otomatik replay yoktur. */
export interface RealtimeSignalResult {
  /** Gerçek socket write veya görünür drop. */
  readonly status: "sent" | "dropped";
  /** Drop nedeni; secret/URL içermez. */
  readonly reason: "notReady" | "backpressure" | "disposed" | null;
}

/** Event/snapshot callback ordering metadatası. */
export interface RealtimeMessageMeta {
  /** Kaynak message type. */
  readonly messageType: string;
  /** Plugin schema version. */
  readonly schemaVersion: number;
  /** Snapshot ise ordering bilgisi, event ise null. */
  readonly snapshot: SnapshotMeta | null;
  /** Durable recovery bariyeri; ephemeral mesajlarda null. */
  readonly recovery: RealtimeRecoveryMeta | null;
  /** Durable event ordering bilgisi; snapshot mesajlarında null. */
  readonly event: RealtimeEventMeta | null;
}

/** PostgreSQL recovery snapshot'ındaki actor-safe plugin kaydı. */
export interface RealtimeRecoveryRecord {
  /** Plugin-owned record türü. */
  readonly recordType: string;
  /** Plugin-owned record kimliği. */
  readonly recordId: string;
  /** Monotonic plugin record version'ı. */
  readonly version: bigint;
  /** Persisted record schema version'ı. */
  readonly schemaVersion: number;
  /** Actor-safe plugin state payload'ı; realtime module state'i değildir. */
  readonly state: JsonValue;
}

/** Fresh recovery'de dönen plugin-wide actor projection snapshot'ı. */
export interface RealtimeRecoverySnapshot {
  /** Plugin durable stream kimliği. */
  readonly streamId: string;
  /** Deterministic record type/id sırasındaki actor-safe kayıtlar. */
  readonly records: readonly RealtimeRecoveryRecord[];
}

/** PostgreSQL recovery bariyerinin public güvenli metadatası. */
export interface RealtimeRecoveryMeta {
  /** Actor-bound opaque cursor. */
  readonly cursor: Cursor;
  /** Snapshot'ın kapsadığı commit-order sequence. */
  readonly barrierSequence: bigint;
  /** Snapshot'a zaten yansıtılmış event kimlikleri. */
  readonly coveredEventIds: readonly string[];
  /** Fresh join'de plugin record projection'ı; cursor resume'da null. */
  readonly snapshot: RealtimeRecoverySnapshot | null;
}

/** Durable event'in dedup/order metadata'sı. */
export interface RealtimeEventMeta {
  /** Host'un logical stream kimliği. */
  readonly streamId: string;
  /** Stream içindeki monotonic sequence. */
  readonly sequence: bigint;
  /** At-least-once delivery dedup kimliği. */
  readonly eventId: string;
  /** Event sonrası actor-bound cursor. */
  readonly cursor: Cursor;
}

/** Typed message listener. */
export type RealtimeMessageListener<Payload> = (payload: Payload, meta: RealtimeMessageMeta) => void;

type DescriptorPayload<Descriptor> = Descriptor extends PluginMessageDescriptor<infer Payload, string, string, string> ? Payload : never;
type ModuleInputDescriptor<Module extends TypedPluginModule> = Module["input"] extends PluginMessageDescriptor<unknown, string, string, string>
  ? Module["input"]
  : undefined;
type ModuleInputPayload<Module extends TypedPluginModule> = DescriptorPayload<ModuleInputDescriptor<Module>>;
type ModuleStatePayload<Module extends TypedPluginModule> = DescriptorPayload<NonNullable<Module["state"]>>;
type ModuleListenerDescriptor<Module extends TypedPluginModule> =
  NonNullable<Module["state"]> | Module["events"][keyof Module["events"]] | Module["signals"][keyof Module["signals"]];
type ModuleSignalDescriptor<Module extends TypedPluginModule> = Module["signals"][keyof Module["signals"]];

/** Typed input façade'ı. */
export interface RealtimeInputSender<
  Payload = unknown,
  Descriptor = PluginMessageDescriptor<Payload>,
> {
  /** Module input descriptor'ı ile strict input yollar. */
  send(descriptor: NonNullable<Descriptor> & PluginMessageDescriptor<Payload>, payload: Payload): Promise<RealtimeInputResult>;
  /** Module'ın tek input descriptor'ı varsa descriptor'sız kısa yol. */
  send(payload: Payload): Promise<RealtimeInputResult>;
  /**
   * Sends an input whose acknowledgement does not matter, such as a state that is replaced a moment later. Returns null
   * when it was sent, else the reason why it was not.
   */
  trySend(payload: Payload): CrxError | null;
}

/** Typed best-effort signal façade'ı. */
export interface RealtimeSignalSender<Descriptor = PluginMessageDescriptor<unknown>> {
  /** Host'a ephemeral signal yollar; hazır değilse görünür drop döner. */
  send<Selected extends Descriptor>(descriptor: Selected, payload: DescriptorPayload<Selected>): Promise<RealtimeSignalResult>;
}

/** Joined subscription'ın public typed yüzeyi. */
export interface RealtimeSubscription<Module extends TypedPluginModule = TypedPluginModule> {
  /** Host-issued subscription id. */
  readonly id: SubscriptionId;
  /** Join'de kullanılan immutable module descriptor. */
  readonly module: Module;
  /** Snapshot barrier ve membership durumu. */
  readonly state: SubscriptionState;
  /** Son kabul edilen snapshot ordering bilgisi. */
  readonly snapshot: SnapshotMeta | null;
  /** Son actor-bound durable recovery cursor'ı. */
  readonly cursor: Cursor | null;
  /** Son doğrulanmış plugin-wide durable recovery snapshot ve bariyeri. */
  readonly recovery: RealtimeRecoveryMeta | null;
  /** Event/state descriptor'ına typed listener ekler. */
  on<Descriptor extends ModuleListenerDescriptor<Module>>(
    descriptor: Descriptor,
    listener: RealtimeMessageListener<DescriptorPayload<Descriptor>>,
  ): () => void;
  /** Strict authoritative input gönderir. */
  readonly input: RealtimeInputSender<ModuleInputPayload<Module>, ModuleInputDescriptor<Module>>;
  /** Best-effort host input/signal gönderir. */
  readonly signal: RealtimeSignalSender<ModuleSignalDescriptor<Module>>;
  /** Host leave'i bir kez yollar; tekrar çağrı idempotent'tir. */
  leave(): Promise<void>;
  /** Reconnect sonrası explicit join/resync ister. */
  resume(): Promise<void>;
}

/** Connection'ın joined subscription multiplexing yüzeyi. */
export interface RealtimeConnection {
  /** Client state machine state'i. */
  readonly state: RealtimeState;
  /** Authorized module target'ına join olur. */
  join<Module extends TypedPluginModule>(module: Module, target: RealtimeJoinTarget, options?: RealtimeJoinOptions<ModuleStatePayload<Module>>): Promise<RealtimeSubscription<Module>>;
  /** Generated durable command'ı websocket üzerinden aynı key sözleşmesiyle hazırlar. */
  command<Input, Output>(
    definition: PluginCommandDefinition<Input, Output>,
    input: Input,
    options?: RealtimeCommandOptions,
  ): RealtimeCommandHandle<Input, Output>;
  /** Local socket ve tüm subscription'ları kapatır. */
  close(): Promise<void>;
}

interface InternalFrame {
  readonly type: string;
  readonly [key: string]: JsonValue;
}

interface PendingJoin {
  readonly requestId: RequestId;
  readonly module: TypedPluginModule;
  readonly target: RealtimeJoinTarget;
  readonly existing?: RealtimeSubscriptionImpl;
  readonly fullResync?: boolean;
  /** Settings of a first join; a rejoin keeps those of its subscription. */
  readonly options?: RealtimeJoinOptions;
  readonly resolve: (subscription: RealtimeSubscriptionImpl) => void;
  readonly reject: (error: unknown) => void;
}

interface PendingLeave {
  readonly requestId: RequestId;
  readonly subscription: RealtimeSubscriptionImpl;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

interface PendingInput {
  readonly requestId: RequestId;
  readonly subscription: RealtimeSubscriptionImpl;
  readonly inputSeq: InputSeq;
  readonly sessionEpoch: SessionEpoch;
  /** Gönderim anındaki subscription input epoch'u; eski epoch'un ResyncRequired'ı yeni resync açmaz. */
  readonly inputEpoch: number;
  readonly fingerprint: string;
  readonly frame: string;
  /** When the input was sent, on the clock of the link meter. */
  readonly sentAt: number;
  readonly resolve: (result: RealtimeInputResult) => void;
  readonly reject: (error: unknown) => void;
}

interface PendingCommand {
  readonly requestId: RequestId;
  readonly attempt: PluginCommandAttempt;
  readonly codec: PluginCodec;
  readonly resolve: (payload: JsonValue) => void;
  readonly reject: (error: unknown) => void;
  readonly cleanup: () => void;
}

/** An input that is on its way, or the reason why it was not sent. */
type SubmittedInput =
  | { readonly error: null; readonly result: Promise<RealtimeInputResult> }
  | { readonly error: CrxError; readonly result: null };

interface RealtimeSubscriptionOwner {
  readonly isDisposed: () => boolean;
  readonly subscriptionBecameReady: () => void;
  readonly requestFullResync: (subscription: RealtimeSubscriptionImpl) => void;
  readonly sendInput: <Payload>(
    subscription: RealtimeSubscriptionImpl,
    descriptor: PluginMessageDescriptor<Payload>,
    payload: Payload,
  ) => Promise<RealtimeInputResult>;
  readonly submitInput: <Payload>(
    subscription: RealtimeSubscriptionImpl,
    descriptor: PluginMessageDescriptor<Payload>,
    payload: Payload,
  ) => SubmittedInput;
  readonly sendSignal: <Payload>(
    subscription: RealtimeSubscriptionImpl,
    descriptor: PluginMessageDescriptor<Payload>,
    payload: Payload,
  ) => Promise<RealtimeSignalResult>;
  readonly leaveSubscription: (subscription: RealtimeSubscriptionImpl) => Promise<void>;
  readonly resumeSubscription: (subscription: RealtimeSubscriptionImpl) => Promise<void>;
}

interface DurableRecoveryFrame {
  readonly cursor: Cursor;
  readonly barrierSequence: bigint;
  readonly coveredEventIds: readonly string[];
}

interface DurableEventFrame {
  readonly streamId: string;
  readonly sequence: bigint;
  readonly eventId: string;
  readonly messageType: string;
  readonly schemaVersion: number;
  readonly cursor: Cursor;
  readonly payload: JsonValue;
}

interface TimerState {
  readonly handle: unknown;
}

const OPEN = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGE = /^[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)*$/;
const SAFE_TICKET = /^[\x21-\x7e]{1,4096}$/;
const MAX_I64 = (1n << 63n) - 1n;
/**
 * Strict stream pipelining penceresinin varsayılanı. Sunucu bir bağlantının
 * frame'lerini sırayla işler ve Lua strict kontrolü `inputSeq == son + 1` ister; ACK beklemeden
 * gönderilen input'lar bu yüzden sırayla uygulanır. P0'daki "ACK gelmeden ikinci input yok" kuralı
 * yüksek RTT'de input hızını `1/RTT`'ye düşürüyordu.
 */
const DEFAULT_REALTIME_PENDING_INPUTS = 4;
/**
 * The largest accepted `maxPendingInputs`. 32 inputs are 1.6 s at 20 inputs a second, so a player's inputs keep flowing through a
 * short network break; the server still applies its own rate limit and the `burst` of the module.
 */
export const MAX_REALTIME_PENDING_INPUTS = 32;
/** Geç sonuç correlation'larının bellekte kalabileceği bounded kapasite. */
const MAX_COMMAND_TOMBSTONES = 256;
/** Abort/disconnect sonrası geç CommandResult'ı güvenle yutma penceresi. */
const COMMAND_TOMBSTONE_TTL_MS = 60_000;
/** Leave edilmiş/yeniden join'de değişmiş subscription id'lerinin bounded kapasitesi. */
const MAX_SUBSCRIPTION_TOMBSTONES = 64;
/** Terk edilmiş subscription'a gelen geç frame'i sessizce düşürme penceresi. */
const SUBSCRIPTION_TOMBSTONE_TTL_MS = 30_000;

function configuration(): CrxError { return new CrxError(ErrorKind.Configuration); }
function contract(): CrxError { return new CrxError(ErrorKind.Contract); }
function realtimeError(status: number | null = null, operation?: string, code?: RealtimeClientErrorCode): CrxError {
  return new CrxError(ErrorKind.Realtime, status, 0, {
    ...(operation === undefined ? {} : { operation }),
    ...(code === undefined ? {} : { code }),
  });
}
/** Kapanış sebebini kontrol karakterlerinden arındırıp 120 karaktere kırpar; boşsa null. */
function safeCloseReason(reason: unknown): string | null {
  if (typeof reason !== "string" || reason.length === 0) return null;
  const clean = reason.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 120);
  return clean.length === 0 ? null : clean;
}
/** Native `CloseEvent`'ten (ya da sahte soketin `{ code, reason }`'ından) güvenli kapanış özeti. */
function closeInfo(event: unknown): RealtimeCloseInfo {
  const record = typeof event === "object" && event !== null ? (event as { code?: unknown; reason?: unknown; wasClean?: unknown }) : {};
  const code = typeof record.code === "number" && Number.isInteger(record.code) && record.code >= 1000 && record.code <= 4999 ? record.code : null;
  return { code, reason: safeCloseReason(record.reason), wasClean: typeof record.wasClean === "boolean" ? record.wasClean : null, local: false };
}
function backpressure(operation?: string): CrxError {
  return new CrxError(ErrorKind.Backpressure, null, 0, operation === undefined ? {} : { operation });
}
function scopeChanged(): CrxError { return new CrxError(ErrorKind.ScopeChanged); }
function disposed(): CrxError { return new CrxError(ErrorKind.Disposed); }
function notSent(error: CrxError): SubmittedInput { return { error, result: null }; }

function normalizeRoot(raw: string): string {
  try {
    if (typeof raw !== "string" || raw.trim() !== raw || /[\u0000-\u001f\u007f\\]/.test(raw)) throw new Error();
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) throw new Error();
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error();
    return url.href.replace(/\/+$/, "");
  } catch { throw configuration(); }
}

function bounded(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < minimum || selected > maximum) throw configuration();
  return selected;
}

function defaultClock(): RealtimeClock {
  return {
    now: () => Date.now(),
    setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

function asSafeUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw contract();
  return value;
}

function asWireText(value: unknown, maximum = 4096): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || !SAFE_TICKET.test(value)) throw contract();
  return value;
}

function asNumber(value: unknown, minimum: number, maximum: number): number {
  const candidate = typeof value === "bigint" ? value : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : null;
  if (candidate === null || candidate < BigInt(minimum) || candidate > BigInt(maximum)) throw contract();
  return Number(candidate);
}

function asWireCounter(value: unknown, name: "session epoch" | "stream epoch" | "revision" | "input sequence" | "sequence"): bigint {
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(value)) throw contract();
  const result = BigInt(value);
  if (result < 0n || result > MAX_I64 || (name === "input sequence" || name === "sequence") && result < 1n) throw contract();
  return result;
}

/**
 * Opsiyonel wire sayacını okur; `null` alanın yokluğu sayılır.
 *
 * **Neden yazıldı:** eski host'lar opsiyonel alanı `null` yazıyordu; bu
 * değer protokol hatasına dönüşüp soketi düşürüyordu. Zorunlu sayaçlar
 * `asWireCounter` ile `null`'ı reddetmeye devam eder.
 *
 * # Parametreler
 * - `value: unknown` — frame alanı; `undefined`/`null` yokluk demektir.
 * - `name` — sayaç türü; sınır kuralları `asWireCounter` ile aynıdır.
 *
 * # Dönüş
 * - `bigint | null` — doğrulanmış sayaç veya alan yoksa `null`.
 *
 * # Hatalar
 * - `CrxError(Contract)` — alan var ama ondalık i64 dizesi değilse.
 */
function asOptionalWireCounter(value: unknown, name: "session epoch" | "stream epoch" | "revision" | "input sequence" | "sequence"): bigint | null {
  return value === undefined || value === null ? null : asWireCounter(value, name);
}

function exactKeys(record: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(record)) if (!allowed.has(key)) throw contract();
  for (const key of required) if (!Object.hasOwn(record, key)) throw contract();
}

function parseRecoverySnapshot(value: JsonValue | null, expectedStreamId: string): RealtimeRecoverySnapshot | null {
  if (value === null) return null;
  const snapshot = dataRecord(value);
  exactKeys(snapshot, ["stream_id", "records"]);
  const streamId = asWireText(snapshot.stream_id, 100);
  if (streamId !== expectedStreamId) throw contract();
  const rawRecords = snapshot.records;
  if (!Array.isArray(rawRecords) || rawRecords.length > 4_096 || Object.keys(rawRecords).length !== rawRecords.length || Object.getOwnPropertySymbols(rawRecords).length > 0) throw contract();
  const identities = new Set<string>();
  const records = rawRecords.map((value) => {
    const record = dataRecord(value);
    exactKeys(record, ["record_type", "record_id", "version", "schema_version", "state"]);
    const recordType = asWireText(record.record_type, 100);
    const recordId = asWireText(record.record_id, 256);
    const identity = `${recordType}\u0000${recordId}`;
    if (identities.has(identity)) throw contract();
    identities.add(identity);
    return Object.freeze({
      recordType,
      recordId,
      version: asWireCounter(record.version, "revision"),
      schemaVersion: asNumber(record.schema_version, 1, 4_294_967_295),
      state: parseJson(canonicalJson(record.state as JsonValue)),
    });
  });
  return Object.freeze({ streamId, records: Object.freeze(records) });
}

function normalizeTarget(target: RealtimeJoinTarget): InternalFrame["target"] {
  if (!target || typeof target !== "object" || Array.isArray(target)) throw contract();
  const record = dataRecord(target);
  if (Object.hasOwn(record, "kind")) {
    if (record.kind === "PlayerSelf") { exactKeys(record, ["kind"]); return { kind: "PlayerSelf" }; }
    if (record.kind === "Room") { exactKeys(record, ["kind", "roomId"]); return { kind: "Room", roomId: asSafeUuid(record.roomId) }; }
    if (record.kind === "Scene") { exactKeys(record, ["kind", "sceneId"]); return { kind: "Scene", sceneId: asSafeUuid(record.sceneId) }; }
    if (record.kind === "InterestSet") { exactKeys(record, ["kind", "interestSetId"]); return { kind: "InterestSet", interestSetId: asSafeUuid(record.interestSetId) }; }
    throw contract();
  }
  if (Object.hasOwn(record, "roomId")) { exactKeys(record, ["roomId"]); return { kind: "Room", roomId: asSafeUuid(record.roomId) }; }
  if (Object.hasOwn(record, "sceneId")) { exactKeys(record, ["sceneId"]); return { kind: "Scene", sceneId: asSafeUuid(record.sceneId) }; }
  if (Object.hasOwn(record, "interestSetId")) { exactKeys(record, ["interestSetId"]); return { kind: "InterestSet", interestSetId: asSafeUuid(record.interestSetId) }; }
  exactKeys(record, []);
  return { kind: "PlayerSelf" };
}

function validateDescriptor<Payload>(module: TypedPluginModule, descriptor: PluginMessageDescriptor<Payload>, delivery: PluginMessageDescriptor<Payload>["delivery"]): void {
  if (!descriptor || typeof descriptor !== "object" || descriptor.pluginId !== module.pluginId || descriptor.moduleId !== module.moduleId || descriptor.delivery !== delivery ||
      typeof descriptor.messageType !== "string" || typeof descriptor.schema !== "string" || !Number.isSafeInteger(descriptor.schemaVersion) || descriptor.schemaVersion < 1 ||
      descriptor.codec !== module.codec || !knownDescriptor(module, descriptor)) throw contract();
}

function validateListenerDescriptor<Payload>(module: TypedPluginModule, descriptor: PluginMessageDescriptor<Payload>): void {
  if (descriptor === module.input || descriptor.delivery === "strict_input") throw contract();
  validateDescriptor(module, descriptor, descriptor.delivery);
}

function knownDescriptor<Payload>(module: TypedPluginModule, descriptor: PluginMessageDescriptor<Payload>): boolean {
  if (module.input === descriptor || module.state === descriptor) return true;
  return Object.values(module.events).some((candidate) => candidate === descriptor) || Object.values(module.signals).some((candidate) => candidate === descriptor);
}

function sameTarget(left: RealtimeJoinTarget, right: RealtimeJoinTarget): boolean {
  return canonicalJson(normalizeTarget(left)) === canonicalJson(normalizeTarget(right));
}

function frameBytes(frame: string): number { return new TextEncoder().encode(frame).byteLength; }

function abortable<T>(operation: PromiseLike<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new CrxError(ErrorKind.Timeout));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(new CrxError(ErrorKind.Timeout));
    };
    const cleanup = (): void => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(operation).then(
      (value) => { cleanup(); resolve(value); },
      (error: unknown) => { cleanup(); reject(error); },
    );
  });
}

async function readBody(response: Response, maximum: number, signal: AbortSignal): Promise<string> {
  if (!response.body) throw contract();
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) { void response.body.cancel().catch(() => undefined); throw contract(); }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let result = "";
  let complete = false;
  try {
    while (true) {
      if (signal.aborted) throw new CrxError(ErrorKind.Cancelled);
      const chunk = await abortable(reader.read(), signal);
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

function safeHttpError(error: unknown): CrxError {
  if (error instanceof CrxError) return error;
  return realtimeError();
}

/** Recovery'yi kalıcı olarak bitiren hataları geçici socket hatalarından ayırır. */
function isTerminalRecoveryError(error: CrxError): boolean {
  return error.kind === ErrorKind.Auth || error.kind === ErrorKind.Contract || error.kind === ErrorKind.UpgradeRequired;
}

function unknownInputOutcome(): CrxError {
  return new CrxError(ErrorKind.UnknownOutcome, null, 0, { operation: "input", deliveryState: "uncertain" });
}

function unknownCommandOutcome(operation: string): CrxError {
  return new CrxError(ErrorKind.UnknownOutcome, null, 0, { operation, deliveryState: "uncertain" });
}

function commandDeliveryError(error: CrxError, operation: string, state: "prepared" | "rejected" | "uncertain"): CrxError {
  return new CrxError(error.kind, error.status, error.attempts, {
    code: error.code,
    operation,
    deliveryState: state,
    reference: error.reference,
  });
}

function normalizeCommandError(error: unknown, operation: string): CrxError {
  if (error instanceof CrxError) {
    const state = error.deliveryState === "prepared" || error.deliveryState === "rejected" || error.deliveryState === "uncertain"
      ? error.deliveryState
      : "uncertain";
    return commandDeliveryError(error, operation, state);
  }
  return new CrxError(ErrorKind.Contract, null, 0, { operation, deliveryState: "uncertain" });
}

interface RealtimeCommandHandleArgs<Input, Output> {
  readonly definition: PluginCommandDefinition<Input, Output>;
  readonly codec: PluginCodec;
  readonly payload: JsonValue;
  readonly idempotencyKey: IdempotencyKey;
  readonly expectedVersion?: bigint;
  readonly moduleId?: string;
  readonly executor: PluginLogicalCommandExecutor;
}

/** Realtime command'ın in-memory logical handle uygulaması; wire state'i client sahibi yönetir. */
class RealtimeCommandHandleImpl<Input, Output> implements RealtimeCommandHandle<Input, Output> {
  readonly #definition: PluginCommandDefinition<Input, Output>;
  readonly #codec: PluginCodec;
  readonly #payload: JsonValue;
  readonly #idempotencyKey: IdempotencyKey;
  readonly #expectedVersion: bigint | undefined;
  readonly #moduleId: string | undefined;
  readonly #executor: PluginLogicalCommandExecutor;
  #requestId: RequestId | null = null;
  #state: RealtimeCommandState = "prepared";
  #error: CrxError | null = null;
  #result: Output | undefined;
  #inFlight: Promise<Output> | undefined;

  /** Client tarafından doğrulanmış immutable command hazırlığını saklar. */
  constructor(args: RealtimeCommandHandleArgs<Input, Output>) {
    this.#definition = args.definition;
    this.#codec = args.codec;
    this.#payload = args.payload;
    this.#idempotencyKey = args.idempotencyKey;
    this.#expectedVersion = args.expectedVersion;
    this.#moduleId = args.moduleId;
    this.#executor = args.executor;
  }

  /** Operation descriptor adı. */
  get operation(): string { return this.#definition.name; }
  /** Aynı logical command için sabit idempotency key. */
  get idempotencyKey(): IdempotencyKey { return this.#idempotencyKey; }
  /** Son gönderim denemesinin request ID'si. */
  get requestId(): RequestId | null { return this.#requestId; }
  /** Command delivery state'i. */
  get state(): RealtimeCommandState { return this.#state; }
  /** Son güvenli hata. */
  get error(): CrxError | null { return this.#error; }
  /** Başarılı CommandResult sonrası typed receipt. */
  get result(): Output | undefined { return this.#result; }

  /** Command'ı yollar; pending sonucu lifecycle fence'iyle birlikte bekler. */
  send(options: RequestOptions = {}): Promise<Output> {
    if (this.#inFlight) return this.#inFlight;
    if (this.#state === "confirmed" && this.#result !== undefined) return Promise.resolve(this.#result);
    if (this.#state === "rejected") return Promise.reject(this.#error ?? new CrxError(ErrorKind.Realtime, null, 0, { operation: this.operation, deliveryState: "rejected" }));
    const promise = this.#send(options);
    this.#inFlight = promise;
    void promise.finally(() => { if (this.#inFlight === promise) this.#inFlight = undefined; }).catch(() => undefined);
    return promise;
  }

  /** Unknown outcome sonrası aynı key ile caller-controlled replay/recovery başlatır. */
  resume(options: RequestOptions = {}): Promise<Output> { return this.send(options); }

  async #send(options: RequestOptions): Promise<Output> {
    let requestId: RequestId;
    try {
      requestId = newRequestId();
    } catch (error: unknown) {
      const safe = normalizeCommandError(error, this.operation);
      this.#error = commandDeliveryError(safe, this.operation, "prepared");
      this.#state = "prepared";
      throw this.#error;
    }
    this.#requestId = requestId;
    this.#state = "sending";
    try {
      const wire = await this.#executor.execute({
        requestId,
        definition: this.#definition as unknown as PluginCommandDefinition<unknown, unknown>,
        payload: this.#payload,
        idempotencyKey: this.#idempotencyKey,
        ...(this.#expectedVersion === undefined ? {} : { expectedVersion: this.#expectedVersion }),
        ...(this.#moduleId === undefined ? {} : { moduleId: this.#moduleId }),
      }, options);
      const result = this.#codec.decodeValue<Output>(this.#definition.responseSchema, wire);
      this.#result = result;
      this.#error = null;
      this.#state = "confirmed";
      return result;
    } catch (error: unknown) {
      const safe = normalizeCommandError(error, this.operation);
      const state = safe.deliveryState === "prepared" || safe.deliveryState === "rejected" || safe.deliveryState === "uncertain"
        ? safe.deliveryState
        : "uncertain";
      this.#error = commandDeliveryError(safe, this.operation, state);
      this.#state = state;
      throw this.#error;
    }
  }
}

/** Authenticated generic realtime client; one instance owns one socket. */
export class RealtimeClient implements RealtimeConnection {
  readonly #root: string;
  readonly #origin: string;
  readonly #environmentId: EnvironmentId | string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #getSession: () => RealtimeSession | null;
  readonly #getCsrfToken: (() => Promise<string | undefined>) | undefined;
  readonly #refreshCsrfToken: (() => Promise<string | undefined>) | undefined;
  readonly #csrfExchange: RealtimeCsrfExchange | undefined;
  readonly #onCsrfToken: ((token: string) => void) | undefined;
  readonly #onAuthFailure: (() => void) | undefined;
  readonly #onIdleClose: ((info: RealtimeCloseInfo) => void) | undefined;
  readonly #socketFactory: RealtimeWebSocketFactory;
  readonly #commandExecutor: PluginLogicalCommandExecutor;
  readonly #clock: RealtimeClock;
  readonly #random: () => number;
  readonly #autoReconnect: boolean;
  readonly #maxReconnectAttempts: number;
  readonly #heartbeatMs: number;
  readonly #perfReport: boolean;
  readonly #perfNow: () => number;
  readonly #authTimeoutMs: number;
  readonly #commandTimeoutMs: number;
  readonly #maxFrameBytes: number;
  readonly #maxSubscriptions: number;
  readonly #maxPendingInputs: number;
  readonly #diagnostics: Diagnostics;
  readonly #link: LinkMeter;
  readonly #subscriptionOwner: RealtimeSubscriptionOwner;
  readonly #subscriptions = new Set<RealtimeSubscriptionImpl>();
  readonly #pendingJoins = new Map<string, PendingJoin>();
  readonly #pendingLeaves = new Map<string, PendingLeave>();
  readonly #pendingInputs = new Map<string, PendingInput>();
  readonly #pendingCommands = new Map<RequestId, PendingCommand>();
  readonly #commandTombstones = new Map<RequestId, number>();
  readonly #subscriptionTombstones = new Map<SubscriptionId, number>();
  readonly #joinFlights = new Map<RealtimeSubscriptionImpl, Promise<void>>();
  readonly #leaveFlights = new Map<RealtimeSubscriptionImpl, Promise<void>>();
  #state: RealtimeState = { status: "idle", attempt: 0, error: null };
  #socket: RealtimeWebSocket | undefined;
  #socketGeneration = 0n;
  #ownerGeneration: bigint | undefined;
  #sessionEpoch: SessionEpoch | undefined;
  #connectFlight: Promise<RealtimeConnection> | undefined;
  #authResolve: (() => void) | undefined;
  #authReject: ((error: unknown) => void) | undefined;
  #authTimer: TimerState | undefined;
  #heartbeatTimer: TimerState | undefined;
  /** Runs from an unanswered ping until any frame arrives. */
  #silenceTimer: TimerState | undefined;
  /** The latest ping that has no pong yet. */
  #ping: { readonly nonce: string; readonly sentAt: number } | undefined;
  #perfMeter: FrameRateMeter | undefined;
  /** `visibilitychange` dinleyicisi (`document` varsa); ölçümle birlikte kurulur ve kalkar. */
  #perfVisibility: (() => void) | undefined;
  #reconnectTimer: TimerState | undefined;
  #reconnectAttempt = 0;
  readonly #reconnectBaseMs: number;
  #lastClose: RealtimeCloseInfo | null = null;
  #disposed = false;
  #connectedOnce = false;

  /** Options'ı validate eder; ticket/socket bağlantısı başlatmaz. */
  constructor(options: RealtimeClientOptions) {
    this.#commandExecutor = Object.freeze({ execute: (attempt: PluginCommandAttempt, sendOptions: RequestOptions) => this.#sendCommand(attempt, sendOptions) });
    this.#subscriptionOwner = {
      isDisposed: () => this.#disposed,
      subscriptionBecameReady: () => { if (!this.#disposed) this.#updateConnectionStatus(); },
      requestFullResync: (subscription) => this.#requestFullResync(subscription),
      sendInput: <Payload>(
        subscription: RealtimeSubscriptionImpl,
        descriptor: PluginMessageDescriptor<Payload>,
        payload: Payload,
      ) => this.#sendInput(subscription, descriptor, payload),
      submitInput: <Payload>(
        subscription: RealtimeSubscriptionImpl,
        descriptor: PluginMessageDescriptor<Payload>,
        payload: Payload,
      ) => this.#submitInput(subscription, descriptor, payload),
      sendSignal: <Payload>(
        subscription: RealtimeSubscriptionImpl,
        descriptor: PluginMessageDescriptor<Payload>,
        payload: Payload,
      ) => this.#sendSignal(subscription, descriptor, payload),
      leaveSubscription: (subscription) => this.#leave(subscription),
      resumeSubscription: (subscription) => this.#resume(subscription),
    };
    this.#root = normalizeRoot(options.baseUrl);
    this.#origin = new URL(this.#root).origin;
    this.#environmentId = options.environmentId;
    if (typeof this.#environmentId !== "string" || this.#environmentId.length < 1 || /[\u0000-\u001f\u007f]/.test(this.#environmentId)) throw configuration();
    if (typeof options.getSession !== "function") throw configuration();
    this.#getSession = options.getSession;
    this.#getCsrfToken = options.getCsrfToken;
    this.#refreshCsrfToken = options.refreshCsrfToken;
    this.#csrfExchange = options.csrfExchange;
    this.#onCsrfToken = options.onCsrfToken;
    this.#onAuthFailure = options.onAuthFailure;
    this.#onIdleClose = options.onIdleClose;
    const fetcher = options.fetch ?? globalThis.fetch;
    if (typeof fetcher !== "function") throw configuration();
    this.#fetch = fetcher.bind(globalThis);
    const injectedFactory = options.webSocket ?? options.webSocketFactory;
    if (injectedFactory) this.#socketFactory = injectedFactory;
    else {
      // Resolve the browser global only when connect() is called. SSR and Node
      // auth clients may import/construct the façade without a WebSocket global.
      this.#socketFactory = (url, protocols) => {
        const globalSocket = typeof globalThis !== "undefined" ? globalThis.WebSocket : undefined;
        if (typeof globalSocket !== "function") throw configuration();
        return new globalSocket(url, protocols as unknown as string[]) as unknown as RealtimeWebSocket;
      };
    }
    this.#clock = options.clock ?? defaultClock();
    this.#random = options.random ?? Math.random;
    this.#autoReconnect = options.autoReconnect ?? true;
    this.#maxReconnectAttempts = bounded(options.maxReconnectAttempts, 8, 0, 20);
    this.#reconnectBaseMs = bounded(options.reconnectBaseMs, 1_000, 100, 10_000);
    this.#heartbeatMs = bounded(options.heartbeatMs, 15_000, 10, 60_000);
    this.#perfReport = options.perfReport ?? true;
    // FPS ölçümü monoton saat ister (`Date.now` sistem saati ayarıyla sıçrayabilir); saat enjekte edildiyse (test) o kullanılır.
    this.#perfNow = options.clock === undefined && typeof performance !== "undefined" && typeof performance.now === "function"
      ? () => performance.now()
      : () => this.#clock.now();
    this.#link = createLinkMeter({ now: this.#perfNow });
    this.#diagnostics = new Diagnostics(options.diagnostics);
    this.#authTimeoutMs = bounded(options.authTimeoutMs, 5_000, 1, 5_000);
    this.#commandTimeoutMs = bounded(options.commandTimeoutMs, 15_000, 1, 120_000);
    this.#maxFrameBytes = bounded(options.maxFrameBytes, MAX_REALTIME_FRAME_BYTES, 1, MAX_REALTIME_FRAME_BYTES);
    this.#maxSubscriptions = bounded(options.maxSubscriptions, 64, 1, 256);
    this.#maxPendingInputs = bounded(options.maxPendingInputs, DEFAULT_REALTIME_PENDING_INPUTS, 1, MAX_REALTIME_PENDING_INPUTS);
    void this.#origin;
  }

  /** Current state machine state; returned object immutable'dir. */
  get state(): RealtimeState { return { ...this.#state }; }
  /** Son soket kapanışının güvenli özeti; hiç kapanmadıysa null. */
  get lastClose(): RealtimeCloseInfo | null { return this.#lastClose; }
  /** Round trip, quality and traffic of the connection. The round trips start over with every new connection. */
  get link(): LinkStatus { return this.#link; }

  /** Socket hazırsa aynı promise'i paylaşarak authenticated connection döndürür. */
  connect(): Promise<RealtimeConnection> {
    this.#assertAlive();
    if (this.#connectFlight) return this.#connectFlight;
    if (this.#socket && (this.#state.status === "ready" || this.#state.status === "live" || this.#state.status === "recovering")) return Promise.resolve(this);
    const session = this.#requireSession();
    const operation = this.#connectOnce(session);
    this.#connectFlight = operation;
    void operation.finally(() => { if (this.#connectFlight === operation) this.#connectFlight = undefined; }).catch(() => undefined);
    return operation;
  }

  /** Authorized module target'ına Join frame'i yollar; socket/auth olmadan game frame üretmez. */
  join<Module extends TypedPluginModule>(module: Module, target: RealtimeJoinTarget, options?: RealtimeJoinOptions<ModuleStatePayload<Module>>): Promise<RealtimeSubscription<Module>> {
    this.#assertAlive();
    if (!module || typeof module !== "object" || typeof module.pluginId !== "string" || typeof module.moduleId !== "string") return Promise.reject(contract());
    if (options?.maxPendingInputs !== undefined) {
      try { bounded(options.maxPendingInputs, 1, 1, MAX_REALTIME_PENDING_INPUTS); } catch (error: unknown) { return Promise.reject(error); }
    }
    if (this.#subscriptions.size >= this.#maxSubscriptions) return Promise.reject(backpressure("join"));
    if (!this.#canJoin()) return Promise.reject(realtimeError(null, "join", RealtimeClientErrorCode.ConnectionNotReady));
    const requestId = newRequestId();
    const wireTarget = normalizeTarget(target);
    const frame = this.#joinFrame(requestId, module, wireTarget);
    return new Promise<RealtimeSubscription<Module>>((resolve, reject) => {
      const pending: PendingJoin = {
        requestId,
        module,
        target,
        ...(options === undefined ? {} : { options: options as RealtimeJoinOptions }),
        resolve: (subscription) => resolve(subscription as unknown as RealtimeSubscription<Module>),
        reject,
      };
      this.#pendingJoins.set(requestId, pending);
      try { this.#sendFrame(frame, "control"); } catch (error: unknown) { this.#pendingJoins.delete(requestId); reject(error); }
    });
  }

  /** Generated durable command'ı socket hazır olduğunda aynı key ile göndermek üzere hazırlar. */
  command<Input, Output>(
    definition: PluginCommandDefinition<Input, Output>,
    input: Input,
    options: RealtimeCommandOptions = {},
  ): RealtimeCommandHandle<Input, Output> {
    this.#assertAlive();
    if (!definition || typeof definition !== "object" || definition.kind !== "command" ||
        typeof definition.name !== "string" || typeof definition.pluginId !== "string" ||
        !MESSAGE.test(definition.pluginId) || !MESSAGE.test(definition.requestMessageType) ||
        !MESSAGE.test(definition.responseMessageType) || definition.codec === undefined ||
        typeof definition.codec.encode !== "function" || typeof definition.codec.decodeValue !== "function" ||
        definition.idempotencyRequired !== true || definition.retry === "read") throw contract();
    if (!definition.requestMessageType.startsWith(`${definition.pluginId}.`) || !definition.responseMessageType.startsWith(`${definition.pluginId}.`)) throw contract();
    const key = options.idempotencyKey === undefined ? newIdempotencyKey() : asIdempotencyKey(options.idempotencyKey);
    const expectedVersion = options.expectedVersion;
    if (expectedVersion !== undefined && (typeof expectedVersion !== "bigint" || expectedVersion < 0n || expectedVersion > MAX_I64)) throw contract();
    let moduleId: string | undefined;
    if (options.module !== undefined) {
      const module = options.module;
      if (!module || typeof module !== "object" || module.pluginId !== definition.pluginId || typeof module.moduleId !== "string" || !MESSAGE.test(module.moduleId)) throw contract();
      moduleId = module.moduleId;
    }
    let payload: JsonValue;
    try { payload = definition.codec.encode(definition.requestSchema, input); } catch { throw contract(); }
    const codec = definition.codec;
    return new RealtimeCommandHandleImpl({
      definition,
      codec,
      payload,
      idempotencyKey: key,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      ...(moduleId === undefined ? {} : { moduleId }),
      executor: this.#commandExecutor,
    });
  }

  /** Join frame'ini tek noktada üretir; reconnect cursor'ı yalnız burada wire'a çıkar. */
  #joinFrame(requestId: RequestId, module: TypedPluginModule, target: InternalFrame["target"], cursor?: Cursor): InternalFrame {
    return {
      type: "Join",
      protocolVersion: REALTIME_PROTOCOL_VERSION,
      requestId,
      pluginId: module.pluginId,
      moduleId: module.moduleId,
      target,
      ...(cursor === undefined ? {} : { cursor }),
    };
  }

  /** Realtime client'ını invalid hale getirir; player logout/account switch bunu çağırır. */
  invalidate(): void {
    if (this.#disposed) return;
    ++this.#socketGeneration;
    this.#clearTimers();
    this.#authReject?.(scopeChanged());
    this.#authResolve = undefined;
    this.#authReject = undefined;
    this.#rejectPending(scopeChanged());
    this.#closeSocket(4001, "scope changed");
    for (const subscription of this.#subscriptions) subscription.markStale(scopeChanged());
    this.#subscriptions.clear();
    this.#sessionEpoch = undefined;
    this.#ownerGeneration = undefined;
    this.#setState({ status: "idle", attempt: 0, error: null });
  }

  /** Socket, timer, pending promise ve late callback'leri kapatır. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    ++this.#socketGeneration;
    this.#clearTimers();
    this.#authReject?.(disposed());
    this.#authResolve = undefined;
    this.#authReject = undefined;
    this.#rejectPending(disposed());
    this.#closeSocket(1000, "disposed");
    for (const subscription of this.#subscriptions) subscription.markStale();
    this.#subscriptions.clear();
    this.#setState({ status: "closed", attempt: 0, error: null });
  }

  /** RealtimeConnection.close aliası. */
  async close(): Promise<void> { this.dispose(); }

  /** ResyncRequired sonrası subscription için tek bir full-resync denemesi başlatır. */
  #requestFullResync(subscription: RealtimeSubscriptionImpl): void {
    if (this.#disposed || !this.#subscriptions.has(subscription) || subscription.state === "stale" || subscription.isLeaving()) return;
    if (!subscription.beginFullResync()) {
      this.#giveUp(subscription, new CrxError(ErrorKind.Realtime, null, 0, { operation: "resync", reason: "resync_exhausted" }));
      return;
    }
    subscription.markRecovering(false);
    void this.#joinAgain(subscription, true).catch((error: unknown) => {
      const safe = safeHttpError(error);
      if (isTerminalRecoveryError(safe)) this.#giveUp(subscription, safe);
    });
  }

  /** Ends a subscription that cannot be kept; frames that still arrive for it are dropped. */
  #giveUp(subscription: RealtimeSubscriptionImpl, error: CrxError): void {
    if (!this.#subscriptions.delete(subscription)) return;
    this.#rememberSubscriptionTombstone(subscription.id);
    subscription.markStale(error);
    this.#updateConnectionStatus();
  }

  async #connectOnce(session: RealtimeSession): Promise<RealtimeConnection> {
    const generation = session.generation;
    try {
      this.#ownerGeneration = generation;
      this.#setState({ status: "ticketing", attempt: this.#reconnectAttempt, error: null });
      const { ticket, features } = await this.#issueTicket(session);
      this.#assertOwner(generation);
      this.#setState({ status: "connecting", attempt: this.#reconnectAttempt, error: null });
      const socket = this.#socketFactory(this.#wsUrl(), ["openplay.realtime.v1"]);
      if (!socket || typeof socket.send !== "function" || typeof socket.close !== "function") throw configuration();
      this.#socket = socket;
      const socketGeneration = ++this.#socketGeneration;
      this.#attachSocket(socket, socketGeneration, generation, ticket);
      await new Promise<void>((resolve, reject) => {
        this.#authResolve = resolve;
        this.#authReject = reject;
        this.#authTimer = { handle: this.#clock.setTimeout(() => reject(realtimeError(null, "authenticate")), this.#authTimeoutMs) };
        if (socket.readyState === OPEN) this.#onSocketOpen(socketGeneration, generation, ticket);
      });
      this.#clearAuthTimer();
      this.#authResolve = undefined;
      this.#authReject = undefined;
      if (!this.#socket || !this.#isCurrent(socketGeneration, generation)) throw realtimeError(null, "socket");
      this.#connectedOnce = true;
      this.#reconnectAttempt = 0;
      this.#link.reset();
      this.#setState({ status: this.#subscriptions.size > 0 ? "recovering" : "ready", attempt: 0, error: null });
      this.#startHeartbeat(socketGeneration);
      this.#startPerfReporting(socketGeneration, features);
      this.#recoverSubscriptions();
      return this;
    } catch (error: unknown) {
      this.#authResolve = undefined;
      this.#authReject = undefined;
      this.#clearAuthTimer();
      const safe = safeHttpError(error);
      this.#closeSocket(1000, "connect failed");
      if (this.#disposed || this.#ownerGeneration !== generation || this.#getSession()?.generation !== generation) throw scopeChanged();
      if (safe.kind === ErrorKind.Auth || safe.status === 401 || safe.status === 403) {
        this.#setState({ status: "reauthRequired", attempt: this.#reconnectAttempt, error: safe });
        this.#onAuthFailure?.();
      } else if (safe.kind === ErrorKind.UpgradeRequired || safe.status === 426) {
        this.#setState({ status: "upgradeRequired", attempt: this.#reconnectAttempt, error: safe });
      } else {
        this.#setState({ status: "backoff", attempt: this.#reconnectAttempt, error: safe });
        if (this.#connectedOnce) this.#scheduleReconnect();
      }
      throw safe;
    }
  }

  /**
   * Tek kullanımlık WS ticket'ını `POST /v1/realtime/tickets` ile alır.
   *
   * **Neden yazıldı:** Ticket isteği strict CSRF token'ı harcar. `csrfExchange` varsa istek çağıranın
   * mutation şeridinde (kilit + rotate benimseme + tek 403 yeniden denemesi) gönderilir; yoksa
   * bağımsız kullanımın `getCsrfToken`/`refreshCsrfToken`/`onCsrfToken` yolu korunur.
   * **Kullanım:** Yalnız `#connectOnce` çağırır; `authTimeoutMs` deadline'ı şerit beklemesi, grant
   * alma ve yeniden deneme dahil tüm alışverişi sınırlar. Deadline dolduktan sonra şerit açılsa da
   * ticket isteği ağa çıkmaz.
   *
   * # Parametreler
   * - `session: RealtimeSession` — ticket'ın ait olduğu doğrulanmış scope; `x-crx-env` başlığını verir.
   *
   * # Dönüş
   * - `IssuedTicket` — WS `Authenticate` frame'inde gönderilecek opaque ticket ve yanıtın `x-crx-realtime-features`
   *   başlığından okunan özellikler (başlık yoksa boş küme).
   *
   * # Hatalar
   * - `CrxError(Auth)` — 401 veya (taze grant ile tek denemeden sonra) 403.
   * - `CrxError(UpgradeRequired|Http|Contract)` — 426, diğer HTTP hataları veya bozuk yanıt.
   * - `CrxError(Timeout|Network)` — deadline doldu veya ağ hatası.
   */
  async #issueTicket(session: RealtimeSession): Promise<IssuedTicket> {
    let controller: AbortController | undefined;
    let timer: unknown;
    let trace: RequestTrace | undefined;
    let attempt = 0;
    try {
      controller = new AbortController();
      const signal = controller.signal;
      timer = this.#clock.setTimeout(() => controller?.abort(), this.#authTimeoutMs);
      const send = async (csrf: string | undefined): Promise<Response> => {
        if (signal.aborted) throw new CrxError(ErrorKind.Timeout);
        const headers = identify(new Headers({ Accept: "application/json", "x-crx-env": String(session.environmentId) }));
        if (csrf !== undefined) headers.set("x-csrf-token", asWireText(csrf, 512));
        trace = this.#diagnostics.request("POST", TICKET_PATH, ++attempt);
        try {
          const answer = await abortable(this.#fetch(new URL(this.#root + TICKET_PATH).href, {
            method: "POST",
            headers,
            body: stringifyJson({} as JsonValue),
            credentials: "include",
            redirect: "error",
            cache: "no-store",
            referrerPolicy: "no-referrer",
            signal,
          }), signal);
          trace.answered(answer);
          // The lane may send the request again: an attempt that was refused is over here.
          if (answer.status === 401 || answer.status === 403) trace.end(new CrxError(ErrorKind.Auth, answer.status));
          return answer;
        } catch (error: unknown) {
          trace.end(new CrxError(signal.aborted ? ErrorKind.Timeout : ErrorKind.Network));
          throw error;
        }
      };
      let response: Response;
      if (this.#csrfExchange !== undefined) {
        response = await abortable(this.#csrfExchange(send, { signal, generation: session.generation }), signal);
      } else {
        const sendStandalone = async (csrf: string | undefined): Promise<Response> => {
          const result = await send(csrf);
          const rotated = result.headers.get("x-csrf-token");
          if (rotated !== null) this.#onCsrfToken?.(asWireText(rotated, 512));
          return result;
        };
        response = await sendStandalone(await abortable(Promise.resolve(this.#getCsrfToken?.()), signal));
        if (!response.redirected && response.status === 403 && this.#refreshCsrfToken !== undefined) {
          void response.body?.cancel().catch(() => undefined);
          let csrf = await abortable(Promise.resolve(this.#refreshCsrfToken()), signal);
          if (csrf === undefined) csrf = await abortable(Promise.resolve(this.#getCsrfToken?.()), signal);
          response = await sendStandalone(csrf);
        }
      }
      if (response.redirected || response.status < 200 || response.status > 299) {
        const envelope = response.redirected ? {} : await readErrorEnvelope(response, signal);
        if (response.redirected) void response.body?.cancel().catch(() => undefined);
        throw new CrxError(response.status === 401 || response.status === 403 ? ErrorKind.Auth : response.status === 426 ? ErrorKind.UpgradeRequired : ErrorKind.Http, response.status || null, 0, envelope);
      }
      const body = parseJson(await abortable(readBody(response, MAX_REALTIME_AUTH_FRAME_BYTES, signal), signal));
      const record = dataRecord(body);
      const ticket = asWireText(record.ticket, 4096);
      trace?.end(null);
      return { ticket, features: parseRealtimeFeatures(response.headers.get(REALTIME_FEATURES_HEADER)) };
    } catch (error: unknown) {
      trace?.end(error);
      if (error instanceof CrxError) throw error;
      if (controller?.signal.aborted) throw new CrxError(ErrorKind.Timeout);
      throw new CrxError(ErrorKind.Network);
    } finally {
      if (timer !== undefined) this.#clock.clearTimeout(timer);
    }
  }

  #wsUrl(): string {
    const url = new URL(this.#root + "/v1/realtime/ws");
    if (url.search || url.hash || url.username || url.password) throw configuration();
    if (url.protocol === "https:") url.protocol = "wss:";
    else if (url.protocol === "http:") url.protocol = "ws:";
    else throw configuration();
    return url.href;
  }

  #attachSocket(socket: RealtimeWebSocket, socketGeneration: bigint, ownerGeneration: bigint, ticket: string): void {
    socket.onopen = () => this.#onSocketOpen(socketGeneration, ownerGeneration, ticket);
    socket.onmessage = (event: unknown) => this.#onSocketMessage(socketGeneration, ownerGeneration, event);
    socket.onerror = () => this.#onSocketError(socketGeneration, realtimeError(null, "socket"));
    socket.onclose = (event: unknown) => this.#onSocketClose(socketGeneration, ownerGeneration, event);
  }

  #onSocketOpen(socketGeneration: bigint, ownerGeneration: bigint, ticket: string): void {
    if (!this.#isCurrent(socketGeneration, ownerGeneration) || this.#state.status === "closed") return;
    this.#setState({ status: "authenticating", attempt: this.#reconnectAttempt, error: null });
    try {
      this.#sendFrame({ type: "Authenticate", protocolVersion: REALTIME_PROTOCOL_VERSION, ticket }, "auth");
    } catch (error: unknown) { this.#authReject?.(error); }
  }

  #onSocketMessage(socketGeneration: bigint, ownerGeneration: bigint, event: unknown): void {
    if (!this.#isCurrent(socketGeneration, ownerGeneration)) return;
    // Any frame shows that the line is alive, a broken one too.
    this.#clearSilenceTimer();
    try {
      const data = event && typeof event === "object" && "data" in event ? (event as { readonly data: unknown }).data : event;
      const bytes = typeof data === "string" ? frameBytes(data) : 0;
      if (typeof data !== "string" || bytes > MAX_REALTIME_SNAPSHOT_BYTES) throw contract();
      this.#link.countReceived(bytes);
      let frame: Record<string, unknown> | null = null;
      try { frame = dataRecord(parseJson(data, MAX_REALTIME_SNAPSHOT_BYTES)); }
      finally { this.#diagnostics.frameReceived(INCOMING_FRAMES.find((type) => type === frame?.type) ?? "invalid", bytes); }
      this.#handleFrame(frame);
    } catch (error: unknown) {
      this.#protocolFailure(safeHttpError(error));
    }
  }

  #onSocketError(socketGeneration: bigint, error: CrxError): void {
    if (socketGeneration !== this.#socketGeneration || !this.#socket) return;
    if (this.#authReject) { this.#authReject(error); return; }
    this.#transportFailure(error, 4011, "socket error");
  }

  #transportFailure(error: CrxError, closeCode: number, reason: string): void {
    if (this.#disposed || this.#state.status === "closed") return;
    this.#lastClose = { code: closeCode, reason: safeCloseReason(reason), wasClean: true, local: true };
    this.#rejectPendingJoins(error);
    this.#rejectPendingLeaves(error);
    this.#rejectPendingInputs(unknownInputOutcome());
    this.#rejectPendingCommands();
    for (const subscription of this.#subscriptions) subscription.markRecovering(true);
    this.#closeSocket(closeCode, reason);
    if (this.#connectedOnce) {
      this.#setState({ status: "recovering", attempt: this.#reconnectAttempt, error });
      this.#scheduleReconnect();
    } else {
      this.#setState({ status: "backoff", attempt: this.#reconnectAttempt, error });
    }
  }

  #onSocketClose(socketGeneration: bigint, ownerGeneration: bigint, event: unknown): void {
    if (socketGeneration !== this.#socketGeneration) return;
    this.#lastClose = closeInfo(event);
    this.#diagnostics.realtimeClosed(this.#lastClose.code, this.#lastClose.reason);
    this.#clearHeartbeat();
    this.#stopPerfMeter();
    this.#socket = undefined;
    ++this.#socketGeneration;
    this.#clearAuthTimer();
    if (this.#disposed || this.#state.status === "closed" || this.#ownerGeneration !== ownerGeneration) return;
    if (this.#authReject) this.#authReject(realtimeError(null, "socket"));
    this.#rejectPendingJoins(realtimeError(null, "join"));
    this.#rejectPendingLeaves(realtimeError(null, "leave"));
    this.#rejectPendingInputs(unknownInputOutcome());
    this.#rejectPendingCommands();
    for (const subscription of this.#subscriptions) subscription.markRecovering(true);
    const closeInfoForIdle = this.#lastClose;
    const onIdleClose = this.#onIdleClose;
    if (this.#connectedOnce && onIdleClose !== undefined && isIdleClose(closeInfoForIdle)) {
      // SPEC-0181 K9: sunucu AFK kesmesi. Otomatik yeniden bağlanma KURULMAZ (her bağlanma 5 dk sonra yine kapanırdı ve
      // "Devam et" anlamsızlaşırdı); abonelikler `recovering` kalır, `connect()` onları cursor'larıyla kurtarır.
      // İnceleme F3: park durumu YALNIZ uygulama `onIdleClose` verdiyse (kapanışı ele alacağını söylediyse) kurulur; vermeyen
      // tüketici 0.1.11'deki gibi sıradan bir soket düşmesi görür ve SDK kendisi yeniden bağlanır (sessizce takılı kalmaz).
      this.#reconnectAttempt = 0;
      this.#setState({ status: "idleClosed", attempt: 0, error: null });
      if (closeInfoForIdle !== null) {
        try { onIdleClose({ ...closeInfoForIdle }); } catch { /* uygulama geri çağrısı SDK durumunu bozamaz */ }
      }
      return;
    }
    if (this.#connectedOnce) {
      this.#setState({ status: "recovering", attempt: this.#reconnectAttempt, error: realtimeError(null, "socket") });
      this.#scheduleReconnect();
    }
  }

  #handleFrame(record: Record<string, unknown>): void {
    const type = record.type;
    if (typeof type !== "string") throw contract();
    switch (type) {
      case "Ready": this.#handleReady(record); return;
      case "Joined": this.#handleJoined(record); return;
      case "Left": this.#handleLeft(record); return;
      case "CommandResult": this.#handleCommandResult(record); return;
      case "Ack": this.#handleAck(record); return;
      case "Snapshot": this.#handleSnapshot(record); return;
      case "Event": this.#handleEvent(record); return;
      case "DurableRecovery": this.#handleDurableRecovery(record); return;
      case "DurableEvent": this.#handleDurableEvent(record); return;
      case "Pong": this.#handlePong(record); return;
      case "Error": this.#handleErrorFrame(record); return;
      default: throw contract();
    }
  }

  #handleReady(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "protocolVersion", "connectionId", "playerId", "sessionEpoch", "authorityGeneration"]);
    if (asNumber(record.protocolVersion, 1, 1) !== REALTIME_PROTOCOL_VERSION) throw new CrxError(ErrorKind.UpgradeRequired);
    const session = this.#requireSession();
    const playerId = asPlayerId(asSafeUuid(record.playerId));
    if (playerId !== session.playerId) throw new CrxError(ErrorKind.Auth);
    asSafeUuid(record.connectionId);
    const epoch = asSessionEpoch(asWireCounter(record.sessionEpoch, "session epoch"));
    asWireCounter(record.authorityGeneration, "session epoch");
    const oldEpoch = this.#sessionEpoch;
    this.#sessionEpoch = epoch;
    if (oldEpoch !== undefined && oldEpoch !== epoch) this.#fencePendingInputs();
    this.#authResolve?.();
  }

  #handleJoined(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "requestId", "subscriptionId", "target"]);
    const requestId = asRequestId(asSafeUuid(record.requestId));
    const pending = this.#pendingJoins.get(requestId);
    if (!pending) throw contract();
    const target = record.target as RealtimeJoinTarget;
    normalizeTarget(target);
    if (!sameTarget(target, pending.target)) throw contract();
    const id = asSubscriptionId(asSafeUuid(record.subscriptionId));
    // Only a frame that is right ends the wait: a damaged one fails it together with the connection.
    this.#pendingJoins.delete(requestId);
    const subscription = pending.existing ?? new RealtimeSubscriptionImpl(this.#subscriptionOwner, pending.module, id, pending.target, pending.options);
    if (pending.existing) {
      if (subscription.id !== id) this.#rememberSubscriptionTombstone(subscription.id);
      subscription.replaceId(id);
      subscription.markJoined(pending.fullResync === true);
      this.#releaseCompletedJoinFlight(subscription);
    } else this.#subscriptions.add(subscription);
    pending.resolve(subscription);
    this.#updateConnectionStatus();
  }

  #handleLeft(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "requestId", "subscriptionId"]);
    const requestId = asRequestId(asSafeUuid(record.requestId));
    const pending = this.#pendingLeaves.get(requestId);
    if (!pending) throw contract();
    const id = asSubscriptionId(asSafeUuid(record.subscriptionId));
    if (id !== pending.subscription.id) throw contract();
    this.#pendingLeaves.delete(requestId);
    pending.subscription.markStale();
    this.#subscriptions.delete(pending.subscription);
    this.#rememberSubscriptionTombstone(id);
    pending.resolve();
    this.#updateConnectionStatus();
  }

  #handleCommandResult(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "requestId", "messageType", "schemaVersion", "payload"]);
    const requestId = asRequestId(asSafeUuid(record.requestId));
    const pending = this.#pendingCommands.get(requestId);
    if (!pending) {
      // A result that arrived after abort/disconnect/protocol failure belongs to
      // an already fenced attempt. It must not tear down a newer socket. Any
      // other correlation is a server contract violation.
      if (this.#isCommandTombstoned(requestId)) return;
      throw contract();
    }
    const expected = pending.attempt;
    if (record.messageType !== expected.definition.responseMessageType) throw contract();
    if (asNumber(record.schemaVersion, 1, 4_294_967_295) !== expected.definition.schemaVersion) throw contract();
    // Decode at the frame boundary so a malformed successful response is not
    // exposed as arbitrary application data. The immutable handle decodes the
    // same payload again before confirmation.
    pending.codec.decodeValue(expected.definition.responseSchema, record.payload as JsonValue);
    this.#pendingCommands.delete(requestId);
    this.#rememberCommandTombstone(requestId);
    pending.cleanup();
    pending.resolve(record.payload as JsonValue);
  }

  #handleAck(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "requestId", "inputSeq", "status"], ["revision"]);
    const requestId = asRequestId(asSafeUuid(record.requestId));
    const pending = this.#pendingInputs.get(requestId);
    if (!pending) return;
    const sequence = asInputSeq(asWireCounter(record.inputSeq, "input sequence"));
    if (sequence !== pending.inputSeq) throw contract();
    const status = parseAckStatus(record.status);
    const optionalRevision = asOptionalWireCounter(record.revision, "revision");
    const revision = optionalRevision === null ? null : asRevision(optionalRevision);
    this.#pendingInputs.delete(requestId);
    this.#link.sample(this.#perfNow() - pending.sentAt);
    if (status === RealtimeAckStatus.Applied) pending.subscription.confirmProgress();
    pending.resolve({ status, inputSeq: sequence, revision });
    // SPEC-0146 D3: aynı sıra boşluğunun pipeline'daki diğer ResyncRequired ACK'leri, resync başlatıldıktan
    // (epoch arttıktan) sonra gelir; yalnız sonucu kapatılır, ikinci resync aboneliği stale yapardı.
    if (status === RealtimeAckStatus.ResyncRequired && pending.inputEpoch === pending.subscription.inputEpoch) {
      this.#requestFullResync(pending.subscription);
    }
  }

  #releaseCompletedJoinFlight(subscription: RealtimeSubscriptionImpl): void {
    if (subscription.state === "live") this.#joinFlights.delete(subscription);
  }

  #handleSnapshot(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "subscriptionId", "resourceId", "messageType", "schemaVersion", "streamEpoch", "revision", "payload"]);
    const id = asSubscriptionId(asSafeUuid(record.subscriptionId));
    const subscription = this.#subscriptionForFrame(id);
    if (!subscription) return;
    subscription.acceptSnapshot(record);
    this.#releaseCompletedJoinFlight(subscription);
  }

  #handleEvent(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "subscriptionId", "messageType", "schemaVersion", "payload"]);
    const id = asSubscriptionId(asSafeUuid(record.subscriptionId));
    const subscription = this.#subscriptionForFrame(id);
    if (!subscription) return;
    subscription.acceptEvent(record);
  }

  #handleDurableRecovery(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "subscriptionId", "cursor", "barrierSequence", "coveredEventIds"], ["snapshot"]);
    const id = asSubscriptionId(asSafeUuid(record.subscriptionId));
    const subscription = this.#subscriptionForFrame(id);
    if (!subscription) return;
    const cursor = asCursor(asWireText(record.cursor, 1024));
    const barrierSequence = asWireCounter(record.barrierSequence, "revision");
    if (!Array.isArray(record.coveredEventIds) || Object.keys(record.coveredEventIds).length !== record.coveredEventIds.length || Object.getOwnPropertySymbols(record.coveredEventIds).length > 0) throw contract();
    const coveredEventIds = record.coveredEventIds.map((value) => asSafeUuid(value));
    const snapshot = record.snapshot === undefined || record.snapshot === null ? null : record.snapshot as JsonValue;
    subscription.acceptDurableRecovery({ cursor, barrierSequence, coveredEventIds }, snapshot);
    this.#releaseCompletedJoinFlight(subscription);
  }

  #handleDurableEvent(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "subscriptionId", "streamId", "sequence", "eventId", "messageType", "schemaVersion", "cursor", "payload"]);
    const id = asSubscriptionId(asSafeUuid(record.subscriptionId));
    const subscription = this.#subscriptionForFrame(id);
    if (!subscription) return;
    if (typeof record.streamId !== "string" || record.streamId.length < 1 || record.streamId.length > 256 || /[\u0000-\u001f\u007f]/.test(record.streamId)) throw contract();
    const sequence = asWireCounter(record.sequence, "sequence");
    const eventId = asSafeUuid(record.eventId);
    const messageType = typeof record.messageType === "string" ? record.messageType : (() => { throw contract(); })();
    const schemaVersion = asNumber(record.schemaVersion, 1, 4_294_967_295);
    const cursor = asCursor(asWireText(record.cursor, 1024));
    subscription.acceptDurableEvent({ streamId: record.streamId, sequence, eventId, messageType, schemaVersion, cursor, payload: record.payload as JsonValue });
    this.#releaseCompletedJoinFlight(subscription);
  }

  #handlePong(record: Record<string, unknown>): void {
    exactKeys(record, ["type"], ["nonce"]);
    if (record.nonce === undefined || record.nonce === null) return;
    const nonce = asWireText(record.nonce, 128);
    const ping = this.#ping;
    if (ping === undefined || ping.nonce !== nonce) return;
    this.#ping = undefined;
    this.#link.sample(this.#perfNow() - ping.sentAt);
  }

  #handleErrorFrame(record: Record<string, unknown>): void {
    exactKeys(record, ["type", "code", "retryable"], ["requestId"]);
    if (typeof record.retryable !== "boolean") throw contract();
    const code = parseErrorCode(record.code);
    const requestId = record.requestId === undefined || record.requestId === null ? undefined : asRequestId(asSafeUuid(record.requestId));
    const error = errorForCode(code, requestId === undefined ? undefined : "realtime");
    const retriedJoins = new Set<RealtimeSubscriptionImpl>();
    const resyncTargets = new Set<RealtimeSubscriptionImpl>();
    const exhaustedResync = new Set<RealtimeSubscriptionImpl>();
    let resyncInputCorrelated = false;
    if (requestId) {
      const join = this.#pendingJoins.get(requestId);
      if (join) {
        if (code === RealtimeErrorCode.ResyncRequired && join.existing && !join.fullResync) {
          this.#pendingJoins.delete(requestId);
          if (!join.existing.beginFullResync()) {
            this.#giveUp(join.existing, error);
            join.reject(error);
            exhaustedResync.add(join.existing);
          } else {
            join.existing.markRecovering(false);
            const retryRequestId = newRequestId();
            const retry: PendingJoin = { ...join, requestId: retryRequestId, fullResync: true };
            this.#pendingJoins.set(retryRequestId, retry);
            try {
              this.#sendFrame(this.#joinFrame(retryRequestId, retry.module, normalizeTarget(retry.target)), "control");
              retriedJoins.add(join.existing);
            } catch {
              this.#pendingJoins.delete(retryRequestId);
              this.#giveUp(join.existing, error);
              join.reject(error);
              exhaustedResync.add(join.existing);
            }
          }
        } else if (code === RealtimeErrorCode.ResyncRequired && join.existing && join.fullResync) {
          this.#pendingJoins.delete(requestId);
          this.#giveUp(join.existing, error);
          join.reject(error);
          exhaustedResync.add(join.existing);
        } else {
          this.#pendingJoins.delete(requestId);
          if (join.existing && (code === RealtimeErrorCode.PermissionDenied || join.existing.endsWhenRefused)) this.#giveUp(join.existing, error);
          join.reject(error);
        }
      }
      const leave = this.#pendingLeaves.get(requestId);
      if (leave) { this.#pendingLeaves.delete(requestId); leave.subscription.cancelLeave(); leave.reject(error); }
      const input = this.#pendingInputs.get(requestId);
      if (input) {
        this.#pendingInputs.delete(requestId);
        input.reject(error);
        // SPEC-0146 D3: önceki epoch'ta gönderilmiş input'un hatası yeni resync açmaz; korelasyonlu
        // olduğu için aşağıdaki "bütün subscription'lar" geri dönüşüne de düşmez.
        if (code === RealtimeErrorCode.ResyncRequired) {
          resyncInputCorrelated = true;
          if (input.inputEpoch === input.subscription.inputEpoch) resyncTargets.add(input.subscription);
        }
      }
      const command = this.#pendingCommands.get(requestId);
      if (command) {
        this.#pendingCommands.delete(requestId);
        this.#rememberCommandTombstone(requestId);
        command.cleanup();
        const state = record.retryable ? "uncertain" : "rejected";
        command.reject(commandDeliveryError(error, command.attempt.definition.name, state));
      }
    }
    if (code === RealtimeErrorCode.AuthenticationFailed) {
      // A connection-level auth failure has no command correlation. Any
      // command already written may have committed before the socket was
      // rejected, so all remaining attempts become explicit unknown outcomes.
      this.#rejectPendingCommands();
      this.#setState({ status: "reauthRequired", attempt: this.#reconnectAttempt, error });
      this.#onAuthFailure?.();
      this.#closeSocket(4001, "authentication failed");
    } else if (code === RealtimeErrorCode.UnsupportedProtocol) {
      this.#rejectPendingCommands();
      this.#setState({ status: "upgradeRequired", attempt: this.#reconnectAttempt, error });
      this.#closeSocket(4002, "unsupported protocol");
    } else if (code === RealtimeErrorCode.PayloadTooLarge || code === RealtimeErrorCode.CapacityExceeded) {
      this.#setState({ status: this.#state.status, attempt: this.#reconnectAttempt, error: backpressure("realtime") });
    } else if (code === RealtimeErrorCode.ResyncRequired) {
      // SPEC-0181 K10: tam resync yalnız hatanın GERÇEKTEN ilgilendirdiği aboneliklere gider.
      // - korelasyonlu girdi: yalnız o abonelik (`resyncTargets`);
      // - korelasyonlu join (yeni abonelik, yeniden deneme ya da tükenmiş deneme) yukarıda ele alındı: hiçbiri tüm
      //   abonelikleri sürüklemez (sunucu bu hatayı join'in `request_id`'siyle yazar);
      // - `requestId` var ama bekleyen hiçbir isteğe bağlanmıyorsa (geç/mezar taşlı yanıt) yok sayılır;
      // - `requestId` yok: sunucuda tek kaynak durable iletici görevidir (boşluk/sıra penceresi aşımı) ve yalnız cursor
      //   taşıyan (durable) abonelikleri ilgilendirir; efemer snapshot abonelikleri kendi yoluyla (Ack) kurtarılır.
      const targets: Iterable<RealtimeSubscriptionImpl> = resyncTargets.size > 0 || resyncInputCorrelated
        ? resyncTargets
        : requestId !== undefined
          ? []
          : [...this.#subscriptions].filter((subscription) => subscription.cursor !== null);
      for (const subscription of targets) {
        if (retriedJoins.has(subscription) || subscription.state === "stale" || exhaustedResync.has(subscription)) continue;
        this.#requestFullResync(subscription);
      }
    }
  }

  #sendFrame(frame: InternalFrame, kind: "auth" | "control" | "input" | "signal"): void {
    const socket = this.#socket;
    if (!socket || socket.readyState !== OPEN || this.#state.status === "closed") throw realtimeError(null, "send");
    const encoded = stringifyJson(frame);
    const bytes = frameBytes(encoded);
    const limit = kind === "auth" ? MAX_REALTIME_AUTH_FRAME_BYTES : kind === "input" ? MAX_REALTIME_INPUT_BYTES : this.#maxFrameBytes;
    if (bytes > limit) throw kind === "signal" ? backpressure("signal") : contract();
    if (!Number.isSafeInteger(socket.bufferedAmount) || socket.bufferedAmount < 0 || socket.bufferedAmount + bytes > MAX_REALTIME_BUFFER_BYTES) {
      throw backpressure(kind);
    }
    try { socket.send(encoded); } catch { throw realtimeError(null, "send"); }
    this.#link.countSent(bytes);
    this.#diagnostics.frameSent(frame.type, bytes);
  }

  /** One durable command attempt'ini correlated pending map'e koyarak yollar. */
  #sendCommand(attempt: PluginCommandAttempt, options: RequestOptions): Promise<JsonValue> {
    const operation = attempt.definition.name;
    if (options.signal?.aborted) throw commandDeliveryError(new CrxError(ErrorKind.Cancelled), operation, "prepared");
    let timeoutMs: number;
    try { timeoutMs = bounded(options.timeoutMs, this.#commandTimeoutMs, 1, 120_000); }
    catch { throw commandDeliveryError(configuration(), operation, "prepared"); }
    if (this.#disposed || this.#state.status === "closed") throw commandDeliveryError(disposed(), operation, "prepared");
    let session: RealtimeSession;
    try { session = this.#requireSession(); } catch (error: unknown) {
      throw commandDeliveryError(safeHttpError(error), operation, "prepared");
    }
    if (!this.#socket || this.#state.status !== "ready" && this.#state.status !== "recovering" && this.#state.status !== "live" ||
        this.#sessionEpoch === undefined || this.#ownerGeneration !== session.generation) {
      throw commandDeliveryError(realtimeError(null, "command"), operation, "prepared");
    }
    const definition = attempt.definition;
    const pluginId = definition.pluginId;
    if (!Number.isSafeInteger(definition.schemaVersion) || definition.schemaVersion < 1 ||
        typeof pluginId !== "string" || !MESSAGE.test(pluginId) || !MESSAGE.test(definition.requestMessageType) || !definition.requestMessageType.startsWith(`${pluginId}.`)) throw contract();
    const frame: InternalFrame = {
      type: "Command",
      protocolVersion: REALTIME_PROTOCOL_VERSION,
      requestId: attempt.requestId,
      pluginId,
      ...(attempt.moduleId === undefined ? {} : { moduleId: attempt.moduleId }),
      messageType: definition.requestMessageType,
      schemaVersion: definition.schemaVersion,
      idempotencyKey: attempt.idempotencyKey,
      ...(attempt.expectedVersion === undefined ? {} : { expectedVersion: attempt.expectedVersion.toString() }),
      payload: attempt.payload,
    };
    return new Promise<JsonValue>((resolve, reject) => {
      let settled = false;
      let writeStarted = false;
      let timeoutHandle: unknown;
      let pending: PendingCommand;
      const cleanup = (): void => {
        options.signal?.removeEventListener("abort", abort);
        if (timeoutHandle !== undefined) {
          this.#clock.clearTimeout(timeoutHandle);
          timeoutHandle = undefined;
        }
      };
      const settleResolve = (payload: JsonValue): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
      };
      const settleReject = (error: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const abort = (): void => {
        if (this.#pendingCommands.get(attempt.requestId) === pending) {
          this.#pendingCommands.delete(attempt.requestId);
          if (writeStarted) {
            this.#rememberCommandTombstone(attempt.requestId);
            settleReject(unknownCommandOutcome(operation));
          } else {
            settleReject(commandDeliveryError(new CrxError(ErrorKind.Cancelled), operation, "prepared"));
          }
        }
      };
      const timeout = (): void => {
        if (this.#pendingCommands.get(attempt.requestId) === pending) {
          this.#pendingCommands.delete(attempt.requestId);
          if (writeStarted) {
            this.#rememberCommandTombstone(attempt.requestId);
            settleReject(unknownCommandOutcome(operation));
          } else {
            settleReject(commandDeliveryError(new CrxError(ErrorKind.Timeout), operation, "prepared"));
          }
        }
      };
      pending = {
        requestId: attempt.requestId,
        attempt,
        codec: this.#codecForAttempt(attempt),
        resolve: settleResolve,
        reject: settleReject,
        cleanup,
      };
      this.#pendingCommands.set(attempt.requestId, pending);
      if (options.signal?.aborted) { abort(); return; }
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) { abort(); return; }
      timeoutHandle = this.#clock.setTimeout(timeout, timeoutMs);
      // A deterministic injected clock is allowed to fire synchronously. Do
      // not write a command after that local deadline has already fenced it.
      if (settled) {
        if (timeoutHandle !== undefined) this.#clock.clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
        return;
      }
      try {
        writeStarted = true;
        this.#sendFrame(frame, "control");
      } catch (error: unknown) {
        if (this.#pendingCommands.get(attempt.requestId) !== pending) return;
        this.#pendingCommands.delete(attempt.requestId);
        const safe = safeHttpError(error);
        const state = safe.kind === ErrorKind.Backpressure || safe.kind === ErrorKind.Contract || safe.kind === ErrorKind.Disposed ? "prepared" : "uncertain";
        if (state === "uncertain") this.#rememberCommandTombstone(attempt.requestId);
        settleReject(commandDeliveryError(safe, operation, state));
      }
    });
  }

  #codecForAttempt(attempt: PluginCommandAttempt): PluginCodec {
    const codec = (attempt.definition as PluginCommandDefinition<unknown, unknown> & { readonly codec?: PluginCodec }).codec;
    if (!codec) throw contract();
    return codec;
  }

  #sendInput<Payload>(subscription: RealtimeSubscriptionImpl, descriptor: PluginMessageDescriptor<Payload>, payload: Payload): Promise<RealtimeInputResult> {
    const submitted = this.#submitInput(subscription, descriptor, payload);
    return submitted.error === null ? submitted.result : Promise.reject(submitted.error);
  }

  /** Sends an input, or says at once why it was not sent; a refused input uses no sequence number. */
  #submitInput<Payload>(subscription: RealtimeSubscriptionImpl, descriptor: PluginMessageDescriptor<Payload>, payload: Payload): SubmittedInput {
    if (this.#disposed) return notSent(disposed());
    if (subscription.state === "stale" || subscription.isLeaving()) return notSent(disposed());
    validateDescriptor(subscription.module, descriptor, "strict_input");
    // Connection-level `recovering` can be caused by another multiplexed subscription.
    // A live target subscription with a confirmed session epoch remains writable.
    if (
      subscription.state !== "live"
      || this.#state.status !== "ready" && this.#state.status !== "recovering" && this.#state.status !== "live"
      || this.#sessionEpoch === undefined
    ) return notSent(new CrxError(ErrorKind.Realtime, null, 0, { operation: "input", reason: this.#controlChannelOpen() ? "subscription_recovering" : "connection_not_ready" }));
    const { ratePerSecond, burst } = descriptor;
    if (ratePerSecond !== undefined && (!Number.isSafeInteger(ratePerSecond) || ratePerSecond < 1) ||
        burst !== undefined && (!Number.isSafeInteger(burst) || burst < 1)) return notSent(contract());
    // SPEC-0146 D1/D2: pencere ve istemci hız sınırı sıra numarası harcanmadan uygulanır; reddedilen
    // gönderim sunucu tarafında sıra boşluğu (ResyncRequired) üretmez.
    let pendingCount = 0;
    for (const pending of this.#pendingInputs.values()) {
      if (pending.subscription === subscription) pendingCount++;
    }
    if (pendingCount >= Math.min(subscription.maxPendingInputs ?? this.#maxPendingInputs, burst ?? MAX_REALTIME_PENDING_INPUTS)) return notSent(new CrxError(ErrorKind.Backpressure, null, 0, { operation: "input", reason: "input_window_full" }));
    const limited = ratePerSecond !== undefined && burst !== undefined;
    if (limited && !subscription.takeInputToken(ratePerSecond, burst, this.#clock.now())) {
      return notSent(new CrxError(ErrorKind.Backpressure, null, 0, { operation: "input", reason: "input_rate_limited" }));
    }
    // Open Play TD-84: kapıdan sonra, frame sokete verilmeden oluşan yerel hata token'ı ve sırayı geri verir;
    // sunucu hiç görmediği bir sırayı beklemez, sonraki input boşluk (ResyncRequired → full resync) açmaz.
    const codec = descriptor.codec as PluginCodec;
    let encoded: JsonValue;
    try { encoded = codec.encode(descriptor.schema, payload); } catch {
      if (limited) subscription.refundInputToken();
      return notSent(contract());
    }
    const fingerprint = canonicalJson(encoded);
    const requestId = newRequestId();
    const sessionEpoch = this.#sessionEpoch;
    if (sessionEpoch === undefined) return notSent(realtimeError(null, "input"));
    const inputSeq = subscription.nextInputSequence();
    const frame: InternalFrame = {
      type: "Input",
      protocolVersion: REALTIME_PROTOCOL_VERSION,
      requestId,
      pluginId: descriptor.pluginId,
      moduleId: descriptor.moduleId,
      messageType: descriptor.messageType,
      schemaVersion: descriptor.schemaVersion,
      subscriptionId: subscription.id,
      sessionEpoch: sessionEpoch.toString(),
      inputSeq: inputSeq.toString(),
      payload: encoded,
    };
    const wire = stringifyJson(frame);
    if (frameBytes(wire) > Math.min(MAX_REALTIME_INPUT_BYTES, descriptor.maxBytes ?? MAX_REALTIME_INPUT_BYTES)) {
      subscription.rewindInputSequence(inputSeq);
      if (limited) subscription.refundInputToken();
      return notSent(new CrxError(ErrorKind.Contract, null, 0, { operation: "input", reason: "input_too_large" }));
    }
    let failure: CrxError | null = null;
    const result = new Promise<RealtimeInputResult>((resolve, reject) => {
      const pending: PendingInput = { requestId, subscription, inputSeq, sessionEpoch, inputEpoch: subscription.inputEpoch, fingerprint, frame: wire, sentAt: this.#perfNow(), resolve, reject };
      this.#pendingInputs.set(requestId, pending);
      // `#sendFrame` fırlattıysa `socket.send` ya hiç çağrılmadı (kapalı soket, tampon `Backpressure`) ya da
      // kendisi fırlattı; frame sunucuya ulaşmadı.
      try { this.#sendFrame(frame, "input"); } catch (error: unknown) {
        this.#pendingInputs.delete(requestId);
        subscription.rewindInputSequence(inputSeq);
        if (limited) subscription.refundInputToken();
        failure = safeHttpError(error);
        reject(failure);
      }
    });
    if (failure === null) return { error: null, result };
    void result.catch(() => undefined);
    return notSent(failure);
  }

  #sendSignal<Payload>(subscription: RealtimeSubscriptionImpl, descriptor: PluginMessageDescriptor<Payload>, payload: Payload): Promise<RealtimeSignalResult> {
    if (this.#disposed || subscription.state === "stale" || subscription.isLeaving()) return Promise.resolve({ status: "dropped", reason: "disposed" });
    validateDescriptor(subscription.module, descriptor, "best_effort_signal");
    let encoded: JsonValue;
    try { encoded = (descriptor.codec as PluginCodec).encode(descriptor.schema, payload); } catch { return Promise.reject(contract()); }
    if (
      this.#state.status !== "ready" && this.#state.status !== "recovering" && this.#state.status !== "live"
      || subscription.state !== "live"
      || this.#sessionEpoch === undefined
    ) return Promise.resolve({ status: "dropped", reason: "notReady" });
    const frame: InternalFrame = {
      type: "Input",
      protocolVersion: REALTIME_PROTOCOL_VERSION,
      requestId: newRequestId(),
      pluginId: descriptor.pluginId,
      moduleId: descriptor.moduleId,
      messageType: descriptor.messageType,
      schemaVersion: descriptor.schemaVersion,
      subscriptionId: subscription.id,
      sessionEpoch: this.#sessionEpoch.toString(),
      inputSeq: subscription.nextSignalSequence().toString(),
      payload: encoded,
    };
    const wire = stringifyJson(frame);
    const descriptorLimit = descriptor.maxBytes ?? this.#maxFrameBytes;
    if (frameBytes(wire) > Math.min(this.#maxFrameBytes, descriptorLimit)) return Promise.resolve({ status: "dropped", reason: "backpressure" });
    try { this.#sendFrame(frame, "signal"); return Promise.resolve({ status: "sent", reason: null }); }
    catch (error: unknown) {
      const safe = safeHttpError(error);
      if (safe.kind === ErrorKind.Backpressure) return Promise.resolve({ status: "dropped", reason: "backpressure" });
      if (safe.kind === ErrorKind.Disposed) return Promise.resolve({ status: "dropped", reason: "disposed" });
      return Promise.resolve({ status: "dropped", reason: "notReady" });
    }
  }

  #leave(subscription: RealtimeSubscriptionImpl): Promise<void> {
    const flight = this.#leaveFlights.get(subscription);
    if (flight) return flight;
    if (!this.#subscriptions.has(subscription)) return Promise.resolve();
    if (!subscription.beginLeave()) return Promise.resolve();
    const operation = this.#leaveOnce(subscription);
    this.#leaveFlights.set(subscription, operation);
    void operation.finally(() => {
      if (this.#leaveFlights.get(subscription) === operation) this.#leaveFlights.delete(subscription);
    }).catch(() => undefined);
    return operation;
  }

  async #leaveOnce(subscription: RealtimeSubscriptionImpl): Promise<void> {
    for (const [requestId, pending] of this.#pendingInputs) {
      if (pending.subscription === subscription) {
        pending.reject(unknownInputOutcome());
        this.#pendingInputs.delete(requestId);
      }
    }
    const recovery = this.#joinFlights.get(subscription);
    if (recovery) {
      try { await recovery; } catch (error: unknown) {
        subscription.cancelLeave();
        throw safeHttpError(error);
      }
    }
    if (!this.#subscriptions.has(subscription) || subscription.state === "stale") return;
    // Soket açıkken sunucu aboneliği hâlâ tutar: bağlantı düzeyindeki `recovering` başka bir aboneliğin ilk anlık görüntüyü
    // beklemesinden de gelebilir (TD-2095), bu yüzden yalnız soket yokken ya da henüz doğrulanmamışken yerelde bırakılır.
    if (!this.#controlChannelOpen()) {
      this.#subscriptions.delete(subscription);
      subscription.markStale();
      this.#updateConnectionStatus();
      return;
    }
    const requestId = newRequestId();
    const frame: InternalFrame = { type: "Leave", protocolVersion: REALTIME_PROTOCOL_VERSION, requestId, subscriptionId: subscription.id };
    await new Promise<void>((resolve, reject) => {
      this.#pendingLeaves.set(requestId, { requestId, subscription, resolve, reject });
      try { this.#sendFrame(frame, "control"); } catch (error: unknown) {
        this.#pendingLeaves.delete(requestId);
        subscription.cancelLeave();
        reject(error);
      }
    });
  }

  #resume(subscription: RealtimeSubscriptionImpl): Promise<void> {
    if (!this.#subscriptions.has(subscription) || subscription.state === "stale") return Promise.reject(disposed());
    if (this.#state.status !== "ready" && this.#state.status !== "live" && this.#state.status !== "recovering") return Promise.reject(realtimeError(null, "resume"));
    if (this.#leaveFlights.has(subscription)) return Promise.reject(backpressure("leave"));
    subscription.beginResume();
    return this.#joinAgain(subscription);
  }

  #joinAgain(subscription: RealtimeSubscriptionImpl, fullResync = false): Promise<void> {
    const flight = this.#joinFlights.get(subscription);
    if (flight) return flight;
    const operation = this.#joinAgainOnce(subscription, fullResync);
    this.#joinFlights.set(subscription, operation);
    void operation.finally(() => {
      if (this.#joinFlights.get(subscription) === operation) this.#joinFlights.delete(subscription);
    }).catch(() => undefined);
    return operation;
  }

  async #joinAgainOnce(subscription: RealtimeSubscriptionImpl, fullResync: boolean): Promise<void> {
    if (subscription.state === "stale" || subscription.isLeaving()) throw disposed();
    const socketGeneration = this.#socketGeneration;
    subscription.markRecovering(!fullResync);
    const requestId = newRequestId();
    const frame = this.#joinFrame(requestId, subscription.module, normalizeTarget(subscription.target), fullResync ? undefined : subscription.cursor ?? undefined);
    const joined = new Promise<RealtimeSubscriptionImpl>((resolve, reject) => {
      this.#pendingJoins.set(requestId, {
        requestId,
        module: subscription.module,
        target: subscription.target,
        existing: subscription,
        ...(fullResync ? { fullResync: true } : {}),
        resolve,
        reject,
      });
      try { this.#sendFrame(frame, "control"); } catch (error: unknown) { this.#pendingJoins.delete(requestId); reject(error); }
    });
    await joined;
    if (this.#disposed || !this.#subscriptions.has(subscription)) throw disposed();
    if (socketGeneration !== this.#socketGeneration) throw realtimeError(null, "recovery");
    await subscription.waitForRecovery();
    if (this.#disposed || !this.#subscriptions.has(subscription)) throw disposed();
    if (socketGeneration !== this.#socketGeneration) throw realtimeError(null, "recovery");
  }

  #recoverSubscriptions(): void {
    for (const subscription of [...this.#subscriptions]) {
      if (subscription.state === "stale" || subscription.isLeaving()) continue;
      void this.#joinAgain(subscription).catch((error: unknown) => {
        const safe = safeHttpError(error);
        if (subscription.state === "stale") return;
        if (isTerminalRecoveryError(safe)) this.#giveUp(subscription, safe);
        else subscription.markRecovering(true);
      });
    }
  }

  #startHeartbeat(socketGeneration: bigint): void {
    this.#clearHeartbeat();
    const tick = (): void => {
      if (this.#disposed || socketGeneration !== this.#socketGeneration || !this.#socket || this.#state.status === "closed") return;
      const nonce = newRequestId();
      try { this.#sendFrame({ type: "Ping", protocolVersion: REALTIME_PROTOCOL_VERSION, nonce }, "control"); }
      catch { this.#transportFailure(realtimeError(null, "heartbeat"), 4011, "heartbeat"); return; }
      this.#ping = { nonce, sentAt: this.#perfNow() };
      this.#silenceTimer ??= { handle: this.#clock.setTimeout(() => {
        this.#silenceTimer = undefined;
        if (this.#disposed || socketGeneration !== this.#socketGeneration || !this.#socket) return;
        this.#transportFailure(realtimeError(null, "heartbeat"), 4011, HEARTBEAT_TIMEOUT_REASON);
      }, PONG_TIMEOUT_MS) };
      this.#heartbeatTimer = { handle: this.#clock.setTimeout(tick, this.#heartbeatMs) };
    };
    this.#heartbeatTimer = { handle: this.#clock.setTimeout(tick, this.#heartbeatMs) };
  }

  /**
   * Sayfa FPS ölçümünü başlatır; koşullar sağlanmazsa hiçbir şey yapmaz.
   *
   * **Neden yazıldı:** `PerfReport` yalnız sunucu bilet yanıtında duyurduysa gönderilir (eski sunucu tanımadığı çerçevede
   * soketi kapatır) ve yalnız kare API'si olan ortamda ölçülebilir (SPEC-0248 K10/K11). Ölçüm yalnız kimliği doğrulanmış
   * soket için çalışır ve soket kapanınca durur; yeniden bağlanmada yeni biletin başlığına göre yeniden karar verilir.
   * **Kullanım:** Yalnız `#connectOnce` başarı yolundan, `Ready` sonrası çağrılır.
   *
   * # Parametreler
   * - `socketGeneration: bigint` — raporun ait olduğu soketin nesli; eski soketin raporu yeni sokete yazılmaz
   * - `features: ReadonlySet<RealtimeFeature>` — bu soketin bilet yanıtında duyurulan özellikler
   */
  #startPerfReporting(socketGeneration: bigint, features: ReadonlySet<RealtimeFeature>): void {
    this.#stopPerfMeter();
    if (!this.#perfReport || !features.has(RealtimeFeature.PerfReport)) return;
    if (typeof globalThis.requestAnimationFrame !== "function" || typeof globalThis.cancelAnimationFrame !== "function") return;
    try {
      const meter = new FrameRateMeter({
        raf: (callback) => globalThis.requestAnimationFrame(callback),
        caf: (handle) => globalThis.cancelAnimationFrame(handle),
        now: this.#perfNow,
        visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
        onWindow: (report) => this.#sendPerfReport(socketGeneration, report),
      });
      this.#perfMeter = meter;
      meter.start();
      // Gizli sekmede tarayıcı rAF'i durdurur: hiçbir kare gizliliği görmez ve kısa bir gizlenme (alt-tab) kare boşluğu kuralına takılmaz.
      // Sayfa görünürlüğü değişince yarım pencere atılır; böylece gizlenme içeren pencere sahte düşük FPS ve boş kovayla raporlanmaz.
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        const onVisibility = (): void => meter.discardWindow();
        document.addEventListener("visibilitychange", onVisibility);
        this.#perfVisibility = onVisibility;
      }
    } catch {
      // Ölçüm telemetridir: kurulamazsa bağlantı etkilenmez.
      this.#perfMeter = undefined;
    }
  }

  /** Ölçümü durdurur, bekleyen kareyi iptal eder ve `visibilitychange` dinleyicisini kaldırır; ölçüm yoksa etkisizdir. */
  #stopPerfMeter(): void {
    const meter = this.#perfMeter;
    this.#perfMeter = undefined;
    const onVisibility = this.#perfVisibility;
    this.#perfVisibility = undefined;
    if (onVisibility !== undefined && typeof document !== "undefined") {
      try { document.removeEventListener("visibilitychange", onVisibility); } catch { /* geç temizlik hatası kapanışı bozamaz */ }
    }
    if (meter === undefined) return;
    try { meter.stop(); } catch { /* geç iptal hatası temizliği bozamaz */ }
  }

  /**
   * Kapanan pencerenin sonucunu `PerfReport` çerçevesi olarak yollar; yollanamazsa sessizce atlar.
   *
   * **Neden yazıldı:** Rapor en iyi çabadır; tampon doluyken ya da soket kapanırken oyun çerçevelerinin yerini almaz ve
   * bağlantıyı düşürmez (`#transportFailure` çağrılmaz).
   *
   * # Parametreler
   * - `socketGeneration: bigint` — ölçümün başladığı soketin nesli; güncel değilse rapor atılır
   * - `report: FrameRateWindow` — pencere sonucu (`fps`, `fpsLow`, `windowMs`)
   */
  #sendPerfReport(socketGeneration: bigint, report: FrameRateWindow): void {
    if (this.#disposed || socketGeneration !== this.#socketGeneration || !this.#socket) return;
    try {
      this.#sendFrame({ type: "PerfReport", protocolVersion: REALTIME_PROTOCOL_VERSION, fps: report.fps, fpsLow: report.fpsLow, windowMs: report.windowMs }, "control");
    } catch { /* en iyi çaba: geri basınç ya da kapanan soket raporu düşürür */ }
  }

  #scheduleReconnect(): void {
    if (!this.#autoReconnect || this.#disposed || this.#reconnectTimer || this.#reconnectAttempt >= this.#maxReconnectAttempts) return;
    this.#reconnectAttempt++;
    const base = Math.min(this.#reconnectBaseMs * 2 ** Math.min(this.#reconnectAttempt - 1, 5), 30_000);
    const randomValue = this.#random();
    const random = Number.isFinite(randomValue) ? Math.max(0, Math.min(1, randomValue)) : 0;
    this.#reconnectTimer = { handle: this.#clock.setTimeout(() => {
      this.#reconnectTimer = undefined;
      const session = this.#getSession();
      if (!session || session.generation !== this.#ownerGeneration) { this.#setState({ status: "reauthRequired", attempt: this.#reconnectAttempt, error: new CrxError(ErrorKind.Auth) }); return; }
      void this.connect().catch(() => undefined);
    }, Math.min(30_000, base + Math.floor(base * random))) };
    this.#setState({ status: "backoff", attempt: this.#reconnectAttempt, error: this.#state.error });
  }

  /**
   * Sözleşme dışı frame sonrası bağlantıyı terminal `upgradeRequired`'a alır.
   *
   * **Neden yazıldı:** Soket kapanıp subscription'lar `live` görünürse consumer
   * input'ları reddedilen ölü bir bağlantıda kalır. Tüm subscription'lar
   * stale olur ve soket tarayıcının kabul ettiği `4002` koduyla kapanır; `1002`
   * tarayıcıda `InvalidAccessError` fırlatıp soketi zombi bırakıyordu.
   *
   * # Parametreler
   * - `error: CrxError` — frame işlenirken oluşan güvenli hata.
   */
  #protocolFailure(error: CrxError): void {
    const failure = error.kind === ErrorKind.UpgradeRequired ? error : new CrxError(ErrorKind.UpgradeRequired, error.status, error.attempts, { operation: "protocol" });
    if (this.#authReject) this.#authReject(failure);
    this.#rejectPending(failure);
    this.#closeSocket(4002, "protocol");
    for (const subscription of this.#subscriptions) subscription.markStale(failure);
    this.#subscriptions.clear();
    this.#setState({ status: "upgradeRequired", attempt: this.#reconnectAttempt, error: failure });
  }

  /**
   * Frame'in subscription'ını bulur; yakın zamanda terk edilmiş id için `undefined` döner.
   *
   * # Parametreler
   * - `id: SubscriptionId` — frame'deki host-issued subscription id'si.
   *
   * # Dönüş
   * - `RealtimeSubscriptionImpl | undefined` — canlı subscription veya geç frame'i
   *   sessizce düşürülecek mezar taşlı id için `undefined`.
   *
   * # Hatalar
   * - `CrxError(Contract)` — id ne canlı ne de mezar taşında ise (fail-closed).
   */
  #subscriptionForFrame(id: SubscriptionId): RealtimeSubscriptionImpl | undefined {
    for (const subscription of this.#subscriptions) if (subscription.id === id) return subscription;
    const now = this.#clock.now();
    const expiresAt = this.#subscriptionTombstones.get(id);
    if (expiresAt !== undefined && expiresAt > now) return undefined;
    if (expiresAt !== undefined) this.#subscriptionTombstones.delete(id);
    throw contract();
  }

  /** Terk edilen subscription id'sini bounded TTL/kapasite ile mezar taşına yazar. */
  #rememberSubscriptionTombstone(id: SubscriptionId): void {
    const now = this.#clock.now();
    for (const [key, expiresAt] of this.#subscriptionTombstones) if (expiresAt <= now) this.#subscriptionTombstones.delete(key);
    this.#subscriptionTombstones.delete(id);
    while (this.#subscriptionTombstones.size >= MAX_SUBSCRIPTION_TOMBSTONES) {
      const oldest = this.#subscriptionTombstones.keys().next().value;
      if (oldest === undefined) break;
      this.#subscriptionTombstones.delete(oldest);
    }
    this.#subscriptionTombstones.set(id, now + SUBSCRIPTION_TOMBSTONE_TTL_MS);
  }

  #fencePendingInputs(): void {
    for (const [key, pending] of this.#pendingInputs) { pending.reject(new CrxError(ErrorKind.UnknownOutcome, null, 0, { operation: "input", deliveryState: "uncertain" })); this.#pendingInputs.delete(key); }
  }

  #rejectPending(error: CrxError): void {
    this.#rejectPendingJoins(error);
    this.#rejectPendingLeaves(error);
    this.#rejectPendingInputs(error);
    this.#rejectPendingCommands();
  }

  #rejectPendingJoins(error: CrxError): void { for (const [key, pending] of this.#pendingJoins) { pending.reject(error); this.#pendingJoins.delete(key); } }

  #rejectPendingLeaves(error: CrxError): void {
    for (const [key, pending] of this.#pendingLeaves) {
      pending.subscription.cancelLeave();
      pending.reject(error);
      this.#pendingLeaves.delete(key);
    }
  }

  #rejectPendingInputs(error: CrxError): void { for (const [key, pending] of this.#pendingInputs) { pending.reject(error); this.#pendingInputs.delete(key); } }

  /** Socket/lifecycle fence'i command'ın uygulanıp uygulanmadığını kesinleştiremez. */
  #rejectPendingCommands(): void {
    for (const [key, pending] of this.#pendingCommands) {
      this.#pendingCommands.delete(key);
      this.#rememberCommandTombstone(key);
      pending.cleanup();
      pending.reject(unknownCommandOutcome(pending.attempt.definition.name));
    }
  }

  /** Expired tombstone'ları atarak late-result belleğini bounded tutar. */
  #purgeCommandTombstones(now = this.#clock.now()): void {
    for (const [requestId, expiresAt] of this.#commandTombstones) {
      if (expiresAt <= now) this.#commandTombstones.delete(requestId);
    }
  }

  /** Fenced request correlation'ını bounded TTL/capacity ile kaydeder. */
  #rememberCommandTombstone(requestId: RequestId): void {
    const now = this.#clock.now();
    this.#purgeCommandTombstones(now);
    if (this.#commandTombstones.has(requestId)) this.#commandTombstones.delete(requestId);
    while (this.#commandTombstones.size >= MAX_COMMAND_TOMBSTONES) {
      const oldest = this.#commandTombstones.keys().next().value;
      if (typeof oldest !== "string") break;
      this.#commandTombstones.delete(oldest);
    }
    this.#commandTombstones.set(requestId, now + COMMAND_TOMBSTONE_TTL_MS);
  }

  /** Late sonucu tombstone süresi içinde güvenle yok sayar. */
  #isCommandTombstoned(requestId: RequestId): boolean {
    const now = this.#clock.now();
    this.#purgeCommandTombstones(now);
    const expiresAt = this.#commandTombstones.get(requestId);
    if (expiresAt === undefined) return false;
    if (expiresAt <= now) {
      this.#commandTombstones.delete(requestId);
      return false;
    }
    return true;
  }

  #isCurrent(socketGeneration: bigint, ownerGeneration: bigint): boolean {
    return !this.#disposed && this.#socket !== undefined && socketGeneration === this.#socketGeneration && ownerGeneration === this.#ownerGeneration && this.#getSession()?.generation === ownerGeneration;
  }

  #requireSession(): RealtimeSession {
    const session = this.#getSession();
    if (!session || session.environmentId !== this.#environmentId) throw new CrxError(ErrorKind.Auth);
    if (typeof session.generation !== "bigint" || session.generation < 0n) throw configuration();
    return session;
  }

  #assertOwner(generation: bigint): void { if (this.#disposed) throw disposed(); const session = this.#requireSession(); if (session.generation !== generation) throw scopeChanged(); }
  #assertAlive(): void { if (this.#disposed || this.#state.status === "closed") throw disposed(); }

  #setState(state: RealtimeState): void {
    const from = this.#state.status;
    this.#state = Object.freeze({ ...state });
    if (from !== state.status) this.#diagnostics.realtimeState(from, state.status, state.error === null ? null : state.error.reason ?? state.error.operation ?? state.error.kind);
  }

  /**
   * Kimliği doğrulanmış açık soket üzerinde kontrol çerçevesi (`Join`/`Leave`) gönderilebilir mi?
   *
   * **Neden yazıldı:** Bağlantı düzeyindeki `recovering` iki ayrı nedenle ortaya çıkar: gerçek bir yeniden bağlanma ya da
   * herhangi bir aboneliğin ilk anlık görüntüsünü beklemesi (`#updateConnectionStatus`). İkincisinde soket sağlıklıdır; durumu
   * tek başına bir kapı yapmak çoklanmış bir bağlantıda sıralı ikinci `join()`'i yanlış reddediyordu (TD-2095). Girdi,
   * sinyal ve komut yolu da aynı kuralı kullanır: soket açık, oturum dönemi (`sessionEpoch`) kurulmuş ve faz hazır.
   * **Kullanım:** `#canJoin` ve `#leaveOnce` çağırır; I/O yapmaz.
   *
   * # Dönüş
   * - `bool` — soket var, oturum dönemi kurulmuş ve faz `ready`, `recovering` ya da `live` ise `true`
   */
  #controlChannelOpen(): boolean {
    return this.#socket !== undefined && this.#sessionEpoch !== undefined
      && (this.#state.status === "ready" || this.#state.status === "recovering" || this.#state.status === "live");
  }

  /**
   * Yeni bir `join()` şu an kabul edilebilir mi?
   *
   * **Neden yazıldı:** Katılım, kontrol kanalı açıkken kabul edilir; yalnız gerçek yeniden bağlanma kurtarması sürerken
   * (`#recoverSubscriptions` uçuşları) reddedilir, çünkü o sırada yeni sokette abonelikler imleçleriyle yeniden kuruluyordur.
   * Yeni katılınan bir sahnenin ilk anlık görüntüyü beklemesi uçuş sayılmaz (uçuşlar yalnız `#joinAgain` içindir).
   * **Kullanım:** `join()` ret kararını bununla verir; `false` ise `connection_not_ready` kodlu hata döner.
   *
   * # Dönüş
   * - `bool` — `ready`/`live` ise `true`; `recovering` ise kontrol kanalı açık ve kurtarma uçuşu yoksa `true`; diğer fazlarda `false`
   */
  #canJoin(): boolean {
    if (!this.#controlChannelOpen()) return false;
    return this.#state.status !== "recovering" || this.#joinFlights.size === 0;
  }

  #updateConnectionStatus(): void {
    if (this.#disposed || this.#state.status === "closed" || this.#state.status === "reauthRequired" || this.#state.status === "upgradeRequired" || this.#state.status === "idleClosed") return;
    const recovering = [...this.#subscriptions].some((subscription) => subscription.state === "recovering");
    this.#setState({ status: recovering ? "recovering" : this.#subscriptions.size > 0 ? "live" : "ready", attempt: this.#reconnectAttempt, error: null });
  }

  #clearAuthTimer(): void { if (this.#authTimer) { this.#clock.clearTimeout(this.#authTimer.handle); this.#authTimer = undefined; } }
  #clearHeartbeat(): void {
    if (this.#heartbeatTimer) { this.#clock.clearTimeout(this.#heartbeatTimer.handle); this.#heartbeatTimer = undefined; }
    this.#clearSilenceTimer();
    this.#ping = undefined;
  }
  #clearSilenceTimer(): void { if (this.#silenceTimer) { this.#clock.clearTimeout(this.#silenceTimer.handle); this.#silenceTimer = undefined; } }
  #clearTimers(): void { this.#clearAuthTimer(); this.#clearHeartbeat(); this.#stopPerfMeter(); if (this.#reconnectTimer) { this.#clock.clearTimeout(this.#reconnectTimer.handle); this.#reconnectTimer = undefined; } }

  /**
   * Aktif soketi bağlarından ayırıp kapatır.
   *
   * **Neden yazıldı:** Tarayıcı `WebSocket.close()` yalnız `1000` ve `3000–4999`
   * kabul eder; `1002`/`1011` `InvalidAccessError` fırlatır ve soket açık kalır.
   * Bu yüzden protokol kodları uygulama aralığına (`4002`/`4011`) çevrilir, diğer
   * geçersiz kodlar `1000` olur.
   *
   * # Parametreler
   * - `code: number` — istenen kapanış kodu.
   * - `reason: string` — kısa, sabit kapanış nedeni.
   */
  #closeSocket(code: number, reason: string): void {
    const wireCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : code === 1002 ? 4002 : code === 1011 ? 4011 : 1000;
    const socket = this.#socket;
    if (socket) ++this.#socketGeneration;
    this.#socket = undefined;
    this.#clearHeartbeat();
    this.#stopPerfMeter();
    this.#clearAuthTimer();
    if (socket) { socket.onopen = null; socket.onmessage = null; socket.onerror = null; socket.onclose = null; try { socket.close(wireCode, reason); } catch { /* late native close is bounded cleanup */ } this.#diagnostics.realtimeClosed(wireCode, reason); }
  }

}

/** Concrete joined subscription; module-specific business state taşımaz. */
class RealtimeSubscriptionImpl {
  readonly #owner: RealtimeSubscriptionOwner;
  readonly #module: TypedPluginModule;
  readonly #target: RealtimeJoinTarget;
  readonly #listeners = new Map<string, Set<RealtimeMessageListener<unknown>>>();
  readonly #latest = new Map<string, { readonly messageType: string; readonly payload: unknown; readonly meta: RealtimeMessageMeta }>();
  #id: SubscriptionId;
  #state: SubscriptionState;
  #snapshot: SnapshotMeta | null = null;
  #snapshotsByResource = new Map<string, SnapshotMeta>();
  #snapshotFingerprintsByResource = new Map<string, string>();
  #cursor: Cursor | null = null;
  #recovery: RealtimeRecoveryMeta | null = null;
  #durableStream: string | null = null;
  #durableSequence: bigint | null = null;
  readonly #seenEventIds = new Set<string>();
  readonly #coveredEventIds = new Set<string>();
  #recoveryBarrier: bigint | null = null;
  #inputSeq = 0n;
  #signalSeq = 0n;
  #inputEpoch = 0;
  /** İstemci input token bucket'ı (binde bir token birimi); `undefined` = join sonrası dolu. */
  #inputBucket: { readonly milliTokens: number; readonly at: number } | undefined;
  #flushScheduled = false;
  #leaving = false;
  #fullResyncAttempted = false;
  #durableRecoveryObserved = false;
  #awaitingDurableRecovery = false;
  #recoveryFlight: Promise<void> | undefined;
  #recoveryResolve: (() => void) | undefined;
  #recoveryReject: ((error: unknown) => void) | undefined;
  readonly #options: RealtimeJoinOptions;

  /** Host ack sonrası internal subscription oluşturur. */
  constructor(owner: RealtimeSubscriptionOwner, module: TypedPluginModule, id: SubscriptionId, target: RealtimeJoinTarget, options: RealtimeJoinOptions = {}) {
    this.#owner = owner; this.#module = module; this.#id = id; this.#target = target; this.#options = options;
    this.#state = this.#needsSnapshot() ? "recovering" : "live";
  }
  /** Whether a joined scene is only usable after its first state. */
  #needsSnapshot(): boolean { return Boolean(this.#module.state) && this.#options.awaitSnapshot !== false; }
  /** The window of this subscription, when the join asked for its own. */
  get maxPendingInputs(): number | undefined { return this.#options.maxPendingInputs; }
  /** Whether any refusal of a rejoin ends the subscription. */
  get endsWhenRefused(): boolean { return this.#options.onLost !== undefined; }
  /** An input or a state got through: the next resync request may be answered again. */
  confirmProgress(): void { this.#fullResyncAttempted = false; }
  /** Host-issued id; reconnect'te replace edilir ama caller referansı sabit kalır. */
  get id(): SubscriptionId { return this.#id; }
  /** Join target; reconnect'te aynı hedefi yeni grant ile kullanır. */
  get target(): RealtimeJoinTarget { return this.#target; }
  /** Module descriptor. */
  get module(): TypedPluginModule { return this.#module; }
  /** Current subscription state. */
  get state(): SubscriptionState { return this.#state; }
  /** Last accepted snapshot metadata. */
  get snapshot(): SnapshotMeta | null { return this.#snapshot ? { ...this.#snapshot } : null; }
  /** Last actor-bound durable recovery cursor. */
  get cursor(): Cursor | null { return this.#cursor; }
  /** Last validated plugin-wide recovery snapshot and barrier. */
  get recovery(): RealtimeRecoveryMeta | null { return this.#recovery; }
  /** Descriptor'a listener bağlar; callback hatası diğer listener'ları etkilemez. */
  on<Payload>(descriptor: PluginMessageDescriptor<Payload>, listener: RealtimeMessageListener<Payload>): () => void {
    if (this.#owner.isDisposed() || this.#state === "stale") throw disposed();
    if (typeof listener !== "function") throw configuration();
    validateListenerDescriptor(this.#module, descriptor);
    const current = this.#listeners.get(descriptor.messageType) ?? new Set<RealtimeMessageListener<unknown>>();
    current.add(listener as unknown as RealtimeMessageListener<unknown>);
    this.#listeners.set(descriptor.messageType, current);
    return () => { current.delete(listener as unknown as RealtimeMessageListener<unknown>); if (current.size === 0) this.#listeners.delete(descriptor.messageType); };
  }
  /** Input sender. */
  readonly input: RealtimeInputSender = {
    send: ((first: unknown, second?: unknown) => {
      const descriptor = second === undefined ? this.#module.input : first;
      const payload = second === undefined ? first : second;
      if (!descriptor || descriptor !== this.#module.input) return Promise.reject(contract());
      return this.#owner.sendInput(this, descriptor as PluginMessageDescriptor<unknown>, payload);
    }) as RealtimeInputSender["send"],
    trySend: (payload: unknown): CrxError | null => {
      const descriptor = this.#module.input;
      if (!descriptor) return contract();
      const submitted = this.#owner.submitInput(this, descriptor, payload);
      if (submitted.error !== null) return submitted.error;
      void submitted.result.catch(() => undefined);
      return null;
    },
  };
  /** Best-effort sender. */
  readonly signal: RealtimeSignalSender = {
    send: <Payload>(descriptor: PluginMessageDescriptor<Payload>, payload: Payload) => this.#owner.sendSignal(this, descriptor, payload),
  };
  /** Idempotent leave. */
  leave(): Promise<void> { return this.#owner.leaveSubscription(this); }
  /** Explicit reconnect/resync. */
  resume(): Promise<void> { return this.#owner.resumeSubscription(this); }

  /** Internal leave fence; repeated leave çağrıları yeni frame üretmez. */
  beginLeave(): boolean {
    if (this.#state === "stale" || this.#leaving) return false;
    this.#leaving = true;
    return true;
  }

  /** Explicit resume çağrısının önceki leave niyetini kaldırır. */
  beginResume(): void { if (this.#state !== "stale") this.#leaving = false; }

  /** Leave başarısız olduğunda tekrar denemeye izin verir. */
  cancelLeave(): void { if (this.#state !== "stale") this.#leaving = false; }

  /** Leave pending iken yeni input/signal kabul edilmez. */
  isLeaving(): boolean { return this.#leaving; }

  /** Aynı recovery döngüsünde yalnızca bir full-resync başlatır. */
  beginFullResync(): boolean {
    if (this.#state === "stale" || this.#fullResyncAttempted) return false;
    this.#fullResyncAttempted = true;
    return true;
  }

  /** Internal input seq; caller seq'i değiştiremez. */
  nextInputSequence(): InputSeq { this.#inputSeq++; return asInputSeq(this.#inputSeq); }
  /**
   * Sokete hiç verilmemiş bir input'un sıra numarasını geri alır.
   *
   * **Neden yazıldı:** Gönderim kapısından sonraki yerel hata (frame boyutu `Contract`, `#sendFrame` tampon
   * `Backpressure`/soket hatası) sırayı harcarsa sunucu o sırayı hiç görmez; sonraki input boşluk yüzünden
   * `ResyncRequired` alır ve full resync açar.
   * **Kullanım:** Yalnız `nextInputSequence()` ile aynı senkron gönderim yolunda, frame sokete verilmeden çağrılır.
   *
   * # Parametreler
   * - `seq: InputSeq` — geri verilecek sıra; yalnız bu subscription'ın verdiği son sıraysa geri alınır, aksi
   *   halde (araya başka sıra ya da `markJoined` sıfırlaması girdiyse) hiçbir şey değişmez
   */
  rewindInputSequence(seq: InputSeq): void { if (this.#inputSeq === seq) this.#inputSeq--; }
  /**
   * Recovery döngüsü sayacı; `markRecovering` ve `markJoined` artırır.
   * Pending input bu değeri gönderimde saklar; eşleşmeyen ResyncRequired yeni resync başlatmaz.
   */
  get inputEpoch(): number { return this.#inputEpoch; }

  /**
   * İstemci tarafı strict input hız sınırından bir token harcar.
   *
   * **Neden yazıldı:** Sunucu subscription başına `burst` kapasiteli, `ratePerSecond` dolumlu bir token
   * bucket uygular; pipelining ile dürüst istemci bu sınıra takılırsa ret sıra boşluğu ve resync üretir.
   * İstemci bucket'ı 0,5 s jitter payıyla daha sıkıdır. Timer kullanmaz; dolum enjekte saatle hesaplanır.
   * Saat geri adım atarsa (varsayılan `Date.now()`, ör. NTP düzeltmesi) o adım dolum üretmez ve çapa `now`'a
   * taşınır; dolum sonraki ilerlemeden itibaren hemen `ratePerSecond` ile sürer, geri adım kadar donmaz.
   *
   * # Parametreler
   * - `ratePerSecond: number` — descriptor'ın saniyedeki dolum hızı (pozitif tamsayı)
   * - `burst: number` — descriptor'ın sunucu burst'ü; kapasite `max(1, burst − ceil(ratePerSecond / 2))`
   * - `now: number` — enjekte `RealtimeClock.now()` milisaniyesi
   *
   * # Dönüş
   * - `boolean` — token harcandıysa `true`; bucket boşsa `false` ve hiçbir şey harcanmaz
   */
  takeInputToken(ratePerSecond: number, burst: number, now: number): boolean {
    const capacity = Math.max(1, burst - Math.ceil(ratePerSecond / 2)) * 1_000;
    const bucket = this.#inputBucket;
    const available = bucket === undefined ? capacity : Math.min(capacity, bucket.milliTokens + Math.max(0, now - bucket.at) * ratePerSecond);
    const granted = available >= 1_000;
    this.#inputBucket = { milliTokens: granted ? available - 1_000 : available, at: now };
    return granted;
  }
  /**
   * Aynı gönderimde `takeInputToken` ile alınmış token'ı geri koyar.
   *
   * **Neden yazıldı:** Token alındıktan sonra input yerel bir hatayla sokete hiç verilmezse (codec/frame boyutu
   * `Contract`, `#sendFrame` tampon `Backpressure`/soket hatası) sunucu bucket'ı token harcamamıştır; istemci de
   * harcamamalıdır. **Kullanım:** Yalnız token'ı alan senkron gönderim yolunda çağrılır; arada saat okunmadığı
   * için sonuç kapasiteyi aşamaz. Bucket yoksa (`markJoined` sonrası dolu) hiçbir şey yapmaz.
   */
  refundInputToken(): void {
    const bucket = this.#inputBucket;
    if (bucket !== undefined) this.#inputBucket = { milliTokens: bucket.milliTokens + 1_000, at: bucket.at };
  }
  /** Internal signal seq; signal replay'ine dönüştürülmez. */
  nextSignalSequence(): InputSeq { this.#signalSeq++; return asInputSeq(this.#signalSeq); }
  /** Reconnect'te host-issued id'i günceller. */
  replaceId(id: SubscriptionId): void { this.#id = id; }

  /** Joined tek başına yeterli değildir; terminal recovery frame'ini bekler. */
  waitForRecovery(): Promise<void> {
    if (this.#state === "live") return Promise.resolve();
    if (this.#state === "stale") return Promise.reject(disposed());
    const flight = this.#recoveryFlight;
    if (flight) return flight;
    const operation = new Promise<void>((resolve, reject) => {
      this.#recoveryResolve = resolve;
      this.#recoveryReject = reject;
    });
    this.#recoveryFlight = operation;
    return operation;
  }

  /** Socket loss: snapshot barrier yeniden kurulmalı. */
  markRecovering(preserveCursor = true): void {
    this.#inputEpoch++;
    if (this.#state !== "stale") {
      this.#settleRecovery(realtimeError(null, "recovery"));
      this.#awaitingDurableRecovery = this.#durableRecoveryObserved;
      this.#state = this.#module.state || this.#awaitingDurableRecovery ? "recovering" : "live";
      this.#snapshot = null;
      this.#snapshotsByResource.clear();
      this.#snapshotFingerprintsByResource.clear();
      this.#durableStream = null;
      this.#durableSequence = null;
      this.#recoveryBarrier = null;
      this.#recovery = null;
      this.#coveredEventIds.clear();
      this.#latest.clear();
      if (!preserveCursor) {
        this.#cursor = null;
        this.#seenEventIds.clear();
      }
    }
  }

  /** Join ack sonrası yeni host-issued id ve delivery fazını uygular. */
  markJoined(fullResync = false): void {
    if (this.#state === "stale") return;
    if (!fullResync) this.#fullResyncAttempted = false;
    this.#inputSeq = 0n;
    this.#signalSeq = 0n;
    // Yeni sunucu subscription'ı dolu bucket ve sıfır sırayla başlar; eski epoch'un ACK'leri resync açmaz.
    this.#inputEpoch++;
    this.#inputBucket = undefined;
    if (fullResync) {
      this.#snapshot = null;
      this.#snapshotsByResource.clear();
      this.#snapshotFingerprintsByResource.clear();
      this.#cursor = null;
      this.#durableStream = null;
      this.#durableSequence = null;
      this.#recoveryBarrier = null;
      this.#seenEventIds.clear();
      this.#coveredEventIds.clear();
    }
    this.#state = this.#needsSnapshot() || this.#awaitingDurableRecovery ? "recovering" : "live";
    if (this.#state === "live") {
      // Without a first state only an input or a later state shows that the resync helped.
      if (!fullResync || !this.#module.state) this.#fullResyncAttempted = false;
      this.#settleRecovery();
    }
  }
  /** Leave/dispose. */
  markStale(error: CrxError = disposed()): void {
    const onLost = this.#leaving || this.#state === "stale" ? undefined : this.#options.onLost;
    // Later, so that the callback sees a settled client and may join or leave at once.
    if (onLost !== undefined) queueMicrotask(() => { try { onLost(error); } catch { /* a callback never affects the connection */ } });
    this.#leaving = false;
    this.#fullResyncAttempted = false;
    this.#state = "stale";
    this.#awaitingDurableRecovery = false;
    this.#settleRecovery(error);
    this.#snapshot = null;
    this.#snapshotsByResource.clear();
    this.#snapshotFingerprintsByResource.clear();
    this.#cursor = null;
    this.#durableStream = null;
    this.#durableSequence = null;
    this.#recoveryBarrier = null;
    this.#coveredEventIds.clear();
    this.#seenEventIds.clear();
    this.#listeners.clear();
    this.#latest.clear();
  }
  #settleRecovery(error?: CrxError): void {
    const resolve = this.#recoveryResolve;
    const reject = this.#recoveryReject;
    this.#recoveryFlight = undefined;
    this.#recoveryResolve = undefined;
    this.#recoveryReject = undefined;
    if (error) reject?.(error);
    else resolve?.();
  }

  /** Server Snapshot frame'ini schema/revision/epoch ile doğrular. */
  acceptSnapshot(record: Record<string, unknown>): void {
    if (this.#state === "stale") throw disposed();
    const messageType = typeof record.messageType === "string" ? record.messageType : (() => { throw contract(); })();
    const schemaVersion = asNumber(record.schemaVersion, 1, 4_294_967_295);
    const descriptor = this.#findDescriptor(messageType);
    if (!descriptor || descriptor.delivery !== "latest_state") throw contract();
    if (schemaVersion !== descriptor.schemaVersion) throw new CrxError(ErrorKind.UpgradeRequired);
    const resourceId = asSafeUuid(record.resourceId);
    const streamEpoch = asStreamEpoch(asWireCounter(record.streamEpoch, "stream epoch"));
    const revision = asRevision(asWireCounter(record.revision, "revision"));
    const codec = descriptor.codec as PluginCodec;
    const payload = codec.decodeValue(descriptor.schema, record.payload as JsonValue);
    const previous = this.#snapshotsByResource.get(resourceId);
    // Another sender state from before the newest one: it was overtaken on the way.
    if (previous && (streamEpoch < previous.streamEpoch || (streamEpoch === previous.streamEpoch && revision < previous.revision))) return;
    const fingerprint = canonicalJson(record.payload as JsonValue);
    if (previous && previous.streamEpoch === streamEpoch && revision === previous.revision) {
      if (this.#snapshotFingerprintsByResource.get(resourceId) === fingerprint) return;
      throw contract();
    }
    this.#snapshot = Object.freeze({ resourceId, streamEpoch, revision, cursor: null });
    this.#snapshotsByResource.set(resourceId, this.#snapshot);
    this.#snapshotFingerprintsByResource.set(resourceId, fingerprint);
    this.#state = this.#awaitingDurableRecovery ? "recovering" : "live";
    if (!this.#awaitingDurableRecovery) {
      this.#fullResyncAttempted = false;
      this.#settleRecovery();
      this.#owner.subscriptionBecameReady();
    }
    const meta: RealtimeMessageMeta = { messageType, schemaVersion, snapshot: this.#snapshot, recovery: null, event: null };
    try { this.#options.onState?.(payload, meta); } catch { /* a slow or broken listener never closes the socket */ }
    // The callback may have ended the subscription.
    if (this.state !== "stale") this.#emit(messageType, payload, meta, true);
  }

  /** Ephemeral event/signal payload'ını descriptor ile doğrular ve bildirir. */
  acceptEvent(record: Record<string, unknown>): void {
    if (this.#state === "stale") throw disposed();
    const messageType = typeof record.messageType === "string" ? record.messageType : (() => { throw contract(); })();
    const schemaVersion = asNumber(record.schemaVersion, 1, 4_294_967_295);
    const descriptor = Object.values(this.#module.events).find((candidate) => candidate.messageType === messageType) ??
      Object.values(this.#module.signals).find((candidate) => candidate.messageType === messageType);
    if (!descriptor || descriptor.delivery === "strict_input") throw contract();
    if (schemaVersion !== descriptor.schemaVersion) throw new CrxError(ErrorKind.UpgradeRequired);
    const payload = (descriptor.codec as PluginCodec).decodeValue(descriptor.schema, record.payload as JsonValue);
    const meta: RealtimeMessageMeta = { messageType, schemaVersion, snapshot: null, recovery: null, event: null };
    this.#emit(messageType, payload, meta, descriptor.delivery === "latest_state");
  }

  /** Host event payload'ını descriptor ile doğrular ve listener'lara yollar. */
  emitMessage(descriptor: PluginMessageDescriptor, wire: JsonValue): void {
    validateListenerDescriptor(this.#module, descriptor);
    const payload = (descriptor.codec as PluginCodec).decodeValue(descriptor.schema, wire);
    const meta: RealtimeMessageMeta = { messageType: descriptor.messageType, schemaVersion: descriptor.schemaVersion, snapshot: null, recovery: null, event: null };
    this.#emit(descriptor.messageType, payload, meta, descriptor.delivery === "latest_state");
  }

  /** Durable recovery bariyerini ve plugin-wide actor projection'ını uygular. */
  acceptDurableRecovery(recovery: DurableRecoveryFrame, snapshot: JsonValue | null): void {
    if (this.#state === "stale") throw disposed();
    if (recovery.coveredEventIds.length > 4_096) throw contract();
    if (new Set(recovery.coveredEventIds).size !== recovery.coveredEventIds.length) throw contract();
    // PostgreSQL recovery snapshot'ı plugin record projection'ıdır; module'ın
    // ephemeral state schema'sı ile decode edilmez. İki yüzey ayrı doğrulanır.
    const recoverySnapshot = parseRecoverySnapshot(snapshot, this.#module.pluginId);
    const recoveryMeta: RealtimeRecoveryMeta = Object.freeze({
      cursor: recovery.cursor,
      barrierSequence: recovery.barrierSequence,
      coveredEventIds: Object.freeze([...recovery.coveredEventIds]),
      snapshot: recoverySnapshot,
    });
    this.#durableRecoveryObserved = true;
    this.#awaitingDurableRecovery = false;
    this.#cursor = recovery.cursor;
    this.#recovery = recoveryMeta;
    this.#recoveryBarrier = recovery.barrierSequence;
    this.#durableStream = null;
    this.#durableSequence = recovery.barrierSequence;
    this.#coveredEventIds.clear();
    for (const eventId of recovery.coveredEventIds) {
      this.#coveredEventIds.add(eventId);
      this.#rememberEventId(eventId);
    }
    this.#state = "live";
    this.#fullResyncAttempted = false;
    this.#settleRecovery();
    this.#owner.subscriptionBecameReady();
  }

  /** Sıralı durable event'i dedup edip actor-bound cursor ile bildirir. */
  acceptDurableEvent(frame: DurableEventFrame): void {
    if (this.#state === "stale") throw disposed();
    const descriptor = Object.values(this.#module.events).find((candidate) => candidate.messageType === frame.messageType) ??
      Object.values(this.#module.signals).find((candidate) => candidate.messageType === frame.messageType);
    if (!descriptor || descriptor.delivery === "strict_input") throw contract();
    if (frame.schemaVersion !== descriptor.schemaVersion) throw new CrxError(ErrorKind.UpgradeRequired);
    if (this.#seenEventIds.has(frame.eventId)) return;
    if (this.#durableStream !== null && this.#durableStream !== frame.streamId) {
      this.markRecovering();
      this.#owner.requestFullResync(this);
      return;
    }
    if (this.#durableStream === null) this.#durableStream = frame.streamId;
    // The durable stream is plugin-wide, but the host forwards only the message
    // types this module declares (Open Play CHG-0456). Skipped sequence numbers are
    // other modules' events, not a gap: ordering is enforced by monotonic sequence
    // and event-id dedup, never by contiguity.
    if (this.#durableSequence !== null && frame.sequence <= this.#durableSequence) {
      this.#rememberEventId(frame.eventId);
      return;
    }
    if (this.#recoveryBarrier !== null && frame.sequence <= this.#recoveryBarrier) {
      this.#cursor = frame.cursor;
      this.#rememberEventId(frame.eventId);
      return;
    }
    const payload = (descriptor.codec as PluginCodec).decodeValue(descriptor.schema, frame.payload);
    this.#durableSequence = frame.sequence;
    this.#cursor = frame.cursor;
    this.#rememberEventId(frame.eventId);
    const event: RealtimeEventMeta = Object.freeze({ streamId: frame.streamId, sequence: frame.sequence, eventId: frame.eventId, cursor: frame.cursor });
    const meta: RealtimeMessageMeta = { messageType: frame.messageType, schemaVersion: frame.schemaVersion, snapshot: null, recovery: null, event };
    // Durable events are individually ordered/replayed records. They must not
    // pass through latest-state coalescing, even when a generated descriptor
    // happens to share that delivery label.
    this.#notify(frame.messageType, payload, meta);
    if (this.#state === "recovering" && !this.#awaitingDurableRecovery) {
      this.#state = "live";
      this.#settleRecovery();
    }
    if (!this.#awaitingDurableRecovery) this.#owner.subscriptionBecameReady();
  }

  #rememberEventId(eventId: string): void {
    if (this.#seenEventIds.size >= 8_192) {
      const oldest = this.#seenEventIds.values().next().value;
      if (typeof oldest === "string") this.#seenEventIds.delete(oldest);
    }
    this.#seenEventIds.add(eventId);
  }

  #findDescriptor(messageType: string): PluginMessageDescriptor | undefined {
    if (this.#module.state?.messageType === messageType) return this.#module.state;
    for (const descriptor of Object.values(this.#module.events)) if (descriptor.messageType === messageType) return descriptor;
    for (const descriptor of Object.values(this.#module.signals)) if (descriptor.messageType === messageType) return descriptor;
    return undefined;
  }

  #emit(messageType: string, payload: unknown, meta: RealtimeMessageMeta, latest: boolean): void {
    if (latest) {
      // Shared scene audiences carry several independent player resources through
      // one module/message stream. Coalesce each resource independently; otherwise
      // a same-tick snapshot for player B would erase player A before delivery.
      const resourceId = meta.snapshot?.resourceId;
      const key = resourceId === undefined ? messageType : `${messageType}\u0000${resourceId}`;
      this.#latest.set(key, { messageType, payload, meta });
      if (!this.#flushScheduled) { this.#flushScheduled = true; queueMicrotask(() => this.#flushLatest()); }
      return;
    }
    this.#notify(messageType, payload, meta);
  }

  #flushLatest(): void {
    this.#flushScheduled = false;
    for (const [key, item] of this.#latest) { this.#latest.delete(key); this.#notify(item.messageType, item.payload, item.meta); }
  }

  #notify(messageType: string, payload: unknown, meta: RealtimeMessageMeta): void {
    const listeners = this.#listeners.get(messageType);
    if (!listeners) return;
    for (const listener of [...listeners]) { try { listener(payload, meta); } catch { /* slow/bozuk UI listener socket'i düşürmez */ } }
  }
}

function parseAckStatus(value: unknown): RealtimeAckStatus {
  if (value === RealtimeAckStatus.Applied || value === RealtimeAckStatus.Replayed || value === RealtimeAckStatus.Stale || value === RealtimeAckStatus.Mismatch || value === RealtimeAckStatus.ResyncRequired) return value;
  throw contract();
}

function parseErrorCode(value: unknown): RealtimeErrorCode {
  if (value === RealtimeErrorCode.UnexpectedFrame || value === RealtimeErrorCode.UnsupportedProtocol || value === RealtimeErrorCode.InvalidPayload || value === RealtimeErrorCode.AuthenticationFailed || value === RealtimeErrorCode.PermissionDenied || value === RealtimeErrorCode.PayloadTooLarge || value === RealtimeErrorCode.CapacityExceeded || value === RealtimeErrorCode.Unavailable || value === RealtimeErrorCode.ResyncRequired) return value;
  throw contract();
}

/** The reason an error of the server is reported with. */
const SERVER_ERROR_REASONS: Readonly<Record<RealtimeErrorCode, string>> = {
  [RealtimeErrorCode.UnexpectedFrame]: "unexpected_frame",
  [RealtimeErrorCode.UnsupportedProtocol]: "unsupported_protocol",
  [RealtimeErrorCode.InvalidPayload]: "invalid_payload",
  [RealtimeErrorCode.AuthenticationFailed]: "authentication_failed",
  [RealtimeErrorCode.PermissionDenied]: "permission_denied",
  [RealtimeErrorCode.PayloadTooLarge]: "payload_too_large",
  [RealtimeErrorCode.CapacityExceeded]: "capacity_exceeded",
  [RealtimeErrorCode.Unavailable]: "unavailable",
  [RealtimeErrorCode.ResyncRequired]: "resync_required",
};

function errorForCode(code: RealtimeErrorCode, operation?: string): CrxError {
  const options = { reason: SERVER_ERROR_REASONS[code], ...(operation === undefined ? {} : { operation }) };
  switch (code) {
    case RealtimeErrorCode.AuthenticationFailed:
    case RealtimeErrorCode.PermissionDenied: return new CrxError(ErrorKind.Auth, null, 0, options);
    case RealtimeErrorCode.UnsupportedProtocol: return new CrxError(ErrorKind.UpgradeRequired, null, 0, options);
    case RealtimeErrorCode.PayloadTooLarge: return new CrxError(ErrorKind.Contract, null, 0, options);
    case RealtimeErrorCode.CapacityExceeded: return new CrxError(ErrorKind.Backpressure, null, 0, options);
    case RealtimeErrorCode.UnexpectedFrame:
    case RealtimeErrorCode.InvalidPayload:
    case RealtimeErrorCode.Unavailable:
    case RealtimeErrorCode.ResyncRequired: return new CrxError(ErrorKind.Realtime, null, 0, options);
  }
}
