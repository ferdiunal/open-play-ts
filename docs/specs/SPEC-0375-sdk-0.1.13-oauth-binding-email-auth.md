# SPEC-0375 — SDK 0.1.13: Google OAuth tarayıcı bağı, e-posta/parola yüzeyi, `invalid_payload` sabitlemesi

## Durum

uygulandı — 2026-11-01 (`CHG-0375`). Kullanıcı yayını 2026-11-01'de onayladı ("Evet, deploy bitince"). Yayın yerelden yapılır (hosted
CI faturalama engelli).

## Amaç

Open Play `sdks/typescript` kopyasının (main `592353df`) 0.1.12'den sonraki genel değişimlerini, hiç yayımlanmamış 0.1.13 olarak
yayımlamak: OAuth bağı (CHG-0767), e-posta/parola yüzeyinin geri gelişi (CHG-0774), `invalid_payload` kimlik hatası değildir testleri
(CHG-0783).

## Invariant'lar

- Yayımlanmış 0.1.12 yüzeyinden üye kaldırılmaz (`session.rename` Open Play kopyasında yoktur, burada korunur).
- SPEC-0363 sınırı: `src` ürün adı taşımaz; `package-ride` artefaktları ve fixture'ları alınmaz.
- Tel biçimi, üretilmiş REST yüzeyi, `realtime.ts` ve `plugin.ts` değişmez.

## Görev listesi

- [x] Open Play kopyasını üç-yollu birleştir (taban `e95b07be`).
- [x] `src/player.ts` çakışmasını Open Play dosyası + `rename` ile çöz.
- [x] README, CHANGELOG, sürüm 0.1.13.
- [x] build, typecheck, test, test:browser, test:browser:generic:owned, check:bundle.
- [ ] PR, merge, tag `v0.1.13`, GitHub release, yerel `npm publish`.

## Definition of Done

Yerel release kapıları yeşil; paket GitHub Packages'ta `0.1.13` olarak görünür; tag ve release var.
