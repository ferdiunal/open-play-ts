# Changelog — Open Play TypeScript SDK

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
