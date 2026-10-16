# SPEC-0367 — Oyuncu oturumu: görünen ad ve parola değiştirme (SDK 0.1.6)

## Durum

uygulandı — 2026-10-16 (`CHG-0367`; yerel release kapısı yeşil, 205/205). İnceleme bulguları
`CHG-0367 follow-up` ile uygulandı (yerel kapı yeşil, 218/218). Push/tag/PR ana oturumdadır; hosted CI ve
yayın kanıtı bu spec'in iddiası değildir. Spec'ten sapmalar aşağıda "Uygulama notları"ndadır.

Kullanıcı kararı (2026-10-16): "Görünen ad + şifre ekle". Branch `feat/session-display-name-password`
(`main` = `418cffa` = `origin/main` üzerinden). Bu spec'i `CHG-0367` kapatır; spec, kod, test ve
CHANGELOG aynı commit'te girer. Push/tag/merge bu işin parçası değildir (PR ve tag ana oturumdadır).

## Amaç

`@ferdiunal/open-play-ts` 0.1.6, oyuncu session façade'ına (`PlayerSession`) iki authenticated
işlem ekler; consumer'lar bu uçları SDK dışında ham `fetch` ile çağırmayı bırakır:

1. `session.rename({ displayName })` → Open Play `POST /v1/auth/session/display-name`
   (Open Play SPEC-0130 B / TD-38, CHG-0466). Open Play SPEC-0130 §B bu SDK adını zaten
   `player.session.rename({displayName})` olarak planlamıştır.
2. `session.changePassword({ currentPassword, newPassword })` → Open Play
   `POST /v1/auth/change-password` (SPEC-0017 player-auth çekirdeği; ArenaRace tarafında "B10").

İkisi de SDK'nın tek mutation kanalından (`#mutation`: origin lock, `x-csrf-token`, tek 403 CSRF
retry'ı, rotated token yakalama, hata → `CrxError`) geçer ve session state'ini sunucunun gerçek
semantiğiyle tutarlı bırakır.

## Bağlam

### Bugünkü consumer yolu ve sorunları

ArenaRace (`client/services/open-play-display-name.js`, `client/services/open-play-password.js`,
`client/services/open-play-client.js:324-340`) iki ucu SDK'nın yanından çağırır:

- Her çağrıda ayrı `GET /v1/auth/csrf` yapar; strict modda bu, SDK'nın elindeki token'ı ve paylaşılan
  CSRF cookie'sini SDK'ya haber vermeden döndürür → SDK'nın sonraki mutation'ı 403 + retry öder.
  Origin lock'a girmez; SDK mutation'larıyla yarışabilir.
- Parola ucunda 403 ayrımı gövde metniyle yapılır (`/permission denied/`). Open Play'de CSRF reddi
  de aynı metni döner (`origin_check.rs:146-158` → `AppError::PermissionDenied` → `error.rs:61`
  `"permission denied"`), yani bayat CSRF token'ı "mevcut parola yanlış" diye raporlanabilir.
- Parola değişince sunucu tüm oturumları düşürür; SDK state'i ise `authenticated` kalır (ölü session).
- 400 metnini kullanıcıya gösterir; SDK hata politikası ham sunucu metnini yüzeye çıkarmaz
  (`src/error.ts:1`). Bu SDK'da bilinçli bir kayıptır (aşağıda "Kapsam dışı").

### Sunucu sözleşmesi (Open Play `origin/main` = `f1babd8`)

**İstek hattı (her iki uç):** `auth_router` katmanı `csrf_guard` → `PlayerAuthScope` extractor →
`Json` extractor → servis (`crates/crx-adapter-http/src/lib.rs:524-527`, `origin_check.rs:119-176`).

| Aşama | Ret | Gövde | Rotated `x-csrf-token` |
| --- | --- | --- | --- |
| Origin check + double-submit (`origin_check.rs:145-159`) | 403 | `text/plain` `permission denied` | **yok** |
| `PlayerAuthScope` (`auth_scope.rs:134-148`, `scope.rs:88-115`): env header, session cookie/Bearer, aktif session + aktif oyuncu | 401 | `text/plain` `unauthorized` | var |
| `Json` (axum): eksik/bilinmeyen alan 422, sözdizimi 400, content-type 415 | 422/400/415 | `text/plain` | var |
| Servis `AppError` (`error.rs:34-75`) | 400/403/429/500 | `text/plain` | var |

`csrf_guard` doğrulamayı geçen her isteğin yanıtına (handler hata dönse bile) yeni mühürlü
`Set-Cookie: __Secure-crx.csrf` ve `x-csrf-token` ekler (`origin_check.rs:159-175`). Dolayısıyla
**rotated `x-csrf-token` taşıyan bir 403, CSRF katmanının isteği kabul ettiğini ve reddin handler'dan
geldiğini kanıtlar**; taşımayan 403 CSRF/origin reddidir. Hata gövdeleri JSON değildir; SDK'nın
`readErrorEnvelope`'u (`src/error.ts:103-139`) bu yanıtlarda `code`/`reason` üretmez. CSRF grant'i
session'a bağlı değildir (`crx-application/src/services/csrf_service.rs`, TTL 15 dk); session
revoke'u CSRF token'ını geçersiz kılmaz. API'de CORS katmanı yoktur (`bin/crx-api/src/main.rs`);
deployment same-origin'dir ve SDK rotated header'ı zaten okur (`src/player.ts:1130-1131`).

#### `POST /v1/auth/session/display-name`

- **Handler:** `crates/crx-adapter-http/src/routes/auth.rs:543-583` (`rename_self`); gRPC
  `PlayerAuthService.RenameSelf` aynı use case.
- **İstek:** `{"displayName": string}` — `camelCase`, `deny_unknown_fields`
  (`crx-contracts/src/rest.rs:707-714`). Başka alan → 422.
- **Kural** (`crx-application/src/display_name.rs:82-94`): NFC → herhangi bir `Cc`/`Cf`/`Zl`/`Zp`
  karakteri (sekme ve satır sonu dahil, kırpmadan ÖNCE) → 400
  `display_name görünmez veya kontrol karakteri içeremez`; baş/son boşluk kırpma + Unicode boşluk
  dizilerini tek ASCII boşluğa indirme; sonuç 2..=24 Unicode scalar değilse → 400
  `display_name 2..24 karakter olmalıdır`.
