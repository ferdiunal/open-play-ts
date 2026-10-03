# Open Play TypeScript SDK memory

- Standalone release scope: `@ferdiunal/open-play-ts@0.1.3`, repository
  `ferdiunal/open-play-ts`, GitHub Packages registry. Guest bootstrap and
  same-PlayerId email upgrade are implemented and release-gated; package
  publication/tag remains the external release step. → CHG-0355 / CHG-0358
- Release tags must match `package.json` semver exactly; Actions owns build,
  typecheck, Node test, Chromium browser runtime test, bundle verification and publish.
- RouteRush still consumes its pinned `@open-play/sdk` vendor tarball. Consumer
  migration is intentionally a separate compatibility change.
