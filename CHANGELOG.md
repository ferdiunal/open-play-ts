# Changelog — Open Play TypeScript SDK

## [0.1.7] — 2026-10-16

**Change ID:** CHG-0369 (Open Play SPEC-0146 D1–D4, task T2: realtime strict input pipelining)
**Spec:** `docs/specs/SPEC-0369-realtime-input-pipelining.md`
**Commit:** `f925dd3`

Strict realtime input is no longer limited to one unresolved input per subscription. `RealtimeClientOptions` gains
`maxPendingInputs` (integer 1..8, default 4; anything else is `Configuration`, validated like the other options and
passed through `createPlayerClient({ realtime })`). The effective window is `min(maxPendingInputs, descriptor.burst)`.
When the input descriptor carries both `ratePerSecond` and `burst`, each subscription also keeps a client token bucket
(capacity `max(1, burst − ceil(ratePerSecond / 2))`, refill `ratePerSecond`/s, full after every join, timed by the
injected `RealtimeClock.now()`, no timers), so an honest client stays under the server's per-subscription bucket. A full
window or an empty bucket rejects `input.send` with `Backpressure` (`operation: "input"`) **before** an `inputSeq` is
consumed, so a refused send never opens a sequence gap. Malformed rate metadata on a hand-built module fails closed
with `Contract`. Each subscription now counts recovery cycles (`inputEpoch`, bumped by `markRecovering` and
`markJoined`) and every pending input records the epoch it was sent in; a `ResyncRequired` ACK, or a correlated
`ResyncRequired` Error, only requests a full resync when its epoch is current. The first ACK of a sequence gap starts
the single resync; the other in-flight inputs of the same gap settle with their own result and no longer fence the
subscription `stale`. A correlated input error from an older epoch also no longer falls back to resyncing every
subscription. A pre-CAS rejection (Error frame, e.g. the server's `RateLimited` → `CapacityExceeded`) still rejects
only that input. The one-resync-per-recovery-cycle rule and "a failed resync fences stale" are unchanged.

**Anlatı:** Yüksek gecikmede sürüş, SDK ACK gelmeden ikinci input'u göndermediği için gerçek zamanın çok gerisinde
akıyordu (150 ms RTT'de ~7,6 input/s). Artık abonelik başına dört input ACK beklemeden uçuşta olabilir; istemci kendi hız
sınırını sunucununkinden sıkı tutar ve pencere/bucket reddi sıra numarası harcamaz. Pipeline'daki tek bir ret, aynı
boşluğun ACK'lerini tek bir full resync'e çevirir ve aboneliği öldürmez. Sunucu, wire formatı, `exactKeys` doğrulaması ve
ArenaRace tarafı bilerek değiştirilmedi; gönderim kapısından sonraki yerel hataların sıra harcaması (P0'dan beri) borç
olarak kaldı.

### Affected files

- `src/realtime.ts` — `maxPendingInputs` option and validation; window + bucket gate ahead of `nextInputSequence()`;
  rate-metadata check; `PendingInput.inputEpoch`; epoch guard in `#handleAck` and the `#handleErrorFrame` input branch
  (plus no all-subscriptions fallback for a correlated stale-epoch input); `inputEpoch`, `takeInputToken` and the
  bucket reset on the subscription.
- `test/player-realtime.test.mjs` — 12 new tests (window, pipelined ACK order, mid-pipeline rejection, three gap ACKs,
  correlated `ResyncRequired` Error, pre-rejoin ACK, client bucket, no-metadata path, option validation, burst cap,
  malformed metadata, 150 ms RTT simulation); `artifact()` accepts `inputLimits`.
- `test/types.ts` — typed `maxPendingInputs` read.
- `README.md` — "Strict input pipelining" paragraph; release example `v0.1.7`.
- `package.json`, `package-lock.json` — 0.1.7 (root version fields only).
- `docs/specs/SPEC-0369-realtime-input-pipelining.md`, `MEMORY.md` — spec and memory entry.

### Verification

Local only (2026-10-16, Node 22.23.3, every command under
`systemd-run --user --scope -p MemoryMax=1500M -p MemorySwapMax=256M`, browser gates `MemoryMax=3G`):

- Red first: the 12 new tests against the 0.1.6 source fail 11; the no-metadata test is a regression guard that passes
  before and after. The 150 ms simulation measures 33 ACKs / 5 s with the old window (≈ 6.6/s) and 98 with the new one.
- `npm run build` — PASS
- `npm run typecheck` — PASS
- `npm test` — 230/230 (218 + 12 new); "ResyncRequired triggers one automatic full resync and a second resync failure
  fences stale" unchanged and green
- `npm run test:browser` — 33 Chromium assertions
- `npm run test:browser:generic:owned` — 2 profiles, 2 owned gateways, 6 assertions/profile (fixture inputs carry
  `ratePerSecond: 20`, `burst: 40`)
- `npm run check:bundle` — PASS: `dist/player.js` 98,977 B minified / 27,729 B gzip (gzip budget 102,400; was
  98,282 / 27,487), `dist/realtime.js` 47,656 / 13,952 (was 46,958 / 13,673)
- `git diff --check` — clean
- Mutation checks on `dist/realtime.js` (restored afterwards; realtime test file, 16/16 killed): no ACK epoch guard →
  4 tests; no Error-branch epoch guard → 1; all-subscriptions fallback restored → 1; no bucket reset on join → 1;
  capacity = burst → 1; no burst cap → 1; no `markRecovering` epoch bump → 3; no `markJoined` epoch bump → 1; sequence
  consumed before the gate → 2; bucket ignored → 1; window `>` instead of `>=` → 4; refill ignores time → 2; default
  window 1 → 7; maximum 7 → 1; burst / rate metadata checks dropped → 1 each.

#### [CHG-0369 follow-up] — 2026-10-16 — Apply the stage-end review findings

**Spec:** `docs/specs/SPEC-0369-realtime-input-pipelining.md` ("Uygulama notları (CHG-0369 follow-up)")
**Commit:** `9250559`

The client input token bucket no longer freezes when the clock steps back. It used to keep its anchor at
`max(bucket.at, now)`, so after the default `Date.now()` clock jumped back (e.g. an NTP correction) no token was
refilled until the clock caught up with the old anchor — five minutes back meant five minutes of `Backpressure`
(review M1). Now a step back refills nothing, the anchor always moves to `now`, and refilling resumes at
`ratePerSecond` from the next tick. `defaultClock` is unchanged. A local failure after the send gate, before the
frame reaches the socket, no longer consumes an `inputSeq` or a bucket token (review LOW, Open Play TD-84): the
frame-size `Contract` and a throwing `#sendFrame` (socket-buffer `Backpressure`, closed socket, `socket.send`
error) give the sequence back through the new `rewindInputSequence(seq)` (it rewinds only while `seq` is still the
subscription's latest, which always holds on this synchronous path) and refund the token through
`refundInputToken()`. The next input reuses the sequence, so the server sees no gap and no `ResyncRequired` → full
resync follows. A codec `Contract` (it fails before any sequence is taken) now refunds its token too. The pending
input map is unchanged: it was already cleared when `#sendFrame` throws. README and JSDoc now say that every
`Backpressure` of `input.send` (window, bucket, socket buffer) and these local `Contract`/send errors leave the
sequence and the token untouched, and the SPEC-0369 debt note is closed.

**Anlatı:** Aşama sonu incelemesinin iki bulgusunu önce kırmızı testle düzelttim: geri giden saatte bucket'ın donması
(M1) ve gönderim kapısından sonraki yerel hatanın sıra ile token harcaması (TD-84). Sıra yalnız hâlâ son verilen sıraysa
geri alınır, token aynı senkron gönderim içinde geri konur; ikisi de frame sokete hiç verilmediğinde olur. Varsayılan
saati (`Date.now()`) bilerek değiştirmedim; monoton saat isteyen consumer `clock` enjekte etmeye devam eder. Push, tag ve
yayın yapılmadı.

### Affected files

- `src/realtime.ts` — `takeInputToken` re-anchors on every call and refills `max(0, now − at)`; `#sendInput` takes
  the sequence after the session-epoch check and, on the frame-size `Contract` or a `#sendFrame` throw, calls
  `rewindInputSequence` and `refundInputToken` (codec `Contract`: token only); new subscription methods
  `rewindInputSequence(seq)` and `refundInputToken()`; JSDoc of `maxPendingInputs` and `takeInputToken`.
- `test/player-realtime.test.mjs` — 3 new tests: "client input token bucket re-anchors when the clock steps back and
  keeps refilling at the descriptor rate", "an oversize or unencodable strict input fails with Contract and gives back
  its inputSeq and bucket token", "a socket buffer Backpressure or send error after the gate gives back the inputSeq
  and the bucket token".
- `README.md`, `docs/specs/SPEC-0369-realtime-input-pipelining.md`, `MEMORY.md` — contract wording, follow-up notes,
  debt closed.

### Verification

Local only (2026-10-16, Node 22.23.3, every command under
`systemd-run --user --scope --quiet -p MemoryMax=1500M -p MemorySwapMax=256M env NODE_OPTIONS=--max-old-space-size=384`,
browser gates `MemoryMax=3G`):

- Red first: the 3 new tests against the pre-follow-up source (`0487bd4`) fail 3/3 — the step-back test gets
  `Backpressure` 50 ms after the clock moved forward again, the oversize test gets `Backpressure` instead of the codec
  `Contract` (the oversize input had spent the only token), the socket test gets `Backpressure` on input 29 (both
  failed sends had spent a token and a sequence).
- `npm run build` — PASS
- `npm run typecheck` — PASS
- `npm test` — 233/233 (230 + 3 new); realtime file 70/70
- `npm run test:browser` — 33 Chromium assertions
- `npm run test:browser:generic:owned` — 2 profiles, 2 owned gateways, 6 assertions/profile
- `npm run check:bundle` — PASS: `dist/player.js` 99,265 B minified / 27,810 B gzip (gzip budget 102,400; was
  98,977 / 27,729), `dist/realtime.js` 47,945 / 14,019 (was 47,656 / 13,952)
- `git diff --check` — clean
- Mutation checks on `dist/realtime.js` (restored afterwards; realtime test file): the 16 CHG-0369 mutants are all
  killed again (refill-ignores-time now also by the step-back and oversize tests). 10 new ones, 9 killed: anchor
  kept at `max(at, now)` (the old freeze) → step-back test; negative refill on a step back → step-back test; no
  rewind / no refund on the frame-size `Contract` → oversize test (1 each); no rewind / no refund after a
  `#sendFrame` throw → socket test (1 each); no refund on the codec `Contract` → oversize test; refund of two tokens
  → socket test; `rewindInputSequence` a no-op → oversize and socket tests. Surviving: dropping the
  `#inputSeq === seq` guard in `rewindInputSequence` (equivalent: on the synchronous send path the rewound sequence is
  always the latest; the guard only fences a future asynchronous caller).

## [0.1.6] — 2026-10-16

**Change ID:** CHG-0367 (Open Play SPEC-0130 B / CHG-0466 display-name endpoint; player change-password endpoint)
**Spec:** `docs/specs/SPEC-0367-session-display-name-and-password.md`
**Commit:** `1a7afe7`

`PlayerSession` gains `rename({ displayName })` (`POST /v1/auth/session/display-name`) and
`changePassword({ currentPassword, newPassword })` (`POST /v1/auth/change-password`), so consumers stop
calling these authenticated endpoints with raw `fetch` next to the SDK, which rotated the strict CSRF
token behind the SDK's back and raced its mutations. Both go through `#mutation` (origin lock,
`x-csrf-token`, rotated-token capture, error → `CrxError`). Inside the lock, before every attempt and again
after a CSRF grant had to be fetched, the session must still be `authenticated` for the player captured at
call time; otherwise the call ends with `ScopeChanged` and nothing is sent. A 403 that carries a rotated
`x-csrf-token` has passed Open Play's `csrf_guard`, so the refusal came from the handler: these two methods
do not retry it (opt-in `MutationPolicy.retryOnlyCsrfRejected`), while a token-less 403 (CSRF/origin
rejection) is still retried exactly once with a fresh grant.

`rename` leaves the session state object, generation, plugin bindings and realtime untouched and returns
the server's normalized name (the SDK never normalizes or stores it); 401 → `Auth` + `reauthRequired`;
400/422/429/5xx → `Http`; response loss → `UnknownOutcome` (`deliveryState: 'uncertain'`), never resent.
`changePassword` on 204 applies the `logout` transition (generation +1, `scopeInvalidated`, realtime
invalidation, CSRF token cleared, `{ status: 'signedOut' }`), because the server revokes every session of
the player on every device and clears the cookies. The transition runs inside the origin lock
(`MutationPolicy.afterResponse`), so a mutation queued behind the password change never runs on the dead
session. A CSRF-accepted 403 becomes `Http` 403 with `reason: 'current_password_rejected'` (password sent
once, session kept); 400 (new-password policy) → `Http`; 401 → `Auth` + `reauthRequired`; 5xx, response
loss, timeout, in-flight cancel or a non-204 2xx → `UnknownOutcome` (`deliveryState: 'uncertain'`) +
`reauthRequired`, with no blind resend and no automatic session probe. Every error carries `operation`
(`rename` / `change_password`) and never the server text; passwords only ever enter the change-password
request body. Existing callers (`refresh`, `logout`, sign-in/up, `upgradeGuest`, OAuth, plugin commands)
keep their behaviour. New root type exports: `RenameInput`, `RenameResult`, `ChangePasswordInput`.

Beyond the spec draft, both found by the new tests: the 204 → `signedOut` transition moved inside the
origin lock (`afterResponse`; test C2 showed a queued rename slipping through before the transition), and
the scope check is repeated after an in-lock CSRF grant fetch (test C5: a lock-free `restore()` can switch
players while the grant is in flight). Deliberately not done: the session still carries no display name
(Open Play's `SessionDto` has none); sign-in, sign-up and guest upgrade still retry credential 403s (new SDK
debt, recorded in MEMORY). No push, tag, publish, consumer or Open Play change was made.

### Affected files

- `src/player.ts` — `RenameInput`, `RenameResult`, `ChangePasswordInput`; `PlayerSession`/port/façade methods; `rename` and `changePassword`; `MutationPolicy` (`beforeAttempt`, `afterResponse`, `retryOnlyCsrfRejected`) in `#mutation`; rotated-token marking of failures in `#request`; scope helpers (`#requireAuthenticated`, `#assertSamePlayer`, `#markReauthRequired`, `#endAllSessions`); `validDisplayNameText`/`validPasswordText` (email auth validation unchanged).
- `src/index.ts` — root export of the three new types.
- `test/player-session-account.test.mjs` (new) — 31 tests: R1–R12 rename, P1–P12 password (each with the S1 password-leak check), C1–C5 origin-lock ordering, S2 CSRF channel, T1 opt-in regression.
- `test/types.ts` — typed calls and `@ts-expect-error` negatives; types imported from the root entry.
- `README.md` — "Görünen ad ve parola" section, 403 retry exception, status line, release example `v0.1.6`.
- `package.json`, `package-lock.json` — 0.1.6 (version fields only).
- `docs/specs/SPEC-0367-session-display-name-and-password.md`, `MEMORY.md` — spec closure and memory entry.

### Verification

Local only (2026-10-16, Node 24.21.0, every command under `systemd-run --user --scope -p MemoryMax=4G`):

- `npm run build` — PASS
- `npm run typecheck` — PASS
- `npm test` — 205/205 (174 baseline + 31 new; red first: 30/31 failed with `rename`/`changePassword` "is not a function", T1 is a regression guard that already passed)
- `npm run test:browser` — 33 Chromium assertions
- `npm run test:browser:generic:owned` — 2 profiles, 2 owned gateways, 6 assertions/profile
- `npm run check:bundle` — PASS: `dist/player.js` 98,071 B minified / 27,412 B gzip (gzip budget 102,400; was 95,391 / 26,723), `dist/realtime.js` 46,958 / 13,673
- `git diff --check` — clean
- Mutation checks on `dist/player.js` (restored afterwards): no pre-attempt scope check → C4 fails; no post-grant re-check → C5; no opt-in no-retry → R4, P2, P10, S2; no rotated-token marking → R4, P2, P4, P10, S2; no `afterResponse` → C1, C2, C3, P1, P3, S2; CSRF token kept after success → P1.

#### [CHG-0367 follow-up] — 2026-10-16 — Apply the branch review findings

**Spec:** `docs/specs/SPEC-0367-session-display-name-and-password.md` ("Uygulama notları (CHG-0367 follow-up)")
**Commit:** `5044126`

A 401 from `rename` or `changePassword` now marks `reauthRequired` only while the session that sent the
request is still current (same player **and** generation). Before, a 401 for a request sent under an older
session downgraded a session that a lock-free `restore()` had established for the same player while the
request was in flight (review scenario X7, now R13/P13). The uncertain change-password paths (5xx, response
loss, non-204 2xx) still mark any `authenticated` state of the same player, since the server may have
revoked that newer session too (P14), and never touch another player or a transitional state such as an
in-flight `refresh` (P14, P15). `MutationPolicy` gains `beforeSend`, which runs in the origin lock after the
CSRF token is in hand and right before `#request` (no `await` until `fetch`). Both methods use it to record
whether the POST was actually dispatched. A cancel while waiting for the origin lock now ends with
`Cancelled`, and a failed CSRF grant fetch ends with that request's own error. Neither is `UnknownOutcome`
any more, and `changePassword` no longer forces `reauthRequired` when the password provably never left
(X2/X3, now R18–R20, P16, P17). JSDoc, README and the spec now say what the code does: `ScopeChanged` after a
`rename` response also covers the same player's in-flight `refresh`/`restore` (X1, R17), and `timeoutMs`
applies to each HTTP request (lock wait and CSRF grant are not cut by the caller signal). New tests also pin
the `scopeInvalidated` publish and the realtime close on a 204 (P1), a rename timeout, a caller abort after
dispatch and dispose in flight (R14–R16), and the non-200 2xx `Contract` with status (R10). Deliberately not
done: the remaining conservative case (a token-less 403 followed by a failed CSRF re-grant still reports
`UnknownOutcome`), a total deadline across the lock/grant/POST requests, and the Open Play regression test
for `x-csrf-token` on handler error responses (cross-repo debt, recorded in MEMORY). No push, tag or publish.

### Affected files

- `src/player.ts` — `#markReauthRequired(owner, sameSession = true)` with the generation guard; `MutationPolicy.beforeSend` called in `#mutation`; `sent` tracking and the "never dispatched" short-circuit in `#rename`/`#changePassword`; JSDoc of both methods.
- `test/player-session-account.test.mjs` — 13 new tests (R13–R20, P13–P17); P1 (recording browser adapter + connected realtime socket), R10 (201/204) and P14 (500 and 200 replies) extended.
- `README.md`, `docs/specs/SPEC-0367-session-display-name-and-password.md`, `MEMORY.md` — contract wording, error/state tables, follow-up notes and debts.

### Verification

Local only (2026-10-16, Node 24.21.0, every command under `systemd-run --user --scope -p MemoryMax=4G`):

- Red first: the 44-test file built against the pre-follow-up source (`f52aa76`) fails exactly 7: R13 and P13 (X7, `reauthRequired` instead of the restored session) and R18, R19, R20, P16, P17 (X2/X3, `unknown_outcome`). R14–R17, P14, P15 and the P1/R10 extensions pin behaviour that already held and were checked by mutation instead.
- `npm run build` — PASS
- `npm run typecheck` — PASS
- `npm test` — 218/218 (205 + 13 new)
- `npm run test:browser` — 33 Chromium assertions
- `npm run test:browser:generic:owned` — 2 profiles, 2 owned gateways, 6 assertions/profile
- `npm run check:bundle` — PASS: `dist/player.js` 98,282 B minified / 27,487 B gzip (gzip budget 102,400; was 98,071 / 27,412), `dist/realtime.js` 46,958 / 13,673
- `git diff --check` — clean
- Mutation checks on `dist/player.js` (restored afterwards; account test file): no `scopeInvalidated` publish in `#endAllSessions` → P1; no realtime invalidate there → P1; no generation guard → R13, P13; no player guard → P14; `sameSession` true on either uncertain path → P14; any 2xx accepted by rename → R10; `Cancelled`/`Timeout` not transport loss → R15/R14; no disposed check in the rename catch → R16; `sent` ignored → R18–R20 / P16–P17; no `beforeSend` call → 12 tests; no abort check in `beforeSend` → R18, R19 / P16; no per-attempt `sent` reset → R19. Surviving: dropping the `status !== "authenticated"` check in `#markReauthRequired` (equivalent: only the `authenticated` variant carries `playerId`).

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