- **Servis sırası** (`services/player_auth.rs:361-418`): doğrula → oyuncu yok/aktif değil → 403
  (`PermissionDenied`) → normalize ad mevcut adla aynıysa **200 no-op** (event yok, oran sınırı
  tüketilmez) → oran sınırı **10 / 3600 sn / (environment, oyuncu)** (`player_auth.rs:41-43`,
  Redis limiter `bin/crx-api/src/main.rs:627`) → 429 `rate limited` → `players.display_name` yazımı →
  `PlayerRenamed` event'i (önceki + yeni ad, `player_auth.rs:397-406`) → ad revizyonu artışı.
- **Yanıt:** 200 `application/json` `{"displayName": "<normalize ad>"}` (`rest.rs:716-722`).
- **Yan etki:** session/refresh cookie'leri ve session kimliği değişmez. Yazım + event + revizyon tek
  transaction değildir; 5xx kısmi yazım olabilir, ancak işlem idempotent'tir (aynı adla tekrar no-op).
- **OpenAPI:** `crates/crx-adapter-http/src/lib.rs:2278-2311` (200/400/401/403/422/429).

#### `POST /v1/auth/change-password`

- **Handler:** `routes/auth.rs:467-500` (`change_password`).
- **İstek:** `{"old_password": string, "new_password": string}` — `snake_case`, `rename_all` ve
  `deny_unknown_fields` yok (`rest.rs:543-550`).
- **Servis sırası** (`player_auth.rs:996-1033`): oyuncunun credential hesabı yok (guest veya yalnız
  OAuth) → 403 → eski parola yanlış → 403 (`permission denied`) → yeni parola politikası
  8..=128 Unicode scalar (`crx-domain/src/auth.rs:1139-1172`, `crx-application/src/error.rs:198`)
  → 400 → `set_password` → `revoke_all_for_player` (çağıranınki dahil **tüm cihazlardaki tüm
  session aileleri**) → `PasswordChanged` event'i.
- **Yanıt:** 204, gövde yok, `Set-Cookie` ile session + refresh cookie silme çifti
  (`routes/auth.rs:134-149`). Rotated CSRF header'ı/cookie'si de yanıttadır.
