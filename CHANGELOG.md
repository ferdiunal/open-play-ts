# Changelog — Open Play TypeScript SDK

## [0.2.0] — 2026-12-26

**Change ID:** CHG-0383 (Open Play SPEC-0262 / CHG-1262: maçlar, odalar, maç sunucusu ve ağ araçları)
**Spec:** `docs/specs/SPEC-0383-sdk-0.2.0-matches-server.md`
**Commit:** `459c5ce`

- **`@ferdiunal/open-play-ts/multiplayer`.** `createMatchClient` (parti, kuyruk, maç kabulü, bilet, geçmiş, puan, rapor), `createRoomClient` (süzülebilen liste, `create`/`join`/`quickJoin`/`quickJoinOrCreate`, nabız ve koltuk takibi), `createRelayRoom` (sunucusuz odanın iki kanalı), `createNetClock` ve `createSmoothing` (düzensiz gelen durumları düzgün çizmek için), `createSimulatedLink` (testte kötü hat).
- **`@ferdiunal/open-play-ts/server`.** Node üzerinde maç sunucusu: `createMatchServer` kayıt, nabız, atama ve biletin önce yerelde sonra sunucuda doğrulanması. Sunucu anahtarı taşır; tarayıcı paketine girmesini `check:bundle` engeller.
- **Oyuncu komutları.** `player.inventory`, `player.items`, `player.merchants`, `player.characters`.
- **Bağlantı.** `RealtimeClient.link` (gidiş-dönüş, oynaklık, trafik, kalite), `join()` için seçenekler, `RealtimeInputSender.trySend`; bozuk bir çerçeve okunur ya da reddedilir, istemciyi düşürmez.
- **Girdi penceresi (CHG-0384, `docs/specs/SPEC-0384-input-window-32.md`, commit `cfe1b96`).** `maxPendingInputs` 32'ye kadar değer alır (önce 8; varsayılan 4 aynı) ve sınır `MAX_REALTIME_PENDING_INPUTS` olarak dışa açıktır: 20 Hz gönderen bir oyun kısa kesintide girdi göndermeyi sürdürebilir.
- **Seçenekler.** `profile` aynı makinedeki ikinci kopyayı ayrı oyuncu yapar; `diagnostics` istek, yeniden deneme ve bağlantı olaylarını jeton, gövde ve kimlik taşımadan bildirir.
- **Uyumluluk.** 0.1.20'nin dışa aktardığı hiçbir ad ya da üye kaybolmadı; `session.rename({ displayName })` aynı; `profile` verilmediğinde saklama anahtarları aynı. Oda etiketleri ve hızlı katılım sunucuda `match` 1.2.0 ister.
- **Üçüncü taraf.** Ağ saati, yumuşatma ve hat ölçeri Mirror'dan (MIT) uyarlandı; `THIRD-PARTY-NOTICES.md` paketin içindedir.
- Kapılar (Node 22.24.0): typecheck, build PASS; `npm test` 735/735; `npm run test:browser` 35 gerçek Chromium denetimi PASS; `check:bundle` PASS (player.js 48,771 B, realtime.js 17,931 B, multiplayer.js 18,147 B gzip); `npm pack` 224 dosya, ürün adı taraması 0 (tek eşleşme README'deki yayımlı API başvuru adresi).

## [0.1.20] — 2026-11-16

**Change ID:** CHG-0382 (Open Play CHG-1135 / SPEC-0253 S4, TD-2095: sıralı katılım)
**Spec:** `docs/specs/SPEC-0382-sdk-0.1.20-sequential-join.md`
**Commit:** `de4554f`

0.1.20, Open Play `sdks/typescript` kopyasının SPEC-0253 S4 değişimini taşır. Kullanıcı (2026-11-16): "…pr'ını merge'ini yap, dağıtmıını da yap"; yayım yerelden.

- **Sıralı `join()`.** Durum bildiren bir modüle katılınca bağlantı, ilk anlık görüntü gelene kadar `recovering` olur; 0.1.19 ve öncesi bu yüzden soket sağlıklıyken ikinci `join()`'i kodsuz `Realtime` hatasıyla reddederdi. Artık `join()` soket açık ve oturum dönemi kurulmuşken `ready`, `live` ve yalnız ilk görüntüyü beklemekten doğan `recovering` fazında kabul edilir.
- **Ayırt edici hata.** Gerçek yeniden bağlanmada (soket yok, ilk bağlanma, `backoff`, kurtarma uçuşu sürüyor) `join()` `CrxError(Realtime)` ile reddedilir ve `error.code === RealtimeClientErrorCode.ConnectionNotReady` (`connection_not_ready`) taşır; çerçeve gönderilmez, bağlantı hazır olunca aynı çağrı yeniden denenebilir. `RealtimeClientErrorCode` yeni dışa aktarımdır; ana host `RealtimeErrorCode` kümesi ve `ErrorKind` değişmedi.
- **`leave()` aynı kök neden.** Başka bir abonelik ilk görüntüsünü beklerken `leave()` `Leave` çerçevesini göndermeyip aboneliği yalnız yerelde kapatıyordu (sunucu aboneliği soket kapanana kadar tutardı); artık soket açıkken çerçeve gider, yalnız soket yokken yerelde kapanır.
- Birleştirme: `src/realtime.ts`, `test/player-realtime.test.mjs`, `test/types.ts` yama olarak; `test/package.test.mjs`, `package.json`, `package-lock.json` ve README elle (paket adı `@ferdiunal/open-play-ts`); `src/generated/pin.json` alınmadı.
- Kapılar (Node 22.23.5): typecheck, build PASS; `npm test` 621/621; `check:bundle` PASS (player.js 45,095 B gzip, realtime.js 15,546 B gzip); `npm pack --dry-run` 172 dosya, ürün adı taraması 0 (tek eşleşme README'deki yayımlı API başvuru adresi). Koşmayan: `test:browser`. Yayım öncesi kapılar gerçek depoda yeniden koşuldu (aynı sonuçlar; `~/claude-diag/spec0253/sdk-gates-0.1.20.log`).

## [0.1.19] — 2026-11-15

**Change ID:** CHG-0381 (Open Play CHG-1114 / CHG-1115, SPEC-0249: sunucu saati ve günlük giriş ödülü)
**Spec:** `docs/specs/SPEC-0381-sdk-0.1.19-clock-login-reward.md`
**Commit:** `d4161f6`

0.1.19, Open Play `sdks/typescript` kopyasının SPEC-0249 değişimini (Open Play #222, `c2a363a56`) taşır. Sunucu Open Play canlı dağıtımından sonra yayımlanır.

- **Sunucu saati.** `player.serverClock` (`ServerClock`): `GET /v1/time` örnekleri, 5 örneklik pencerede en kısa gidiş-dönüş, 2000 ms üstü ileri farkta sıçrama, küçük farkta 50 ms/sn kayma, tekdüze `now()`, `visibilitychange`/`online` ile yeniden örnekleme, terminal durumlar (`not_found`, `upgrade_required`, `refused`); `player.dispose()` saati durdurur.
- **Günlük giriş ödülü.** `player.loginReward.status()` / `claim()`: tutarlar `bigint`, sıkı çözücüler (`CrxError` `Contract`), aynı gün ikinci talep `replayed: true`.
- Birleştirme: `server-clock.ts`, `login-reward.ts` ve testleri olduğu gibi; `player.ts` ve `index.ts` üyeleri/dışa aktarımları elle; README'ye iki bölüm (paket adı `@ferdiunal/open-play-ts`, kimlik "çerez ya da jeton kipi"); `rename` ve `perfReport` korundu; `src/generated/pin.json` alınmadı.
- Kapılar (Node 22.23.5): typecheck, build PASS; `npm test` 614/614; `check:bundle` PASS (player.js 45,012 B gzip, realtime.js 15,443 B gzip); `npm pack --dry-run` 172 dosya, ürün adı taraması 0 (tek eşleşme README'deki yayımlı API başvuru adresi). Node 26'da iki OAuth `sessionStorage` testi düşer (Node 25+ `sessionStorage`'ı küresel açar; 0.1.18 kodu da aynı). Koşmayan: `test:browser` (Chromium yok).

## [0.1.18] — 2026-11-14

**Change ID:** CHG-0380 (Open Play CHG-1098 / SPEC-0248 S3: sayfa FPS raporu)
**Spec:** `docs/specs/SPEC-0380-sdk-0.1.18-perf-report.md`
**Commit:** `8841dca`, `e66476c` (kod; mesajlarda Open Play numarası CHG-1098 geçer), kayıt `b27840b`

0.1.18, Open Play `sdks/typescript` kopyasının SPEC-0248 S3 değişimini (son inceleme düzeltmeleri dahil, Open Play `0f9f7caca`) taşır. Sunucu 2026-11-14'te canlıya çıktıktan sonra yayımlandı.

- **Sayfa FPS raporu.** `RealtimeClient` bilet yanıtında `x-crx-realtime-features: perf_report` görürse `FrameRateMeter` sayfanın çizim hızını `requestAnimationFrame` ile ölçer ve 5 sn'de bir `PerfReport` çerçevesi (`fps`, `fpsLow`, `windowMs`) gönderir. Başlık yoksa (eski sunucu) hiç gönderim yoktur; `perfReport: false` kapatır; rAF yoksa ölçülmez.
- **Ölçüm kuralları.** FPS yuvarlanır; gizlenen sekmede ve 3 sn'yi aşan kare boşluğunda pencere atılır; rapor yalnız açık sokete gider.
- **Sözleşme.** `contract/realtime-client-perf-frames.json` (Open Play ile bayt eşit) testte okunur.
- Kapılar: typecheck, build PASS; `npm test` 566/566; `check:bundle` PASS (player.js 42,535 B gzip, realtime.js 15,443 B gzip); `npm pack --dry-run` 166 dosya, ürün adı taraması 0. Koşmayan: `test:browser`.

## [0.1.17] — 2026-11-08

**Change ID:** CHG-0379 (Open Play CHG-1007 / SPEC-0240: jeton kipi, açılır pencere girişi, çerez oturumunu taşıma)
**Spec:** `docs/specs/SPEC-0379-sdk-0.1.17-token-popup.md`
**Commit:** `ae868c8`

0.1.17, Open Play `sdks/typescript` kopyasının CHG-1007 değişimini (main `57a4b20e9`..`4d88d5bd6`) taşır. Oyun müşterinin alan adında, API stüdyonun adresinde olduğunda çerez gitmez; bu sürüm oturumu jetonla taşır ve Google girişini oyundan ayrılmadan açılır pencerede yapar.

- **Jeton kipi.** `auth: { mode: "token", storage? }`: `credentials: "omit"`, `Authorization: Bearer`, CSRF çağrısı yok; jetonlar `localStorage`'da (`crx-player-tokens:v1:<kök>:<ortam>`), 401'de tek yenileme + tek tekrar (eşzamanlı 401'ler tek yenilemeyi paylaşır), realtime bileti Bearer. Çerez kipi varsayılandır ve değişmedi.
- **Açılır pencere.** `session.signInWithPopup(provider, options?)` / `session.linkWithPopup(provider, options?)`; pencere ilk `await`'ten önce açılır (`popup_blocked`), sonuç `POST /v1/auth/oauth/claim/{provider}` ile talep sırrıyla alınır (`OAuthPopupCode`).
- **Geçiş.** `session.adoptCookieSession(legacyRootUrl)`: çerezle açılmış oturumu bir kez jetona taşır.
- Birleştirme: `player.ts` temiz uydu; `index.ts` dışa aktarımları, oturum üyesi testi (`rename` korundu), `test/types.ts` içe aktarımı ve README elle. README örnekleri nötr adreslerle. `src/generated/pin.json` alınmadı (SPEC-0363).
- Kapılar: typecheck, build PASS; `npm test` 539/539; `check:bundle` PASS (player.js 41,572 B gzip); `npm pack --dry-run` ürün adı taraması 0. Koşmayan: `test:browser` (Chromium yok).

## [0.1.16] — 2026-11-04

**Change ID:** CHG-0378 (Open Play TD-1670: oyuncu verisi, hesap silme, paket adı seçeneği)
**Spec:** `docs/specs/SPEC-0378-sdk-0.1.16-player-data.md`
**Commit:** `a0258c6`

0.1.16, Open Play `sdks/typescript` kopyasının (main `8686111c`) 0.1.15'ten (main `1948c12a`) sonraki GENEL değişimlerini taşır.
Kullanıcı yayını 2026-11-04'te onayladı; ArenaRace kendi sürümünde kalır.

- **Oyuncu verisi (CHG-0884/0886).** `player.data` istemcisi, yeni modül `src/player-data.ts`; tarafsız örnek adlar.
- **Hesap silme (CHG-0917).** `session.deleteAccount({ confirm })`; başarıda durum `signedOut`.
- **Hata.** `CrxError.conflictVersion`.
- **Üreticiler (CHG-0943).** `packageName` seçeneği ve `--package-name` bayrağı; varsayılan `@ferdiunal/open-play-ts` (`src/package-name.ts`).
- **Belgeler.** Kaynak yorumları İngilizce, iç kimlikler temizlendi; README API başvurusu bağlantısı.

Bilerek alınmayanlar (SPEC-0363): `examples/*.generated.ts`, `examples/two-game-lifecycle.ts`, `package-ride-*` testleri/fixture'ları, Open Play
`src/generated/pin.json` özeti. `session.rename` bu paketin kendi üyesi olarak kalır.

**Anlatı:** Open Play kopyasının 0.1.15 tabanından (`1948c12a`) güncel main'e farkını uyguladım; yalnız `player.ts` ve bir testte üç-yollu
birleştirme gerekti, `rename` korundu. Ürün artefaktına bağlı parçaları almadım. Yayın faturalama engeli yüzünden yerelden yapılır.

## [0.1.15] — 2026-11-02

**Change ID:** CHG-0377 (Open Play SPEC-0220…0226 + SPEC-0230: içerik grupları ve tablo alanı, mağaza, ödül tablosu, bildirimler, core leaderboard)
**Spec:** `docs/specs/SPEC-0377-sdk-0.1.15-content-groups-store.md`
**Commit:** `69f07b5`

0.1.15, Open Play `sdks/typescript` kopyasının (main `1948c12a`, canlı 1.44.0) 0.1.14'ten (main `d45682cc`) sonraki GENEL değişimlerini taşır.
Kullanıcı yayını 2026-11-02'de onayladı ("Evet, yayınla (Önerilen)"); ArenaRace 0.1.12'de kalır.

- **İçerik grupları (SPEC-0221) ve tablo alanı (SPEC-0230).** `PlayerClient.catalog.groups` ve `CrxClient.catalog.groups`: `list()`, koşullu
  `get(key, { ifNoneMatch })` (304 → `{ status: 304, etag }`), `entry(group, key)`; `watchCatalogGroup` (en az 15 sn, sekme gizliyken durur),
  `formatScaled`. Tablo alanı tipleri `TableColumn`, `TableRow`, `TableCell`, `TableFieldSettings`. Çözücüler toleranslıdır (bilinmeyen alan
  türü/görünürlük atlanır, bilinen türde yanlış tip `Contract`). Yeni modül `src/catalog-groups.ts`; `src/catalog.ts` ortak yardımcıları dışa açar.
- **Mağaza (SPEC-0222).** `player.store.catalog({ page })`, `player.store.buy(listingId, { expectedVersion, quantity, idempotencyKey? })`
  (çağrı başına tek `Idempotency-Key`, CSRF yeniden gönderiminde aynısı), `StoreBuyErrorCode` + `storeBuyErrorCode(error)`; örnek
  `examples/store-buy.ts`. Yeni modül `src/store.ts`.
- **Ödül tablosu (SPEC-0222, sunucu anahtarı).** `CrxClient.createRewardTable`, `getRewardTable`, `grantRewardTable` (idempotent; yanıtta çekiliş
  tohumu yok). Yeni modül `src/rewards.ts`; üretilmiş tiplerde `RewardWhat` ve kural eylemi/dry-run alanları.
- **Bildirimler (SPEC-0224).** `player.notifications`: `getPushConfig`, `enableWebPush({ tokenSource, provider? })`, `disableWebPush`,
  `registerDevice`, `unregisterDevice`, `inbox`, `markRead`; `session.logout()` kayıtlı web cihazını önce kapatır. Firebase/OneSignal
  bağımlılığı eklenmedi. Yeni modül `src/notifications.ts`.
- **Core leaderboard (SPEC-0225).** `player.leaderboard(key, { limit })` (oyuncu oturumu, `score`/`rank` `bigint`); eklenti üreticisi
  artifact'ta `deprecated` işaretli işleme `/** @deprecated … */` yazar (`PluginDeprecation`). Yeni modül `src/leaderboard.ts`.
- **README.** Bildirimler, katalog grupları, kullanımdan kalkan oyuncu organizasyonu uçları (SPEC-0220 D3), sıralama ve mağaza bölümleri.

Bilerek alınmayanlar (SPEC-0363): `examples/package-ride.generated.ts`, `examples/two-game-lifecycle.ts`, `package-ride-*` testleri ve Rust
artefakt sözleşme testindeki değişim; Open Play `src/generated/pin.json` özeti (bu paket kendi pin dosyasını tutar) ve ona bakan iki doğrulama
(`store.test.mjs`'te yalnız pin testi, `reward-table.test.mjs`'te pin döngüsü; tohum denetimi kaldı). Altın dosyalar `contract/content-group-golden.json`
ve `contract/content-group-table-golden.json` olarak alındı. Ürün adı geçen örnek anahtar (`player.ts` JSDoc, leaderboard testi, README) genel
`my-game.daily-earnings` yapıldı; README ve örnekteki `@open-play/sdk` içe aktarımı `@ferdiunal/open-play-ts` oldu.

**Anlatı:** Open Play kopyasının 0.1.14 tabanından (`d45682cc`) `1948c12a`'ya farkını dosya başına üç-yollu birleştirdim; yalnız `package.json`
ve `package-lock.json` çakıştı, ikisinde de bu paketin adı/yayın alanları kaldı ve sürüm 0.1.15 yapıldı. Ürün artefaktına ve Open Play pin
dosyasına bağlı parçaları almadım, ürün adlarını SDK sınır testinin istediği gibi genel örneklerle değiştirdim. Yayın GitHub Actions
faturalama engeli yüzünden yerelden yapılır.

### Affected files

- Yeni: `src/catalog-groups.ts`, `src/store.ts`, `src/rewards.ts`, `src/notifications.ts`, `src/leaderboard.ts`, `examples/store-buy.ts`,
  `contract/content-group-golden.json`, `contract/content-group-table-golden.json`, `test/catalog-groups.test.mjs`,
  `test/catalog-groups-table.test.mjs`, `test/store.test.mjs`, `test/reward-table.test.mjs`, `test/notifications.test.mjs`,
  `test/leaderboard.test.mjs`, `docs/specs/SPEC-0377-*.md`.
- Değişen: `src/index.ts`, `src/player.ts`, `src/plugin.ts`, `src/codegen.ts`, `src/catalog.ts`, `src/transport.ts`,
  `src/generated/models.ts`, `src/generated/schemas.ts`, `test/codegen.test.mjs`, `test/types.ts`, `README.md`, `package.json`,
  `package-lock.json` (0.1.15), `MEMORY.md`, `CHANGELOG.md`.

### Verification

Yerel (2026-11-02, her komut `systemd-run --user --scope -p MemoryMax=2G` (Chromium kapıları `4G`), `MemorySwapMax=256M`, `taskset -c 12-15`;
hosted CI çalıştırılmadı).

- `npm run build` PASS (temiz `dist`); `npm run typecheck` PASS; `npm test` 475/475 (SDK sınır testi ve `npm pack` taraması dahil);
  `npm run test:browser` 33 gerçek Chromium assertion; `npm run test:browser:generic:owned` PASS (2 profil); `npm run check:bundle` PASS
  (`dist/player.js` 132,681 B / 38,229 B gzip, `dist/realtime.js` 49,092 / 14,419; gzip bütçesi 102,400).
- `test/e2e.mjs` gerçek API gerektirir ve çalıştırılmadı.

## [0.1.14] — 2026-11-01

**Change ID:** CHG-0376 (Open Play SPEC-0197 S3b/S3c: 3D model `catalog` istemcisi ve başvuru tüketici sayfası)
**Spec:** `docs/specs/SPEC-0376-sdk-0.1.14-catalog.md`
**Commit:** `d051496`

- **Katalog (SPEC-0197 S3b).** `PlayerClient.catalog` (çerez oturumu; yalnız oyuncu satırları, `contentRevision` ve satır `visibility` yok)
  ve `CrxClient.catalog` (sunucu anahtarı; her satır `visibility` ve `contentRevision` ile). Koşullu okuma: `ifNoneMatch` eşleşirse
  `{ status: 304, etag }`. `watchCatalogEntry` (en az 15 sn, sekme gizliyken durur), `catalog.modelUrl` (içerik adresli glb). Çözücüler
  toleranslıdır (bilinmeyen alan yok sayılır, bilinmeyen `kind`/`visibility` satırı atlanır; bilinmeyen görünürlük oyuncu sayılmaz).
  Yeni modül `src/catalog.ts`, `Transport.conditional()`.
- **Başvuru sayfası (S3c).** `examples/catalog-viewer` (three.js); esbuild ile yalnız SDK girişi ve `three` içe aktarır.

Bilerek alınmayanlar (SPEC-0363): Open Play `src/generated/pin.json` özeti; Rust altın dosyasına bayt bayt bakan test ve Open Play'in Türkçe
entegrasyon rehberini okuyan test (bu pakette o yollar yok; altın dosya `contract/catalog-golden.json` olarak alındı).

**Anlatı:** Open Play'in `sdks/typescript` kopyasının 0.1.13 tabanından (`592353df`) `d45682cc`'ye farkını dosya başına üç-yollu birleştirdim;
yalnız `package.json`, `package-lock.json` ve `test/types.ts` çakıştı: ilk ikisinde bu paketin adı/yayın alanları kaldı ve sürüm 0.1.14
yapıldı, `test/types.ts`'te iki taraf da korundu. Open Play yoluna bağlı iki testi çıkardım. Yayın GitHub Actions faturalama engeli
yüzünden yerelden yapılır.

### Affected files

- Yeni: `src/catalog.ts`, `examples/catalog-viewer/*`, `contract/catalog-golden.json`, `test/catalog.test.mjs`, `test/example-build.test.mjs`,
  `docs/specs/SPEC-0376-*.md`.
- Değişen: `src/index.ts`, `src/player.ts`, `src/transport.ts`, `test/types.ts`, `tsconfig.test.json`, `README.md`, `package.json`,
  `package-lock.json` (0.1.14), `MEMORY.md`, `CHANGELOG.md`.

### Verification

Yerel (2026-11-01, her komut `systemd-run --user --scope -p MemoryMax=2G` (Chromium kapıları `4G`), `MemorySwapMax=256M`, `taskset -c 12-15`;
hosted CI çalıştırılmadı).

- `npm run build` PASS; `npm run typecheck` PASS; `npm test` 413/413; `npm run test:browser` 33 gerçek Chromium assertion;
  `npm run test:browser:generic:owned` PASS (2 profil); `npm run check:bundle` PASS (`dist/player.js` 116,141 B / 33,108 B gzip,
  `dist/realtime.js` 49,092 / 14,419; gzip bütçesi 102,400).
- `test/e2e.mjs` gerçek API gerektirir ve çalıştırılmadı.

## [0.1.13] — 2026-11-01

**Change ID:** CHG-0375 (Open Play SPEC-0196 S1 / CHG-0767 + CHG-0774 + CHG-0783: Google OAuth tarayıcı bağı, e-posta/parola yüzeyinin geri gelişi, `invalid_payload` kimlik hatası değildir sabitlemesi)
**Spec:** `docs/specs/SPEC-0375-sdk-0.1.13-oauth-binding-email-auth.md`
**Commit:** `8544297`

0.1.13, Open Play `sdks/typescript` kopyasının (main `592353df`) 0.1.12'den sonraki GENEL (oyun-bağımsız) değişimlerini taşır. Open Play
kopyası 0.1.13'ü CHG-0694'te yükseltmişti ama bu pakete hiç yayımlanmamıştı; bu kayıt o sürümü bütün içeriğiyle yayımlar.

- **Google OAuth tarayıcı bağı (CHG-0767, SPEC-0196 G10).** `startOAuth`/`startGoogleOAuth`/`linkOAuth` sunucu `{url, state}`
  döndürünce `sessionStorage`'a (`crx-oauth-pending:v1`, `OAUTH_PENDING_STORAGE_KEY`) `{state, provider, intent, startedAt}` yazar;
  `completeOAuth`/`completeGoogleOAuth` ağdan ÖNCE kaydı doğrular (yok/10 dk'dan eski/bozuk/uyuşmuyor/depo yok → ağ isteği yok,
  `CrxError(Auth, code: oauth_binding_missing | oauth_binding_mismatch)`, depo hatası `ErrorKind.Storage`). Yeni dışa açılanlar:
  `OAUTH_PENDING_STORAGE_KEY`, `OAUTH_PENDING_TTL_MS`, `OAuthBindingCode`, `OAuthIntent`; yeni modül `src/oauth-binding.ts`.
  `listIdentities()` + `PlayerIdentities`/`LinkedIdentity` ve `startIdentityTransfer` (ölü yüzey, kullanmayın) dahildir.
- **E-posta/parola yüzeyi (CHG-0774).** `signUpEmail`, `signInEmail`, `upgradeGuest` (5xx ve yanıt kaybında en çok bir session probe'u,
  belirsiz sonuç `UnknownOutcome`), `changePassword`, `requestPasswordReset`, `resetPassword`; yeni tipler `SignUpEmailInput`,
  `SignInEmailInput`, `UpgradeGuestInput`, `PasswordResetRequestInput`, `ResetPasswordInput`. Magic link SDK'da yoktur. `session.rename`
  (0.1.8'den) korunur; Open Play kopyasında `rename` yoktur, bu paketin kendi yüzeyidir ve kaldırılmadı.
- **`invalid_payload` kimlik hatası değildir (CHG-0783).** Sohbet susturma reddi (`Error{InvalidPayload, retryable:false}`) SDK'da
  `ErrorKind.Realtime` kalır, terminal `Auth`/`reauthRequired` üretmez; yalnız iki test eklendi, davranış değişmedi.
- **Daha dar metin değişiklikleri.** `ErrorKind.Storage` açıklaması OAuth bağ deposunu da kapsar; `guest-bootstrap.ts` belge cümlesi.

Bilerek alınmayanlar (SPEC-0363 ürün artefakt sınırı): Open Play'in `package-ride` üretilmiş örneği ve test fixture'ları, `pin.json`
özeti, Rust artefakt sözleşme testi ve `package-ride-*` testleri. Open Play'deki TD-190 dar tel paketi / `period_expired` (CHG-0694),
performans/FPS rapor tipleri (CHG-0780) ve cüzdan/ağ/oturum özetleri yalnız o üretilmiş ürün artefaktındadır; genel SDK yüzeyini
değiştirmezler ve bu pakette yoktur. `realtime.ts`, `plugin.ts`, üretilmiş REST yüzeyi ve tel biçimi değişmedi.

**Anlatı:** Open Play'in kopyasını üç ayrı üç-yollu birleştirmeyle (taban `e95b07be`, bizim dosya, Open Play `592353df`) bu pakete
taşıdım; ürün artefaktına bağlı dosyaları almadım. Çakışmayı `src/player.ts`'te Open Play'in dosyasını esas alıp bu paketin
`rename`'ini üstüne ekleyerek çözdüm, böylece yayımlanmış 0.1.12 yüzeyinden hiçbir üye kaybolmadı. Sürüm 0.1.13 olarak kaldı çünkü
0.1.13 hiç yayımlanmamıştı. Yayın GitHub Actions faturalama engeli yüzünden yerelden yapılır.

### Affected files

- `src/player.ts`, `src/index.ts`, `src/error.ts`, `src/guest-bootstrap.ts`, yeni `src/oauth-binding.ts`.
- `test/player-email-auth.test.mjs`, `test/player-oauth-binding.test.mjs`, `test/fake-session-storage.mjs` (yeni);
  `test/guest-bootstrap.test.mjs`, `test/player-realtime.test.mjs`, `test/types.ts`, `test/e2e.mjs`.
- `README.md`, `package.json`, `package-lock.json` (0.1.13), `docs/specs/SPEC-0375-*.md`, `MEMORY.md`, `CHANGELOG.md`.

### Verification

Yerel (2026-11-01, her komut `systemd-run --user --scope -p MemoryMax=2G` (Chromium kapıları `4G`), `MemorySwapMax=256M`,
`taskset -c 12-15`; hosted CI çalıştırılmadı, faturalama engelli).

- `npm run build` PASS; `npm run typecheck` PASS; `npm test` 396/396 (ilk koşuda 2 test kırmızı: `EMAIL` sabiti birleştirmede
  düşmüştü, `player-email-auth` yöntem listesi `rename` içermiyordu; ikisi düzeltildi); `npm run test:browser` 33 gerçek Chromium
  assertion; `npm run test:browser:generic:owned` PASS (2 profil); `npm run check:bundle` PASS (`dist/player.js` 111,438 B / 31,402 B
  gzip, `dist/realtime.js` 49,092 / 14,419; gzip bütçesi 102,400).
- `test/e2e.mjs` gerçek API gerektirir ve bu kayıtta çalıştırılmadı.

## [0.1.12] — 2026-10-27

**Change ID:** CHG-0374 (Open Play SPEC-0181 K9 + K10 + K11 / CHG-0688: AFK realtime kesmesi + ilişkisiz `ResyncRequired` daraltması)
**Spec:** `docs/specs/SPEC-0374-realtime-idle-close-resync-narrowing.md`
**Commit:** `ee9525b`

Sunucunun AFK (boşta) kesmesi artık bir durum + geri çağrı olarak görünür. `RealtimeStatus` yeni üyesi `"idleClosed"` (terminal),
`RealtimeClientOptions.onIdleClose(info)` (`createPlayerClient({ realtime: { onIdleClose } })` ile de verilir), `isIdleClose(info)` ve
sabitler `REALTIME_IDLE_CLOSE_CODE` (`4100`) / `REALTIME_IDLE_CLOSE_REASON` (`"idle_timeout"`) `.` ve `./realtime` kökünden dışa açılır.
İkinci değişiklik: ilişkisiz `ResyncRequired` artık tüm aboneliklere tam resync yaptırmaz.

AFK kapanışı. Sunucu, `CRX_REALTIME_IDLE_TIMEOUT_SECS` (varsayılan 5 dk) boyunca oyuncu etkinliği gelmeyen soketi tipli bir `Error`
çerçevesi olmadan WebSocket kapanış çerçevesiyle kapatır: kod `4100`, neden `idle_timeout`. Tipli bir `Error` kodu 0.1.11 ve öncesinde
terminal `upgradeRequired`'a düşerdi; kapanış kodu eski istemci için sıradan bir soket düşmesidir ve yeniden bağlanır. **Park durumu
opt-in'dir:** `onIdleClose` verilirse istemci `4100`/`idle_timeout` kapanışında `status: "idleClosed"` olur (`autoReconnect` açık olsa
da otomatik yeniden bağlanma yoktur, `state.error` `null`), geri çağrı bir kez çağrılır (fırlatan geri çağrı yutulur) ve abonelikler
`recovering` kalır. `onIdleClose` VERİLMEZSE kapanış 0.1.11'deki gibi sıradan bir düşmedir (`backoff`, SDK yeniden bağlanır, `lastClose`
yine kaydedilir): kapanışı ele almayan bir tüketici sürüm yükseltince sessizce takılı kalmaz. Uygulama "Devam et" gösterip onayda
`realtime.connect()` çağırır; yeni bilet alınır ve abonelikler cursor'larıyla kurtarılır. Yalnızca durumu yoklayan uygulama
`isIdleClose(realtime.lastClose)` ile aynı bilgiyi okur (kod ve neden birlikte aranır, yerel kapanış sayılmaz). `1006`, `1001`, `4011`,
`4100` + başka neden, `4101` + `idle_timeout` ve `1000` + `idle_timeout` yeniden bağlanmaya devam eder. `idleClosed`
`#updateConnectionStatus` tarafından ezilmez. `RealtimeStatus` üzerinde kapsamlı `switch` yazan tüketicilerin yeni üyeyi ele alması gerekir.

`ResyncRequired` daraltması. Sunucu bu hatayı yalnız join'in `requestId`'siyle ya da `requestId`'siz durable olay iletici görevinden
yazar; eski SDK korelasyonsuz olanı tüm aboneliklere dağıtıyordu, bir aboneliğin join hatası canlı abonelikleri de tam resync'e
sokuyordu. Şimdi: korelasyonlu join/girdi yalnız o aboneliği; `requestId` var ama bekleyen hiçbir isteğe bağlanmıyorsa (geç yanıt)
yok sayılır; `requestId` yoksa yalnız cursor taşıyan (durable) abonelikler resync'e girer, efemer snapshot abonelikleri kendi yoluyla
(ACK) kurtarılır.

Değişmeyen: tel biçimi, üretilmiş REST yüzeyi (`src/generated/*`, `pin.json`), eklenti artefakt sınırı (SPEC-0363) ve varsayılan
yeniden bağlanma zamanlaması. Kaynak, Open Play repo kopyasının SPEC-0181 değişim kümesidir (`fa0fd7ba` + inceleme düzeltmesi
`e95b07be`, taban `36778411`): bu paketteki `src/realtime.ts` o tabanla bayt bayt aynı olduğundan `src/realtime.ts` değişikliği
aynen uygulandı; tek sapma JSDoc'taki ürün adının oyun-bağımsız bir ifadeyle değiştirilmesidir (`test/sdk-boundary.test.mjs` ürün
adlarını `src` içinde yasaklar). Open Play'in `package-ride` üretilmiş örneği, `pin.json` özeti ve Rust artefakt sözleşme testi
(SPEC-0179 yenilemeleri; birleşim commit'i `21311c3c` ile gelen 3 dosya) ürün artefaktına bağlıdır ve SPEC-0363 gereği bilerek
alınmadı. Open Play'in `package.test.mjs` tarball adı düzeltmesi bu pakette zaten vardı (sürüm `package.json`'dan okunur).

**Anlatı:** Open Play'in AFK soket kesmesi (SPEC-0181) için SDK tarafını bu pakete taşıdım: sunucu `4100`/`idle_timeout` koduyla
kapatınca, tüketici `onIdleClose` verdiyse istemci `idleClosed` durumuna geçip duruyor ve "Devam et"te `connect()` ile cursor'lardan
devam ediyor; vermediyse hiçbir şey değişmiyor, eskisi gibi yeniden bağlanıyor. Buna ek olarak ilişkisiz `ResyncRequired`
hatasının canlı abonelikleri toptan resync'e sokmasını kapattım. Open Play'in değişikliğini dosya kopyalamadan, yalnız
`realtime.ts` yamasını (bu depodaki dosya Open Play'in tabanıyla aynıydı), README bölümünü ve yeni test dosyasını alarak yaptım;
ürün artefaktına bağlı üç dosyayı SPEC-0363 gereği bilerek almadım. Push ve PR dışında bir şey yapılmadı: birleştirme, tag ve
yayın Open Play kapıları geçince koordinatörde.

### Affected files

- `src/realtime.ts` — `RealtimeStatus` `"idleClosed"`, `REALTIME_IDLE_CLOSE_CODE`/`REALTIME_IDLE_CLOSE_REASON`, `isIdleClose`,
  `RealtimeClientOptions.onIdleClose`, `#onSocketClose` park dalı (yalnız `connectedOnce && onIdleClose && isIdleClose`),
  `#handleErrorFrame` `ResyncRequired` hedef daraltması, `#updateConnectionStatus` `idleClosed` kilidi.
- `README.md` — "AFK kapanışı (`idleClosed`…)" ve "İlişkisiz `ResyncRequired`" bölümleri, release örneği `v0.1.12`.
- `test/realtime-idle-close.test.mjs` — yeni, 10 test (S1, S1b, S2, S3, S4, S5, S6, S7, S8, S9); Open Play kopyasıyla aynı, yalnız
  üst yorum SPEC-0374'e atıf verir.
- `package.json`, `package-lock.json` — 0.1.12 (yalnız kök sürüm alanları).
- `docs/specs/SPEC-0374-realtime-idle-close-resync-narrowing.md`, `MEMORY.md`, `CHANGELOG.md` — spec, hafıza ve bu kayıt.

### Verification

Yerel (2026-10-27, Node 22.23.4, npm 10.9.9; her komut `systemd-run --user --scope -p MemoryMax=2G` (Chromium kapıları `3G`),
`MemorySwapMax=256M`, `taskset -c 2-11`; hosted CI ve yayın çalıştırılmadı).

- Önce kırmızı. `origin/main` (`7fe76e8`) kaynağına yeni test dosyası eklenince dosya yüklenmiyor (`REALTIME_IDLE_CLOSE_CODE` dışa
  aktarımı yok, 0/1). Yalnız sabitler/`isIdleClose` ve durum birliği eklenince (davranış yok) 10 testten 7'si KIRMIZI (S1, S1b, S2,
  S4, S5, S6, S8), 3'ü yeşil (S7, S9 ve S3 kontrol testleri); tam port sonrası 10/10 yeşil.
- publish.yml adımları (`npm publish` öncesi), sırayla: `npm ci --ignore-scripts --no-audit --no-fund` — PASS; tag denetimi
  `GITHUB_REF_NAME=v0.1.12` (`tag_version` = `package.json` sürümü) — PASS; CHANGELOG sürüm notu çıkarımı `## [0.1.12]` — PASS (boş
  değil); `npm run build` — PASS; `npm run typecheck` — PASS; `npm test` — 311/311 (301 + 10 yeni); `npm run test:browser` — 33 gerçek
  Chromium assertion; `npm run test:browser:generic:owned` — 2 profil, 2 sahipli gateway, profil başına 6 assertion;
  `npm run check:bundle` — PASS: `dist/player.js` 105,229 B minify / 29,638 B gzip (gzip bütçesi 102,400; 0.1.11: 104,877 / 29,497),
  `dist/realtime.js` 49,092 / 14,419 (0.1.11: 48,653 / 14,254). `npm publish` çalıştırılmadı.
- İlk tam `npm test` koşusu `test/sdk-boundary.test.mjs`'de 2 test düştü: portlanan JSDoc `src/realtime.ts` içinde bir ürün adı
  taşıyordu (`/arena.?race/i` yasak); ifade oyun-bağımsız yazıldı, yeniden koşuda 311/311.

## [0.1.11] — 2026-10-22

**Change ID:** CHG-0373 (Open Play SPEC-0156 takibi / CHG-0592–0593; ArenaRace SPEC-044 S2b–S2c)
**Spec:** `docs/specs/SPEC-0373-reconnect-base-close-info.md`
**Commit:** `5102f4e`

`RealtimeClientOptions.reconnectBaseMs` (varsayılan 1000 = eski merdiven; 100..10 000, dışı `Configuration`): yeniden bağlanma
merdiveninin tabanı seçilebilir, `min(base · 2^(n−1), 30 000)` + jitter kuralı aynı. `RealtimeClient.lastClose` (`RealtimeCloseInfo`:
`code`, `reason` ≤ 120 karakter ve kontrol karakteri yok, `wasClean`, `local`): son soket kapanışının güvenli özeti; uzak/ağ kapanışı
`onclose` event'inden, istemcinin kendi protokol kapatması `local: true` ile. `RealtimeState` şekli ve varsayılan zamanlama değişmez.

Neden: 2026-10-22 oyuncu kaydında bir pencere 8 s snapshot alamadı; mekanizma soket düşmesi → `recovering` → 1 s / 2 s / 4 s
merdiveni, sebep ise görünmezdi. Oyun istemcisi (ArenaRace) tabanı 250 ms'e çekip kapanış kodunu netlog'a yazar.

## [0.1.10] — 2026-10-22

**Change ID:** CHG-0372 (Open Play SPEC-0159 S2, K8g + K9 + B7 / CHG-0580: guest bootstrap persistence and banned accounts)
**Spec:** `docs/specs/SPEC-0372-guest-bootstrap-banned.md`
**Commit:** `d5b2a4b` (port) + `7ebb4f3` (independent review fixes)

`signInGuest` now persists the guest bootstrap capability (browser `localStorage` by default, memory elsewhere, opt-out or
custom store via `guestBootstrap`) and replays it after a lost session, so a returning guest reaches the same player. A new
`banned` session state replaces `signedOut` when the server answers 403 `account_banned`, and no new guest is created.

Guest bootstrap. The 32-byte secret is written to the store **before** the request, so a lost response or a deleted cookie
returns the same secret to the same guest. New option `PlayerClientOptions.guestBootstrap?: false | GuestBootstrapStore`:
omitted means `localStorage` in a browser (key `crx-guest-bootstrap:v1:<origin>:<environmentId>`, memory when it is
unreachable) and memory in Node/SSR; `false` never stores (every `signInGuest` creates a new guest); a store with
`get`/`set`/`clear` (sync or `Promise`) is a custom store; anything else is `CrxError(Configuration)`. New root exports
`createMemoryGuestBootstrapStore`, `createStorageGuestBootstrapStore` and the types `GuestBootstrapScope`,
`GuestBootstrapStorageLike`, `GuestBootstrapStore`. The secret never reaches `SessionState`, `CrxError`, JSON or
`util.inspect` output. A store failure never breaks sign-in: the client falls back to memory and never reads back a stale
secret it failed to delete; store calls are serialized, so a `clear` followed by a `get` cannot overtake each other. An
asynchronous store that does not answer within 3 s counts as failed (same memory fallback), and `signInGuest` waits for the
store only within the call's own `timeoutMs` and `signal` (`Timeout` / `Cancelled`, session state untouched, nothing sent).
The store scope uses the lower-case environment id, and the ambient `localStorage` is used only in a window context: a server
runtime that shares one process-wide storage (Node `--localstorage-file`, Deno) would hand secrets to other players, so SSR
stays on memory. A missing `crypto.getRandomValues` throws `Configuration` before any state change, as in 0.1.9. Only an
endpoint rejection (HTTP 403 that passed the CSRF gate and is not `account_banned`: retired, expired or deleted owned guest)
deletes a **stored** secret once and retries once with a new one; a 401, a CSRF/origin-layer 403 and the rejection of a secret
generated by the same call go to the caller untouched. The rotation is compare-and-swap: when another tab already replaced the
rejected secret, its value is used (one guest; best effort, the store offers no atomic primitive). The secret is cleared when the player moves to a registered identity:
accepted e-mail sign-in/sign-up, accepted `upgradeGuest`, `logout` (success or 401; a 403 is ambiguous and keeps it) and a
session that reports `isGuest: false`. `logout` from the `banned` state never clears it, otherwise a banned player could log out
and open a new guest. `restore` for a guest session, or a session that does not say, keeps it.

Banned accounts. `ACCOUNT_BANNED_CODE = "account_banned"` is exported from `.` and `./player`. HTTP 403
with that JSON `code` on `signInGuest`, `signInEmail`, `signUpEmail`, `upgradeGuest` or `refresh` sets the new terminal state
`{ status: "banned" }` instead of `signedOut` and throws `CrxError(Auth, 403, code: "account_banned")`; the request is never
re-sent, the stored guest secret is kept (a banned player cannot escape by opening a new guest) and the profile is
forgotten. `scopeInvalidated` does not turn `banned` into `reauthRequired`. `restore` and `GET /v1/auth/session` still answer
401 for a banned account, so they stay `signedOut`. `banned` comes only from the identity endpoints and `refresh`: a plugin command
that answers 403 `account_banned` in the middle of a session leaves the state `authenticated` and is not re-sent, so the consumer
must look at `error.code`. Consumers that switch exhaustively over `SessionState["status"]` must handle the new member.

Identity-endpoint 403 handling (Open Play B7, the 0.1.6 debt). `signInEmail`, `signUpEmail`, `signInGuest` and `upgradeGuest`
now run under `retryOnlyCsrfRejected`: a 403 is re-sent with one fresh CSRF grant only when it is a CSRF-layer rejection, so a
wrong password or a rejected bootstrap secret is no longer sent twice. `isCsrfRejection` treats a rotated `x-csrf-token` **or**
a JSON machine `code` as an endpoint decision (the CSRF layer answers plain text without a rotated token), which also covers
a deployment that hides the header from the page; the shared policy therefore applies the same rule to `rename` and
`changePassword`, whose Open Play handlers answer text/plain, so nothing changes against the real server. `account_banned` is
never re-sent by any mutation, with or without the policy (before: plugin commands and `refresh` re-sent it once). Unchanged:
a token-less plain-text 403 is still re-sent once everywhere, and `refresh`/plugin commands keep their single retry for a
rotated-token 403 (the policy stays opt-in).

Not changed: the wire format, the generated REST surface (`src/generated/*`, `pin.json`), the plugin artifact boundary and the
browser bundle layout. The source is the Open Play repo copy at `15854c2` (diff base `a9e41cc`): `src/guest-bootstrap.ts` is
identical apart from the three spec citations in its comments, `src/error.ts` adds the same constant, `src/index.ts` the same
exports; `src/player.ts` is the same behaviour on this package's own session code (it already had `upgradeGuest`, `rename`,
`changePassword`, `MutationPolicy` and the `csrfAcceptedFailures` set, so Open Play's `csrfRejectionOnly` parameter and
`ENDPOINT_REJECTIONS` set map onto `retryOnlyCsrfRejected` and `csrfAcceptedFailures`; the real `upgradeGuest` additionally clears
the secret, the step Open Play's stub documents). Not ported on purpose (SPEC-0363, product bound): the 1.39.0 product artifact
and its checked-in generated binding, the version-gate and Rust artifact contract test pins, and Open Play's `pin.json`
OpenAPI hash (this package's `src/generated/*` is its own, older OpenAPI view and did not change in the Open Play batch except
that hash).

**Anlatı:** Open Play'in misafir kimliği saklama (K8g), banlı hesap (K9) ve kimlik uçlarında yalnız CSRF reddini yeniden
gönderme (B7) değişikliğini bu pakete taşıdım: `signInGuest` artık bootstrap sırrını saklayıp kayıp oturumda aynı sırla
dönüyor, sunucu `account_banned` derse oturum `banned` oluyor ve yeni misafir açılmıyor. Bu pakette gerçek `upgradeGuest`
zaten vardı; Open Play'in kapalı stub'ının belgelediği gibi başarılı terfide sırrı siliyor ve kimlik politikasını alıyor.
Open Play'in `csrfRejectionOnly`/`ENDPOINT_REJECTIONS` mekanizmasını yeniden kurmadım, paketin mevcut `retryOnlyCsrfRejected`
ve `csrfAcceptedFailures` yapısına bağladım; tek davranış farkı makine kodlu 403'ün de uç kararı sayılması. Ürün artefaktına
bağlı kısımları (1.39.0, sürüm kapısı ve hash pinleri, `pin.json`) SPEC-0363 gereği bilerek almadım. Bağımsız inceleme 1 orta ve
7 düşük bulgu çıkardı, hepsini ikinci commit'te uyguladım; en önemlisi banlı durumdan `logout` artık saklı sırrı silmiyor, yoksa
banlı oyuncu çıkış yapıp yeni misafir açabilirdi. Push, tag, PR ve yayın yapılmadı.

### Affected files

- `src/guest-bootstrap.ts` — new: `GuestBootstrapStore`/`Scope`/`StorageLike`, memory and `localStorage` stores,
  `GuestBootstrapVault` (serialized, failure-swallowing, `acquire`, compare-and-swap `rotate(rejected)`, `clear`, 3 s bound per
  store call with memory fallback, lower-cased environment id, ambient storage only with a `window`), `createGuestBootstrapToken`.
- `src/error.ts` — `ACCOUNT_BANNED_CODE`.
- `src/player.ts` — `guestBootstrap` option, `banned` state, shared `#authenticateWithMutation(path, send, options)` lane for
  e-mail auth, guest sign-in and `upgradeGuest`, `signInGuest` acquiring the secret before the lane through `awaitWithin`
  (call `timeoutMs`/`signal`), `#postGuestBootstrap`, `IDENTITY_MUTATION`, `isCsrfRejection` / `isAccountBanned` /
  `isEndpointGuestRejection`, banned mapping in `refresh`, secret clearing in `logout` (not from `banned`) / `#establish`,
  `banned` in `#setState` and `#onCoordination`; the old inline token generator is gone.
- `src/index.ts` — root exports for the new constant, stores and types.
- `test/guest-bootstrap.test.mjs` — new, 43 tests: the 29 of the Open Play copy, 10 review follow-up tests also present in the
  Open Play copy (banned `logout`, two-client convergence, compare-and-swap vault, hung and late stores, `timeoutMs` and abort
  while a store hangs, memory fallback after the store timeout, missing CSPRNG, lower-case scope, server-side `localStorage`),
  plus 4 package-only tests (`upgradeGuest` clears the secret and keeps it on an endpoint 403, machine-coded token-less 403 is
  sent once, banned on sign-up/upgrade). The `localStorage` helper now also defines a `window`.
- `test/types.ts` — `banned`, `guestBootstrap`, store and `ACCOUNT_BANNED_CODE` type contracts incl. `@ts-expect-error` negatives.
- `README.md` — retry-exception paragraph, "Misafir kimliği saklama", "Cross-origin ve sıfırlama", "Güvenlik notu" and "Banlı hesap"
  sections (CORS `Access-Control-Expose-Headers: x-csrf-token` requirement, reset recipe, XSS and SSR notes, `banned` scope),
  release example `v0.1.10`.
- `package.json`, `package-lock.json` — 0.1.10 (root version fields only).
- `docs/specs/SPEC-0372-guest-bootstrap-banned.md`, `MEMORY.md` — spec and memory entry.

### Verification

Local only (2026-10-22, Node 22.23.4, npm 10.9.9, every command under
`systemd-run --user --scope --quiet -p MemoryMax=6G -p MemorySwapMax=256M nice -n 10`, the two Chromium gates under
`MemoryMax=4G`). The gates ran in a clean checkout of the staged tree (`git checkout-index`, no `node_modules`, no `dist`).
Hosted CI and publish were not run.

- Independent review (2026-10-22): 1 medium + 7 low findings, all applied in a second commit on the same branch and mirrored
  into the Open Play repo copy (`logout` from `banned`, compare-and-swap rotation, store timeout and call budget, missing
  CSPRNG, lower-case scope, window-gated ambient storage, README notes on CORS exposure, reset, XSS, SSR and the `banned` scope).
- Red first. Against the 0.1.9 source (`origin/main` `66d2491`, exported to a temporary directory, built) with the first round of
  tests: the new test file does not even load (`ERR_MODULE_NOT_FOUND` for `dist/guest-bootstrap.js`); with only the new module,
  the new exports and a one-line `ACCOUNT_BANNED_CODE` re-export added to the 0.1.9 `player.ts` it fails 25/33 (8 pass:
  regression controls and unit tests); `npm run typecheck` fails with 11 errors against the plain 0.1.9 tree and 4 against the
  module-only tree. Review round, against the first commit (`d5b2a4b`) with the 10 new tests: 7 fail (banned `logout` clears the
  secret, two rejected clients create two guests, the vault is not compare-and-swap, a late store answer is trusted, a missing
  CSPRNG moves the state to `reauthRequired`, the upper-case scope key, a server-side `localStorage` is used) and the 3 tests with
  a store that never answers never complete (the runner cancels them when the event loop drains); the other 33 pass.
- The publish.yml steps before `npm publish`, in order: `npm ci --ignore-scripts --no-audit --no-fund` — PASS; tag check with
  `GITHUB_REF_NAME=v0.1.10` (`tag_version` = `package.json` version) — PASS; CHANGELOG release-notes extraction for
  `## [0.1.10]` — PASS (non-empty); `npm run build` — PASS; `npm run typecheck` — PASS; `npm test` — 299/299 (256 + 43 new);
  `npm run test:browser` — 33 Chromium assertions; `npm run test:browser:generic:owned` — 2 profiles, 2 owned gateways,
  6 assertions/profile; `npm run check:bundle` — PASS: `dist/player.js` 104,332 B minified / 29,312 B gzip (gzip budget
  102,400; was 100,665 / 28,247 in 0.1.9), `dist/realtime.js` 48,106 / 14,083 (unchanged). `npm publish` was not run.
- `git diff --cached --check` over the staged change — clean; no TODO/FIXME/skip/only marker in the added code lines.
  `npm pack --ignore-scripts --dry-run` — `ferdiunal-open-play-ts-0.1.10.tgz`, 130 files (was 127: the new `dist/guest-bootstrap.*`).
- Mutation checks on `src/guest-bootstrap.ts` and `src/player.ts` (rebuilt, `test/guest-bootstrap.test.mjs` run first with a
  20 s per-test cap, restored byte-for-byte by md5 afterwards), 39/39 killed. Vault: persist skipped → 18 tests; stored token
  ignored → 14; rotate does not persist the replacement → 5; discard never clears the store → 6; malformed stored value accepted
  → 1; operations not serialized → 1; rotation not compare-and-swap → 2; store calls not bounded by a timeout → 11; a timed-out
  read does not degrade the vault → 2; environment id not lower-cased → 1; server-side `localStorage` used without a window → 1.
  Player: secret rotated on 401 → 1, on a CSRF-layer 403 → 1, on `account_banned` → 2; secret created by the same call rotated
  → 2; retry re-sends the rejected secret → 2; rotation compares the wrong token → 3; `guestBootstrap` option ignored → 14;
  `signedOut` instead of `banned` → 4; banned mapping removed from the shared sign-in lane → 4, from `refresh` → 2;
  `account_banned` re-sent by the mutation lane → 1; coded token-less 403 counted as CSRF rejection → 1; policy removed from
  e-mail auth → 2 and from guest sign-in → 5; secret kept after accepted e-mail credentials → 1, after accepted `upgradeGuest`
  → 1, for `isGuest: false` → 1, after `logout` success → 3; `logout` 401 keeps it → 1 and 403 clears it → 1; `banned` keeps the
  profile → 1; `scopeInvalidated` turns `banned` into `reauthRequired` → 1; the call `timeoutMs` ignored while the store hangs
  → 1; the abort signal ignored → 1; the acquire not bounded by the call budget → 1; the state changed before the store answers
  → 3. The review's medium finding: `logout` from `banned` clearing the secret on success → 1 and on 401 → 1 (the test
  `logout from the banned state keeps the guest secret`). Six of the mutants (replay skipped, malformed value accepted,
  serialization removed, compare-and-swap removed, store timeout removed, acquire budget removed) were first rejected by the
  compiler (`noUnusedLocals`/`noUnusedParameters`) and rerun as compilable variants.
## [0.1.9] — 2026-10-17

**Change ID:** CHG-0371 (Open Play SPEC-0148 S1b, K20 / CHG-0522: realtime state keep-alive and retention)
**Spec:** `docs/specs/SPEC-0371-plugin-state-keepalive.md`
**Commit:** `c739558`

Realtime module definitions in a plugin artifact may now carry the two optional fields the Rust host added in Open Play
CHG-0522: `stateKeepalive` (new type `PluginStateKeepalive = "input_only" | "lease_heartbeat"`, the Rust
`RealtimeStateKeepalive` serde wire names) and `stateRetentionMs` (how long the host keeps the state after the connection
closes). `PluginModuleDefinition` (and through it `TypedPluginModule`) types both fields; `./player` re-exports
`PluginStateKeepalive` next to the other plugin types. `createPluginBinding` (and so `generatePluginBinding`) checks them like
Rust's `RealtimeModuleDescriptor::validate_state_keepalive`: an unknown name (also the Rust variant name `LeaseHeartbeat`, or
`null`), a retention that is not a safe integer or lies outside `stateTtlMs..=900 000` (new internal
`MAX_STATE_RETENTION_MS`, Rust `MAX_REALTIME_STATE_RETENTION_MS`), or `lease_heartbeat` on a module without a state message
fails with `CrxError(Codegen)`. A present field is copied into the frozen `binding.modules.<name>`; an absent one stays absent
(Rust does not write its defaults). `stateTtlMs` keeps its meaning (lease/membership TTL) and its `1..=300 000` bound.
Schema hash, codec and wire format are unchanged; the realtime client does not read the fields (keep-alive is server side).
0.1.8 already accepted such an artifact (module definitions have no key allowlist) but dropped the fields from the binding and
did not validate them; 0.1.9 rejects an artifact with invalid K20 values that 0.1.8 let through. For the same artifact the
generated binding source is byte-identical between 0.1.8 and 0.1.9, because the canonical artifact JSON embedded in it already
carried the fields. The source is the Open Play repo copy at `a2f29a5` (`src/plugin.ts`, `src/player.ts` identical apart from
the existing comment differences).

**Anlatı:** Open Play host'u street state'ini lease heartbeat'iyle canlı tutup bağlantı kapandıktan sonra 10 dk saklamak için
modül tanımına iki alan ekledi. SDK'nın repo kopyasındaki karşılığını buraya birebir taşıdım: alanlar tiplendi, Rust'la aynı
sınırlarla doğrulanıyor ve binding'e geçiyor; sürüm 0.1.9. Testi ürün artefaktı yerine generic fixture'a uyarladım; ürün
artefaktına bağlı Open Play değişikliklerini (1.38.0 binding'i, sürüm kapısı testi, iki oyunlu örnek, ürün hash'i) bu paket
SPEC-0363 gereği taşımadığı için bilerek almadım. Push, tag, PR ve yayın yapılmadı.

### Affected files

- `src/plugin.ts` — `PluginStateKeepalive`, `MAX_STATE_RETENTION_MS`, `PluginModuleDefinition.stateKeepalive?` /
  `stateRetentionMs?`, `validateStateKeepalive` (called from `validateModule`), `buildModules` passthrough.
- `src/player.ts` — `PluginStateKeepalive` type re-export.
- `test/plugin-state-keepalive.test.mjs` — new, 3 tests: the Open Play copy adapted to the generic fixture (`primary` module
  with `lease_heartbeat` + 600 000 ms instead of the product artifact): passthrough and freeze, untouched modules stay without
  fields, codegen round trip, explicit `input_only`, fail-closed bounds.
- `test/types.ts` — `PluginStateKeepalive` imported from `./player`, typed `stateKeepalive`/`stateRetentionMs` reads,
  `@ts-expect-error` for the Rust variant name.
- `README.md` — release example `v0.1.9`.
- `package.json`, `package-lock.json` — 0.1.9 (root version fields only).
- `docs/specs/SPEC-0371-plugin-state-keepalive.md`, `MEMORY.md` — spec and memory entry.

### Verification

Local only (2026-10-17, Node 22.23.3, npm 10.9.9, every command under
`systemd-run --user --scope --quiet -p MemoryMax=6G -p MemorySwapMax=256M nice -n 10`). Hosted CI and publish were not run.

- Red first, against the 0.1.8 source (`origin/main` `9e95a21`, exported to a temporary directory, built) with the new tests:
  the new test file fails 3/3 (the binding drops `stateKeepalive`/`stateRetentionMs`, an explicit `input_only` is dropped, an
  unknown keep-alive is accepted); `npm run typecheck` fails with 4 errors (missing `PluginStateKeepalive` export, two missing
  properties, unused `@ts-expect-error`).
- The publish.yml steps before `npm publish`, in order: `npm ci --ignore-scripts --no-audit --no-fund` — PASS; tag check with
  `GITHUB_REF_NAME=v0.1.9` (`tag_version` = `package.json` version) — PASS; CHANGELOG release-notes extraction for
  `## [0.1.9]` — PASS (non-empty); `npm run build` — PASS; `npm run typecheck` — PASS; `npm test` — 256/256 (253 + 3 new);
  `npm run test:browser` — 33 Chromium assertions; `npm run test:browser:generic:owned` — 2 profiles, 2 owned gateways,
  6 assertions/profile; `npm run check:bundle` — PASS: `dist/player.js` 100,665 B minified / 28,247 B gzip (gzip budget
  102,400; was 100,181 / 28,122), `dist/realtime.js` 48,106 / 14,083 (unchanged). `npm publish` was not run.
- `git diff --cached --check` over the staged change (new files included) — clean; no TODO/FIXME/skip/only marker in the
  added lines. `npm pack --ignore-scripts --dry-run` — `ferdiunal-open-play-ts-0.1.9.tgz`, 127 files.
- Mutation checks on `src/plugin.ts` (rebuilt, full Node suite, restored byte-for-byte afterwards), 10/10 killed: validation
  call removed, unknown keep-alive accepted, `lease_heartbeat` without state accepted, safe-integer check dropped, lower bound
  `<` → `<=`, lower bound dropped, ceiling 15 → 16 min, ceiling `>` → `>=` → the fail-closed test each; `stateKeepalive` not
  passed through → 2 tests; `stateRetentionMs` not passed through → 1. Two of them (validation call removed, safe-integer check
  dropped) were first rejected by the compiler and rerun as compilable variants.
- Consumer probe (temporary directory, not part of the suite): Open Play's real 1.38.0 artifact (`a2f29a5`, schema
  `17bfd112…`, and `319f37f`, schema `2e7f2cb9…`) binds under both the 0.1.8 and the 0.1.9 build; only 0.1.9 exposes
  `modules.street.stateKeepalive`/`stateRetentionMs`. `generatePluginBinding` output is byte-identical between the two builds
  and, apart from the package import specifier, identical to Open Play's checked-in generated binding at `a2f29a5`.

## [0.1.8] — 2026-10-17

**Change ID:** CHG-0370 (Open Play SPEC-0147 D1 + D3, task T6: session integrity)
**Spec:** `docs/specs/SPEC-0370-session-integrity.md`
**Commit:** `f5c7da4`

The realtime ticket request now runs in the player's strict CSRF mutation lane. `RealtimeClientOptions` gains
`csrfExchange?: RealtimeCsrfExchange` (`<R extends RealtimeCsrfResponse>(send: (csrfToken: string | undefined) =>
Promise<R>) => Promise<R>`); when present it replaces `getCsrfToken`/`refreshCsrfToken`/`onCsrfToken`. `PlayerClient`
wires only this hook (added to the `PlayerClientOptions.realtime` Omit list): it takes the same origin lock as
`#mutation`, sends the ticket with the current token (or a fresh grant), adopts the response's rotated `x-csrf-token`
before the lock is released, and on a 403 cancels the body and, in ONE lane section, clears the token, fetches a fresh
grant and sends exactly once more, so no other tab can replace the single CSRF cookie between the grant and the retry.
A 401 is never retried; a second 403 or a 401 keeps the existing `reauthRequired` + `onAuthFailure` path. The hook
receives a `RealtimeCsrfExchangeContext` (`signal`: the `authTimeoutMs` deadline, `generation`: the ticket's session
generation) and, inside the lock, before the grant and again before `send`, refuses to touch the network once the
deadline has passed or the session scope changed (logout, refresh, restore, `dispose`): no `GET /v1/auth/csrf`, no
ticket POST. `#issueTicket` wraps the hook in the deadline, so the caller gets `Timeout` within `authTimeoutMs`; a
grant that already started ends with its own request deadline and no ticket follows it. `#mutation`'s single 403
recovery uses the same atomic grant + resend section (same body, headers and idempotency key);
`#refreshCsrfAfterForbidden` is removed.
This replaces the unlocked SPEC-0362 wiring, which let the ticket and a concurrent game command spend the same
single-use token; the loser's 403 dropped the whole player session and the consumer refresh started a new ticket and
a new race. Standalone `RealtimeClient` keeps its old path (`getCsrfToken`/`onCsrfToken`, plus the single unlocked
retry when `refreshCsrfToken` is given). The now unused `#ensureCsrf`/`#csrfFlight` are removed.

`AuthenticatedSession` gains `displayName?: string` and `email?: string | null`, read from the camelCase `displayName`
and `email` of `GET /v1/auth/session` after `restore`, email sign-in/sign-up, guest sign-in, `upgradeGuest` and OAuth
completion (`email: null` for a guest or an account without email). Validation uses the SDK transport bounds
(`validDisplayNameText`: 1..256, no C0/DEL; new `validSessionEmail`: 3..320, no C0/DEL); a malformed value is dropped
and never discards the session. A missing or malformed field keeps the same player's last valid value (e.g. across
`refresh`); it never moves to another player, and `logout`, `changePassword` (through `#endAllSessions`) or any
`signedOut`/`disposed` transition forgets it. A successful `rename` writes the confirmed name into the same player's
current state (scope and generation unchanged) and notifies listeners once; an unchanged name publishes no new state.

