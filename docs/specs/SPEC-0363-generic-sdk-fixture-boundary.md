# SPEC-0363 — Generic SDK fixture boundary ve product consumer ownership

## Durum

approved — 2026-10-03

## Amaç

`@ferdiunal/open-play-ts` paketinin RouteRush veya ArenaRace ürün implementation'larını,
generated product binding'lerini ve iki-oyun lifecycle örneklerini doğrudan taşımamasını
sağlamak. SDK generic transport, codec, codegen, player/session, journal, query ve realtime
runtime olarak kalacak; ürün artifact/binding/facade kodu consumer repository'sine ait olacak.

## Invariant'lar

- Public SDK export surface değişmeyecek.
- Published `dist` ve package files içinde ürün plugin implementation'ı veya ürün adı bulunmayacak.
- Codegen/runtime contract testleri ürün adı yerine generic fixture plugin/schema kullanacak.
- ArenaRace generated binding'i ArenaRace repository'sinde kalacak; SDK ürün binding'i üretip ship etmeyecek.
- Generic fixture test-only kapsamda kalacak ve package tarball'ına girmeyecek.
- Product migration yapılırken `@ferdiunal/open-play-ts` exact version/publish workflow bozulmayacak.
- Existing fail-closed protocol, codec, journal, CSRF, realtime, browser ve bundle davranışları korunacak.

## Tasarım

Product artifact/example dosyaları `test/fixtures/generic-plugin/` altındaki nötr fixture'a
taşınır. `examples/` yalnız generic SDK kullanımını gösterir. `test/` codegen/artifact
contract'larını fixture path'inden okur ve source-tree boundary test'i product-specific
artifact, generated binding veya two-game lifecycle referansı kaldığında kırmızı olur.

ArenaRace, backend artifact'ından ürettiği `package-ride` binding'ini kendi repository'sinde
tutar; bu spec SDK consumer migration'ını değil, SDK'nın product ownership sınırını kapatır.

## Görev listesi

- [ ] Product fixture/example/test referanslarını inventory ile sabitle.
- [ ] Generic fixture schema/artifact ve generated binding test kaynağı oluştur.
- [ ] SDK artifact/codegen contract testlerini generic fixture'a geçir.
- [ ] Two-game product lifecycle örneğini generic multi-module lifecycle örneğine dönüştür veya kaldır.
- [ ] Package files/dist bundle'ın fixture ve product implementation taşımadığını fail-closed test et.
- [ ] `npm run build`, `npm run typecheck`, `npm test`, `npm run test:browser` ve `npm run check:bundle` çalıştır.
- [ ] CHANGELOG/MEMORY ve exact package metadata'yı güncelle.

## Test planı

- [ ] Boundary scan: published files ve `dist` içinde `RouteRush`, `ArenaRace`, product artifact path'i yok.
- [ ] Generic artifact codegen byte-exact ve typed binding testleri.
- [ ] Generic multi-module browser lifecycle testi.
- [ ] Existing full Node/browser/bundle suite.

## Definition of Done

- [ ] SDK source/published tarball generic kalır; product TS binding/facade consumer repository'sine aittir.
- [ ] Existing generic API davranışı ve test kapıları korunur.
- [ ] ArenaRace consumer binding'i SDK'dan bağımsız olarak kendi tree'sinde doğrulanabilir.
- [ ] CHANGELOG commit hash'i ve MEMORY durumu günceldir.

## Etkilenen alanlar

`artifacts/plugins`, `examples`, artifact/codegen contract tests, browser fixture entrypoint,
package files/bundle validation, `CHANGELOG.md`, `MEMORY.md` ve ArenaRace consumer ownership notları.
