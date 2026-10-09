# Open Play TypeScript SDK memory

- **CHG-0366 (2026-10-09):** release gate fix — `test/browser.mjs` closes the page after posting its result because
  Chrome 154 on the GitHub runner never exits `--dump-dom` on the http test page; assertions unchanged. v0.1.5 re-tagged on `f399e1b` and **published** (run 37940604271, shasum `8fa58d1f…`). → CHG-0366

- **CHG-0365 / Open Play TD-47 codegen half (2026-10-09):** plugin codegen and `createPluginBinding` accept
  JSON-schema `pattern` on string schemas (ECMAScript `u` regex, compiled once per schema, fail-closed
  contract error; invalid pattern = codegen error). Folded into the unreleased 0.1.5 (174/174). → CHG-0365

- **CHG-0364 / Open Play SPEC-0128 SDK debt closure (2026-10-09):** 0.1.5 ready locally: subscription
  tombstones, 4002/4011 close codes, stale-on-protocol-failure, `signals` durable lookup, monotonic
  durable cursor, optional-null counters, `CrxError.code`/`reason` from error envelopes, single 403
  CSRF retry for every mutation, `csrf.channel` BroadcastChannel sharing, Rust realtime frame fixture
  in the test suite (172/172). Published as 0.1.5 on 2026-10-09 (CHG-0366); ArenaRace pin update follows. → CHG-0364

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