**Anlatı:** Canlıda oyuncuların oturumu kendiliğinden düşüyordu: realtime bilet isteği CSRF token'ını kilitsiz okuyup oyun
komutlarıyla aynı tek kullanımlık token'ı harcıyor, kaybettiği 403 tüm oturumu `reauthRequired` yapıyordu. Bileti
mutation'larla aynı kilide aldım; dönen token kilit içinde benimseniyor, 403 bir kez taze grant ile deneniyor, 401
denenmiyor. Oturum artık sunucunun gönderdiği görünen adı ve e-postayı taşıyor; `rename` adı state'e yazıyor, çıkış ve
parola değişimi siliyor. Bağımsız `RealtimeClient` yolunu, ticket'ın rotated-token 403 istisnasını ve OpenAPI türevli
dosyaları bilerek değiştirmedim; push, tag ve yayın yapılmadı.

### Affected files

- `src/realtime.ts` — `RealtimeCsrfResponse`, `RealtimeCsrfExchange`, `RealtimeCsrfExchangeContext`, `csrfExchange`
  option and field; `#issueTicket`
  rewritten around a deadline-checked `send` (hook path, or the unchanged standalone path with the SPEC-0362 retry); JSDoc.
- `src/player.ts` — `#csrfExchange` (lock, adopt-before-release, atomic single 403 retry, in-lane deadline/scope
  checks); `#mutation` atomic 403 recovery; `#refreshCsrfAfterForbidden`, `#ensureCsrf`/`#csrfFlight` removed;
  realtime wiring; Omit list; `AuthenticatedSession.displayName`/`email`; `SessionWire` fields; `SessionProfile`
  and `#profile`; retention in `#establish`; clearing in `#setState`; `rename` state update; `decodeSession` fields;
  `validSessionEmail`; `rename` JSDoc.
