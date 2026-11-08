/**
 * Test yardımcısı: jeton kipi (SPEC-0240) ve açılır pencere akışı testlerinin ortak sahte API'si.
 *
 * `*.test.mjs` değildir; test koşucusu bu dosyayı çalıştırmaz. Sahte `fetch` her isteği kaydeder (`method`, `path`,
 * `headers`, `credentials`, çözülmüş gövde) ve `routes` varsayılanları ezer; `routes` değeri `(request, count) => Response`
 * işlevidir, `count` o yola gelen istek sayısıdır (1'den başlar).
 */
import { fakeSessionStorage } from './fake-session-storage.mjs';

export const env = '00000000-0000-0000-0000-000000000001';
export const player = '00000000-0000-0000-0000-000000000002';
export const session = '00000000-0000-0000-0000-000000000003';
export const baseUrl = 'https://api.example.test/api';

/** JSON yanıtı üretir. */
export function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}

/** Sunucunun giriş yanıtı zarfı (`{player, tokens, is_new_player}`); `n` jeton nesli. */
export function envelope(n = 1) {
  return {
    player: { id: player, display_name: 'Pilot', email: null, email_verified: false, is_guest: true, image: null, created_at: '2026-11-08T00:00:00Z' },
    tokens: { session_token: `s-${n}`, refresh_token: `r-${n}`, access_token: `a-${n}`, expires_in_secs: 900 },
    is_new_player: false,
  };
}

/** `GET /v1/auth/session` yanıtı. */
export function sessionBody(extra = {}) {
  return { environment_id: env, player_id: player, session_id: session, is_guest: false, ...extra };
}

/** Bearer başlığını `Authorization` değerinden okur; yoksa `null`. */
export function bearerOf(request) {
  return request.headers.get('authorization');
}

/**
 * Open Play uçlarını taklit eden sahte `fetch`.
 *
 * - `routes`: `path -> (request, count) => Response`; yol eşleşmezse test düşer.
 * - Dönen `api.to(path)`: o yola gelen istekler; `api.requests`: hepsi, sırayla.
 */
export function createApi(routes = {}) {
  const requests = [];
  const api = {
    requests,
    to: (path) => requests.filter((entry) => entry.path === path),
    async fetch(url, options) {
      const parsed = new URL(url);
      const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined;
      const request = {
        url: parsed.href,
        host: parsed.host,
        method: options.method,
        path: parsed.pathname.replace(/^\/api/, ''),
        search: parsed.search,
        headers: options.headers,
        credentials: options.credentials,
        signal: options.signal,
        body,
      };
      requests.push(request);
      const handler = routes[request.path];
      if (!handler) throw new Error(`unexpected request ${request.method} ${request.path}`);
      return handler(request, requests.filter((entry) => entry.path === request.path).length);
    },
  };
  return api;
}

/** Jeton deposunu önceden dolduran sahte depo (`getItem`/`setItem`/`removeItem` + sayaçlar). */
export function tokenStorage(initial) {
  const storage = fakeSessionStorage();
  if (initial !== undefined) storage.map.set(initial.key, JSON.stringify({ session_token: initial.session, refresh_token: initial.refresh }));
  return storage;
}

/** Depodaki tek kaydı `{ session_token, refresh_token }` olarak okur; yoksa `undefined`. */
export function storedTokens(storage) {
  const [raw] = storage.map.values();
  return raw === undefined ? undefined : JSON.parse(raw);
}

/** `window` ve (isteğe bağlı) `localStorage` global'lerini geçici tanımlar; `body` bitince eski haline getirir. */
export async function withBrowser({ open, localStorage } = {}, body) {
  const saved = new Map();
  const define = (name, value) => {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  define('window', { open: open ?? (() => null) });
  if (localStorage !== undefined) define('localStorage', localStorage);
  try { return await body(); } finally {
    for (const [name, original] of saved) {
      if (original === undefined) delete globalThis[name];
      else Object.defineProperty(globalThis, name, original);
    }
  }
}
