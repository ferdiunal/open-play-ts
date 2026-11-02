/**
 * Oyuncu mağazası (SPEC-0222 T1.8): oyuncunun görebildiği vitrinleri okur ve kendi oturumuyla ürün satın alır.
 *
 * **Neden var:** Oyun, mağaza ekranını operatörün panelden yönettiği vitrin ve ürünlerden çizer (görsel, fiyat, stok, rozet, 3D model) ve oyuncunun
 * satın almasını tek çağrıyla yapar. Kimlik yalnız çerez oturumundan gelir: gövdede oyuncu kimliği ya da fiyat YOKTUR; fiyatı sunucu ürünün güncel
 * sürümünden yeniden hesaplar ve oyuncunun gördüğü sürüm `expectedVersion` ile geri gönderilir (uyuşmazlık yan etkiden önce `listing_changed`).
 * **Kapsam:** tipler, katı çözücüler (bilinmeyen ödeme türü/rozet/biçimsiz görsel adresi sözleşme ihlalidir), `createPlayerStore`, tipli satın alma
 * hata kodları (`StoreBuyErrorCode`, `storeBuyErrorCode`).
 * **Sözleşme:** Tutarlar en küçük birimdedir ve HER ZAMAN `bigint`'tir (float yok); gösterim `displayDecimals` ile tamsayıdan metne çevrilir. Görsel adresleri
 * `/v1/assets/{sha256}?env={ortam}` biçimindedir ve istemcinin API kökene göre mutlaklaştırılır; başka kaynaklı adres reddedilir. `buy` `Idempotency-Key` taşır:
 * verilmezse SDK çağrı başına BİR anahtar üretir ve CSRF yeniden gönderiminde aynısını kullanır; aynı anahtar + aynı gövde sunucuda `replayed: true` verir.
 */
import { contractError, CrxError } from "./error.js";
import { asIdempotencyKey, newIdempotencyKey } from "./ids.js";
import { dataRecord, type JsonValue } from "./json.js";
import { decodeCatalogModel, safeText, type CatalogModel } from "./catalog.js";

/** Ürün rozeti (sunucu `StoreBadge` ile birebir). */
export type StoreBadge = "new" | "sale" | "limited" | "popular";
/** Ödeme yönü: oyun parası ya da gerçek para (uygulama içi ürün; bu uçla satın alınamaz). */
export type StorePaymentKind = "currency" | "iap";

/** Oyun parasıyla satılan ürünün fiyat görünümü. */
export interface StorePrice {
  /** Para biriminin anahtarı. */ readonly currencyKey: string;
  /** Para biriminin görünen adı. */ readonly currencyName: string;
  /** En küçük birimde tutar (`bigint`; float yok). */ readonly amount: bigint;
  /** Kuruş hanesi, 0..=4: gösterim `amount / 10^displayDecimals` tamsayıdan metne çevrilerek yapılır. */ readonly displayDecimals: number;
  /** Para birimi ikonu (mutlak adres); yoksa `null`. */ readonly iconUrl: string | null;
}
/** Ürünün verdiği eşya. */
export interface StoreItem {
  /** Eşya tanımı anahtarı. */ readonly key: string;
  /** Görünen ad. */ readonly name: string;
}
/** Vitrindeki bir ürün; zengin alanlar sunucu göndermediyse `null`'dır (yalnız ekleme). */
export interface StoreListing {
  /** Ürün kimliği (UUID). */ readonly id: string;
  /** Ödeme yönü. */ readonly paymentKind: StorePaymentKind;
  /** Ürünün güncel sürümü: `buy`'a `expectedVersion` olarak verilir; yoksa `null`. */ readonly version: bigint | null;
  /** Kart başlığı (ürün başlığı yoksa eşya adı); yoksa `null`. */ readonly title: string | null;
  /** Kart açıklaması. */ readonly description: string | null;
  /** Rozet. */ readonly badge: StoreBadge | null;
  /** Büyük görsel (mutlak adres). */ readonly imageUrl: string | null;
  /** Küçük resim (mutlak adres; en×boy ≤ 512). */ readonly thumbnailUrl: string | null;
  /** Fiyat; uygulama içi üründe `null`. */ readonly price: StorePrice | null;
  /** Verilen eşya; uygulama içi üründe `null`. */ readonly item: StoreItem | null;
  /** Eşyanın yayınlanmış 3B modeli (adresi `catalog.modelUrl` ile mutlaklaşır); yoksa `null`. */ readonly model: CatalogModel | null;
  /** Ürün başı stoktan kalan adet; sınırsız stokta `null`. */ readonly stockRemaining: bigint | null;
  /** Oyuncu başı limitten bu oyuncunun kalan adedi; sınırsızsa `null`. */ readonly remaining: bigint | null;
}
/** Bir vitrin ve görünür ürünleri. */
export interface StorePage {
  /** Vitrin kimliği. */ readonly id: string;
  /** Vitrin anahtarı (`catalog({ page })` süzgeci). */ readonly key: string;
  /** Başlık. */ readonly title: string;
  /** Açıklama; yoksa `null`. */ readonly description: string | null;
  /** Afiş (mutlak adres); yoksa `null`. */ readonly bannerUrl: string | null;
  /** Oyuncuya görünen ürünler. */ readonly listings: readonly StoreListing[];
}
/** Oyuncunun görünür mağaza kataloğu. */
export interface StoreCatalog {
  /** Katalog sürümü. */ readonly version: bigint;
  /** Görünür vitrinler. */ readonly pages: readonly StorePage[];
}
/** Satın almanın sonucu. */
export interface StoreBuyResult {
  /** Rezervasyon kimliği. */ readonly reservationId: string;
  /** Ödeme (defter) başvurusu. */ readonly paymentReference: string;
  /** Verilen eşya örneklerinin kimlikleri. */ readonly itemInstanceIds: readonly string[];
  /** İşlem sonrası bakiye (en küçük birim, `bigint`). */ readonly balanceAfter: bigint;
  /** Aynı anahtar + aynı gövdeyle tekrarlandıysa `true` (ikinci tahsilat yok). */ readonly replayed: boolean;
}

