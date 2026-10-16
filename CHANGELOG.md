# Changelog — Open Play TypeScript SDK

## [0.1.5] — 2026-10-09

**Change ID:** CHG-0364 (Open Play SPEC-0128 S1–S5; closes the SDK half of TD-24, TD-27, TD-33, TD-41, TD-42, TD-43)
**Commit:** `a64ad3a`
**Change ID:** CHG-0365 (Open Play TD-47, codegen half: JSON-schema `pattern`)
**Commit:** `a89f6f4`

**CHG-0366 (2026-10-09, release harness):** `test/browser.mjs` now closes the page (`window.close()`) right after
posting its result. The GitHub runner's Chrome 154 no longer exits by itself after `--dump-dom` on the http test page
(runs 37939007344 and its re-run: exit `null` after the 20 s SIGKILL although the page had posted PASS with 33
assertions). Diagnosed with the manual `chromium-diagnostic` workflow (branch `ci/chromium-diagnostic`, runs
37939596815 / 37939899121 / 37940308496): server-side connection close did not help; the page closing itself exits 0
in ~0.7 s. The exit-code and PASS assertions are unchanged. No SDK source change; 0.1.5 is re-tagged on this commit (`f399e1b`).
**Published:** run 37940604271 → `+ @ferdiunal/open-play-ts@0.1.5` (GitHub Packages, 127 files, shasum `8fa58d1fe05d73a0a65d8055a638c42010ddc577`).

Late frames for a subscription that was left, or whose id was replaced on re-join, are now
ignored for 30 s (bounded to 64 ids); unknown subscription ids still fail closed. A protocol
failure marks every subscription stale and closes the socket with 4002; the SDK never asks a
browser socket to close with 1002/1011 (now 4002/4011), so it no longer leaves zombie sockets.
Durable events resolve under module `events` and then `signals`, and a forward jump in durable
sequence numbers (other modules' events the host does not forward) is no longer treated as a
gap that forces a full resync; backwards sequences and duplicate ids are dropped silently.
Optional `null` fields (`Ack.revision`) are treated as absent; required counters still reject
`null`. Non-2xx JSON error envelopes (≤ 4 KiB) now set `CrxError.code` and the new
`CrxError.reason` when they match the safe metadata pattern; the message and raw body are never
exposed. Every player mutation, including `session.refresh()`, retries exactly once with a fresh
CSRF grant after a 403, and the new `csrf: { channel }` option shares rotated tokens between
same-origin tabs over `BroadcastChannel`. The shared Rust realtime frame fixture
(`contract/realtime-frames.json`, 28 frames) is now part of the Node test suite. No npm publish,
tag or ArenaRace pin change was made; publishing waits for the user's decision.

Plugin codegen (`crx plugins generate`) and `createPluginBinding` now accept the JSON-schema
`pattern` keyword on string schemas (CHG-0365). The pattern is compiled once per schema as an
ECMAScript `new RegExp(pattern, 'u')` (unanchored search, like the Rust `regex` crate), checked
after `minLength`/`maxLength`/`enum` in both read and write directions, and a mismatch throws the
same fail-closed `contract` error. A `pattern` that is not a string, is empty, is longer than 1024
characters or is not a valid ECMAScript regex is rejected at generation/binding time with a
`codegen` error. The generated TypeScript type stays `string`; no pattern text is emitted into
comments. Artifacts without `pattern` generate byte-identical output.

### Affected files

- `src/realtime.ts` — subscription tombstones, stale-on-protocol-failure, browser-valid close codes, `signals` durable lookup, monotonic durable cursor, optional-null counters, ticket error envelope.
- `src/player.ts` — single 403 CSRF retry in `#mutation`, `csrf.channel` BroadcastChannel sharing, HTTP error envelope.
- `src/transport.ts`, `src/plugin.ts` — error envelope code/reason kept through retries and command wrapping.
- `src/error.ts` — `CrxError.reason` and the bounded error-envelope reader.
- `contract/realtime-frames.json`, `test/realtime-frames.test.mjs` — Rust frame fixture coverage (TD-41).
- `test/player-realtime.test.mjs`, `test/transport.test.mjs` — regression coverage (14 new red→green tests).
- `src/plugin.ts` (CHG-0365) — `pattern` in `PluginSchema`, `validateSchema` allow-list and regex check, per-schema compiled-regex cache used by the string validator.
- `test/codegen.test.mjs` (CHG-0365) — 2 new tests: pattern accept/reject at runtime, invalid/non-string pattern rejected at generation.
- `package.json`, `package-lock.json`, `README.md`, `MEMORY.md` — patch release metadata.

### Verification

- `npm run build`
- `npm run typecheck`
- `npm test` — 174/174 (was 128/128; CHG-0365 adds 2)
- `npm run check:bundle` — PASS (`dist/player.js` 95391 / 102400)

## [0.1.4] — 2026-10-03

**Change ID:** CHG-0362
**Commit:** `9ed001f`

Realtime ticket issuance now refreshes a stale CSRF grant once and retries the
ticket POST after a 403 caused by a previously dropped mutation response. The
refresh is wired through `PlayerClient`'s existing origin-locked CSRF path; standalone
realtime clients without the callback retain their previous fail-closed behavior.
This closes `docs/specs/SPEC-0362-realtime-ticket-csrf-recovery.md` without changing
ArenaRace, backend repositories, or the publication workflow.
The commit field remains pending because this session was explicitly instructed not
to commit.

### Affected files

- `src/realtime.ts` — typed refresh option and bounded ticket retry.
- `src/player.ts` — lock-protected CSRF refresh wiring.
- `test/player-realtime.test.mjs` — response-loss regression coverage.
- `package.json`, `package-lock.json`, `README.md`, `MEMORY.md` — patch release metadata.

### Verification

- `npm run build`
- `npm run typecheck`
- `npm test` — 120/120
- `npm run check:bundle`

## [Unreleased]

#### [CHG-0368] — 2026-10-16 — The publish workflow creates the GitHub Release

**Commit:** `01db4fc`

`publish.yml` published the package on a `v*.*.*` tag but never created a GitHub Release: v0.1.1 and v0.1.2 were
released by hand and v0.1.5 had none until 2026-10-16, so the Releases page still called v0.1.2 "Latest". The workflow
now extracts the tag's `## [X.Y.Z]` section from `CHANGELOG.md` before publishing (a version without a CHANGELOG
section stops before `npm publish`), appends a compare link to the previous tag, and creates the Release as Latest
after a successful publish. The step is idempotent on re-runs. `contents` permission is now `write` for the Release;
checkout fetches full history so `git describe` finds the previous tag.

