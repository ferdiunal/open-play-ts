import { CrxError, StoreBuyErrorCode, storeBuyErrorCode, type PlayerClient, type StoreListing } from "@ferdiunal/open-play-ts";

/** Mağaza ekranının satın alma sonucu: oyuncuya gösterilecek düz metin. */
export interface StoreBuyOutcome {
  readonly ok: boolean;
  readonly message: string;
}

/** `1250,00 Altın` gibi görünen fiyat: en küçük birimdeki `bigint` tutardan YALNIZ tamsayı/dize işlemiyle kurulur (float yok). */
export function priceText(listing: StoreListing): string {
  const price = listing.price;
  if (price === null) return "Gerçek para";
  const digits = price.amount.toString().padStart(price.displayDecimals + 1, "0");
  const whole = digits.slice(0, digits.length - price.displayDecimals);
  const fraction = price.displayDecimals === 0 ? "" : `,${digits.slice(digits.length - price.displayDecimals)}`;
  return `${whole}${fraction} ${price.currencyName}`;
}

/**
 * Garaj vitrinini okur ve ilk ürünü satın alır.
 *
 * Oyuncunun gördüğü sürüm `expectedVersion` olarak gider: fiyat o arada değiştiyse sunucu ürünü satmaz (409 `listing_changed`) ve oyun kataloğu yeniler.
 * Aynı `idempotencyKey` ile yeniden deneme ikinci tahsilat yapmaz (`replayed: true`).
 */
export async function buyFirstGarageItem(player: PlayerClient, idempotencyKey: string): Promise<StoreBuyOutcome> {
  const catalog = await player.store.catalog({ page: "garaj" });
  const listing = catalog.pages[0]?.listings[0];
  if (listing === undefined || listing.version === null) return { ok: false, message: "Vitrinde satın alınabilir ürün yok." };
  try {
    const result = await player.store.buy(listing.id, { expectedVersion: listing.version, quantity: 1, idempotencyKey });
    return { ok: true, message: `${listing.title ?? listing.item?.name ?? "Ürün"} alındı (${priceText(listing)}). Kalan bakiye: ${result.balanceAfter}.` };
  } catch (error: unknown) {
    switch (storeBuyErrorCode(error)) {
      case StoreBuyErrorCode.OutOfStock: return { ok: false, message: "Stok tükendi." };
      case StoreBuyErrorCode.LimitReached: return { ok: false, message: "Bu üründen alabileceğiniz en çok adede ulaştınız." };
      case StoreBuyErrorCode.InsufficientFunds: return { ok: false, message: "Bakiyeniz yetmiyor." };
      case StoreBuyErrorCode.ListingChanged: return { ok: false, message: "Ürün değişti. Mağazayı yenileyin." };
      case StoreBuyErrorCode.NotVisible: return { ok: false, message: "Bu ürün artık satışta değil." };
      case StoreBuyErrorCode.InventoryFull: return { ok: false, message: "Envanteriniz dolu." };
      default:
        if (error instanceof CrxError) return { ok: false, message: "Satın alma tamamlanamadı. Biraz sonra yeniden deneyin." };
        throw error;
    }
  }
}