/** Ortak istek seçenekleri. */
export interface StoreRequestOptions {
  /** İptal. */ readonly signal?: AbortSignal;
  /** Toplam süre sınırı (ms). */ readonly timeoutMs?: number;
}
/** `catalog` seçenekleri. */
export interface StoreCatalogOptions extends StoreRequestOptions {
  /** Yalnız bu anahtarlı vitrini getirir; görünmeyen/bilinmeyen anahtar 404 `CrxError`'dır. */ readonly page?: string;
}
/** `buy` seçenekleri. */
export interface StoreBuyOptions extends StoreRequestOptions {
  /** Oyuncunun gördüğü ürün sürümü (`StoreListing.version`); güncel değilse 409 `listing_changed`. */ readonly expectedVersion: bigint | number;
  /** Adet (1..=int32; varsayılan 1). */ readonly quantity?: number;
  /** `Idempotency-Key` (1..=200 yazdırılabilir ASCII); verilmezse çağrı başına üretilir. */ readonly idempotencyKey?: string;
}

/** Tipli satın alma ret kodları (sunucu hata gövdesindeki `code`; `CrxError.code` ile eşleşir). */
export const StoreBuyErrorCode = {
  /** Ürün stoğu tükendi (422). */ OutOfStock: "out_of_stock",
  /** Oyuncu başı limit doldu (422). */ LimitReached: "limit_reached",
  /** Bakiye yetersiz (422). */ InsufficientFunds: "insufficient_funds",
  /** Ürün oyuncu bakmaya başladıktan sonra değişti (409): kataloğu yenileyin. */ ListingChanged: "listing_changed",
  /** Ürün bu oyuncuya görünmüyor ya da yok (404). */ NotVisible: "not_visible",
  /** Envanter dolu (422); işlem tamamen geri alınır. */ InventoryFull: "inventory_full",
} as const;
export type StoreBuyErrorCode = (typeof StoreBuyErrorCode)[keyof typeof StoreBuyErrorCode];

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.values(StoreBuyErrorCode));

/**
 * Bir hatanın tipli satın alma ret kodunu verir.
 *
 * **Neden yazıldı:** Oyun ekranı her ret için ayrı mesaj gösterir ("Stok tükendi", "Fiyat değişti"); bilinmeyen yeni kod genel `CrxError` olarak kalır ve
 * `null` döner (sessizce bilinen bir koda çevrilmez).
 *
 * # Parametreler
 * - `error: unknown` — `buy`'ın attığı hata
 *
 * # Dönüş
 * - `StoreBuyErrorCode | null` — bilinen kod ya da `null` (başka tür hata, kodsuz hata, bilinmeyen kod)
 */
export function storeBuyErrorCode(error: unknown): StoreBuyErrorCode | null {
  if (!(error instanceof CrxError)) return null;
  const code = error.code;
  return typeof code === "string" && KNOWN_CODES.has(code) ? (code as StoreBuyErrorCode) : null;
}