- **Oran sınırı:** yok (servis ve `bin/crx-api/src/main.rs` içinde change-password limiter'ı yok).
- **Atomiklik:** `set_password`, `revoke_all_for_player` ve event ayrı port çağrılarıdır; 5xx
  "hiçbir şey değişmedi" demek değildir.
- **OpenAPI:** `lib.rs:2249-2254` yalnız 204/400/403 listeler; 401 (extractor) ve 422 (`Json`)
  gerçekte vardır, request body şeması yoktur (Open Play doküman borcu, bu spec'te düzeltilmez).

### SDK durumu (`main` = `418cffa`)

- `PlayerSession` arayüzü `src/player.ts:198-225`; port `SessionControllerPort` `382-396`; façade
  `SessionFacade` `398-414`; `upgradeGuest` `619-627`; `logout` `746-775`.
- `#mutation` (`924-957`) **her** 403'ü bir kez taze grant ile yeniden dener (CHG-0364 politikası).
  Yanlış mevcut parolada bu, iki parolayı ikinci kez gönderir ve sonucu değiştirmez.
- `#request` (`1073-1163`) rotated token'ı status kontrolünden önce yakalar (`1130-1131`) ve
  401/403'ü `ErrorKind.Auth` yapar (`1141-1144`); 403'ün rotated header taşıyıp taşımadığı bilgisi
  bugün kaybolur.
- `AuthenticatedSession` (`129-142`) görünen ad taşımaz; `GET /v1/auth/session` yanıtı
  (`SessionDto`, `rest.rs` ~690-705) da görünen ad içermez.
- `src/index.ts:25-34` player tiplerini kök girişten yeniden ihraç eder.
- Baseline: `npm test` 174/174; `check:bundle` `dist/player.js` 95 391 B minified / 26 723 B gzip
  (bütçe gzip 102 400 B).

## Invariant'lar

1. **Tek kanal:** İki işlem de yalnız `#mutation` üzerinden gider (origin lock, `x-csrf-token`,
   rotated token yakalama, `credentials: "include"`, `redirect: "error"`, `cache: "no-store"`).
   Çağrı başına ek `GET /v1/auth/csrf` yapılmaz; token yoksa veya 403 CSRF reddi varsa mevcut
   `#issueCsrf`/`#refreshCsrfAfterForbidden` kullanılır.
2. **Sır sızmaz:** `currentPassword`/`newPassword` yalnız `POST /v1/auth/change-password` gövdesine
   yazılır. Session state'e, listener yüküne, journal'a, `BroadcastChannel`'a, başka bir isteğin
   URL/header/gövdesine, `CrxError` (`message`, `stack`, `toJSON()`, `code`, `reason`, `operation`)
   içine girmez; SDK çağrı bitince parolaları tutmaz. SDK log yazmaz.
3. **Kapsam kilidi:** İstek, origin lock içinde **her denemeden hemen önce** state `authenticated`
   ve `playerId` çağrı anında yakalanan oyuncu ise gönderilir; değilse hiçbir şey gönderilmeden
   `CrxError(ScopeChanged)` atılır. Başka oyuncuya geçmiş bir cookie jar'a parola/ad gitmez.
4. **403 retry:** En fazla bir kez ve yalnız 403 yanıtı rotated `x-csrf-token` **taşımıyorsa**
   (CSRF/origin reddi). Rotated token taşıyan 403 handler reddidir; yeniden denenmez, parola ikinci kez
   gönderilmez. Mevcut çağıranların (`refresh`, `logout`, sign-in/up, `upgradeGuest`, OAuth, plugin
   command) davranışı değişmez — politika opt-in'dir.
5. **Rename state'i değiştirmez:** Başarı veya hata (401 hariç) sonrasında `SessionState` nesnesi,
   `generation`, `#authAttempt` aynı kalır; listener çağrılmaz; plugin binding'leri ve realtime geçerli
   kalır. SDK görünen adı saklamaz/normalize etmez; tek doğru sunucunun döndürdüğü addır.
6. **Parola başarısı ölü session bırakmaz:** 204 sonrası `logout` başarısıyla aynı geçiş: `#authAttempt`
   +1, `generation` +1, önceki generation için `scopeInvalidated` yayını, realtime invalidate,
   `#csrfToken` temizliği, state `{ status: "signedOut" }`.
7. **Belirsiz parola sonucu dürüsttür:** Yanıt kaybı/iptal/timeout, 5xx veya okunamayan 2xx →
   `CrxError(UnknownOutcome, deliveryState: "uncertain")` + state `reauthRequired`. Kör yeniden gönderim
   ve otomatik session probe'u yoktur (probe "session canlı" derse bile sunucuda hâlâ işlenen istek
   commit edebilir; çıkarım güvenilmez). Gerçek durumu uygulamanın `restore()`/`refresh()` çağrısı belirler.
8. **Kural sahibi sunucudur:** SDK yalnız mevcut taşıma sınırlarını uygular (signUp/upgrade ile aynı:
   görünen ad 1..256 UTF-16 birimi, parola 1..1024; C0 kontrol karakteri ve DEL yok). Normalize,
   2..24 ve 8..128 kuralları SDK'da kopyalanmaz.
9. **Yüzey eklemelidir:** `SessionState`'e yeni varyant eklenmez; mevcut imzalar değişmez. `src/`,
   `test/`, `examples/` ve paketlenen `README.md` consumer ürün adı içermez
   (`test/sdk-boundary.test.mjs`).

## API taslağı

### Public tipler (`src/player.ts`, `UpgradeGuestInput`'tan sonra)

```ts
/** Oturum sahibinin görünen adını değiştirme isteği. */
export interface RenameInput {
  /**
   * İstenen ham görünen ad. NFC, kırpma, iç boşluk tekleme ve 2..24 karakter kuralı
   * sunucudadır; SDK yalnız taşıma sınırını (1..256 UTF-16 birimi, C0/DEL yok) uygular.
   */
  readonly displayName: string;
}

/** Görünen ad değişikliğinin sonucu; gerçek değişiklik ve aynı ad (no-op) için aynıdır. */
export interface RenameResult {
  /** Sunucunun kaydettiği normalize ad; arayüz yalnız bunu göstermelidir. */
  readonly displayName: string;
}

/** Oturum sahibinin parolasını değiştirme isteği. */
export interface ChangePasswordInput {
  /** Mevcut parola; sunucu doğrular. Log/state/error/journal içine yazılmaz. */
  readonly currentPassword: string;
  /** Yeni parola; politika (8..128 karakter) sunucudadır. Log/state/error/journal içine yazılmaz. */
  readonly newPassword: string;
}
```

### `PlayerSession` eklemeleri (`src/player.ts:198-225`, `upgradeGuest`'ten sonra)

```ts
  /** Oturum sahibinin görünen adını değiştirir; session state ve generation değişmez. */
  rename(input: RenameInput, options?: SessionOperationOptions): Promise<RenameResult>;
  /** Parolayı değiştirir; sunucu tüm oturumları düşürür, başarıda state `signedOut` olur. */
  changePassword(input: ChangePasswordInput, options?: SessionOperationOptions): Promise<SessionState>;
```

`SessionControllerPort` aynı iki metodu zorunlu `options` ile alır; `SessionFacade` diğer metotlar
gibi `options: SessionOperationOptions = {}` ile delege eder. `PlayerClientImpl`'deki public
metotların JSDoc'u `completeOAuth` (`src/player.ts:661-685`) kalıbında Türkçe olur: **Neden yazıldı**,
**Kullanım**, `# Parametreler`, `# Dönüş`, `# Hatalar`.

### Kök export (`src/index.ts:25-34`)

`export type { … } from "./player.js"` listesine `ChangePasswordInput`, `RenameInput`,
`RenameResult` eklenir (alfabetik sıra korunur). `GameClient.session` (`src/game.ts:167`) aynı
`PlayerSession`'ı döndürdüğü için ek iş gerekmez.

### Wire eşlemesi

| Metot | İstek | Beklenen başarı |
| --- | --- | --- |
| `rename` | `POST /v1/auth/session/display-name`, gövde `{ displayName: input.displayName }` (ham, SDK normalize etmez) | 200 `application/json` `{ displayName: string }` |
| `changePassword` | `POST /v1/auth/change-password`, gövde `{ old_password: input.currentPassword, new_password: input.newPassword }` | 204 |

Gövde `canonicalJson` ile anahtar sıralı yazılır; testler gövdeyi string değil `JSON.parse` +
`deepEqual` ile doğrular.

### Private değişiklikler (`src/player.ts`)

```ts
/** `#mutation` için çağrı başına politika; boş nesne mevcut davranıştır. */
interface MutationPolicy {
  /** Origin lock içinde, her HTTP denemesinden hemen önce çalışır; atarsa istek gönderilmez. */
  readonly beforeAttempt?: () => void;
  /** `true` ise rotated `x-csrf-token` taşıyan (CSRF katmanınca kabul edilmiş) 403 yeniden denenmez. */
  readonly retryOnlyCsrfRejected?: boolean;
}

/** CSRF katmanını geçip handler'dan dönen (rotated token taşıyan) başarısız yanıtların hataları. */
const csrfAcceptedFailures = new WeakSet<CrxError>();

async #mutation(
  path: string,
  body: JsonValue,
  options: RequestOptions,
  extraHeaders: Record<string, string> = {},
  method = "POST",
  policy: MutationPolicy = {},
): Promise<HttpResult>
```

- `attempt()` içinde, token alınmadan önce `policy.beforeAttempt?.()` çağrılır (lock içinde).
- `catch`: `error.status !== 403` → at; `policy.retryOnlyCsrfRejected && csrfAcceptedFailures.has(error)`
  → at; aksi halde mevcut `#refreshCsrfAfterForbidden()` + tek `attempt()`.
- `#request` (`1141-1144`): hata nesnesi önce oluşturulur; `rotated !== undefined` ise
  `csrfAcceptedFailures.add(failure)`; sonra atılır. `CrxError`'ın public şekli değişmez.
- Yardımcılar: `validDisplayNameText(value: unknown): value is string` (1..256, C0/DEL yok) ve
  `validPasswordText(value: unknown): value is string` (1..1024, C0/DEL yok); `validateEmailInput`
  (`1186-1191`) davranışı değişmeden bunlara geçer.
