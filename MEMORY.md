# Open Play TypeScript SDK memory

- **CHG-0363 / SPEC-0363 product fixture boundary (2026-10-03):** Local SDK boundary complete at
  implementation commit `aa7656d`; browser-gate cleanup follow-ups are complete at `4edb654`
  and `684a646`, and generic owned browser lifecycle is a required publish verification gate.
  External consumer verification and tag/npm publish remain separate and were not performed.
  → CHG-0363

- Standalone release scope: `@ferdiunal/open-play-ts@0.1.4`, repository
  `ferdiunal/open-play-ts`, GitHub Packages registry. Guest bootstrap and
  same-PlayerId email upgrade are implemented and release-gated; package
  publication/tag remains the external release step. → CHG-0355 / CHG-0358
- Release tags must match `package.json` semver exactly; Actions owns build,
  typecheck, Node test, Chromium browser runtime test, bundle verification and publish.
- RouteRush still consumes its pinned `@open-play/sdk` vendor tarball. Consumer
  migration is intentionally a separate compatibility change.
- Son iş: `SPEC-0363` local generic SDK boundary → `CHG-0363` (`684a646`).
