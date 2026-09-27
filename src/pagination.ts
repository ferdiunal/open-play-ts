/** Son cursor'a kadar dolaşım; döngü/limit sessiz kısaltma değildir. */
import { CrxError, ErrorKind } from "./error.js";
import type { RequestOptions } from "./transport.js";
/** Sayfa başına istek ayarları + bütün iterator sayfa sınırı. */
export interface PaginationOptions extends RequestOptions {
  /** Varsayılan 1000; next_cursor kalırsa Pagination hatası. */ readonly maxPages?: number;
}
/**
 * Cursor'ı yorumlamadan dolaşır, çağıranın girdisini değiştirmez.
 * @param fetchPage Cursor → doğrulanmış sayfa yükleyicisi.
 * @param initial Başlangıç cursor'ı; yoksa ilk sayfa.
 * @param options Sayfa limiti/iptal.
 * @returns Lazy öğeler; tüketici break yapınca yeni istek yoktur.
 */
export async function* paginate<T>(fetchPage: (cursor: string | undefined) => Promise<{ readonly items: readonly T[]; readonly next_cursor: string | null }>, initial: string | undefined, options: PaginationOptions): AsyncGenerator<T> {
  const limit = options.maxPages ?? 1000;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100000) throw new CrxError(ErrorKind.Pagination);
  const seen = new Set<string>();
  let cursor = initial;
  if (cursor !== undefined) seen.add(cursor);
  for (let index = 0; index < limit; index++) {
    if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    const page = await fetchPage(cursor);
    for (const item of page.items) {
      if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled); yield item;
    }
    if (page.next_cursor === null) return;
    if (!page.next_cursor.length || seen.has(page.next_cursor)) throw new CrxError(ErrorKind.Pagination);
    seen.add(page.next_cursor); cursor = page.next_cursor;
  }
  throw new CrxError(ErrorKind.Pagination);
}