- Kapsam yardımcıları: `#requireAuthenticated(operation): AuthenticatedSession` (değilse
  `CrxError(Auth, null, 0, { operation })`), `#assertSamePlayer(playerId)` (`#assertAlive` + state
  `authenticated` ve aynı `playerId`, değilse `scopeChanged()`), `#markReauthRequired(playerId)`
  (disposed değilse ve state hâlâ aynı oyuncu için `authenticated` ise `reauthRequired`),
  `#endAllSessions(): SessionState` (Invariant 6), `withOperation(error, operation)` (aynı
  `kind/status/attempts/code/reason/deliveryState` + `operation` ile yeni `CrxError`).
- Operation etiketleri: `"rename"`, `"change_password"` (`safeMetadata` desenine uyar).

### Akış taslağı

```text
rename(input, options):
  assertAlive → validDisplayNameText(input?.displayName) değilse Contract
  options.signal?.aborted → Cancelled (istek yok)
  owner = #requireAuthenticated("rename")
  guard = () => #assertSamePlayer(owner.playerId)
  result = #mutation(path, { displayName }, options, {}, "POST", { beforeAttempt: guard, retryOnlyCsrfRejected: true })
  guard()                                  // yanıt geldiğinde kapsam değiştiyse ScopeChanged
  result.status === 200 ve displayName validDisplayNameText değilse Contract
  return { displayName }

changePassword(input, options):
  assertAlive → iki parola validPasswordText değilse Contract
  options.signal?.aborted → Cancelled (istek yok)
  owner = #requireAuthenticated("change_password")
  result = #mutation(path, { old_password, new_password }, …, { beforeAttempt: guard, retryOnlyCsrfRejected: true })
  result.status !== 204 → belirsiz sonuç (Invariant 7)
  return #endAllSessions()
```

## Hata eşlemesi

Her iki metodun attığı `CrxError`'ları `operation` taşır. Sunucu gövdeleri `text/plain` olduğu
için `code` her zaman `null`'dır; `reason` yalnız aşağıda belirtilen SDK türevi değeri alır.
Hiçbir hata sunucu metnini veya girdiyi taşımaz.

### Ortak yerel redler (ağ isteği yok, state değişmez)

| Koşul | Hata |
| --- | --- |
| Client dispose edilmiş | `Disposed` |
| Girdi taşıma sınırı dışında / tip yanlış | `Contract`, `status: null` |
| `options.signal` zaten abort ya da origin lock beklenirken abort edildi (lock alınınca, gönderimden önce) | `Cancelled` |
| State `authenticated` değil (`signedOut`, `refreshing`, `reauthRequired` …) | `Auth`, `status: null` |
| Lock içinde kapsam değişti (Invariant 3) | `ScopeChanged` |
| POST'tan önceki `GET /v1/auth/csrf` başarısız | o isteğin hatası (`Network`/`Timeout`/`Http`), `UnknownOutcome` değil |

### `rename`

| Sunucu / taşıma sonucu | SDK sonucu | State |
| --- | --- | --- |
| 200 `{displayName}` | `RenameResult` (sunucunun normalize adı) | değişmez |
| 200 ama yanıt geldiğinde state aynı oyuncu için `authenticated` değil (başka oyuncu ya da aynı oyuncunun uçuştaki `refresh`/`restore`'u) | `ScopeChanged` (ad sunucuda uygulanmış olabilir; aynı adla tekrar no-op) | değişmez |
| 200 gövde bozuk / JSON değil / ad geçersiz | `Contract` | değişmez |
| 200 dışında 2xx (201, 204 …) | `Contract` + `status` | değişmez |
| 403 rotated token yok (CSRF/origin) → tek retry → 2xx | retry sonucu | — |
| 403 rotated token yok, iki kez | `Auth` 403 (2 POST, 1 ek `GET /csrf`) | değişmez |
| 403 rotated token var (oyuncu yok/aktif değil) | `Auth` 403, retry yok | değişmez |
| 401 | `Auth` 401 | `reauthRequired` (isteği gönderen session — aynı oyuncu ve generation — hâlâ `authenticated` ise) |
| 400 (ad kuralı), 422, 415, 429 (10/saat) | `Http` + status | değişmez |
| 5xx | `Http` + status (tekrar çağrı güvenli: aynı ad no-op) | değişmez |
| POST gönderildikten sonra ağ hatası, timeout, iptal | `UnknownOutcome`, `deliveryState: "uncertain"`, SDK yeniden göndermez | değişmez |

### `changePassword`

| Sunucu / taşıma sonucu | SDK sonucu | State |
| --- | --- | --- |
| 204 | `{ status: "signedOut" }` döner | `signedOut` (Invariant 6) |
| 403 rotated token var (mevcut parola yanlış veya credential hesabı yok — ör. guest) | `Http` 403, `reason: "current_password_rejected"`, retry yok, parola bir kez gönderildi | değişmez (`authenticated`, aynı generation) |
| 403 rotated token yok → tek retry → sonuç | retry sonucu bu tabloya göre eşlenir | — |
| 403 rotated token yok, iki kez | `Auth` 403, `reason: null` | değişmez |
| 400 (yeni parola politikası; eski parola doğruydu, hiçbir şey değişmedi) | `Http` 400 | değişmez |
| 401 | `Auth` 401 | `reauthRequired` (isteği gönderen session — aynı oyuncu ve generation — hâlâ `authenticated` ise) |
| 422 / 415 / diğer 4xx | `Http` + status | değişmez |
| POST gönderildikten sonra 5xx, ağ hatası, timeout, iptal, 204 olmayan 2xx, okunamayan 2xx | `UnknownOutcome`, `status` korunur, `deliveryState: "uncertain"` | `reauthRequired` (aynı oyuncu için hâlâ `authenticated` ise; uçuşta `restore()` ile kurulmuş daha yeni session dahil, çünkü sunucu oyuncunun tüm session'larını düşürmüş olabilir) |

**Not (CHG-0367 follow-up):** "Gönderildi" kesin işaretlenir: `MutationPolicy.beforeSend` origin lock
içinde, token elde edildikten sonra ve `#request`'ten hemen önce çalışır; arada `await` yoktur.
Kilit beklerken iptal (`Cancelled`) veya `GET /v1/auth/csrf` hatası parola gönderilmeden biter;
`UnknownOutcome` üretmez ve state'e dokunmaz. Kalan muhafazakâr durum: token'sız 403 sonrası CSRF
yenileme isteği başarısız olursa ilk POST'un CSRF reddi kesin olduğu halde sonuç `UnknownOutcome` kalır.

**Wrong-password `kind` kararı:** `ErrorKind.Auth` "oyuncu oturumu yeniden doğrulama istiyor"
demektir (`src/error.ts:11`). Rotated token'lı 403'te CSRF ve session kabul edilmiştir (aksi halde
401); yanlış mevcut parola session'ı geçersiz kılmaz. Bu yüzden `Http` + `reason` kullanılır;
genel `kind === Auth → giriş ekranı` mantığı tetiklenmez.

## State geçişleri

| Başlangıç | İşlem / sonuç | Bitiş | generation | Listener |
| --- | --- | --- | --- | --- |
| `authenticated(G)` | `rename` başarı / 400 / 403 / 422 / 429 / 5xx / belirsiz | `authenticated(G)` (aynı nesne) | G | çağrılmaz |
| `authenticated(G)` | `rename` 401 | `reauthRequired` (state hâlâ `authenticated(G)` ise) | G | 1 kez |
| `authenticated(G)` | `changePassword` 204 | `signedOut` | G+1 (+ `scopeInvalidated(G)` yayını) | 1 kez |
| `authenticated(G)` | `changePassword` yanlış parola / 400 / 4xx / CSRF reddi | `authenticated(G)` | G | çağrılmaz |
| `authenticated(G)` | `changePassword` 401 veya belirsiz | `reauthRequired` | G | 1 kez |
| `authenticated` olmayan her state | iki işlem | değişmez (yerel `Auth`) | — | çağrılmaz |
| uçuşta `dispose()` | iki işlem | `disposed` (ezilmez), `Disposed` atılır | — | — |

Başka bir akış state'i uçuş sırasında değiştirdiyse (ör. `refresh()` `refreshing` yaptı, başka sekme
`scopeInvalidated` yayınladı) yalnız 204 başarısı state'i `signedOut` yapar (sunucu o oyuncunun tüm
session'larını düşürmüştür ve cookie'leri silmiştir). 401 yolu yalnız isteği gönderen session hâlâ
güncelse (aynı oyuncu ve generation) `reauthRequired` yazar; lock almayan bir `restore()` uçuşta aynı
oyuncu için yeni session kurduysa eski isteğin 401'i onu düşürmez. Belirsiz parola yolu aynı oyuncunun
herhangi bir `authenticated` state'ini `reauthRequired` yapar (sunucu tüm session'ları düşürmüş
olabilir); başka oyuncunun veya `refreshing`/`authenticating` gibi geçiş state'lerinin üstüne yazmaz. 204 sonrası `#authAttempt` artışı uçuştaki
eski `refresh`/`restore` sonuçlarının `signedOut`'u ezmesini engeller (`ScopeChanged` ile biterler).

