# Open Play TypeScript SDK memory

- Standalone release scope: `@ferdiunal/open-play-ts@0.1.1`, repository
  `ferdiunal/open-play-ts`, GitHub Packages registry. → CHG-0355
- Release tags must match `package.json` semver exactly; Actions owns build,
  typecheck, test, bundle verification and publish.
- RouteRush still consumes its pinned `@open-play/sdk` vendor tarball. Consumer
  migration is intentionally a separate compatibility change.
