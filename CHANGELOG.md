# Changelog — Open Play TypeScript SDK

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

### In Progress

#### [CHG-0363] — 2026-10-03 — Move product plugin fixtures out of the generic SDK

**Spec:** `docs/specs/SPEC-0363-generic-sdk-fixture-boundary.md`
**Commit:** `e4e81cd`

RouteRush ve ArenaRace ürün artifact/example/generated binding referanslarını SDK'dan çıkarıp
generic test fixture sınırına taşımak başlatıldı. ArenaRace consumer binding'i oyunun kendi
repository'sinde kalacak; bu iş generic runtime API'sini değiştirmeyi ve package publish adımını
bilinçli olarak kapsam dışı bırakır.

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