## Görev listesi

- [x] G1 — `src/player.ts`: `RenameInput`, `RenameResult`, `ChangePasswordInput` tipleri ve
  `PlayerSession`/`SessionControllerPort`/`SessionFacade` eklemeleri (Türkçe JSDoc).
- [x] G2 — `src/player.ts`: `MutationPolicy`, `csrfAcceptedFailures`, `#mutation` politikası
  (`beforeAttempt`, `retryOnlyCsrfRejected`) ve `#request` işaretlemesi; mevcut çağıranlar
  değişmeden kalır.
- [x] G3 — `src/player.ts`: `validDisplayNameText`/`validPasswordText` çıkarımı
  (`validateEmailInput` davranışı aynı), `#requireAuthenticated`, `#assertSamePlayer`,
  `#markReauthRequired`, `#endAllSessions`, `withOperation`.
- [x] G4 — `src/player.ts`: `rename` ve `changePassword` implementasyonu (Akış taslağı + Hata eşlemesi).
- [x] G5 — `src/index.ts`: üç tipin kök export'u.
- [x] G6 — `test/player-session-account.test.mjs` (yeni; ürün adı yok): Test planı R/P/C/S vakaları,
  önce kırmızı (mevcut `dist`'te metot yok), sonra yeşil.
- [x] G7 — `test/types.ts`: pozitif çağrılar + `@ts-expect-error` negatifleri; tiplerin kök
  `../src/index.js`'ten import edilebildiği kanıtı.
- [x] G8 — `README.md` (Türkçe, ürün adı yok): "Görünen ad ve parola" alt bölümü (örnek, hata
  tablosu özeti, 403 politikasının istisnası); `README.md:85` 403 paragrafına istisna notu; durum
  paragrafına iki işlem; release örneği `v0.1.6`.
- [x] G9 — Sürüm `0.1.6`: `package.json`, `package-lock.json` (`"version"` 2 yer).
- [x] G10 — `CHANGELOG.md`: en üste `## [0.1.6] — <tarih>` bölümü (İngilizce, `[0.1.5]` biçimi;
  `**Change ID:** CHG-0367`, `**Spec:**`, `**Commit:**`, anlatı, Affected files, Verification).
  Bölüm `## [0.1.6]` ile satır başında başlamalı (CHG-0368 release workflow'u bu başlığı awk ile çıkarır).
- [x] G11 — `MEMORY.md`: en üste CHG-0367 özeti (`→ CHG-0367`) + Kapsam dışı borç notları.
- [x] G12 — Bu spec: görev/test/DoD kutuları ve Durum güncellenir.
- [x] G13 — Kalite kapıları (DoD) + commit; `**Commit:**` hash'i pin'lenir.

## Test planı

Yeni dosya `test/player-session-account.test.mjs`; `../dist/player.js`, `../dist/error.js` import
eder; `test/player-realtime.test.mjs:159-164` `jsonResponse` kalıbı ve sabit UUID'ler yerel olarak
tekrar tanımlanır. Sunucu hata yanıtları gerçekçi taklit edilir:
`new Response('permission denied', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', ...(rotated ? { 'x-csrf-token': rotated } : {}) } })`.
Parola sabitleri `'current-secret-1'`, `'next-secret-22'`; görünen adlar nötr (`'Ada Lovelace'`, `'Nova'`).

### Rename

- **R1 mutlu yol:** `restore()` → `rename({ displayName: '  Ada   Lovelace ' })`. İstek: `POST`
  `/v1/auth/session/display-name`, `x-crx-env`, `x-csrf-token` = `/csrf` token'ı,
  `content-type: application/json`, `credentials: 'include'`, gövde `{ displayName: '  Ada   Lovelace ' }`
  (ham). Yanıt `{ displayName: 'Ada Lovelace' }` + rotated `csrf-2` → sonuç `{ displayName: 'Ada Lovelace' }`;
  `client.session.state` önceki nesneyle `strictEqual`; listener çağrılmadı; ardından ikinci `rename`
  `csrf-2` ile gider ve ek `GET /v1/auth/csrf` yapılmaz.
- **R2 403 CSRF retry:** ilk POST 403 (rotated yok) → tam 1 ek `GET /csrf` → ikinci POST taze token'la
  200; POST sayısı 2.
- **R3 iki CSRF reddi:** üç 403 sağlansa da POST sayısı 2 (döngü yok); `Auth` 403; state `authenticated`.
- **R4 handler 403:** rotated token'lı 403 → POST sayısı 1, ek `GET /csrf` yok; `Auth` 403; sonraki
  mutation rotated token'ı kullanır.
- **R5 401:** `Auth` 401, `operation === 'rename'`; state `reauthRequired`; listener tam 1 kez.
- **R6 400/422/429/503:** her biri `Http` + status, `code`/`reason` `null`, `message` sunucu metnini
  içermez; retry yok; state değişmez.
- **R7 yerel girdi:** `undefined` girdi, `{ displayName: 5 }`, `''`, 257 karakter, `'A\u0007b'` →
  `Contract`; fetch hiç çağrılmaz. 256 karakter ve `'Ab'` gönderilir (sınır testi).
- **R8 oturum yok:** `restore()` öncesi (signedOut) → `Auth`, `status === null`; fetch yok.
- **R9 yanıt kaybı:** POST fetch'i throw eder → `UnknownOutcome`, `deliveryState: 'uncertain'`,
  `operation: 'rename'`; POST sayısı 1; state değişmez.
- **R10 bozuk 200:** `{ displayName: 5 }`, `{}` ve `text/plain` 200 → `Contract`.
- **R11 kapsam değişimi:** rename POST'u bekletilir; bu sırada `restore()` (lock dışı GET) başka
  `player_id` ile kurulur; POST 200 dönünce `rename` `ScopeChanged` ile reddedilir; state yeni oyuncuda kalır.
- **R12 önceden abort:** abort edilmiş `signal` → `Cancelled`; fetch yok.

### Parola

- **P1 mutlu yol:** gövde `{ old_password: 'current-secret-1', new_password: 'next-secret-22' }`
  (parse + `deepEqual`); 204 + rotated token → `{ status: 'signedOut' }`; listener `signedOut`'u 1 kez
  aldı; öncesinde bağlanan plugin binding'i `ScopeChanged` ile fence'li (generation +1); ardından
  `signInEmail` yeni bir `GET /v1/auth/csrf` yapar (token temizlendi).
- **P2 yanlış mevcut parola:** rotated token'lı 403 → `kind: Http`, `status: 403`,
  `reason: 'current_password_rejected'`, `operation: 'change_password'`; POST sayısı **1** (parola ikinci
  kez gitmedi), ek `GET /csrf` yok; state aynı nesne (`authenticated`); rotated token sonraki mutation'da kullanılır.
- **P3 CSRF retry → başarı:** ilk 403 rotated yok → 1 ek `GET /csrf` → ikinci POST 204 → `signedOut`; POST 2.
- **P4 CSRF retry → yanlış parola:** ilk 403 rotated yok, ikinci 403 rotated var →
  `Http` 403 `current_password_rejected`; POST 2.
- **P5 iki CSRF reddi:** `Auth` 403, `reason === null`; POST 2; state `authenticated`.
- **P6 400 politika:** `Http` 400; retry yok; state `authenticated`.
- **P7 401:** `Auth` 401; state `reauthRequired`; listener 1 kez.
- **P8 yanıt kaybı:** POST fetch'i throw eder → `UnknownOutcome` (`uncertain`); state `reauthRequired`;
  POST 1; `GET /v1/auth/session` probe'u **yok**.
- **P9 500 ve 200:** 500 → `UnknownOutcome` (`status: 500`) + `reauthRequired`; 204 yerine 200 JSON → aynı.
- **P10 yerel girdi:** `currentPassword` eksik, `newPassword` `''`, 1025 karakter, `'a\nb'` → `Contract`;
  fetch yok; state değişmez. Guest (`isGuest: true`) için yerel ret yok — istek gider, sunucu 403'ü P2 gibi eşlenir.
- **P11 oturum yok / önceden abort:** `Auth` (`status: null`) / `Cancelled`; fetch yok.
- **P12 dispose uçuşta:** POST bekletilir, `dispose()` → `Disposed`; state `disposed` kalır (`signedOut` yazılmaz).

### Eşzamanlılık (origin lock)

- **C1 rename ↔ changePassword sırası:** rename POST'u bekletilirken `changePassword` çağrılır;
  change-password POST'u rename yanıtı gelmeden **gönderilmez**; rename yanıtının rotated token'ı ile
  gider (ek `GET /csrf` yok).
- **C2 parola sonrası kuyruktaki rename:** `changePassword` POST'u bekletilirken `rename` çağrılır
  (state hâlâ `authenticated`, yerel kontrol geçer); 204 sonrası rename'in lock içindeki kapsam
  kontrolü `ScopeChanged` atar ve display-name POST'u **hiç gönderilmez**.
- **C3 parola ↔ refresh:** `changePassword` uçuştayken `refresh()` çağrılır; 204 sonrası refresh
  `ScopeChanged` ile biter; son state `signedOut` (ne `reauthRequired` ne `authenticated`).
- **C4 kapsam kilidi parola için:** change-password lock beklerken başka oyuncuyla `restore()` kurulur
  → `ScopeChanged`, change-password POST'u gönderilmez.

### Sır sızıntısı

- **S1:** P1–P12 boyunca (yaratılan her `CrxError` için) `JSON.stringify(error)`, `String(error)`,
  `error.stack`, her listener yükü ve `client.session.state` (`bigint` replacer'lı JSON) ne
  `'current-secret-1'` ne `'next-secret-22'` içerir; change-password dışındaki hiçbir isteğin URL,
  header veya gövdesi bunları içermez.
- **S2:** `csrf: { channel: true }` + `FakeBroadcastChannel` (`test/player-realtime.test.mjs:1759-1771`
  kalıbı) ile P1/P2'de kanala yalnız CSRF token'ları yayınlanır; parola yayınlanmaz.

### Regresyon ve tip

- **T1:** Mevcut `session refresh retries exactly once with a fresh CSRF grant after a 403`
  (`test/player-realtime.test.mjs:1715-1757`) ve plugin CSRF testleri değişmeden yeşil (opt-in politika).
- **T2:** `test/types.ts`: `rename({ displayName: 'Nova' })` sonucu `string` alanı; `changePassword`
  sonucu `SessionState`; `@ts-expect-error` → `changePassword({ currentPassword: 'a' })`,
  `changePassword({ old_password: 'a', new_password: 'b' })`, `rename({ displayName: 1 })`,
  `rename('Nova')`; `RenameInput`/`RenameResult`/`ChangePasswordInput` `../src/index.js`'ten import edilir.
- **T3:** `test/sdk-boundary.test.mjs` yeşil (yeni test dosyası ve README ürün adı içermez).

## Definition of Done

- [x] `rename` ve `changePassword` Hata eşlemesi ve State geçişleri tablolarına birebir uyar; tüm
  Test planı vakaları önce kırmızı, sonra yeşil.
- [x] `npm test` = 174 baseline + yeni testler, 0 fail; mevcut testler değiştirilmeden geçer.
- [x] Sürüm `0.1.6`: `package.json` ve `package-lock.json` (2 yer); README release örneği `v0.1.6`.
- [x] `src/index.ts` üç yeni tipi ihraç eder; README "Görünen ad ve parola" bölümü ve 403 istisnası yazılı.
- [x] `CHANGELOG.md` en üstte `## [0.1.6]` bölümü, `CHG-0367`, `**Commit:**` hash'i pin'li
  (`git log --oneline` ile doğrulanabilir); `MEMORY.md` `→ CHG-0367` referanslı.
- [x] Release kapısı (repo kökünde, RAM sınırlı):

  ```bash
  export PATH=/home/ferdi/.local/share/fnm/node-versions/v24.21.0/installation/bin:$PATH
  systemd-run --user --scope --quiet -p MemoryMax=4G npm run build
  systemd-run --user --scope --quiet -p MemoryMax=4G npm run typecheck
  systemd-run --user --scope --quiet -p MemoryMax=4G npm test
  systemd-run --user --scope --quiet -p MemoryMax=4G npm run test:browser
  systemd-run --user --scope --quiet -p MemoryMax=4G npm run test:browser:generic:owned
  systemd-run --user --scope --quiet -p MemoryMax=4G npm run check:bundle
  git diff --check
  ```

  `check:bundle` çıktısındaki `bytes` ve `gzipBytes` CHANGELOG'a ikisi birden yazılır (bütçe gzip'tir).
- [x] Commit mesajı `CHG-0367: …`, gövde sonunda yalnız şu iki satır:
  `Co-Authored-By: Claude Opus 5.5 (1M context) <noreply@anthropic.com>` ve
  `Claude-Session: https://claude.ai/code/session_01EQ3SCpmDE4JiVjTfdm9zCo`.
- [x] Push, tag, merge, `main` rebase'i yapılmadı; PR ve `v0.1.6` tag'i ana oturumdadır. Canlı sisteme
  (8088/18080/18081, `open-play-local-*`) karşı hiçbir şey koşulmadı.

## Uygulama notları (CHG-0367)

- **Sapma 1 — başarı geçişi lock içinde:** `MutationPolicy`'ye `afterResponse` eklendi; `changePassword`
  204 geçişini (`#endAllSessions`) origin lock bırakılmadan yapar. Taslaktaki "`#mutation` döndükten sonra
  `#endAllSessions()`" sırası C2'de kırmızıydı: lock bırakılınca kuyruktaki `rename`'in kapsam kontrolü
  `signedOut` görünmeden geçip display-name POST'unu ölü session ile gönderiyordu.
- **Sapma 2 — grant sonrası ikinci kapsam kontrolü:** Token yoksa `beforeAttempt` `#issueCsrf`'ten sonra,
  gönderimden hemen önce bir kez daha çalışır. `restore()` lock almadığı için grant uçuştayken oyuncu
  değişebilir; yeni C5 testi bunu kanıtlar (Invariant 3'ün "her denemeden hemen önce" şartını sıkılaştırır).
- **Küçük iç farklar:** `#requireAuthenticated()` parametre almaz; tüm hataları (yerel redler dahil)
  public sarmalayıcı `withOperation` ile etiketler. `withOperation` `reference` alanını da korur.
  `rename` 200 dışındaki 2xx'i `Contract` (status ile) sayar.
- **Testler:** Test planındaki R1–R12, P1–P12, C1–C4 ve S2'ye ek olarak C5 (Sapma 2) ve T1-opt-in
  (mevcut `refresh`, rotated token'lı 403'ü hâlâ bir kez yeniden dener) yazıldı; S1 sızıntı kontrolü her P
  testinin içindedir. Toplam 31 yeni test; önce 30'u `is not a function` ile kırmızıydı.
- **Kapı sonuçları (yerel, 2026-10-16):** build, typecheck, `npm test` 205/205, `test:browser` 33 assertion,
  `test:browser:generic:owned` 2 profil × 6 assertion, `check:bundle` `dist/player.js` 98 071 B / 27 412 B
  gzip, `git diff --check` temiz. Ayrıntı ve mutation kontrolleri `CHANGELOG.md` `[0.1.6]`.

## Uygulama notları (CHG-0367 follow-up)

Branch incelemesinin kritik/önemli bulguları ve basit/doğru küçük bulguları; her düzeltme önce kırmızı testle.

- **401 generation fence'i:** `#markReauthRequired(owner, sameSession = true)` isteği gönderen session'ı
  (oyuncu + generation) karşılaştırır. Lock almayan `restore()` uçuşta aynı oyuncu için yeni session
  kurduysa eski isteğin 401'i onu düşürmez (R13, P13; önce kırmızı). Belirsiz parola yolları
  (`sameSession = false`) aynı oyuncunun daha yeni session'ını da `reauthRequired` yapar, başka oyuncuya
  ve geçiş state'lerine dokunmaz (P14 — 5xx ve 204 olmayan 2xx; P15 — uçuştaki `refresh`).
- **Gönderim anı kesin:** `MutationPolicy.beforeSend` origin lock içinde token elde edildikten sonra ve
  `#request`'ten hemen önce çalışır; arada `await` yoktur. İki metot `sent` bayrağını her denemenin
  `beforeAttempt`'inde sıfırlar, `beforeSend`'de (caller sinyali iptal değilse) işaretler. POST hiç
  gönderilmediyse hata olduğu gibi döner ve state değişmez: kilit beklerken iptal `Cancelled`
  (R18, P16), CSRF grant hatası o isteğin hatası (R20, P17), token'sız 403 sonrası yeniden grant
  sırasında iptal `Cancelled` (R19). Hepsi önce `unknown_outcome` ile kırmızıydı.
- **Dokümantasyon:** `rename` yanıtından sonraki `ScopeChanged` aynı oyuncunun uçuştaki
  `refresh`/`restore`'unu da kapsar (R17 bunu sabitler); `timeoutMs` her HTTP isteğine ayrı uygulanır,
  lock bekleyişi ve CSRF grant isteği caller sinyaliyle kesilmez (JSDoc ve README düzeltildi; toplam
  deadline uygulanmadı).
- **Kapsam testleri:** P1 `scopeInvalidated` yayınını (kayıtlı browser adapter) ve realtime soketinin
  4001 ile kapanmasını; R10 201/204 → `Contract` + `status`; R14 timeout, R15 gönderim sonrası caller
  iptali → `UnknownOutcome`; R16 uçuşta `dispose()` → `Disposed`. Mutation kontrolleri `CHANGELOG.md`
  `[CHG-0367 follow-up]`; hayatta kalan tek mutant (`#markReauthRequired`'da `status` kontrolünü
  kaldırmak) eşdeğerdir, çünkü yalnız `authenticated` varyantı `playerId` taşır.
- **Kalan muhafazakâr durum:** token'sız 403 sonrası CSRF yenileme isteği başarısız olursa sonuç
  `UnknownOutcome` kalır (ilk POST'un CSRF reddi kesin olsa da).

## Bilinçli kapsam dışı ve bulunan borçlar

- **Session'da görünen ad:** `AuthenticatedSession` bugün görünen ad taşımaz ve `GET /v1/auth/session`
  (`SessionDto`) onu döndürmez; restore/refresh sonrası dolduramayacağımız bir alan eklemek tutarsız
  state üretir. Rename bu yüzden state'e dokunmaz; ad `RenameResult`'tan alınır. Session'da ad için
  önce Open Play'in `SessionDto`'ya `display_name` eklemesi gerekir (ayrı iş).
- **Sunucu 400 metni:** SDK ham metni taşımaz; uç JSON hata zarfı (`code`) dönmediği için
  `ForbiddenCharacter` / `Length` ayrımı consumer'a gitmez. Öneri (Open Play): rename/change-password
  için `{ code }` zarfı.
- **Yeni bulunan SDK borcu:** `signInEmail`/`signUpEmail`/`upgradeGuest` hâlâ her 403'ü yeniden
  dener; yanlış parolalı sign-in (`player_auth.rs` login → `PermissionDenied` → 403, rotated token'lı)
  kimlik bilgisini iki kez gönderir. `retryOnlyCsrfRejected` bu akışlara da uygulanmalı (0.1.6 dışında,
  MEMORY'ye borç olarak yazılır).
- **Yeni bulunan SDK borcu:** `#authenticateWithMutation` `UnknownOutcome`'a `operation: path` verir
  (`src/player.ts:811`); `/` içerdiği için `safeMetadata` onu `null`'a çevirir. `CrxError.attempts`
  `#request` hatalarında hep 0'dır (`src/player.ts:1143`).
- **Open Play tarafı (bildirilecek, burada düzeltilmez):** change-password OpenAPI'si 401/422 ve
  request body şemasını belgelemez (`lib.rs:2249-2254`); `find_credential_for_player(player_id)`
  environment kapsamı almaz (`player_auth.rs:1003-1008`, AGENTS §6.6 kalıbı).
- **Open Play tarafı, test borcu (CHG-0367 follow-up):** "rotated `x-csrf-token` taşıyan 403 = handler
  reddi" sınıflandırması `csrf_guard`'ın (`crates/crx-adapter-http/src/origin_check.rs`) başlığı
  `next.run()` sonrasında her yanıta eklemesine dayanır. `origin/main` (`f1babd8`) testlerinde bunu hata
  yanıtları için sabitleyen bir assertion yoktur (`plugin_http.rs` yalnız 200'ü, `auth_parity.rs` yalnız
  204'ü doğrular). Öneri: change-password yanlış parola 403'ü ile rename 401/400'ün boş olmayan
  `x-csrf-token` taşıdığını, bayat token 403'ünün taşımadığını doğrulayan regresyon testi.
- **Consumer geçişi:** ArenaRace'in ham fetch yollarını 0.1.6'ya taşıması ayrı repo işidir.
  Eşleme önerisi: `rename` başarı → `{ status: 'ok', displayName }`; `Http` 400 veya yerel `Contract`
  → `invalid` (kendi metniyle); `changePassword` `reason === 'current_password_rejected'` →
  `BAD_CREDENTIALS`; `Http` 400 → `WEAK_PASSWORD`; başarıda `signedOut` state'i giriş formuna götürür;
  `UnknownOutcome` → `restore()` sonrası karar.

## Etkilenen alanlar

`src/player.ts`, `src/index.ts`, `test/player-session-account.test.mjs` (yeni), `test/types.ts`,
`README.md`, `package.json`, `package-lock.json`, `CHANGELOG.md`, `MEMORY.md`, bu spec. Domain:
player session/auth façade'ı, CSRF mutation kanalı. Backend, generated core istemci
(`src/generated/*`, `contract/*`), realtime ve plugin modülleri değişmez.
