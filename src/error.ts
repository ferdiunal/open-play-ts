/** SDK hata sınırı: ham HTTP gövdesi, credential, URL ve fetch cause'u taşınmaz. */
export enum ErrorKind {
  /** API hata status'u. */ Http = "http",
  /** Bağlantı koptu; mutasyon uygulanmış olabilir. */ Network = "network",
  /** Toplam deadline doldu. */ Timeout = "timeout",
  /** Çağıran iptal etti. */ Cancelled = "cancelled",
  /** Girdi/yanıt pinli sözleşmeye uymuyor. */ Contract = "contract",
  /** Güvensiz/bozuk ayar. */ Configuration = "configuration",
  /** Cursor döngüsü veya sayfa limiti. */ Pagination = "pagination",
  /** Pin/üretim/dosya reddi. */ Codegen = "codegen",
  /** Oyuncu oturumu yeniden doğrulama istiyor. */ Auth = "auth",
  /** Ağ cevabı gelmeden önce sunucu commit etmiş olabilir. */ UnknownOutcome = "unknown_outcome",
  /** Journal, browser koordinasyon katmanı ya da OAuth bağ deposu (`sessionStorage`) kullanılamıyor. */ Storage = "storage",
  /** Realtime soket/protokol yaşam döngüsü hatası. */ Realtime = "realtime",
  /** Kuyruk/buffer kapasitesi dolu; sessiz drop yapılmadı. */ Backpressure = "backpressure",
  /** Plugin schema/protocol pin'i host ile uyuşmuyor. */ UpgradeRequired = "upgrade_required",
  /** Backend capability henüz bu SDK tüketicisine sunulmuyor. */ CapabilityUnavailable = "capability_unavailable",
  /** Client dispose edildi; yeni iş başlatılamaz. */ Disposed = "disposed",
  /** Scope veya session generation değişti; eski iş fence edildi. */ ScopeChanged = "scope_changed",
}

/**
 * Sunucunun banlı hesap için JSON hata zarfında döndürdüğü makine kodu (SPEC-0372, Open Play SPEC-0159 K9b).
 *
 * **Neden yazıldı:** Banlı oyuncunun girişi HTTP 403 + `{ "code": "account_banned" }` ile reddedilir;
 * SDK bunu genel `Auth` reddinden ayırıp `banned` oturum durumuna eşler ve yeni misafir açmaz.
 * Tüketici `error.code === ACCOUNT_BANNED_CODE` ile aynı ayrımı yapar; string literal dağılmaz.
 */
export const ACCOUNT_BANNED_CODE = "account_banned";

/** Command/realtime hatasına eklenebilen, log'a güvenle taşınabilir metadata. */
export interface CrxErrorOptions {
  /** Backend'in redacted machine code'u; ham gövde değildir. */
  readonly code?: string | null;
  /** Mantıksal işlem kimliği; credential veya URL içermez. */
  readonly operation?: string | null;
  /** Durable command teslim durumu. */
  readonly deliveryState?: "notSent" | "prepared" | "sending" | "confirmed" | "rejected" | "uncertain" | null;
  /** Backend sonuç referansı; secret içeremez. */
  readonly reference?: string | null;
  /** Backend'in redacted ret nedeni (örn. plugin `reason`); ham mesaj değildir. */
  readonly reason?: string | null;
  /** Sürüm çatışmasında (409 `version_conflict`) güncel sürüm: ondalık dize ya da yoksa `null`; yalnız rakam (en çok 19 hane) kabul edilir. */
  readonly conflictVersion?: string | null;
}
/** Uygulama status/kind ile karar verir; sırlar log'a sızmaz. */
export class CrxError extends Error {
  /** Sabit hata kategorisi. */ readonly kind: ErrorKind;
  /** Gerçek HTTP kodu; yerel/bağlantı hatasında null. */ readonly status: number | null;
  /** Gerçek HTTP deneme sayısı; gönderim öncesi 0. */ readonly attempts: number;
  /** Redaction sonrası machine code. */ readonly code: string | null;
  /** Güvenli operasyon etiketi. */ readonly operation: string | null;
  /** Durable teslim durumu. */ readonly deliveryState: CrxErrorOptions["deliveryState"];
  /** Secret içermeyen sonuç referansı. */ readonly reference: string | null;
  /** Redaction sonrası ret nedeni; yalnız güvenli metadata desenine uyarsa dolar. */ readonly reason: string | null;
  /** Sürüm çatışmasında güncel sürüm (ondalık dize); olmayan anahtarda ya da çatışma dışı hatada `null`. `toJSON`'a girmez; tipli karşılığı `PlayerDataConflict.currentVersion`'dır. */ readonly conflictVersion: string | null;
  /** Ham kullanıcı/sunucu metni kabul etmeyen sabit mesaj. */
  constructor(kind: ErrorKind, status: number | null = null, attempts = 0, options: CrxErrorOptions = {}) {
    super(`Character Runtime SDK: ${kind}${status === null ? "" : ` (${status})`}`);
    this.name = "CrxError"; this.kind = kind; this.status = status; this.attempts = attempts;
    this.code = safeMetadata(options.code);
    this.operation = safeMetadata(options.operation);
    this.deliveryState = options.deliveryState ?? null;
    this.reference = safeMetadata(options.reference);
    this.reason = safeMetadata(options.reason);
    this.conflictVersion = typeof options.conflictVersion === "string" && /^[0-9]{1,19}$/.test(options.conflictVersion) ? options.conflictVersion : null;
  }
  /** Güvenli JSON log yüzeyi; request/header/body/cause içermez. */
  toJSON(): {
    name: string;
    kind: ErrorKind;
    status: number | null;
    attempts: number;
    code: string | null;
    operation: string | null;
    deliveryState: CrxErrorOptions["deliveryState"];
    reference: string | null;
    reason: string | null;
  } {
    return {
      name: this.name,
      kind: this.kind,
      status: this.status,
      attempts: this.attempts,
      code: this.code,
      operation: this.operation,
      deliveryState: this.deliveryState,
      reference: this.reference,
      reason: this.reason,
    };
  }
}
/** Ham throw değerini dışarı taşımayan sözleşme reddi. */
export function contractError(): CrxError { return new CrxError(ErrorKind.Contract); }

