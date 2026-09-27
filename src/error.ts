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
  /** Journal veya browser koordinasyon katmanı kullanılamıyor. */ Storage = "storage",
  /** Realtime soket/protokol yaşam döngüsü hatası. */ Realtime = "realtime",
  /** Kuyruk/buffer kapasitesi dolu; sessiz drop yapılmadı. */ Backpressure = "backpressure",
  /** Plugin schema/protocol pin'i host ile uyuşmuyor. */ UpgradeRequired = "upgrade_required",
  /** Backend capability henüz bu SDK tüketicisine sunulmuyor. */ CapabilityUnavailable = "capability_unavailable",
  /** Client dispose edildi; yeni iş başlatılamaz. */ Disposed = "disposed",
  /** Scope veya session generation değişti; eski iş fence edildi. */ ScopeChanged = "scope_changed",
}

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
  /** Ham kullanıcı/sunucu metni kabul etmeyen sabit mesaj. */
  constructor(kind: ErrorKind, status: number | null = null, attempts = 0, options: CrxErrorOptions = {}) {
    super(`Character Runtime SDK: ${kind}${status === null ? "" : ` (${status})`}`);
    this.name = "CrxError"; this.kind = kind; this.status = status; this.attempts = attempts;
    this.code = safeMetadata(options.code);
    this.operation = safeMetadata(options.operation);
    this.deliveryState = options.deliveryState ?? null;
    this.reference = safeMetadata(options.reference);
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
    };
  }
}
/** Ham throw değerini dışarı taşımayan sözleşme reddi. */
export function contractError(): CrxError { return new CrxError(ErrorKind.Contract); }

/** Hata metadata'sını URL/credential/ham body taşımayacak şekilde daraltır. */
function safeMetadata(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return /^[A-Za-z0-9._:-]{1,128}$/.test(value) ? value : null;
}
