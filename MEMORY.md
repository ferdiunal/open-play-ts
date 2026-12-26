# Open Play TypeScript SDK memory

- **CHG-0384 / SPEC-0384 (2026-12-26):** 0.2.0 (unpublished) also carries Open Play SPEC-0265: `maxPendingInputs` up to 32, exported as
  `MAX_REALTIME_PENDING_INPUTS`; default 4 unchanged. On `feat/spec0384-input-window-32`; must reach `main` before 0.2.0 is published. → CHG-0384

- **CHG-0383 / SPEC-0383 (2026-12-26):** 0.2.0 = Open Play SPEC-0262 (`main` after PR 247 + CHG-1262): `/multiplayer`, `/server`, `player.inventory|items|
  merchants|characters`, `profile`, `diagnostics`, `RealtimeClient.link`; source files are now byte-equal to Open Play except the package name, generated headers and
  `src/generated/pin.json`. Gates need Node 22. → CHG-0383

- **CHG-0382 / SPEC-0382 (2026-11-16):** 0.1.20 = Open Play SPEC-0253 S4 (CHG-1135, TD-2095): `join()` accepts `recovering` when the socket is open,
  `sessionEpoch` is set and no recovery flight runs (a fresh subscription waiting for its first snapshot no longer blocks the next join); during a real
  reconnect it rejects with `RealtimeClientErrorCode.ConnectionNotReady` (`connection_not_ready`); `leave()` sends `Leave` on an open socket.
  Published locally 2026-11-16 on the user's overnight go-ahead. → CHG-0382

- **CHG-0381 / SPEC-0381 (2026-11-15):** 0.1.19 = Open Play `c2a363a56` (CHG-1114/1115, SPEC-0249) `player.serverClock` (`GET /v1/time`) and
  `player.loginReward` (`status`/`claim`, bigint amounts); on `feat/spec0381-sdk-0.1.19-clock-login-reward`. Publish is local, after the Open Play deploy.
  Gates need Node 22 (Node 26 breaks two OAuth sessionStorage tests). → CHG-0381

- **CHG-0380 / SPEC-0380 (2026-11-14):** 0.1.18 = Open Play `0f9f7caca` (CHG-1098, SPEC-0248 S3) page FPS report: `FrameRateMeter`,
  `PerfReport` frame only when the ticket says `x-crx-realtime-features: perf_report`, `perfReport: false` opt-out; on `feat/spec0380-sdk-0.1.18-perf-report`.
  Publish is local, after the server deploy (Open Play CHG-1102). → CHG-0380

- **CHG-0379 / SPEC-0379 (2026-11-08):** 0.1.17 = Open Play `4d88d5bd` (CHG-1007, SPEC-0240) token mode, `signInWithPopup`/`linkWithPopup`,
  `adoptCookieSession`, realtime ticket Bearer, on `feat/spec0379-sdk-0.1.17-token-popup`; `rename` kept; README examples neutral. Publish is local. → CHG-0379

- **CHG-0378 / SPEC-0378 (2026-11-04):** 0.1.16 = Open Play `8686111c` player.data, deleteAccount, conflictVersion, generator `packageName`
  on `feat/spec0378-sdk-0.1.16`; `rename` kept; product artifacts dropped. Publish is local (`npm publish`). → CHG-0378

- **CHG-0377 / SPEC-0377 (2026-11-02):** 0.1.15 = Open Play `1948c12a` content groups + table field, store, reward tables, notifications,
  core leaderboard on `feat/spec0377-sdk-0.1.15-content-groups`; goldens at `contract/content-group*-golden.json`; Open Play pin
  checks and product artifacts dropped. Local gates green (475/475). Publish is local (`npm publish`). → CHG-0377

- **CHG-0376 / SPEC-0376 (2026-11-01):** 0.1.14 = Open Play `d45682cc` catalog client (`PlayerClient.catalog`, `CrxClient.catalog`,
  `watchCatalogEntry`, `examples/catalog-viewer`) on `feat/spec0376-sdk-0.1.14-catalog`; golden at `contract/catalog-golden.json`;
  two Open-Play-path tests dropped. Local gates green (413/413). Publish is local (`npm publish`). → CHG-0376

- **CHG-0375 / SPEC-0375 (2026-11-01):** 0.1.13 (never published before) = Open Play `592353df` generic SDK changes ported on
  `feat/spec0375-sdk-0.1.13`: OAuth browser binding (CHG-0767), e-mail/password surface (CHG-0774), `invalid_payload` tests
  (CHG-0783). `session.rename` stays (own surface; Open Play copy has none). Product-artifact files not ported (SPEC-0363).
  Local gates green (396/396). Publish is local (`npm publish`, Actions billing-blocked). → CHG-0375

