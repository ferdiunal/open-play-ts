# SPEC-0363 — Generic SDK fixture boundary ve product consumer ownership

## Durum

local boundary complete — 2026-10-03

SDK source, packed-file and browser-gate work is complete locally. The external consumer
repository verification and tag-based package publish/release remain a separate gate; this
work does not claim or perform npm publish.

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

- [x] Product fixture/example/test referanslarını inventory ile sabitle.
- [x] Generic fixture schema/artifact ve generated binding test kaynağı oluştur.
- [x] SDK artifact/codegen contract testlerini generic fixture'a geçir.
- [x] Two-game product lifecycle örneğini generic multi-module lifecycle örneğine dönüştür veya kaldır.
- [x] Package files/dist bundle'ın fixture ve product implementation taşımadığını fail-closed test et; consumer-owned identifiers, relocated examples ve packed path/content probes dahil.
- [x] Generic multi-module browser lifecycle runner'ını supplied-gateway entrypoint olarak koru ve iki owned test-only loopback gateway başlatan gerçek npm/publish gate'e bağla; mevcut browser gate'i koru.
- [x] `npm run build`, `npm run typecheck`, `npm test`, `npm run test:browser`, `npm run test:browser:generic:owned` ve `npm run check:bundle` çalıştır.
- [x] CHANGELOG/MEMORY ve exact package metadata'yı güncelle; publish/release ayrı gate olarak açık bırak.

## Test planı

- [x] Boundary scan: published files ve `dist` içinde product identifier veya product artifact path'i yok; packed path/content probe'ları fail-closed.
- [x] Generic artifact codegen byte-exact ve typed binding testleri.
- [x] Generic multi-module browser lifecycle testi; iki Chromium profili, iki owned gateway, ACK/snapshot, forced disconnect ve cursor resume.
- [x] Existing full Node/browser/bundle suite.

## Definition of Done

- [x] SDK source/published tarball generic kalır; product TS binding/facade consumer repository'sine aittir.
- [x] Existing generic API davranışı ve test kapıları korunur; publish workflow mevcut browser gate'inden sonra owned generic gate'i zorunlu çalıştırır.
- [x] ArenaRace consumer binding'i SDK'dan bağımsız olarak kendi tree'sinde doğrulanabilir; consumer repository doğrulaması bu local scope'un dışındadır.
- [x] CHANGELOG commit hash'i ve MEMORY durumu günceldir; external publish/release yapılmamıştır.

## Etkilenen alanlar

`artifacts/plugins`, `examples`, artifact/codegen contract tests, browser fixture entrypoint,
package files/bundle validation, `CHANGELOG.md`, `MEMORY.md` ve ArenaRace consumer ownership notları.