/** Hata zarfından okunacak en büyük gövde; daha büyüğü okunmadan eski davranışa düşer. */
const MAX_ERROR_BODY_BYTES = 4096;

/**
 * Non-2xx JSON hata zarfından yalnız `code`, `reason` ve (oyuncu verisi sürüm çatışması için) `currentVersion` alanlarını çıkarır.
 *
 * **Neden yazıldı:** Open Play plugin ve REST hataları `{ code, message, reason, … }`
 * zarfı taşır; oyun ret nedenini (`insufficient_balance` gibi) ham gövdeyi
 * yüzeye çıkarmadan bilmelidir. `message` ve diğer alanlar okunur ama atılır.
 * **Kullanım:** Hata fırlatılmadan hemen önce, yanıt gövdesi başka yerde
 * tüketilmemişken çağrılır; değerler `CrxError` kurucusunda ayrıca desenle süzülür.
 *
 * # Parametreler
 * - `response: Response` — başarısız HTTP yanıtı; gövdesi bu çağrıda tüketilir veya iptal edilir.
 * - `signal: AbortSignal | undefined` — isteğin toplam deadline/iptal sinyali.
 *
 * # Dönüş
 * - `Pick<CrxErrorOptions, "code" | "reason" | "conflictVersion">` — gövde `application/json`, en çok 4 KiB ve
 *   nesne değilse ya da okunamazsa boş nesne (önceki davranış).
 */
export async function readErrorEnvelope(response: Response, signal?: AbortSignal): Promise<Pick<CrxErrorOptions, "code" | "reason" | "conflictVersion">> {
  const body = response.body;
  if (!body) return {};
  try {
    if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") throw new Error();
    const declared = response.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_ERROR_BODY_BYTES)) throw new Error();
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    let complete = false;
    try {
      while (true) {
        const chunk = await untilAborted(reader.read(), signal);
        if (chunk.done) { complete = true; text += decoder.decode(); break; }
        bytes += chunk.value.byteLength;
        if (bytes > MAX_ERROR_BODY_BYTES) throw new Error();
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally {
      if (!complete) void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const record = value as Record<string, unknown>;
    return {
      code: typeof record.code === "string" ? record.code : null,
      reason: typeof record.reason === "string" ? record.reason : null,
      conflictVersion: typeof record.currentVersion === "string" ? record.currentVersion : null,
    };
  } catch {
    void body.cancel().catch(() => undefined);
    return {};
  }
}

/** Gövde okumasını iptal sinyaline bağlar; sinyali yok sayan stream'de de bekleme biter. */
function untilAborted<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return operation;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(new Error());
    if (signal.aborted) { void operation.catch(() => undefined); abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)).catch(() => undefined);
  });
}

/** Hata metadata'sını URL/credential/ham body taşımayacak şekilde daraltır. */
function safeMetadata(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : null;
}
