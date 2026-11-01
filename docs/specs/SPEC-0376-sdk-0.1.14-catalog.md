# SPEC-0376 — SDK 0.1.14: 3D model katalog istemcisi (`catalog`)

## Durum

uygulandı — 2026-11-01 (`CHG-0376`). Kullanıcı yayını 2026-11-01'de onayladı ("Evet, deploy bitince"); Open Play dağıtımı bitti. Yayın yerelden
yapılır (hosted CI faturalama engelli).

## Amaç

Open Play `sdks/typescript` kopyasının (main `d45682cc`) 0.1.13'ten sonraki genel değişimini 0.1.14 olarak yayımlamak: SPEC-0197 S3b katalog
okuma yüzeyi (`PlayerClient.catalog`, `CrxClient.catalog`, `watchCatalogEntry`, `Transport.conditional`) ve S3c başvuru tüketici sayfası
(`examples/catalog-viewer`).

## Invariant'lar

- 0.1.13 yüzeyinden üye kaldırılmaz; tel biçimi, `realtime.ts`, `plugin.ts` ve üretilmiş REST yüzeyi değişmez.
- SPEC-0363 sınırı: ürün artefaktına bağlı parçalar alınmaz (`src/generated/pin.json` özeti, Open Play yol bağımlı testler).

## Görev listesi

- [x] Open Play `592353df`..`d45682cc` farkını dosya başına üç-yollu birleştir (taban `592353df`).
- [x] Altın dosyayı `contract/catalog-golden.json` olarak al; Open Play yoluna bağlı iki testi (Rust bayt kopyası, Türkçe rehber) çıkar.
- [x] build, typecheck, test, test:browser, test:browser:generic:owned, check:bundle.
- [ ] PR, merge, tag `v0.1.14`, GitHub release, yerel `npm publish`.

## Definition of Done

Yerel kapılar yeşil; paket GitHub Packages'ta `0.1.14` olarak görünür; tag ve release var.
