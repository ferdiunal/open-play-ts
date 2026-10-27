# SPEC-0374 — AFK soket kapanışı (`idleClosed`, `onIdleClose`, `isIdleClose`) ve ilişkisiz `ResyncRequired` daraltması (SDK 0.1.12)

## Durum

uygulandı — 2026-10-27 (`CHG-0374`; yerel release kapısı: build + typecheck + test + test:browser + test:browser:generic:owned +
check:bundle). Push, PR açıldı; merge, tag ve yayın koordinatördedir ve Open Play kapıları geçtikten sonra yapılır; hosted CI
(faturalama kapalı) bu spec'in iddiası değildir. Aynı değişikliğin repo kopyası Open Play `sdks/typescript/src/realtime.ts`
içindedir (Open Play SPEC-0181 / CHG-0688, K9 + K10 + K11; yansı, Open Play CHANGELOG'unda ayrı kayıt).

**Kaynak karar:** Open Play SPEC-0181 (kullanıcı kararı 2026-10-27): 5 dakikadan uzun süre oyuncu etkinliği göndermeyen realtime
soketini sunucu açık bir nedenle kapatır; böylece terk edilmiş bir sekmenin 20 Hz girdi akışı sunucuyu yormaz. Garaj, menü ve
duraklatma keep-alive girdisi gönderdiğinden AFK sayılmaz. SDK kararı (K11): 0.1.12 hazırlanır; yayın koordinatördedir ("kapılar
geçince yayımla", 2026-10-27).

## Amaç

- **A — AFK kapanışı.** Sunucu kapanışı tipli bir `Error` çerçevesi DEĞİL, WebSocket kapanış çerçevesidir: kod
  `REALTIME_IDLE_CLOSE_CODE = 4100`, neden `REALTIME_IDLE_CLOSE_REASON = "idle_timeout"`. (Yeni tipli `Error` kodu 0.1.11 ve öncesinde
  `parseErrorCode` → `contract()` → terminal `upgradeRequired` olurdu; kapanış kodu eski istemci için sıradan soket düşmesidir ve
  yeniden bağlanır.)
  - `RealtimeStatus` yeni üye `"idleClosed"` (terminal; `autoReconnect` ne olursa olsun otomatik yeniden bağlanma yok,
    `state.error === null`).
  - `RealtimeClientOptions.onIdleClose?: (info: RealtimeCloseInfo) => void` (`createPlayerClient({ realtime: { onIdleClose } })`
    ile de verilir): kapanışta bir kez çağrılır, fırlatan geri çağrı yutulur.
  - **Park durumu opt-in'dir:** `idleClosed` YALNIZ `onIdleClose` verildiyse kurulur. Verilmezse `4100` kapanışı sıradan bir soket
    düşmesidir (`backoff`, SDK kendisi yeniden bağlanır, `lastClose` yine kaydedilir): kapanışı ele almayan bir tüketici sürüm
    yükseltince sessizce takılı kalmaz.
  - `isIdleClose(info: RealtimeCloseInfo | null): boolean`: kod VE neden birlikte aranır; yerel kapanış (`local: true`) sayılmaz.
  - Devam: uygulama "Devam et" gösterir, onayda `realtime.connect()` çağırır; yeni bilet alınır, abonelikler cursor'larıyla
    kurtarılır. Abonelikler `idleClosed` boyunca `recovering` kalır.
- **B — `ResyncRequired` daraltması.** Sunucu bu hatayı yalnız join'in `requestId`'siyle ya da `requestId`'siz durable olay iletici
  görevinden yazar. Eski SDK korelasyonsuz hatayı TÜM aboneliklere tam resync olarak dağıtıyordu. Yeni kural: korelasyonlu join/girdi
  yalnız o aboneliği; `requestId` var ama bekleyen hiçbir isteğe bağlanmıyorsa (geç yanıt) yok sayılır; `requestId` yoksa yalnız
  cursor taşıyan (durable) abonelikleri resync'e sokar.

## Değişmezler

- `onIdleClose` verilmeyen istemci, `4100` dahil her kapanışta 0.1.11'deki gibi yeniden bağlanır (varsayılan davranış değişmez).
- Yalnız kod `4100` + neden `idle_timeout` park eder; `1006`, `1001`, `4011`, `4100` + başka neden, `4101` + `idle_timeout`,
  `1000` + `idle_timeout` yeniden bağlanır.
- `idleClosed` `#updateConnectionStatus` tarafından ezilmez (`reauthRequired`/`upgradeRequired` gibi).
- Tel biçimi, üretilmiş REST yüzeyi (`src/generated/*`), eklenti artefakt sınırı (SPEC-0363) ve tarayıcı bundle düzeni değişmez.
  Metinlerde ürün adı geçmez (`test/sdk-boundary.test.mjs`).
- Bundle bütçesi (`check:bundle`) aşılmaz.

## Testler (`test/realtime-idle-close.test.mjs`, 10 test)

- S7: sabitler ve `isIdleClose` (kod+neden birlikte, yerel kapanış, `null`).
- S1: `4100`/`idle_timeout` → `idleClosed`, `error: null`, `lastClose`, `onIdleClose` bir kez, abonelik `recovering`, saat 10 dk ilerse
  bile yeni soket/bilet yok. S1b: `autoReconnect: true` park'ı bozmaz, `idleClosed`'da yeni `join` `Realtime` hatası.
- S2: `connect()` → yeni bilet, cursor'lu yeniden `Join`, abonelik ve durum `live`, geri çağrı tekrar çağrılmaz.
- S9: `onIdleClose` yokken `4100` sıradan düşme (`backoff`, otomatik yeniden bağlanma, `lastClose` kaydı).
- S3: diğer altı kapanış çifti yeniden bağlanır, geri çağrı çağrılmaz.
- S4: yeni aboneliğin join'ine gelen `ResyncRequired` canlı aboneliği tam resync'e sokmaz. S5: eşleşmeyen `requestId` yok sayılır.
  S6: `requestId`'siz hata yalnız durable aboneliği resync'e sokar (cursor'suz `Join`), efemer abonelik `live` kalır.
- S8: `createPlayerClient` `onIdleClose`'u realtime istemcisine iletir.

## Tüketici

Oyun istemcileri `onIdleClose` verip "Devam et" katmanını gösterir; sunucu AFK kesmesi açıldığında (Open Play SPEC-0181 dağıtımı)
yalnız bu SDK sürümünde park durumu görünür. Sıra: önce bu sürümün yayını ve tüketicinin pin güncellemesi, sunucu en son.