- `test/player-realtime.test.mjs` — 18 new tests: lane ordering in both directions, 403 → grant → single retry, 403×2,
  401, deadline while waiting for the lane, standalone without hook, standalone `refreshCsrfToken`, profile fields after
  restore/sign-in/sign-up/guest/upgrade, refresh retention, malformed values, logout clearing; review follow-up: two
  clients on one shared FIFO lock and a one-cookie server (ticket-first and command-first interleavings of
  A-403 / B-403 / A-grant / B-grant / A-retry), deadline while waiting (no grant), logout while waiting, dispose while
  waiting, logout during the in-lane grant. The `strictCsrfApi` fake now models one CSRF cookie (a grant or rotation
  invalidates every other token).
- `test/player-session-account.test.mjs` — 2 new tests (R21 rename + refresh retention, P18 changePassword clearing);
  R1, R18 and P16 now expect the confirmed name in state (their claims — cancelled operations publish nothing — are
  unchanged); R11 also asserts that another player's state never takes the renamed name.
- `test/types.ts` — typed `csrfExchange`, `displayName`, `email`; `@ts-expect-error` for `realtime.csrfExchange`.
- `README.md` — "Ticket CSRF şeridi" and "Oturum profil alanları" paragraphs, `rename`/`changePassword` bullets, deadline
  bullet, release example `v0.1.8`.