### Affected files

- `.github/workflows/publish.yml`
- `CHANGELOG.md`

### Verification

- YAML parsed (PyYAML); step order: verify tag → extract notes → build/typecheck/tests/browser gates/bundle → publish →
  release.
- The extract step's script ran locally against this CHANGELOG with `GITHUB_REF_NAME=v0.1.5`: 58 note lines plus
  `compare/v0.1.2...v0.1.5`; with an unknown version it exits 1 with the missing-section message.
- First real run: the v0.1.6 tag.

### Completed locally

#### [CHG-0363] — 2026-10-03 — Close the generic SDK fixture boundary

**Spec:** `docs/specs/SPEC-0363-generic-sdk-fixture-boundary.md`
**Commit:** `aa7656d`

The generic SDK boundary now rejects consumer-owned identifiers, relocated product examples,
generated binding/artifact paths, and forbidden packed-file content without exempting the boundary
test itself broadly. The generic multi-module lifecycle runner remains available with explicit
gateway arguments, and the publish workflow now invokes an owned, test-only two-gateway harness
through a real npm gate after the existing Chromium gate. No backend, ArenaRace consumer tree, or
npm publish/release was changed or claimed.

### Affected files

- `.github/workflows/publish.yml` — required owned generic lifecycle gate before bundle/publish.
- `package.json`, `README.md` — direct runner and owned-gateway npm entrypoints/documentation.
- `test/generic-browser-gateway.mjs` — self-contained generic HTTP/WebSocket gateway harness.
- `test/generic-multi-module-browser-gate.mjs` — starts two owned gateways and invokes the runner.
- `test/generic-browser-gate.test.mjs`, `test/generic-browser-gateway.test.mjs` — gate wiring and harness contract tests.
- `test/sdk-boundary.test.mjs` — fail-closed source and packed-file boundary probes.
- `docs/specs/SPEC-0363-generic-sdk-fixture-boundary.md` — local tasks and DoD closure.

### Verification

- `npm run build`
- `npm run typecheck`
- `npm test` — 125/125
- `npm run test:browser` — 33 Chromium assertions
- `npm run test:browser:generic:owned` — 2 Chromium profiles, 2 owned gateways, 6 assertions/profile, reconnect/resume passed
- `node --test test/sdk-boundary.test.mjs` — source and packed path/content probes passed
- `npm run check:bundle` — player 92,884 bytes; realtime 45,379 bytes

#### [CHG-0363 follow-up] — 2026-10-03 — Reap partial generic browser-gate startups

**Spec:** `docs/specs/SPEC-0363-generic-sdk-fixture-boundary.md`
**Commit:** `4edb654`

