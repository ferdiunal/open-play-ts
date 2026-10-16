# SPEC-0362 — Realtime ticket CSRF response-loss recovery

## Amaç

Önceki bir CSRF-korumalı mutation'ın sunucuda commit edilip yanıtının kaybolduğu
durumda, `RealtimeClient` ticket isteğinin stale CSRF grant'i nedeniyle aldığı
403'ü bir kez tazeleyip aynı ticket isteğini yeni grant ile tekrar denemesini
sağlamak.

## Bağlam

`PlayerClient` plugin mutation'larında response-loss sonrası CSRF grant'ini
origin lock altında yeniden alabilmektedir. Realtime ticket akışı yalnızca
mevcut grant'i okuduğu için sonraki `POST /v1/realtime/tickets` isteği 403 ile
sonlanmakta ve bağlantı gereksiz yere `reauthRequired` durumuna düşmektedir.

## Invariant'lar

- Ticket retry en fazla bir kez yapılır.
- Yalnızca HTTP 403 ve yapılandırılmış CSRF yenileme callback'i varken retry edilir.
- 401, diğer HTTP durumları, network/timeout ve ikinci 403 mevcut davranışla
  fail-closed kalır.
- Retry yeni ticket isteği üretir; socket veya auth frame'i stale ticket ile
  tekrar kullanılmaz.
- CSRF token'ı `PlayerClient` sınırında kalır; public session state'e taşınmaz.
- Mevcut bağımsız `RealtimeClient` kullanımı, refresh callback'i verilmediğinde
  değişmez.

## API / veri modeli taslağı

`RealtimeClientOptions` içine, stale grant sonrası güncel token sağlayan typed
`refreshCsrfToken?: () => Promise<string | undefined>` callback'i eklenir.
`PlayerClient` bu callback'i kendi lock-protected CSRF yenileme metoduna bağlar.
Ticket akışı callback sonucunu retry header'ında kullanır; sonuç `undefined`
ise mevcut `getCsrfToken` sağlayıcısından tekrar okur.

## Görev listesi

- [x] Realtime seçeneklerine refresh callback'i ve tek-denemelik ticket retry'si ekle.
- [x] PlayerClient wiring'ini mevcut CSRF lock/rotation akışına bağla.
- [x] Stale-CSRF sonrası ticket retry'sini ve sınırlarını test et.
- [x] Public SDK patch versiyonunu, changelog'u ve hafızayı güncelle.
- [x] SDK build, typecheck, Node test ve bundle kontrollerini çalıştır.

## Test planı

- Önceki mutation response-loss sonrası cached token ile ilk ticket 403 olur.
- Player wiring CSRF endpoint'inden tek bir yeni grant alır ve ticket ikinci
  denemede yeni token ile başarılı olur.
- Retry yalnızca bir kez çalışır; refresh callback'i olmayan client eski 403
  davranışını korur.

## Definition of Done

- [x] Typed callback PlayerClient tarafından otomatik bağlanır.
- [x] Focused regression test mevcut test stilinde kırmızıdan yeşile geçirilir.
- [x] `npm run build`, `npm run typecheck`, `npm test` ve `npm run check:bundle` yeşildir.
- [x] Public patch versiyonu ve changelog kaydı günceldir.
- [ ] Changelog commit hash'i, kullanıcı commit istediğinde doldurulacaktır; bu
  oturumda commit atılmaması açık kapsam kararıdır.

## Etkilenen domain'ler

- TypeScript SDK realtime transport
- TypeScript SDK cookie/session ve CSRF façade'ı
- Plugin mutation ile realtime ticket entegrasyonu
