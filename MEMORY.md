# Open Play TypeScript SDK memory

- **CHG-0363 / SPEC-0363 product fixture boundary (2026-10-03):** RouteRush/ArenaRace ürün
  artifact, example ve generated binding referansları generic SDK'dan çıkarılacak; ürün consumer
  sahipliği ArenaRace repository'sine taşınacak. Public generic API ve release workflow korunacak;
  package publish bu local işin dışında. → CHG-0363

- Standalone release scope: `@ferdiunal/open-play-ts@0.1.4`, repository
  `ferdiunal/open-play-ts`, GitHub Packages registry. Guest bootstrap and
  same-PlayerId email upgrade are implemented and release-gated; package
  publication/tag remains the external release step. → CHG-0355 / CHG-0358
- Release tags must match `package.json` semver exactly; Actions owns build,
  typecheck, Node test, Chromium browser runtime test, bundle verification and publish.
- RouteRush still consumes its pinned `@open-play/sdk` vendor tarball. Consumer
  migration is intentionally a separate compatibility change.
- Son iş: `SPEC-0362` realtime ticket CSRF response-loss recovery → `CHG-0362`;
  commit hash kullanıcı talebiyle bu oturumda bilerek beklemede.