- **CHG-0374 / SPEC-0374 (2026-10-27):** 0.1.12 ready locally on `feat/spec0374-idle-close-0.1.12` (Open Play SPEC-0181
  K9 + K10 + K11 / CHG-0688): `RealtimeStatus` `"idleClosed"` (terminal), `RealtimeClientOptions.onIdleClose(info)` (also via
  `createPlayerClient({ realtime: { onIdleClose } })`), `isIdleClose(info)`, `REALTIME_IDLE_CLOSE_CODE` (4100) /
  `REALTIME_IDLE_CLOSE_REASON` (`idle_timeout`); the park state is opt-in (without `onIdleClose` a 4100 close reconnects like
  0.1.11); unrelated `ResyncRequired` resyncs only the matching subscription (no `requestId` → only subscriptions with a
  durable cursor, unmatched `requestId` ignored). Port of the Open Play copy (`fa0fd7ba` + `e95b07be`, base `36778411`):
  `src/realtime.ts` was byte-identical at that base, so the patch applied as is, except one JSDoc product name (the SPEC-0363
  boundary test forbids product names in `src`); the SPEC-0179 product-artifact files that came in through the Open Play
  merge `21311c3c` (`examples/package-ride.generated.ts`, `src/generated/pin.json`, `test/rust-artifact-contract.test.mjs`)
  are not ported. Local gates green (311/311, 33 Chromium assertions, generic owned gate, bundle 29,638 B gzip). Merge, tag
  and publish belong to the coordinator after the Open Play gates pass. → CHG-0374

- **CHG-0372 / SPEC-0372 (2026-10-22):** 0.1.10 ready locally on `feat/guest-bootstrap-banned-0.1.10` (Open Play SPEC-0159
  S2, K8g + K9 + B7 / CHG-0580): `signInGuest` persists the guest bootstrap capability (`guestBootstrap`: `localStorage` in a
  browser, memory elsewhere, `false` = never, or a custom `GuestBootstrapStore`) and replays it after a lost session; HTTP 403
  `account_banned` sets the new terminal `banned` session state (never re-sent, secret kept, no new guest); identity endpoints
  (`signInEmail`/`signUpEmail`/`signInGuest`/`upgradeGuest`) re-send a 403 only for a CSRF rejection. Port of the Open Play repo
  copy at `15854c2` onto this package's own session code (`retryOnlyCsrfRejected`/`csrfAcceptedFailures` instead of Open Play's
  `csrfRejectionOnly`/`ENDPOINT_REJECTIONS`); product-artifact parts (1.39.0 binding, version-gate and artifact pins,
  `pin.json` hash) are not ported (SPEC-0363). Local gates green (299/299). Commit hash, push, tag and publish belong to the
  coordinator. → CHG-0372
  - Closes the CHG-0367 debt "sign-in/sign-up/`upgradeGuest` still retry every 403". `isCsrfRejection` also treats a JSON
    machine `code` as an endpoint decision, so `rename`/`changePassword` share that rule (no change against the real server,
    which answers text/plain there).
  - Independent review (2026-10-22, 1 medium + 7 low) applied as a second commit and mirrored into the Open Play copy: `logout`
    from the `banned` state no longer clears the stored secret (it used to, which let a banned player open a new guest), a
    missing `crypto.getRandomValues` throws `Configuration` before the state changes (0.1.9 behaviour), `rotate(rejected)` is
    compare-and-swap, custom-store calls time out after 3 s and fall back to memory while `signInGuest` obeys the call's
    `timeoutMs`/`signal`, the store scope lower-cases the environment id, and the ambient `localStorage` is used only with a
    `window` (a process-wide server storage would share secrets between players).
  - Known limit: the compare-and-swap is best effort; two tabs that read and write the store at the same instant can still
    create two guests (no atomic store primitive).

- **CHG-0371 / SPEC-0371 (2026-10-17):** 0.1.9 ready locally on `feat/state-keepalive-0.1.9` (Open Play SPEC-0148 S1b,
  K20 / CHG-0522): `PluginModuleDefinition.stateKeepalive?` (`PluginStateKeepalive`, re-exported from `./player`) and
  `stateRetentionMs?`, validated like Rust `validate_state_keepalive` and passed into the frozen binding module. Port of the
  Open Play repo copy at `a2f29a5`; product-artifact parts (1.38.0 binding, version-gate test, two-game example) are not
  ported (SPEC-0363). Local gates green (256/256). Push, PR, tag and publish belong to the main session. → CHG-0371
  - 0.1.8 already binds a 1.38 artifact (no module key allowlist; the SDK only compares the pinned `schemaSha256` string,
    which Rust computes over `schemas` alone) but drops the two fields; the generated binding source is the same under both
    versions.

