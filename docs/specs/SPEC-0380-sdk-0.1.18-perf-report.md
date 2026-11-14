# SPEC-0380 — SDK 0.1.18: sayfa FPS raporu (`perfReport`)

## Durum

uygulandı — 2026-11-14 (`CHG-0380`). Kullanıcı kararı (2026-11-14, Open Play SPEC-0248 S4.2, ortak oturum aracılığıyla, aynen): "Evet, yayınla" — "Evet, SDK 0.1.18'i yayınla ve Bladder Brawl ile ArenaRace'i güncelle". Sunucu tarafı (Open Play CHG-1096…CHG-1098) 2026-11-14 07:43 UTC'de canlıya çıktı (CHG-1102); yayın ondan sonradır. Yayın yerelden yapılır (hosted CI faturalama engelli).

## Amaç

Open Play `sdks/typescript` kopyasının SPEC-0248 S3 değişimini (CHG-1098; Open Play `0f9f7caca` ile bayt eşit) 0.1.18 olarak yayımlamak: `RealtimeClient` bilet yanıtı `x-crx-realtime-features: perf_report` taşıyorsa sayfanın çizim hızını `requestAnimationFrame` ile ölçer (`FrameRateMeter`) ve 5 sn'de bir `PerfReport` çerçevesiyle gönderir; panel "Canlı izleme" ekranı bu değeri gösterir.

## Invariant'lar

- Başlık yoksa (eski sunucu) hiç gönderim yapılmaz; `perfReport: false` tamamen kapatır; `requestAnimationFrame` yoksa ölçüm başlamaz.
- Gizlenen sekmede (`visibilitychange`) o pencere atılır; iki kare arası 3 sn'yi aşan pencere atılır. FPS `Math.round` ile yuvarlanır, rAF zaman damgası kullanılır.
- 0.1.17 yüzeyinden üye kaldırılmaz (`session.rename` korunur); çerez ve jeton kipleri değişmez.
- SPEC-0363 sınırı: kaynakta, örneklerde, README örneklerinde ve testlerde ürün adı geçmez; `src/generated/pin.json` alınmaz.

## Görev listesi

- [x] `src/perf.ts` (`FrameRateMeter`), `src/realtime.ts` bağlantısı, `test/perf.test.mjs`, `contract/realtime-client-perf-frames.json` (Open Play ile bayt eşit); sürüm 0.1.18.
- [x] Kapılar: typecheck, build, test, check:bundle, `npm pack --dry-run` ürün adı taraması.
- [ ] PR, merge, tag `v0.1.18`, GitHub release, yerel `npm publish`, `npm view` doğrulaması.

## Test planı

`npm run typecheck`, `npm run build`, `npm test` (yeni: `perf.test.mjs` — sahte rAF ve saatle ölçüm, gizli sekme, başlık yokken gönderim yok, vektör dosyası), `npm run check:bundle`, `npm pack --dry-run` içerik taraması. Tarayıcı kapısı (`test:browser`) bu makinede koşmaz.

## Definition of Done

Yerel kapılar yeşil; paket GitHub Packages'ta `0.1.18` olarak görünür; tag ve release var.
