# SPEC-0379 — SDK 0.1.17: jeton kipi, açılır pencere girişi, çerez oturumunu taşıma

## Durum

uygulandı — 2026-11-08 (`CHG-0379`). Kullanıcı kararı (2026-11-08, Open Play SPEC-0240): oyun müşterinin alan adında kalır, API ve sağlayıcı dönüşü
stüdyonun adresindedir; ArenaRace'in de bu yapıya geçmesi istendi ("Switch ArenaRace"). Yayın yerelden yapılır (hosted CI faturalama engelli).

## Amaç

Open Play `sdks/typescript` kopyasının CHG-1007 değişimini (main `57a4b20e9`..`4d88d5bd6`) 0.1.17 olarak yayımlamak: `auth: { mode: "token" }`
(Bearer, `credentials: "omit"`, CSRF yok, 401'de tek yenileme), `session.signInWithPopup` / `session.linkWithPopup` (sunucu aktarımlı açılır pencere),
`session.adoptCookieSession` (bir kerelik çerezden jetona geçiş), realtime biletinde Bearer.

## Invariant'lar

- 0.1.16 yüzeyinden üye kaldırılmaz (`session.rename` korunur); çerez kipi varsayılandır ve davranışı değişmez.
- SPEC-0363 sınırı: `src/generated/pin.json` alınmaz; kaynakta, örneklerde, README örneklerinde ve testlerde ürün adı geçmez (README örnekleri nötr adreslerle).

## Görev listesi

- [x] Open Play farkını `-p3` ile uygula; çakışan `index.ts` dışa aktarımları, oturum üyesi listesi testi, `test/types.ts` içe aktarımı, README ve sürüm satırları elle.
- [x] Sürüm 0.1.17; build, typecheck, test, check:bundle, `npm pack --dry-run` taraması.
- [ ] PR, merge, tag `v0.1.17`, GitHub release, yerel `npm publish`, `npm view` doğrulaması.

## Test planı

`npm run build`, `npm run typecheck`, `npm test` (yeni: `player-token-mode`, `player-oauth-popup`), `npm run check:bundle`, `npm pack --dry-run` içerik taraması.
Tarayıcı kapısı (`test:browser`) bu makinede Chromium olmadığı için koşmaz.

## Definition of Done

Yerel kapılar yeşil; paket GitHub Packages'ta `0.1.17` olarak görünür; tag ve release var.
