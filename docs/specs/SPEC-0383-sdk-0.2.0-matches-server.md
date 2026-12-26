# SPEC-0383 — SDK 0.2.0: maçlar, odalar, maç sunucusu ve ağ araçları

## Durum

yayıma hazır — 2026-12-26 (`CHG-0383`). Kaynak: Open Play SPEC-0262 (`sdks/typescript` kopyası, PR #247 ile main'de). Kullanıcı (2026-12-26, aynen): "ts ve unity ile birlikte unreal sdk'sına versiyon çıkıp yüklememiz lazım".

## Amaç

Open Play kopyasının 0.1.20'den sonraki değişimini yayımlanan pakete taşımak:

- `/multiplayer`: eşleştirme, oda listesi ve hızlı katılım, sunucusuz oda (relay), ağ saati, yumuşatma, hat ölçeri, kötü hat benzetimi.
- `/server`: Node üzerinde çalışan maç sunucusu (kayıt, nabız, bilet doğrulama).
- `player.inventory`, `player.items`, `player.merchants`, `player.characters`; `profile` ve `diagnostics` seçenekleri; `RealtimeClient.link`, `join()` seçenekleri, `RealtimeInputSender.trySend`.

## Invariant'lar

- 0.1.20'de dışa aktarılan hiçbir ad, üye ya da imza kaybolmaz; `session.rename({ displayName })` yayımlanan biçimiyle kalır (Open Play kopyası bu biçime çekildi, Open Play CHG-1262).
- `profile` verilmediğinde misafir ve jeton saklama anahtarları 0.1.20 ile aynıdır: yükselten oyunun oyuncusu hesabını kaybetmez.
- `/server` tarayıcı paketine giremez (`check:bundle`).
- SPEC-0363 sınırı: kaynakta, README'de ve testlerde ürün adı geçmez; `src/generated/pin.json` alınmaz.
- Uyarlanan üçüncü taraf kodun (Mirror, MIT) bildirimi pakettedir (`THIRD-PARTY-NOTICES.md`).

## Görev listesi

- [x] Kaynak, testler, sözleşme vektörleri (`contract/match-rooms`, `match-ticket`, `net-tools`, `relay`), README bölümü, `exports`, sürüm 0.2.0.
- [x] Kapılar (Node 22.24.0): typecheck, build, `npm test` 735/735, `test:browser` 35 Chromium denetimi, `check:bundle`, `npm pack` taraması.
- [x] 0.1.20 ile genel yüzey karşılaştırması (tip denetleyicisiyle; altı giriş): kayıp ad ya da üye yok.
- [ ] PR, merge, tag `v0.2.0`, GitHub release.
- [ ] `npm publish` ve `npm view` doğrulaması (GitHub Packages jetonu gerekir).

## Test planı

`npm run typecheck`, `npm run build`, `npm test`, `npm run test:browser`, `npm run check:bundle`, `npm pack --dry-run` içerik taraması; 0.1.20 ile yüzey karşılaştırması.

## Definition of Done

Kapılar yeşil; tag ve release var; paket GitHub Packages'ta `0.2.0` olarak görünür.