/** Mağaza yüzeyinin altındaki taşıma (`PlayerClient` çerez oturumuyla uygular). */
export interface StoreTransport {
  /** Göreli yolu API köküne göre mutlak adrese çevirir. */
  resolve(path: string): string;
  /** `GET` (çerez oturumu); çözülmüş JSON gövdesini döner. */
  get(path: string, options: StoreRequestOptions): Promise<unknown>;
  /** CSRF'li `POST`; `headers` ek başlıklardır (`Idempotency-Key`); çözülmüş JSON gövdesini döner. */
  post(path: string, body: JsonValue, headers: Record<string, string>, options: StoreRequestOptions): Promise<unknown>;
}

/** Oyuncu mağaza yüzeyi (`PlayerClient.store`). */
export interface PlayerStore {
  /**
   * Oyuncunun görebildiği vitrinleri okur (`GET /v1/store/pages[?page=]`).
   *
   * # Hatalar
   * - `CrxError(Contract)` — yanıt biçimi beklenenden farklı ya da `page` geçersiz (ağa çıkılmaz)
   * - `CrxError(Auth|Http|Network|Timeout|Cancelled)` — oturum yok (401), vitrin yok (404) ve taşıma hataları
   */
  catalog(options?: StoreCatalogOptions): Promise<StoreCatalog>;
  /**
   * Oyuncunun kendi oturumuyla ürün satın alır (`POST /v1/player/store/listings/{id}/buy`).
   *
   * **Kullanım:** `expectedVersion` olarak oyuncunun gördüğü `StoreListing.version` verilir. Anahtar verilmezse SDK üretir; ağ kopması sonrası kullanıcı
   * yeniden denerken AYNI `idempotencyKey` verilmelidir (ikinci tahsilat olmaz, `replayed: true` döner).
   *
   * # Hatalar
   * - `CrxError(Contract)` — geçersiz girdi (ağa çıkılmaz) ya da beklenmeyen yanıt
   * - `CrxError(Http)` — `storeBuyErrorCode(error)` ile ayrışan retler: `not_visible` 404, `listing_changed` 409, `out_of_stock` / `limit_reached` /
   *   `insufficient_funds` / `inventory_full` 422; diğer kodlar genel kalır
   */
  buy(listingId: string, options: StoreBuyOptions): Promise<StoreBuyResult>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASSET_PATH = /^\/v1\/assets\/[0-9a-f]{64}\?env=[0-9a-f-]{36}$/;
const PAGE_KEY = /^[^\u0000-\u001f\u007f]{1,256}$/;
const MAX_I64 = (1n << 63n) - 1n;
const MAX_I32 = 2_147_483_647;
const BADGES: ReadonlySet<string> = new Set(["new", "sale", "limited", "popular"]);
const MAX_PAGES = 256;
const MAX_LISTINGS = 4096;

/** Tamsayıyı `bigint` olarak çözer (`bigint` ya da güvenli tamsayı `number`); ondalık ve sınır dışı değer sözleşme ihlalidir. */
function bigintOf(value: unknown, minimum: bigint, maximum: bigint = MAX_I64): bigint {
  let result: bigint;
  if (typeof value === "bigint") result = value;
  else if (typeof value === "number" && Number.isSafeInteger(value)) result = BigInt(value);
  else throw contractError();
  if (result < minimum || result > maximum) throw contractError();
  return result;
}
function optionalBigint(value: unknown, minimum: bigint): bigint | null {
  return value === undefined || value === null ? null : bigintOf(value, minimum);
}
function optionalText(value: unknown, maximum: number): string | null {
  return value === undefined || value === null ? null : safeText(value, maximum);
}
function uuid(value: unknown): string {
  const text = safeText(value, 36);
  if (!UUID.test(text)) throw contractError();
  return text;
}

function decodePrice(value: unknown, absolute: (path: unknown) => string | null): StorePrice | null {
  if (value === undefined || value === null) return null;
  const price = dataRecord(value);
  const decimals = bigintOf(price.display_decimals, 0n, 4n);
  return {
    currencyKey: safeText(price.currency_key, 256),
    currencyName: safeText(price.currency_name, 1024),
    amount: bigintOf(price.amount, 0n),
    displayDecimals: Number(decimals),
    iconUrl: absolute(price.icon_url),
  };
}

function decodeListing(value: unknown, absolute: (path: unknown) => string | null): StoreListing {
  const listing = dataRecord(value);
  const payment = dataRecord(listing.payment);
  if (payment.kind !== "currency" && payment.kind !== "iap") throw contractError();
  const badge = listing.badge;
  if (badge !== undefined && badge !== null && (typeof badge !== "string" || !BADGES.has(badge))) throw contractError();
  const item = listing.item === undefined || listing.item === null ? null : dataRecord(listing.item);
  return {
    id: uuid(listing.id),
    paymentKind: payment.kind,
    version: optionalBigint(listing.version, 0n),
    title: optionalText(listing.title, 1024),
    description: optionalText(listing.description, 65_536),
    badge: typeof badge === "string" ? (badge as StoreBadge) : null,
    imageUrl: absolute(listing.image_url),
    thumbnailUrl: absolute(listing.thumbnail_url),
    price: decodePrice(listing.price, absolute),
    item: item === null ? null : { key: safeText(item.key, 256), name: safeText(item.name, 1024) },
    model: decodeCatalogModel(listing.model),
    stockRemaining: optionalBigint(listing.stock_remaining, 0n),
    remaining: optionalBigint(listing.remaining, 0n),
  };
}

function decodeCatalog(body: unknown, absolute: (path: unknown) => string | null): StoreCatalog {
  const record = dataRecord(body);
  if (!Array.isArray(record.pages) || record.pages.length > MAX_PAGES) throw contractError();
  const pages = (record.pages as unknown[]).map((raw): StorePage => {
    const page = dataRecord(raw);
    if (!Array.isArray(page.listings) || page.listings.length > MAX_LISTINGS) throw contractError();
    return {
      id: uuid(page.id),
      key: safeText(page.key, 256),
      title: safeText(page.title, 1024),
      description: optionalText(page.description, 65_536),
      bannerUrl: absolute(page.banner_url),
      listings: (page.listings as unknown[]).map((listing) => decodeListing(listing, absolute)),
    };
  });
  return { version: bigintOf(record.version, 0n), pages };
}

function decodeBuy(body: unknown): StoreBuyResult {
  const record = dataRecord(body);
  if (!Array.isArray(record.item_instance_ids) || record.item_instance_ids.length > 4096 || typeof record.replayed !== "boolean") throw contractError();
  return {
    reservationId: uuid(record.reservation_id),
    paymentReference: uuid(record.payment_reference),
    itemInstanceIds: (record.item_instance_ids as unknown[]).map(uuid),
    balanceAfter: bigintOf(record.balance_after, -MAX_I64 - 1n),
    replayed: record.replayed,
  };
}

/**
 * Oyuncu mağaza yüzeyini kurar.
 *
 * # Parametreler
 * - `transport: StoreTransport` — çerez oturumuyla GET ve CSRF'li POST
 *
 * # Dönüş
 * - `PlayerStore` — `catalog` ve `buy`
 */
export function createPlayerStore(transport: StoreTransport): PlayerStore {
  /** Görsel adresini doğrular ve API köküne göre mutlaklaştırır (başka kaynak/biçim reddedilir); yoksa `null`. */
  const absolute = (path: unknown): string | null => {
    if (path === undefined || path === null) return null;
    if (typeof path !== "string" || !ASSET_PATH.test(path)) throw contractError();
    return transport.resolve(path);
  };
  return {
    async catalog(options: StoreCatalogOptions = {}): Promise<StoreCatalog> {
      let path = "/v1/store/pages";
      if (options.page !== undefined) {
        if (typeof options.page !== "string" || !PAGE_KEY.test(options.page)) throw contractError();
        path += `?page=${encodeURIComponent(options.page)}`;
      }
      const { signal, timeoutMs } = options;
      return decodeCatalog(await transport.get(path, { ...(signal === undefined ? {} : { signal }), ...(timeoutMs === undefined ? {} : { timeoutMs }) }), absolute);
    },
    async buy(listingId: string, options: StoreBuyOptions): Promise<StoreBuyResult> {
      if (typeof listingId !== "string" || !UUID.test(listingId)) throw contractError();
      const expected = options?.expectedVersion;
      if (!(typeof expected === "bigint" ? expected >= 0n && expected <= MAX_I64 : typeof expected === "number" && Number.isSafeInteger(expected) && expected >= 0)) throw contractError();
      const quantity = options.quantity ?? 1;
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > MAX_I32) throw contractError();
      let key: string;
      try {
        key = options.idempotencyKey === undefined ? newIdempotencyKey() : asIdempotencyKey(options.idempotencyKey);
      } catch {
        throw contractError();
      }
      if (key.length > 200) throw contractError();
      const { signal, timeoutMs } = options;
      const body = await transport.post(
        `/v1/player/store/listings/${listingId}/buy`,
        { quantity, expected_version: expected },
        { "Idempotency-Key": key },
        { ...(signal === undefined ? {} : { signal }), ...(timeoutMs === undefined ? {} : { timeoutMs }) },
      );
      return decodeBuy(body);
    },
  };
}
