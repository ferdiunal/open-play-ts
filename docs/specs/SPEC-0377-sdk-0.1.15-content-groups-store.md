# SPEC-0377 — SDK 0.1.15: içerik grupları, mağaza, ödül tablosu, sıralama ve bildirim istemcileri

## Durum

uygulandı — 2026-11-02 (`CHG-0377`). Kullanıcı yayını 2026-11-02'de onayladı ("Evet, yayınla (Önerilen)"), Open Play 1.44.0 dağıtımından
hemen sonra (canlı `sha-1948c12` = Open Play main `1948c12a`). Yayın yerelden yapılır (hosted CI faturalama engelli). ArenaRace 0.1.12'de kalır.

## Amaç

Open Play `sdks/typescript` kopyasının (main `1948c12a`) 0.1.14'ten (main `d45682cc`) sonraki GENEL değişimlerini 0.1.15 olarak yayımlamak:
SPEC-0221 içerik grupları (`catalog.groups`, `watchCatalogGroup`, `formatScaled`) ve SPEC-0230 tablo alanı tipleri/çözücüsü; SPEC-0222 mağaza
(`player.store`, `StoreBuyErrorCode`) ve sunucu ödül tablosu işlemleri (`CrxClient.createRewardTable`/`getRewardTable`/`grantRewardTable`);
SPEC-0224 bildirimler ve web push (`player.notifications`); SPEC-0225 core leaderboard (`player.leaderboard`) ve üreticide `@deprecated`;
SPEC-0220 D3 kullanımdan kalkan oyuncu organizasyonu notu; üretilmiş REST tiplerinde `RewardWhat` ve kural eylemi alanları.

## Invariant'lar

- 0.1.14 yüzeyinden üye kaldırılmaz (`session.rename` gibi bu paketin kendi üyeleri korunur); tel biçimi ve `realtime.ts` değişmez.
- SPEC-0363 sınırı: ürün artefaktına bağlı parçalar alınmaz (`examples/package-ride.generated.ts`, `examples/two-game-lifecycle.ts`,
  `package-ride-*` testleri, Rust artefakt sözleşme testi değişimi); `src/generated/pin.json` özeti bu paketin kendi dosyasıdır ve
  Open Play değerine taşınmaz. Kaynakta, örneklerde, testlerde ve paketlenen dosyalarda ürün adı geçmez.
- Altın dosyalar `contract/` altına bayt kopyası olarak alınır (kayma denetimi Open Play tarafındadır).

## Görev listesi

- [x] Open Play `d45682cc`..`1948c12a` farkını dosya başına üç-yollu birleştir (taban `d45682cc`); yeni dosyaları al.
- [x] `contract/content-group-golden.json` ve `contract/content-group-table-golden.json`; iki testin yolunu `../contract/` yap.
- [x] Ürün adlarını genel örneklerle değiştir (`player.ts` JSDoc, `test/leaderboard.test.mjs`, README); `@open-play/sdk` → `@ferdiunal/open-play-ts`.
- [x] Open Play `pin.json`'una bakan iki doğrulamayı çıkar (`store.test.mjs`, `reward-table.test.mjs`; tohum denetimi kalır).
- [x] Sürüm 0.1.15; build, typecheck, test, test:browser, test:browser:generic:owned, check:bundle.
- [ ] PR, merge, tag `v0.1.15`, GitHub release, yerel `npm publish`, `npm view` doğrulaması.

## Test planı

`npm run build`, `npm run typecheck`, `npm test` (SDK sınır testi dahil), `npm run test:browser`, `npm run test:browser:generic:owned`,
`npm run check:bundle`. `test/e2e.mjs` gerçek API gerektirir; çalıştırılmaz.

## Definition of Done

Yerel kapılar yeşil; paket GitHub Packages'ta `0.1.15` olarak görünür; tag ve release var.
