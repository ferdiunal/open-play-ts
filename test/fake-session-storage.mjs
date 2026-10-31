/**
 * Test yardımcısı: tarayıcı `sessionStorage`'ını taklit eder (SPEC-0196 G10 bağ kaydı).
 *
 * Node'da `sessionStorage` ve `window` yoktur; SDK ortam deposunu yalnız pencere bağlamında kullanır,
 * bu yüzden `withSessionStorage` ikisini de geçici olarak tanımlar ve özgün tanımları geri koyar.
 * `*.test.mjs` değildir; test koşucusu bu dosyayı çalıştırmaz.
 */

/** Sayaçlı ve isteğe bağlı olarak hata fırlatan sahte depo. */
export function fakeSessionStorage() {
  const map = new Map();
  const calls = { get: 0, set: 0, remove: 0 };
  const failures = { get: false, set: false, remove: false };
  return {
    map,
    calls,
    failures,
    getItem(key) { calls.get += 1; if (failures.get) throw new Error('storage get blocked'); return map.get(key) ?? null; },
    setItem(key, value) { calls.set += 1; if (failures.set) throw new Error('storage quota exceeded'); map.set(key, String(value)); },
    removeItem(key) { calls.remove += 1; if (failures.remove) throw new Error('storage remove blocked'); map.delete(key); },
  };
}

/**
 * `sessionStorage` ve (isteğe bağlı) `window` global'lerini geçici tanımlar; `body` bitince eski haline getirir.
 *
 * - `storage`: `fakeSessionStorage()` çıktısı ya da `undefined` (depo hiç tanımlı değil).
 * - `window: false`: pencere bağlamı yok (SSR/Node taklidi); depo tanımlı olsa bile SDK kullanmamalıdır.
 */
export async function withSessionStorage(storage, body, { window = true } = {}) {
  const saved = new Map();
  const define = (name, descriptor) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, ...descriptor });
  };
  if (storage !== undefined) define('sessionStorage', { value: storage });
  if (window) define('window', { value: globalThis });
  try { return await body(); } finally {
    for (const [name, original] of saved) {
      if (original === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, original);
    }
  }
}