- `package.json`, `package-lock.json` — 0.1.8 (root version fields only).
- `docs/specs/SPEC-0370-session-integrity.md`, `MEMORY.md` — spec and memory entry.

### Verification

Local only (2026-10-17, Node 22.23.3, every command under
`systemd-run --user --scope --quiet -p MemoryMax=6G -p MemorySwapMax=256M`):

- Red first, against the 0.1.7 source (`eb95d45`) with the new tests: 247 tests, 9 failed — both lane-ordering tests,
  the deadline-while-waiting test, the four profile tests, R21, P18 and the updated R1. Six new tests already passed as
  regression guards: 403 → retry and 403×2 (SPEC-0362 already retried a ticket 403 once, without the lock), 401, both
  standalone tests and logout clearing. `npm run typecheck` failed with 4 errors (`RealtimeCsrfExchange`,
  `csrfExchange`, `displayName`, `email`).
- `npm run build` — PASS
- `npm run typecheck` — PASS
- `npm test` — 253/253 (233 + 20 new)
- `npm run test:browser` — 33 Chromium assertions
- `npm run test:browser:generic:owned` — 2 profiles, 2 owned gateways, 6 assertions/profile
- `npm run check:bundle` — PASS: `dist/player.js` 100,181 B minified / 28,122 B gzip (gzip budget 102,400; was
  99,265 / 27,810), `dist/realtime.js` 48,106 / 14,083 (was 47,945 / 14,019)