The owned generic browser gate now tracks each proxy and browser immediately after its
startup succeeds, closes already-owned resources when a later startup fails, and cleans
up the proxy itself if listening fails. Gateway readiness failures now kill and await the
child before rethrowing, with real early-exit and timeout probes. The helper test covers
only returned resources, matching the ownership contract; no backend, ArenaRace consumer,
or npm publish/release was changed or claimed.

### Affected files

- `test/generic-browser-startup-cleanup.mjs` — sequential ownership tracking and drain cleanup.
- `test/generic-browser-startup-cleanup.test.mjs` — partial-startup cleanup regression test.
- `test/generic-multi-module-browser-e2e.mjs` — failure-safe proxy/browser lifecycle startup and teardown.
- `test/generic-browser-gateway.test.mjs` — child reaping probes for early exit and readiness timeout.

### Verification

- `npm run build`
- `npm run typecheck`
- `npm test` — 128/128
- `npm run test:browser` — 33 Chromium assertions
- `npm run test:browser:generic:owned` — 2 Chromium profiles, 2 owned gateways, reconnect/resume passed
- `node --test test/sdk-boundary.test.mjs` — source and packed path/content probes passed
- `npm run check:bundle` — player 92,884 bytes; realtime 45,379 bytes

#### [CHG-0363 follow-up 2] — 2026-10-03 — Reap owned gateway readiness failures

**Spec:** `docs/specs/SPEC-0363-generic-sdk-fixture-boundary.md`
**Commit:** `684a646`

The owned publish gate now uses the same executable gateway-process lifecycle that its
readiness regression probes exercise. Early child exits and readiness timeouts clear their
timers/listeners, terminate the child when needed, and await its exit before propagating the
failure. The generic boundary and external publish/release scope remain unchanged.

### Affected files

- `test/generic-browser-gateway-process.mjs` — shared owned gateway startup and reaping lifecycle.
- `test/generic-multi-module-browser-gate.mjs` — production gate wired to the shared lifecycle.
- `test/generic-browser-gateway.test.mjs` — executable early-exit and timeout regression coverage on the production path.

### Verification

- `node --test test/generic-browser-gateway.test.mjs` — 3/3
- `npm run build`
- `npm run typecheck`
- `npm test` — 128/128
- `npm run test:browser` — 33 Chromium assertions
- `npm run test:browser:generic:owned` — 2 Chromium profiles, 2 owned gateways, reconnect/resume passed
- `node --test test/sdk-boundary.test.mjs` — source and packed path/content probes passed
- `npm run check:bundle` — player 92,884 bytes; realtime 45,379 bytes

## [0.1.3] — 2026-10-02

### Release gate hardening — 2026-10-03

**Change ID:** CHG-0361
**Commit:** `a703a0f`

The GitHub Packages publish workflow now runs the real Chromium browser runtime test before
publishing. This closes the gap between the documented local browser gate and the tag-based
release path; no SDK API or package version change is introduced.

### Verification

- `npm run build`
- `npm run typecheck`
- `npm test` — 119/119
- `npm run test:browser` — 33 Chromium assertions
- `npm run check:bundle`

**Change ID:** CHG-0360
**Commit:** `3b8ac93`

Strict CSRF response-loss toparlanması eklendi. Sunucuda commit olup yanıtı kaybolan
bir plugin command sonrasında sonraki idempotent mutation 403 alırsa SDK yeni CSRF
grant'ini alır ve aynı idempotency key ile yalnız bir kez tekrar dener; origin/auth
reddi yine fail-closed kalır.

### Verification

- `npm run build`
- `npm run typecheck`
- `npm test` — 119/119
- `npm run check:bundle`

## [0.1.2] — 2026-09-29

**Change ID:** CHG-0358
**Commit:** `46abd8e`

Guest cookie-session bootstrap ve guest-to-email upgrade desteği eklendi. SDK,
guest bootstrap için browser CSPRNG ile 32-byte token üretir; token yalnız CSRF
korumalı mutation gövdesinde kullanılır ve response-loss durumunda aynı mutation'ı
körlemesine tekrar göndermez. Upgrade aynı `PlayerId` üzerinde session probe ile
tamamlanır; session/refresh/access token public state'e taşınmaz.

### Verification

- `npm run build`
- `npm run typecheck`
- `npm test` — 118/118
- `npm run check:bundle`

## [0.1.1] — 2026-09-27

**Change ID:** CHG-0355
**Commit:** `0b935fe`

Initial standalone release of the Open Play TypeScript SDK. The package is published
as `@ferdiunal/open-play-ts` through the tag-validated GitHub Packages workflow; the
existing RouteRush `@open-play/sdk` vendor pin remains unchanged.

### Verification

- `npm run build`
- `npm run typecheck`
- `npm test` — 115/115
- `npm run check:bundle`
