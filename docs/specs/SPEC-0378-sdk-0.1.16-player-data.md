# SPEC-0378 — SDK 0.1.16: oyuncu verisi, hesap silme, paket adı seçeneği

## Durum

uygulandı — 2026-11-04 (`CHG-0378`). Kullanıcı yayını 2026-11-04'te onayladı ("çözelim", Open Play TD-1670). Yayın yerelden yapılır
(hosted CI faturalama engelli). ArenaRace kendi sabitlenmiş sürümünde kalır.

## Amaç

Open Play `sdks/typescript` kopyasının (main `8686111c`) 0.1.15'ten (main `1948c12a`) sonraki GENEL değişimlerini 0.1.16 olarak yayımlamak:
genel oyuncu verisi istemcisi `player.data` (CHG-0884/0886, `src/player-data.ts`), `session.deleteAccount` (CHG-0917), `CrxError` için
`conflictVersion` (`error.ts`), üretici `packageName` seçeneği ve `--package-name` bayrağı (`src/package-name.ts`, CHG-0943), kaynak
yorumlarının İngilizceleştirilmesi ve iç kimliklerin temizlenmesi.

## Invariant'lar

- 0.1.15 yüzeyinden üye kaldırılmaz (`session.rename` bu paketin kendi üyesidir ve korunur).
- SPEC-0363 sınırı: ürün artefaktına bağlı parçalar alınmaz (`examples/*.generated.ts`, `two-game-lifecycle.ts`, `package-ride-*` testleri);
  `src/generated/pin.json` özeti bu paketin kendi dosyasıdır. Kaynakta, örneklerde ve testlerde ürün adı geçmez.
- Üreticilerin varsayılan paket adı yayımlanan `@ferdiunal/open-play-ts`'tir.

## Görev listesi

- [x] Open Play `1948c12a`..`8686111c` farkını al (taban `1948c12a`); çakışan `player.ts` ve e-posta testini üç-yollu birleştir.
- [x] `codegen.ts` `packageName` seçeneği; `test/player-data.test.mjs`, `test/codegen.test.mjs` yeni testleri.
- [x] Sürüm 0.1.16; build, typecheck, test, check:bundle.
- [ ] PR, merge, tag `v0.1.16`, GitHub release, yerel `npm publish`, `npm view` doğrulaması.

## Test planı

`npm run build`, `npm run typecheck`, `npm test`, `npm run check:bundle`, `npm pack --dry-run` içerik taraması.

## Definition of Done

Yerel kapılar yeşil; paket GitHub Packages'ta `0.1.16` olarak görünür; tag ve release var.