- **CHG-0370 / SPEC-0370 (2026-10-17):** 0.1.8 ready locally on `feat/session-integrity` (Open Play SPEC-0147 D1 + D3,
  T6): the realtime ticket runs in the player's CSRF mutation lane through `RealtimeClientOptions.csrfExchange` (shared
  origin lock, rotated token adopted before release, single 403 retry, no 401 retry, deadline-bounded), replacing the
  unlocked SPEC-0362 PlayerClient wiring (standalone `getCsrfToken`/`refreshCsrfToken` unchanged); `AuthenticatedSession`
  gains `displayName`/`email` from `GET /v1/auth/session` (kept for the same player when omitted/malformed, cleared on
  `signedOut`, `rename` writes the confirmed name). Local gates green (253/253, incl. the code review fixes: atomic 403 recovery, in-lane deadline/scope checks). Commit hash, push, tag and publish belong
  to the main session. → CHG-0370
  - Depends on the Open Play server adding `displayName`/`email` to `SessionDto`; until then the fields stay absent and
    only `rename` fills `displayName`.

- **CHG-0369 / SPEC-0369 (2026-10-16):** 0.1.7 ready locally on `feat/realtime-input-pipelining` (Open Play
  SPEC-0146 T2): strict input pipelining — `RealtimeClientOptions.maxPendingInputs` (1..8, default 4, capped by
  descriptor `burst`), client token bucket from descriptor `ratePerSecond`/`burst`, refusals before `inputSeq`, and
  `inputEpoch` so one sequence gap starts exactly one full resync. Local gates green (230/230). Not pushed, tagged or
  published; ArenaRace consumer (SPEC-0146 D6/T5) is a separate change. `CHG-0368` was already the publish-workflow
  entry, hence 0369. → CHG-0369
  - Review follow-up (2026-10-16): the client bucket re-anchors when the clock steps back instead of freezing
    (M1); a local failure after the send gate (frame-size `Contract`, `#sendFrame` buffer `Backpressure`/socket
    error) gives back its `inputSeq` and bucket token, codec `Contract` its token — the P0 debt (Open Play TD-84)
    is fixed. Local gates green (233/233). → CHG-0369 follow-up

- **CHG-0367 / SPEC-0367 (2026-10-16):** 0.1.6 ready locally on `feat/session-display-name-password`:
  `session.rename({ displayName })` and `session.changePassword({ currentPassword, newPassword })` over
  `#mutation` with an opt-in `MutationPolicy` (in-lock scope check, in-lock 204 → `signedOut`, no retry of
  a CSRF-accepted 403). Local gates green (205/205). Not pushed, tagged or published; PR and `v0.1.6` tag
  belong to the main session. → CHG-0367
  - Review follow-up (2026-10-16): 401 marks `reauthRequired` only for the same session generation;
    `MutationPolicy.beforeSend` + `sent` flag, so an unsent POST (lock-queue cancel, CSRF grant failure)
    is no longer `UnknownOutcome`; docs/tests aligned. Local gates green (218/218). → CHG-0367 follow-up
  - Debt (SDK): `timeoutMs` is per HTTP request, not a total deadline, and the lock wait and in-lock CSRF
    grant ignore the caller signal (documented for rename/changePassword; `completeOAuth` JSDoc still says
    "toplam deadline"). A token-less 403 followed by a failed CSRF re-grant still reports `UnknownOutcome`.
  - Debt (Open Play test, to report): no test asserts that handler/extractor error responses carry
    `x-csrf-token` and CSRF rejects do not (change-password wrong-password 403, rename 401/400 vs stale
    token 403); the SDK's "rotated token = handler refusal" rule depends on it. → CHG-0367 follow-up
  - Debt (SDK): sign-in/sign-up/`upgradeGuest` still retry every 403, so a wrong-password sign-in sends the
    credentials twice; apply `retryOnlyCsrfRejected` there. `#authenticateWithMutation` passes
    `operation: path` (contains `/`, nulled by `safeMetadata`); `CrxError.attempts` is always 0 for
    `#request` errors. The session has no display name until Open Play's `SessionDto` carries one.
  - Debt (Open Play, to report): change-password OpenAPI lacks 401/422 and the request body schema;
    `find_credential_for_player` is not environment-scoped; rename/change-password errors are text/plain,
    so 400 sub-reasons (`Length`/forbidden character, weak password) never reach the SDK as a `code`.
  - Consumer migration (raw fetch → 0.1.6) is a separate repository change.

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
- Son iş: `SPEC-0374` AFK soket kapanışı (`idleClosed`) ve ilişkisiz `ResyncRequired` daraltması (0.1.12) → `CHG-0374` (branch `feat/spec0374-idle-close-0.1.12`).
