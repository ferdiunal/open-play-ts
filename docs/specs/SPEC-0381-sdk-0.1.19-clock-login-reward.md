# SPEC-0381 — SDK 0.1.19: sunucu saati (`player.serverClock`) ve günlük giriş ödülü (`player.loginReward`)

## Durum

uygulanıyor — 2026-11-15 (`CHG-0381`). Kullanıcı kararı (2026-11-15, Open Play SPEC-0249 S9, aynen): "Deploy et" — canlı adımların tamamına (Open Play dağıtımı, SDK 0.1.19 yayımı, oyun geçişi) verilen yanıt. Sunucu tarafı (Open Play CHG-1114 `GET /v1/time`, CHG-1115 `/v1/player/login-reward`) Open Play #222 (`c2a363a56`) ile birleşti; yayın Open Play canlı dağıtımından sonradır. Yayın yerelden yapılır (hosted CI faturalama engelli).

## Amaç

Open Play `sdks/typescript` kopyasının SPEC-0249 değişimini (CHG-1114 sunucu saati, CHG-1115 giriş ödülü; Open Play `c2a363a56` ile kaynak eşit) 0.1.19 olarak yayımlamak:

- `player.serverClock`: `GET /v1/time` gidiş-dönüş düzeltmeli örnekleri; 5 örneklik pencerede en kısa gidiş-dönüşün ofseti, 2000 ms'den büyük ileri farkta sıçrama, küçük farkta saniyede 50 ms kayma, tekdüze `now()`; `visibilitychange`/`online` ile yeniden örnekleme; terminal durumlar (`not_found`, `upgrade_required`, `refused`).
- `player.loginReward`: `status()` ve `claim()`; tutarlar `bigint`, sıkı çözücüler, aynı gün ikinci talep `replayed: true`.

## Invariant'lar

- 0.1.18 yüzeyinden üye kaldırılmaz (`session.rename`, `perfReport`, çerez ve jeton kipleri korunur); iki yeni `PlayerClient` üyesi geriye uyumludur.
- Saat isteği oturumsuz, yalnız `Accept` başlıklı GET'tir (`credentials: "omit"`); `player.dispose()` saati durdurur.
- SPEC-0363 sınırı: kaynakta, örneklerde, README örneklerinde ve testlerde ürün adı geçmez; `src/generated/pin.json` alınmaz.

## Görev listesi

- [x] `src/server-clock.ts`, `src/login-reward.ts`, `src/player.ts` üyeleri, `src/index.ts` dışa aktarımları, `test/server-clock.test.mjs`, `test/login-reward.test.mjs`; README iki bölüm (paket adı ve oturum kipi bu depoya uyarlandı); sürüm 0.1.19.
- [x] Kapılar: typecheck, build, test, check:bundle, `npm pack --dry-run` ürün adı taraması. → CHG-0381 (Node 22.23.5: `npm test` 614/614, `check:bundle` PASS, paket 172 dosya; Node 26'da iki OAuth `sessionStorage` testi düşer: Node 25+ `sessionStorage`'ı küresel açar, test sahtesi devreye giremez — 0.1.18 kodu da aynı; paket Node 22+ hedefler).
- [ ] PR, merge, tag `v0.1.19`, GitHub release, yerel `npm publish`, `npm view` doğrulaması.

## Test planı

`npm run typecheck`, `npm run build`, `npm test` (yeni: `server-clock.test.mjs` — pencere, sıçrama, kayma, tekdüzelik, terminal durumlar, dinleyiciler; `login-reward.test.mjs` — çözücüler, `bigint`, `replayed`, hata eşlemesi), `npm run check:bundle`, `npm pack --dry-run` içerik taraması. Tarayıcı kapısı (`test:browser`) bu makinede koşmaz.

## Definition of Done

Yerel kapılar yeşil; paket GitHub Packages'ta `0.1.19` olarak görünür; tag ve release var.
