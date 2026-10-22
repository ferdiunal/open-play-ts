# SPEC-0373 — Yeniden bağlanma merdiveni seçeneği (`reconnectBaseMs`) ve son soket kapanışının güvenli özeti (`lastClose`) (SDK 0.1.11)

## Durum

uygulandı — 2026-10-22 (`CHG-0373`; yerel release kapısı: build + typecheck + test + check:bundle). Push, tag, PR ve yayın ana
oturumdadır; hosted CI (faturalama kapalı) bu spec'in iddiası değildir. Aynı değişikliğin repo kopyası Open Play `sdks/typescript`
`src/realtime.ts` içindedir (yansı, Open Play CHANGELOG'unda ayrı kayıt).

**Kaynak karar:** Open Play SPEC-0156 takibi, CHG-0592/CHG-0593 (oyuncu kaydı analizi) ve ArenaRace SPEC-044 S2b: 2026-10-22 oyuncu
kaydında bir pencerede 8 s boyunca snapshot gelmedi. Mekanizma: soket düşünce abonelik `recovering` olur, uygulama köprüyü atlar,
`#scheduleReconnect` `1000 · 2^(n−1)` ms + [0, base) jitter bekler → üç deneme 7–14 s. Soketin neden düştüğü ise hiçbir yerde
yoktu: `#onSocketClose` native `CloseEvent`'i yok sayıyordu. Kullanıcı kararı (2026-10-22): A + B.

## Amaç

- **A — `reconnectBaseMs`:** `RealtimeClientOptions.reconnectBaseMs?: number` (varsayılan 1000 = eski davranış; 100..10 000; dışı
  `Configuration`). Merdiven `min(base · 2^min(n−1, 5), 30 000)` + jitter aynı kalır, yalnız taban seçilebilir. 20 Hz street süren
  bir oyun 250 ms ile ilk denemeyi ~0,3 s'ye, üç denemeyi ~2–4 s'ye çeker.
- **B — `lastClose`:** `RealtimeClient.lastClose: RealtimeCloseInfo | null` — `{ code, reason, wasClean, local }`. Uzak/ağ kapanışı
  `#onSocketClose`'da event'ten (`code` 1000..4999 tamsayı, `reason` kontrol karakterleri silinmiş ve ≤ 120 karakter, `wasClean`
  boolean ya da null, `local: false`); istemcinin kendi kapatması `#transportFailure`'da (`local: true`, `wasClean: true`). Ham event,
  ticket ya da URL taşımaz. Hiç kapanış yoksa null; sonraki kapanış öncekini ezer; bağlantı açılınca sıfırlanmaz (uygulama
  `recovering`'e geçişte okur).

## Değişmezler

- Varsayılanlar değişmez: seçenek verilmeyen istemci 1000 ms merdiveniyle aynı zamanlarda yeniden bağlanır (mevcut
  `reconnect obtains a fresh ticket…` testi aynen geçer).
- `RealtimeState` şekli değişmez (`status`, `attempt`, `error`); kapanış özeti ayrı getter'dadır, `#setState` kopyalarında kaybolmaz.
- Redaction: `reason` güvenli değildir diye varsayılır; kontrol karakterleri silinir, uzunluk kırpılır; `CrxError`'a yazılmaz.
- Bundle bütçesi (`check:bundle`) aşılmaz.

## Testler (`test/player-realtime.test.mjs`)

- `reconnectBaseMs` 250: 249 ms'de yeniden bağlanma yok, 250 ms'de var; ikinci deneme 500 ms; 50 ve 10 001 `Configuration`.
- `lastClose`: önce null; `close(1006, 'network lost')` → `{1006, 'network lost', null, false}`; kontrol karakterli 300+ karakterlik
  sebep → 120 karakter, kontrol karakteri yok, `local: false`.

## Tüketici (ArenaRace, CHG-0144)

`open-play-client.js` SDK'ya `reconnectBaseMs: 250` verir; `net-client.js` abonelik `recovering`'e geçtiğinde bir kez
`Netlog.event('socket_closed', { ...client.realtime().lastClose, attempt })` yazar (SPEC-044 S2c).