- `git diff --check` — clean
- Mutation checks on the sources (rebuilt, full Node suite, restored byte-for-byte afterwards), 16/16 killed: lock
  removed from the ticket exchange → 3 tests; 403 retry removed → 3; 401 retried → 1; rotated token adopted after the
  lock is released → 1; `send` fetches after the deadline → 1; hook ignored → 7; standalone `refreshCsrfToken` retry
  removed → 1; no refresh retention → 2; retention ignores the player id → 1; no clearing on `signedOut` → 2 (logout,
  P18); email control-character check dropped → 1; displayName not validated → 2; `email: null` dropped → 3; `rename`
  does not update the state → 4; `rename` publishes an unchanged name → 1; `rename` drops the email from the profile → 1.
  Two of them (hook ignored, standalone retry removed) were first rejected by the compiler and rerun as compilable
  variants.
- Review follow-up (same day, code review: no blockers, one MEDIUM, three LOW). Red first: against the pre-fix source
  the 6 new tests fail 5 — both two-client interleavings end with the reviewer's second `403 csrf_rejected` (ticket or
  command), the waiting deadline sends a `GET /v1/auth/csrf`, and both logout tests send the ticket; the dispose test is
  a regression guard. Green: 253/253. Mutation checks (full suite, `--test-timeout=30000`, sources restored), 9/9
  killed: grant and resend split into two lock sections in the hook → ticket-first test; same in `#mutation` →
  command-first test; no in-lane deadline check → waiting-deadline test; no in-lane scope check → both logout tests; no
  post-grant check → logout-during-grant test; token not cleared on the hook retry → 5; token not cleared on the
  `#mutation` retry → 9 (incl. R2, R3, R19, P3, T1); lock removed → 9 plus a 30 s file timeout; 401 retried → 1.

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
