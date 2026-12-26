# Open Play TypeScript SDK — v0 + SPEC-0054

**Durum:** SPEC-0015'in v0 REST yüzeyi korunuyor; SPEC-0054 S1–S5 çekirdeği (player cookie/session, plugin codegen ve typed binding, command journal, browser adapter, authenticated generic realtime), generic public-query/`GameClient` composition yüzeyi ve backend'den bağımsız paket kalite kapıları uygulandı. Oyuncu misafir, e-posta + parola (kayıt, giriş, misafir terfisi, parola değiştirme, parola sıfırlama) ya da Google OAuth ile girer (SPEC-0196 S3/S4 iptal edildi; e-posta/parola kullanıcı kararıyla korunur, CHG-0774): authorize başlangıcı (giriş, bağlama), `sessionStorage` ile tarayıcıya bağlı callback tamamlama ve `listIdentities` typed olarak hazırdır; provider doğrulaması, nonce/PKCE ve gerçek session kanıtı backend'e aittir. Gerçek izole backend/browser kanıtı ve P0 spec kapanışı hâlâ açık. Paket GitHub Packages'ta `@ferdiunal/open-play-ts` adıyla yayımlıdır (0.1.16). C#/Unity uygulanmadı ve açık backlog olarak kalır.

## Gereksinimler ve yerel geliştirme

Node **22+**, ESM, Fetch/AbortController/BigInt destekli modern tarayıcı. Browser/oyun girişleri `@ferdiunal/open-play-ts`, `/player`, `/game`, `/realtime`, `/multiplayer` ve `/browser`; Node-only maç sunucusu `/server`, Node-only codegen/CLI `/codegen` altındadır. Pin'ler: lossless-json **4.3.1**, TypeScript **5.9.3**, Node tipleri **22.20.1**, esbuild **0.28.2**. İlk kurulum/lockfile üretimi ortamın owner onayına tabidir; kapılar paket indirmez, eksik bağımlılığı skip etmez.

```bash
# Bu dizinde, kurulum onayından sonra:
npm install --ignore-scripts --no-audit --no-fund
npm run build
npm run typecheck
npm test
npm run test:browser
```

Lockfile oluştuktan sonraki tekrarlanabilir kurulum `npm ci --ignore-scripts --no-audit --no-fund` ile yapılır. Browser testi gerçek yerel Chromium gerektirir; test sırasıyla `CHROMIUM_BIN`, `chromium`, `chromium-browser`, `google-chrome` ve `google-chrome-stable` adaylarını dener. Paket bu aşamada npm'de yayımlanmış değildir; oyun build'i bu yerel pakete bağlanır/bundle eder.

Generic multi-module browser lifecycle runner'ı, gerçek gateway'leri kendisi başlatmaz; iki
owned loopback HTTP gateway ve `environment` UUID'si ister:

```bash
npm run test:browser:generic -- \
  --gateway-a http://127.0.0.1:18081 \
  --gateway-b http://127.0.0.1:18082 \
  --environment 01900000-0000-7000-8000-000000000003
```

Bu komut iki izole Chromium profili ve HTTPS proxy'lerini kendisi kurar; verilen HTTP
gateway'lere HTTP/WebSocket trafiğini iletir. Publish/CI kapısı için
`npm run test:browser:generic:owned` iki checked-in, test-only generic gateway'yi ephemeral
loopback portlarda başlatır ve aynı runner'a geçirir; ürün backend'i veya sessiz skip yoktur.
`npm run test:browser` kapısı korunur ve publish workflow generic owned kapısından önce onu
çalıştırmaya devam eder.

## Kapsam: 45 aktif operasyon

Kaynak support matrisi `contract/support.json` içinde 45 operasyon taşır: SPEC-0015'ten 25 core ve SPEC-0029'dan 20 klan operasyonu. Tarihsel SPEC-0015 kanıtlarındaki 25 sayısı yalnız core dilimini ifade eder.

| Alan | Metotlar |
| --- | --- |
| Trait | createTrait |
| Definition | createDefinition, getDefinition |
| Curve | upsertLevelCurve, getLevelCurve |
| Karakter | createCharacter, listCharacters, getCharacter, deleteCharacter, executeCommand, getCharacterStats |
| Tarihçe | listCharacterEvents, getCharacterTimeline, getCharacterStateAt |
| Rule | createRule, listRules, getRule, deleteRule, enableRule, disableRule, dryRunRule |
| Webhook kayıt | createWebhook, listWebhooks, getWebhook, deleteWebhook |
| Klan | listClans, createClan, getClan, updateClan, getClanSettings, updateClanSettings, getClanInvite, respondClanInvite, getClanApplication, resolveClanApplication, createClanInvite, createClanApplication, leaveClan, kickClanMember, setClanMemberRole, transferClanLeadership, disbandClan, depositClanTreasury, withdrawClanTreasury, addClanXp |

`executeCommand` yedi gerçek Command varyantını taşır; modifier/progression/rollback için hayali endpoint yoktur. Webhook rotate/update ucu yoktur; delete + create mevcut backend davranışıdır. Webhook event filtresi backend'in character **ve store** olay kümesini korur; bu, mağaza SDK endpoint'i teslimi değildir. Yeni player auth ve generic realtime alt girişleri SPEC-0054 kapsamındadır; commerce/admin, gRPC ve webhook teslimat worker'ı bu paketin kapsamı dışındadır.

## Oyun/client örneği

```ts
import { CrxClient, CrxError } from '@ferdiunal/open-play-ts';

// Değerleri uygulamanın güvenli configuration katmanı sağlar.
// Server key'i tarayıcıya veya oyun build'ine ASLA gömmeyin.
const sdk = new CrxClient({ baseUrl, apiKey: clientApiKey });
const character = await sdk.getCharacter({ path: { id: characterId } });
try {
  const response = await sdk.executeCommand({
    path: { id: character.id },
    body: { type: 'set_flag', key: 'tutorial_seen', value: true },
    headers: {
      'Idempotency-Key': crypto.randomUUID(),
      'If-Match': character.version.toString(),
    },
  });
  const version: bigint = response.version;
} catch (error) {
  if (error instanceof CrxError) {
    // kind/status/attempts güvenli metadata; anahtar, URL veya body loglanmaz.
    handleSdkFailure(error.kind, error.status);
  } else throw error;
}
```

**API key ≠ player session ≠ offline access JWT.** Core AuthScope ortamı API key'den çözer; bu istemci yeni environment/session header'ı icat etmez. Client key ile izinli command `set_flag`'dir; diğer altı command server-key gerektirir. Yönetim/setup işleri backend'de server-key ile yapılır. Kontrol backend'in yetki kapısındadır; aynı TypeScript tipine sahip olmak izin sağlamaz. `examples/game.ts` derlenen client örneğidir.

## Oyuncu, plugin ve realtime örneği

Oyuncu façade'ı varsayılan olarak cookie jar'ını kullanır (oyun ve API farklı siteyse jeton kipi: [aşağıdaki bölüm](#jeton-kipi-ve-açılır-pencere-girişi-spec-0240-sdk-0117)); session/refresh/token gövdesi public state'e veya journal'a girmez. IndexedDB açık bir tercihtir; SSR/Node tarafında `journal: 'memory'` seçimi yapılmalıdır. Her oyuncu mutation'ı (auth `refresh` dahil) 403 aldığında tek bir taze CSRF grant'iyle bir kez yeniden denenir; ikinci 403 çağırana (refresh için `reauthRequired`) iletilir. İstisna: `session.rename`, `session.changePassword` ve kimlik uçları (`signInEmail`, `signUpEmail`, `signInGuest`, `upgradeGuest`) yalnız CSRF/origin reddini yeniden dener: rotated `x-csrf-token` ya da JSON makine kodu (`code`) taşıyan 403 isteğin CSRF katmanından geçtiğini ve reddin uçtan geldiğini gösterir, bu yüzden parola ya da bootstrap sırrı ikinci kez gönderilmez (aşağıda "Görünen ad ve parola" ve "Misafir kimliği saklama"). `account_banned` 403'ü hiçbir mutation'da yeniden gönderilmez.

```ts
import { CrxError, ErrorKind } from '@ferdiunal/open-play-ts';
import { createPlayerClient } from '@ferdiunal/open-play-ts/player';
import { createBrowserAdapter } from '@ferdiunal/open-play-ts/browser';
import { PluginBinding } from './generated/plugin.js'; // consumer artifact'ından üretilir

const browser = createBrowserAdapter({ journal: 'indexeddb', allowMemoryFallback: false });
// csrf.channel: aynı origin sekmeleri strict CSRF token rotasyonunu BroadcastChannel
// (`crx-csrf:<origin>:<environmentId>`) ile paylaşır; token localStorage'a yazılmaz.
const client = createPlayerClient({ baseUrl, environmentId, browser, csrf: { channel: true } });
await client.session.restore(); // session yoksa signedOut; guest yaratmaz
if (client.session.state.status !== 'authenticated') {
  await client.session.signInGuest(); // ya da startGoogleOAuth(...) ile Google girişi
}

const plugin = client.plugin(PluginBinding);
const action = await plugin.commands.example.prepare(
  { id: 'example' }, // operation ve alanlar consumer artifact'ına göre typed'dır
  { expectedVersion },
);
try {
  const receipt = await action.send();
  renderReceipt(receipt);
} catch (error) {
  if (error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome) {
    // Lookup gerçek B3 resultPath'i kullanır; yeni key üretilmez.
    const outcome = await action.lookup();
    if (outcome.status === 'committed') renderReceipt(outcome.result);
    else if (outcome.status === 'notFound') renderReceipt(await action.resume()); // exact aynı key
    else renderUnresolved(outcome.status); // pending/expired/rejected: kör replay yok
  } else throw error;
}

const connection = await client.realtime.connect();
const scene = await connection.join(plugin.modules.primary, { kind: 'PlayerSelf' });
const unsubscribe = scene.on(plugin.modules.primary.state, (snapshot) => render(snapshot));
await scene.input.send({ delta: 1 }); // strict input; generated schema doğrular
unsubscribe();
await scene.leave();
await client.session.logout(); // server logout; dispose yalnız local kaynakları kapatır
await client.dispose();
await browser.dispose();
```

`scene.resume()` aynı subscription'ı tekrar bağlar; reconnect sırasında ticket yenilenir, cursor/epoch ve full snapshot bariyeri SDK tarafından yönetilir. Leave edilen subscription'a 30 sn içinde gelen geç frame sessizce düşer; bilinmeyen subscription id'si ve protokol ihlali tüm subscription'ları `stale` yapıp soketi `4002` ile kapatır. Durable event sırası tekdüze olmalıdır ama ardışık olmak zorunda değildir (host yalnız modülün ilan ettiği tipleri iletir). Latest state microtask içinde coalesce edilebilir; strict input replay edilmez, signal best-effort'tur. `example`, `primary`, `id` ve `moduleId` burada yalnızca nötr örneklerdir; gerçek adlar consumer'ın generated plugin artifact'ından gelir.

**Ticket CSRF şeridi (SPEC-0370, Open Play SPEC-0147 D1).** Strict CSRF token'ı tek kullanımlıktır. `PlayerClient`, realtime ticket isteğini (`POST /v1/realtime/tickets`) mutation'larla aynı origin kilidinde gönderir: ticket ve eşzamanlı bir command aynı token'ı asla birlikte harcamaz, ticket yanıtının döndürdüğü `x-csrf-token` kilit bırakılmadan benimsenir. Ticket 403 alırsa SDK aynı kilit bölümünde token'ı temizler, `GET /v1/auth/csrf` ile taze grant alır ve ticket'ı tam bir kez yeniden gönderir; grant ile yeniden gönderim arasına başka sekmenin grant'i girip tek CSRF çerezini değiştiremez. Her mutation'ın 403 kurtarması da aynı biçimde tek kilit bölümündedir. Oyuncu oturumu `authenticated` kalır. İkinci 403 ve her 401 gerçek kimlik reddidir: realtime ve oturum `reauthRequired` olur, 401 hiç yeniden denenmez. Çağıran, şerit beklemesi dahil `authTimeoutMs` içinde sonuç alır; deadline dolarsa `Timeout` olur ve oturum düşmez. Kilit alındığında, grant'ten ve ticket'tan önce deadline ve oturum scope'u denetlenir: deadline dolmuş ya da çıkış, yenileme veya `dispose` ile scope değişmişse ne grant ne ticket isteği gönderilir. Deadline'dan önce başlamış bir grant isteği kendi istek deadline'ıyla biter; ardından ticket gönderilmez. Bu kanca (`RealtimeClientOptions.csrfExchange`) PlayerClient'a aittir ve `createPlayerClient({ realtime })` ile verilemez; 0.1.7'ye kadar PlayerClient'ın kullandığı kilitsiz `getCsrfToken`/`refreshCsrfToken` yolunun (SPEC-0362) yerini alır. Bağımsız `RealtimeClient` kullanımı `getCsrfToken`/`refreshCsrfToken`/`onCsrfToken` ile eski davranışı korur (kilit yok; `refreshCsrfToken` verilmişse tek 403 yeniden denemesi).

**Oturum profil alanları (SPEC-0147 D3).** `AuthenticatedSession` isteğe bağlı `displayName?: string` ve `email?: string | null` taşır; değerler `GET /v1/auth/session` yanıtının `displayName` ve `email` alanlarından `restore`, misafir girişi, `refresh` ve OAuth tamamlama sonrası doldurulur (misafir/e-postasız hesapta `email: null`). Bozuk değer (yanlış tip, `displayName` 1..256 veya `email` 3..320 karakter dışı, kontrol karakteri) yok sayılır, oturum düşmez. Alan yoksa veya bozuksa aynı oyuncunun son geçerli değeri korunur (ör. `refresh`); başka oyuncuya ve `logout`/`signedOut` sonrasına taşınmaz. E-posta yalnız oyuncunun kendi UI'ı içindir; log'a/telemetriye yazmayın.

**Misafir kimliği saklama (SPEC-0159 K8g).** `signInGuest` 32 baytlık bir bootstrap sırrı üretir ve sunucuya gönderir; sır istekten **önce** saklanır, böylece kayıp yanıt ya da silinen çerez sonrasında aynı sır aynı misafire döner. Varsayılan depo tarayıcıda `localStorage` (anahtar `crx-guest-bootstrap:v1:` + origin + küçük harfli ortam kimliği; erişilemezse bellek), SSR/Node'da bellektir: SDK ortam `localStorage`'ını yalnız pencere bağlamında (`typeof window !== 'undefined'`) kullanır, çünkü Node `--localstorage-file` ya da Deno gibi sunucu çalışma zamanlarının süreç genelinde paylaşılan deposu sırrı başka oyuncuların istemcilerine sızdırırdı; SSR'da kalıcı misafir kimliği isteyen uygulama istek başına kendi deposunu (`guestBootstrap: store`) vermelidir. `createPlayerClient({ guestBootstrap: false })` hiç saklamaz (her `signInGuest` yeni misafir doğurur); `guestBootstrap: store` (`GuestBootstrapStore`: `get`/`set`/`clear`, senkron ya da `Promise`; Keychain, IndexedDB, dosya) özel depodur. Sır uygulamanın JS'inden okunabilen bir yetenektir (capability): `SessionState`'e, `CrxError`'a, JSON ve `util.inspect` çıktısına girmez, `logout`, başarılı e-posta girişi/kaydı, `upgradeGuest` ve `isGuest: false` görülen oturum (`restore`, OAuth tamamlama) saklı sırrı siler; banlı durumdan (`banned`) yapılan `logout` istisnadır ve sırrı silmez (banlı oyuncu çıkış yapıp yeni misafir açarak kaçamaz). **Yalnız uç işleyicisinin reddi** (HTTP 403, CSRF kapısı geçilmiş, `account_banned` değil: emekli, süresi dolmuş ya da silinmiş sahipli misafir) saklı sırrı bir kez siler ve yeni sırla tek yeniden deneme yapar; 401 ve CSRF/origin katmanı 403'ü sırrı değiştirmez. `logout` 401 dönerse sır silinir, 403 (belirsiz) dönerse korunur. Döndürme karşılaştır-ve-değiştirdir: iki sekme aynı eski sırrı sunup ikisi de reddedilirse ikincisi, birincinin yazdığı sırrı olduğu gibi kullanır (tek misafir; depo tek bir atomik işlem sunmadığından aynı anda yazan iki sekme için bu en iyi çabadır). Depo hata verirse ya da bir asenkron özel depo 3 sn içinde yanıt vermezse SDK o istemci için belleğe düşer; `signInGuest` depo beklerken de çağrının `timeoutMs` ve `signal` değerine uyar (süre dolarsa `Timeout`, iptalde `Cancelled`, oturum durumu değişmez).

**Cross-origin ve sıfırlama.** Saklı sırrın reddi ile CSRF katmanının reddini ayırmak yanıttaki `x-csrf-token` başlığına dayanır; API ayrı bir origin'deyse tarayıcı bu başlığı yalnız sunucu `Access-Control-Expose-Headers: x-csrf-token` verirse okuyabilir. Başlık gizliyse SDK emekli bir sırrı hiç döndürmez (kodsuz 403 CSRF reddi sayılır, sır korunur) ve `signInGuest` aynı sırla reddedilmeye devam eder. Böyle bir sırrı elle sıfırlamak için: `createStorageGuestBootstrapStore(localStorage).clear({ origin, environmentId })` (`environmentId` küçük harfle).

**Güvenlik notu.** Varsayılan `localStorage` deposu aynı origin'deki her betiğe okunabilir; bir XSS açığı sırrı çalıp misafir hesabını devralabilir. Yüksek değerli hesaplarda `guestBootstrap: false` ya da platformun güvenli deposunu (`GuestBootstrapStore`) kullanın.

**Banlı hesap (`banned`, SPEC-0159 K9).** `signInGuest`, `signInEmail` ve `signUpEmail`/`upgradeGuest` (sunucu ayrımı yalnız parola ya da bootstrap sahipliği kanıtlandıktan sonra yapar; refresh ve OAuth ayrım yapmaz) HTTP 403 + JSON `{ "code": "account_banned" }` alırsa oturum durumu `signedOut` yerine `{ status: 'banned' }` olur ve çağırana `CrxError(kind: Auth, status: 403, code: ACCOUNT_BANNED_CODE)` fırlatılır; istek yeniden gönderilmez, saklı misafir sırrı silinmez (banlı oyuncu yeni misafir açarak kaçamaz) ve profil alanları unutulur. Ayrım yalnız sahiplik kanıtından sonra yapılır: `restore` ve `GET /v1/auth/session` banlı hesapta 401 verir, yani `signedOut` görünür. `banned` terminaldir; `scopeInvalidated` bu durumu `reauthRequired`'a çevirmez. `banned` yalnız `signInGuest`, `signInEmail`, `signUpEmail`, `upgradeGuest` ile `refresh`'ten gelir: oturum ortasında bir plugin komutu 403 + `account_banned` alırsa SDK oturum durumunu değiştirmez (`authenticated` kalır, istek yeniden gönderilmez); tüketici o hatada `error.code === ACCOUNT_BANNED_CODE` kontrolü yapıp kendi ekranını göstermelidir. Uygulama bu durumda oyuncuya hesabın askıya alındığını gösterir; yeniden deneme döngüsü kurmaz.

```ts
import { CrxError, ACCOUNT_BANNED_CODE } from '@ferdiunal/open-play-ts';

try {
  await client.session.signInGuest();
} catch (error) {
  if (error instanceof CrxError && error.code === ACCOUNT_BANNED_CODE) {
    showBannedScreen(); // client.session.state.status === 'banned'
  } else throw error;
}
```

**Strict input pipelining (Open Play SPEC-0146).** Subscription başına ACK beklemeden en çok `maxPendingInputs` strict input uçuşta olabilir (`createPlayerClient({ realtime: { maxPendingInputs } })` veya `RealtimeClientOptions`; tamsayı 1..32, varsayılan 4, aralık dışı değer `Configuration` hatası; üst sınır `MAX_REALTIME_PENDING_INPUTS` olarak dışa açıktır). Etkin derinlik `min(maxPendingInputs, descriptor.burst)`'tür. Input descriptor'ı `ratePerSecond` ve `burst` taşıyorsa SDK subscription başına bir istemci token bucket'ı uygular: kapasite `max(1, burst − ceil(ratePerSecond / 2))` (sunucunun bucket'ından 0,5 s daha sıkı), dolum `ratePerSecond` token/s, (yeniden) join'de dolu, zaman enjekte `clock`'tan. Pencere doluysa, token yoksa ya da soket tamponu doluysa `input.send` sıra numarası harcamadan `Backpressure` ile reddeder; bu desync değildir, consumer o tick'i atlar. Frame sokete verilmeden oluşan diğer yerel hatalar da (codec veya frame boyutu `Contract`, soket gönderim hatası) sırayı ve bucket token'ını geri verir: sonraki input aynı `inputSeq`'i taşır, sunucuda sıra boşluğu ve resync oluşmaz. Saat geri adım atarsa (varsayılan `Date.now()`) bucket o adımda dolmaz ama donmaz da; dolum sonraki ilerlemeyle hemen sürer. Uçuştaki bir input sunucuda CAS öncesi reddedilirse (ör. `CapacityExceeded`) yalnız o input reddedilir; sonraki input'ların `ResyncRequired` ACK'leri tek bir full resync'e dönüşür, aynı boşluğun diğer ACK/hataları sonucuyla kapanır ve ikinci resync açmaz. Resync'in kendisi başarısız olursa subscription yine `stale` olur. `maxPendingInputs: 1` eski "ACK gelmeden ikinci input yok" davranışıdır.

**AFK kapanışı (`idleClosed`, SPEC-0374 / Open Play SPEC-0181, 0.1.12).** Sunucu, oyuncudan `CRX_REALTIME_IDLE_TIMEOUT_SECS` (vars. 5 dk) süredir oyuncu etkinliği gelmeyen soketi tipli `Error` çerçevesi olmadan WebSocket kapanış çerçevesiyle kapatır: kod `REALTIME_IDLE_CLOSE_CODE` (`4100`), neden `REALTIME_IDLE_CLOSE_REASON` (`idle_timeout`). Duraklatma (Esc, garaj, menü) keep-alive girdisi gönderdiği için AFK sayılmaz. **Park durumu opt-in'dir:** `RealtimeClientOptions.onIdleClose(info)` verilirse istemci bu kapanışta `state.status === 'idleClosed'` olur (terminal; `autoReconnect` açık olsa da otomatik yeniden bağlanma YOKTUR, `state.error` `null`), geri çağrı bir kez çağrılır ve abonelikler `recovering` kalır; geri çağrı VERİLMEZSE kapanış sıradan bir soket düşmesi gibi işlenir (SDK kendisi yeniden bağlanır, `lastClose` yine kaydedilir), böylece kapanışı ele almayan bir tüketici sürüm yükseltince sessizce takılı kalmaz (yalnız durumu yoklayan uygulama boş bir işlev verebilir). Uygulama "Devam et" gösterir ve kullanıcı onayında `realtime.connect()` çağırır: yeni bilet alınır ve abonelikler cursor'larıyla kurtarılır. Durum yoklayan uygulama aynı bilgiyi `isIdleClose(realtime.lastClose)` ile okur (kod ve neden birlikte aranır; yerel kapanış sayılmaz). Eski SDK (≤ 0.1.11) bu kapanışı sıradan soket düşmesi sayıp yeniden bağlanır.

```ts
const client = createPlayerClient({
  baseUrl, environmentId,
  realtime: { onIdleClose: () => showContinueButton(() => client.realtime.connect()) },
});
```

**Sayfa FPS raporu (`perfReport`, Open Play SPEC-0248, 0.1.18).** Tarayıcıda `RealtimeClient`, sayfanın kare hızını kendiliğinden ölçer ve her 5 sn'de bir `PerfReport { protocolVersion: 1, fps, fpsLow, windowMs }` çerçevesi yollar (`fps` pencere ortalaması, en yakın tamsayıya yuvarlanır; `fpsLow` penceredeki en düşük tam 1 sn'lik kova; ikisi de 0..1000 tamsayı). Rapor yalnız bilet yanıtı (`POST /v1/realtime/tickets`) `x-crx-realtime-features: perf_report` başlığını taşıyorsa gönderilir; eski sunucu ya da `CRX_LIVE_MONITOR=off` açık sunucu başlığı vermez ve SDK hiçbir şey göndermez (eski sunucu bilinmeyen çerçevede soketi kapatırdı). Ölçüm `requestAnimationFrame` ve `cancelAnimationFrame` olan ortamda çalışır (Node'da kendiliğinden kapalıdır; `requestAnimationFrame` sunan bir işçi ortamında da çalışır), sayfa gizliyken durur, sayfa gizlenince ya da dönünce (`visibilitychange`) yarım pencere atılır ve gizlilik gören pencere raporlanmaz; soket kopunca durur, yeniden bağlanınca yeni biletin başlığına göre yeniden başlar. `perfReport: false` ölçümü hiç başlatmaz. Değerler istemci beyanıdır: panelde "bildirilen" olarak görünür, oynanışta ya da hile savunmasında kullanılmaz. Unity C# SDK'da yoktur.

```ts
const client = createPlayerClient({ baseUrl, environmentId, realtime: { perfReport: false } }); // FPS raporunu kapatır
```

**İlişkisiz `ResyncRequired` (SPEC-0374 / Open Play SPEC-0181, 0.1.12).** Sunucu `ResyncRequired` hatasını yalnız join'in `requestId`'siyle ya da `requestId`'siz durable iletici görevinden yazar. SDK artık tam resync'i yalnız ilgili aboneliğe gönderir: korelasyonlu join/girdi → o abonelik; `requestId` var ama bekleyen hiçbir isteğe bağlanmıyorsa (geç yanıt) yok sayılır; `requestId` yoksa yalnız cursor taşıyan (durable) abonelikler. Başka bir aboneliğin join hatası canlı aboneliklere tam resync yaptırmaz.

`CommandHandle.lookup()` sonucu oyun-bağımsız bir `committed | pending | rejected | notFound | expired` discriminated union'dır. `committed` response schema ile decode edilir; `pending`, `rejected` ve `expired` aynı command'ı tekrar göndermez. `notFound`, backend B3 sözleşmesi exact-key replay'e izin veriyorsa yalnız aynı idempotency key ile `resume()` kapısını açar. Gerçek result endpoint'i descriptor'ın `resultPath` alanından generated binding ile gelir; SDK consumer endpoint'i uydurmaz.

**Sıralı katılım (`join`, SPEC-0382 / Open Play SPEC-0253 S4, 0.1.20).** `join()` soket açık ve kimliği doğrulanmışken kabul edilir; yeni katılınan bir sahnenin ilk anlık görüntüsünü beklemesi bağlantıyı `recovering` yapsa da sonraki `join()`'i engellemez, bu yüzden iki sahneye arka arkaya katılabilirsiniz. Soket yokken, ilk bağlanmada, `backoff`'ta, `reauthRequired`/`idleClosed`'da ya da yeniden bağlanma sonrası abonelik kurtarması sürerken `join()` `CrxError(Realtime)` ile reddedilir ve `error.code === RealtimeClientErrorCode.ConnectionNotReady` (`connection_not_ready`) taşır; çerçeve gönderilmez, bağlantı `ready`/`live` olunca aynı çağrı yeniden denenebilir. `leave()` aynı ayrımı izler: soket açıkken (başka bir abonelik ilk anlık görüntüsünü beklese de) `Leave` çerçevesi gider, yalnız soket yokken abonelik yerelde kapatılır. 0.1.19 ve öncesi, ilk sahnenin anlık görüntüsü gelmeden gönderilen ikinci katılımı kodsuz `Realtime` hatasıyla reddederdi.

### Oyun-bağımsız `GameClient` ve public query

`GameClient` belirli bir oyuna veya oyun motoruna ait değildir. Bir `PlayerClient`, private/public generated binding'ler ve tek realtime sahibi aynı lifecycle altında tutulur. Binding pin'i plugin id, exact schema hash, protocol major ve codec profile alanlarını doğrular; semver veya oyun adı tek başına yeterli değildir.

Plugin artifact şemalarında string alanlar JSON-schema `pattern` anahtarını taşıyabilir (örn. `^[0-9a-f]{64}$`). Kodgen deseni `new RegExp(desen, 'u')` ile derler (geçersiz, boş, 1024 karakterden uzun veya string olmayan desen `Codegen` hatasıdır), çalışma zamanı doğrulaması aramayı bağsız yapar (Rust `regex` gibi) ve eşleşmeyen değer `Contract` hatasıdır; üretilen TS tipi `string` kalır.

```ts
import { createGameClient } from '@ferdiunal/open-play-ts';
import { createBrowserAdapter } from '@ferdiunal/open-play-ts/browser';
import { GameBinding } from './generated/game.js';

const browser = createBrowserAdapter({ journal: 'indexeddb', allowMemoryFallback: false });
const game = createGameClient({
  playerOptions: { baseUrl, environmentId, auth: { mode: 'cookie' }, browser },
});

await game.session.restore();

// Yalnız artifact'ında access: 'public' ilan edilen GET query'ler görünür;
// session, CSRF, journal ve command/module yüzeyi kullanılmaz.
const publicGame = game.publicPlugin(GameBinding, {
  pluginId: 'game',
  schemaSha256: GAME_SCHEMA_SHA256,
  protocolVersion: 1,
  codecProfile: 'plugin-v1-decimal-int64',
  version: '1.0.0',
});
const catalogue = await publicGame.queries.publicCatalogue({});

const privateGame = game.plugin(GameBinding, {
  pluginId: 'game',
  schemaSha256: GAME_SCHEMA_SHA256,
  protocolVersion: 1,
  codecProfile: 'plugin-v1-decimal-int64',
  version: '1.0.0',
});
const command = await privateGame.commands.updateProfile.prepare({ displayName });
await command.send();

await game.dispose();
await browser.dispose();
```

`publicGame.queries` compile-time olarak yalnız public query anahtarlarını taşır; private query runtime'da da capability hatası verir. `publicPlugin` anonymous çalışabilir, ancak public read player session veya guest yaratmaz. `dispose()` child binding'leri ve GameClient'ın sahip olduğu PlayerClient'ı kapatır; server logout için ayrıca `game.session.logout()` çağrılır. Dışarıdan verilen `PlayerClient` GameClient tarafından sahiplenilmez.

### E-posta ve parola, misafir terfisi, parola değiştirme ve sıfırlama (CHG-0774)

SPEC-0196 S3/S4 iptal edildi: kullanıcı kararıyla (2026-10-30) e-posta/parola, parola değiştirme ve parola sıfırlama oyuncuya açık bir giriş seçeneği olarak kalır ve sunucu uçları yerindedir. Magic link bu karara dahil değildir (spec'i yok, sunucu e-postasındaki bağlantı API'nin kendi adresine gider) ve SDK'da yöntemi yoktur; sunucu ucu yerinde durur. Operatör destekli kimlik devri (SPEC-0196 S3) iptal edildi; bkz. aşağıdaki Google bölümündeki not. Her metot sunucunun gerçekten sunduğu bir uca karşılık gelir ve Open Play sunucusunun bugünkü sözleşmesini kullanır:

| Metot | Uç | Oturum | Başarıda |
|---|---|---|---|
| `signUpEmail({ email, password, displayName })` | `POST /v1/auth/sign-up/email` | gerekmez | `authenticated` (cookie session probe'u) |
| `signInEmail({ email, password })` | `POST /v1/auth/sign-in/email` | gerekmez | `authenticated` |
| `upgradeGuest({ email, password, displayName })` | `POST /v1/auth/guest/upgrade/email` | `authenticated` (misafir) | aynı `playerId`, yeni `sessionId`, `isGuest: false` |
| `changePassword({ currentPassword, newPassword })` | `POST /v1/auth/change-password` | `authenticated` | `signedOut` (sunucu TÜM oturumları düşürür) |
| `deleteAccount({ confirm: 'delete_my_account' })` | `POST /v1/auth/account/delete` | `authenticated` | `signedOut` (hesap silindi, geri alınamaz; bağlı kimlikli hesapta giriş 10 dakikadan eskiyse `CrxError(Http, 403, reason: 'recent_sign_in_required')`, durum değişmez) |
| `requestPasswordReset({ email })` | `POST /v1/auth/forgot-password` | gerekmez | `void`; hesabın varlığı sızmaz |
| `resetPassword({ token, newPassword })` | `POST /v1/auth/reset-password` | gerekmez | `void`; tek kullanımlık token, tüm oturumlar düşer |

```ts
await client.session.signUpEmail({ email, password, displayName }); // ya da signInEmail({ email, password })
// misafir ilerlemesini koruyarak kalıcı hesaba geçiş:
await client.session.signInGuest();
await client.session.upgradeGuest({ email, password, displayName }); // 409 = adres kayıtlı: misafir oturumu bozulmaz
// parolasını unutan oyuncu (oturum yok):
await client.session.requestPasswordReset({ email });
await client.session.resetPassword({ token: tokenFromEmailLink, newPassword });
```

**Sızdırmama ve yeniden gönderim.** Parola ve token yalnız istek gövdesine yazılır; `SessionState`'e, dinleyicilere, `CrxError`'a, `BroadcastChannel`'a ve günlüğe girmez. Her POST kimlik ve kurtarma ucunda 403 yalnız CSRF katmanı reddiyse (yanıtta döndürülmüş `x-csrf-token` yoksa) bir kez taze grant ile yeniden gönderilir; yanlış parola, geçersiz token ya da banlı hesap ikinci kez denenmez (sunucu tarafı oran sınırları ve kilitler yarıya inmesin). `changePassword` yanlış mevcut parolayı `CrxError(Http, 403, reason: 'current_password_rejected')`, `resetPassword` reddedilen token'ı `CrxError(Http, 403, reason: 'reset_token_rejected')` olarak verir (oturum durumu değişmez). Her hata `operation` etiketi taşır: `sign_up_email`, `sign_in_email`, `upgrade_guest`, `change_password`, `forgot_password`, `reset_password`.

**Belirsiz sonuç.** İstek gönderildikten sonra bağlantı/zaman aşımı/iptal kaybı kör tekrar yaratmaz: giriş uçları (`signUpEmail`, `signInEmail`, `upgradeGuest`) en çok bir session probe'u yapar (cookie varsa `authenticated`; yoksa `reauthRequired` + `UnknownOutcome`); çağrının kendi iptal sinyali tetiklendiyse probe istemciden çıkamaz ve durum `reauthRequired` olur. `upgradeGuest` için 5xx de belirsizdir (sunucu commit'ten sonra da 500 verebilir, geçidin 502/504'ü commit edilmiş yanıtı yutabilir): aynı tek probe yapılır, `is_guest = false` oturum başarıdır; probe'un bulduğu hâlâ-misafir oturum başarı sayılmaz, oturum canlı kalır ve `UnknownOutcome` döner (`status` 5xx olarak görünür). `changePassword`, `resetPassword` ve `requestPasswordReset` probe yapmaz, `UnknownOutcome` döner; gerçek durumu uygulamanın `restore()` çağrısı belirler. Gönderimden önce biten çağrı (CSRF grant hatası, önceden iptal edilmiş sinyal) sunucuda hiçbir şeyi değiştirmemiştir: durum çağrıdan önceki haline döner, `UnknownOutcome` verilmez.

**Durum davranışı.** `upgradeGuest` SDK `authenticated` değilse ağsız `CrxError(Auth)` verir; sunucunun kesin retleri (4xx: 400/409/422/429…) misafir oturumunu düşürmez (durum çağrıdan öncekine döner), 401/403 `signedOut` yapar. `changePassword` başarıda `logout` ile aynı geçişi uygular (generation +1, `scopeInvalidated`, realtime fence'i, CSRF token temizliği) ve `{ status: 'signedOut' }` döner. `resetPassword` oturum durumunu değiştirmez: sıfırlanan hesap bu istemcinin oyuncusu olabilir de olmayabilir de, sunucu o oyuncunun oturumlarını iptal eder; bu istemci o oyuncuyla girişliyse `restore()` çağrılır. Forgot/reset isteklerinin sunucu yanıtı gövdesiz `200`'dür; SDK yalnız bu uçlarda gövdesiz 200'ü başarı sayar, beklenmeyen gövde `Contract` olur.

**Yerel doğrulama (istek yok).** E-posta 3..320, parola 1..1024, görünen ad 1..256 UTF-16 birimi, C0 kontrol karakteri ve DEL yok; token 1..512 karakter `[A-Za-z0-9_-]` (gerçek biçim 64 küçük hex). Parola politikası (8..128), e-posta biçimi ve normalizasyon sunucudadır. Sınır dışı girdi `CrxError(Contract)` ile ağsız reddedilir ve hata girdiyi göstermez.

### Google ile giriş ve bağlama (SPEC-0196)

Oyuncu **misafir** (`signInGuest`), **e-posta + parola** (yukarıdaki bölüm) ya da **Google** ile girer; Google yolu e-postayı okumaz, saklamaz ve e-postayla birleştirmez (SPEC-0196 S1). SDK provider credential'ını, `code`'u veya callback gövdesini sahiplenmez; backend'den güvenli authorize URL'i alır ve callback'i cookie session'a çevirir.

```ts
const callbackUrl = `${location.origin}/auth/callback`;
const { url } = await client.session.startGoogleOAuth(callbackUrl); // ya da startOAuth('google', callbackUrl)
window.location.assign(url); // state'i saklamanız gerekmez: SDK sessionStorage'a bağlar
```

**Tarayıcıya bağ (G10).** `startOAuth` ve `linkOAuth` (ve ölü `startIdentityTransfer`; aşağıdaki nota bakın) sunucu `{url, state}` döndürdükten sonra `sessionStorage`'a (`crx-oauth-pending:v1`, `OAUTH_PENDING_STORAGE_KEY`) tam olarak `{state, provider, intent, startedAt}` yazar (`intent`: `signin` | `link` | `transfer`; `OAuthIntent`). Yalnız en son başlatılan akış tutulur; 10 dakikadan (`OAUTH_PENDING_TTL_MS`, sunucu state TTL'si) eski kayıt yok sayılır. `sessionStorage` yoksa ya da yazılamıyorsa (SSR/Node, pencere bağlamı yok, izin reddi) başlatma **ağ isteği göndermeden** `CrxError(Storage, code: oauth_storage_unavailable)` ile reddedilir.

Callback route'u akışı başlatan **aynı sekmede** çalışır:

```ts
const params = new URL(location.href).searchParams;
const code = params.get('code');
const state = params.get('state');
history.replaceState(null, '', location.pathname); // code/state URL'de kalmasın
if (!code || !state) throw new Error('OAuth callback missing code or state');

try {
  const session = await client.session.completeGoogleOAuth(code, state); // completeOAuth({ provider, code, state })
  renderAuthenticatedPlayer(session.playerId);
} catch (error) {
  if (error instanceof CrxError && error.code === OAuthBindingCode.Mismatch) showWrongBrowserScreen();
  else if (error instanceof CrxError && error.code === OAuthBindingCode.Missing) showExpiredScreen(); // yeniden başlatın
  else throw error;
}
```

`completeOAuth` ağdan önce `provider` ve `state`'i bekleyen kayıtla eşleştirir; **kayıt yoksa, 10 dakikadan eskiyse, bozuksa, `provider`/`state` uyuşmuyorsa ya da depo erişilemezse ağ isteği hiç gönderilmez ve oturum durumu değişmez.** Hata türü tutarlıdır: kayıt yok/süresi dolmuş/bozuk → `CrxError(Auth, code: oauth_binding_missing)`; `provider`/`state` uyuşmuyor → `CrxError(Auth, code: oauth_binding_mismatch)`; depo yok/okunamıyor/silinemiyor → `CrxError(Storage, code: oauth_storage_unavailable)` (`OAuthBindingCode`; `status === null`, `attempts === 0`). Eşleşen kayıt ağ isteğinden **önce** silinir (tek kullanım): aynı çağrının tekrarı yerelde `oauth_binding_missing` ile reddedilir. Eşleşmeyen (sahte) bir callback gerçek kaydı silmez. Callback yanıtı kaybolursa code/state yeniden gönderilmez, en fazla bir session probe yapılır ve kesinleşmeyen sonuç `UnknownOutcome` olur. SDK callback yanıt gövdesini auth state'e yükseltmez; yalnız cookie ile doğrulanmış `/v1/auth/session` sonucunu yayınlar. Replay, nonce ve PKCE doğrulaması backend'e aittir.

**Misafir ilerlemesini Google'a bağlama.** Oturumdaki oyuncu (misafir ya da kayıtlı) için `linkOAuth(provider, callbackUrl)` (`POST /v1/auth/link/{provider}`) kullanılır; SDK `authenticated` değilse ağsız `CrxError(Auth)` fırlatır. Tamamlama yine `completeOAuth` ile yapılır ve callback isteği başlatan oturumun çerezini taşımalıdır (sunucu yoksa/farklıysa 403). Sunucunun kesin retleri mevcut oturumu düşürmez, durum çağrıdan önceki haline döner: HTTP **409** = bu Google kimliği başka bir sürücüye bağlı (birleştirme yok, misafir ilerlemesi bozulmaz), HTTP **422** = oyuncuda bu sağlayıcı zaten bağlı, HTTP **429** = oran sınırı. SDK hata gövdesinin `message`'ını taşımaz; ayrım `CrxError.status` ile yapılır.

**Operatör destekli kimlik devri iptal edildi (SPEC-0196 S3, kullanıcı kararı 2026-10-30).** Sunucuda `POST /v1/auth/identity-transfer/start/{provider}` ucu yoktur (404) ve yapılması planlanmıyor; e-postasız kurtarma için kod verilmez. `startIdentityTransfer` ve `OAuthIntent.Transfer` S1'den kalma ölü yüzeydir: **kullanmayın**, çağrı sunucuda 404 döner. Kaldırılması TD-842'dedir; o zamana kadar yöntem imzası bilerek yerinde bırakıldı.

**Bağlı kimlikler.** `listIdentities()` (`GET /v1/auth/identities`) `{ playerId, identities: [{ provider, linkedAt }] }` döndürür (camelCase; `linkedAt` RFC 3339 metni). Yanıt sıkı doğrulanır (tip, UUID, sağlayıcı adı, tarih biçimi, en çok 64 kayıt): beklenmeyen biçim `CrxError(Contract)`, oturum yoksa 401 `CrxError(Auth)` olur; çağrı sürerken oturum değişirse `ScopeChanged`. `unlinkOAuth` bu sürümde yoktur.

### Jeton kipi ve açılır pencere girişi (SPEC-0240, SDK 0.1.17)

Oyun müşterinin kendi alan adında, oyuncu API'si stüdyonun adresindedir (`https://<kısa ad>.open-play.tech/api`): iki taraf farklı sitedir ve `SameSite` çerez gitmez. Bu durumda **jeton kipi** oturumu çerez yerine `Authorization: Bearer` ile taşır ve Google girişi oyun sayfasından ayrılmadan **açılır pencerede** yapılır. Çerez kipi varsayılandır ve değişmedi.

```ts
const client = createPlayerClient({
  baseUrl: 'https://my-studio.open-play.tech/api',
  environmentId,
  auth: { mode: 'token' }, // storage: localStorage varsayılan; { mode: 'token', storage: özelDepo } ile değişir
});
await client.session.restore(); // saklı jeton varsa Bearer ile doğrular; yoksa signedOut
```

**Davranış.**
- Her istek `credentials: "omit"` gönderir; saklı oturum varsa `Authorization: Bearer <oturum jetonu>` eklenir. `GET /v1/auth/csrf` hiç çağrılmaz, `x-csrf-token` gönderilmez (sunucu çerezsiz istekte çift gönderimi atlar); `csrf` seçeneği bu kipte yok sayılır. Public plugin okumaları anonim kalır (Bearer yok). Gerçek zamanlı bilet isteği de Bearer taşır.
- Her giriş yanıtının zarfındaki `tokens.session_token` ve `tokens.refresh_token` saklanır (misafir, e-posta, yenileme, OAuth dönüşü ve açılır pencere talebi). Kısa ömürlü `access_token` (oyun sunucuları içindir) saklanmaz, SDK yüzeyinde yoktur; jetonlar `SessionState`'e, `CrxError`'a ve günlüğe girmez.
- Depo: pencere bağlamında `localStorage`, anahtar `crx-player-tokens:v1:<API kökü>:<küçük harfli ortam kimliği>` (kök yol önekini de içerir); SSR/Node'da bellek (süreç genelinde paylaşılan depo kullanılmaz); depo fırlatırsa o istemci için bellek. Özel depo `{ getItem, setItem, removeItem }` biçimindedir ve **senkrondur** (`sessionStorage` olduğu gibi uyar; asenkron bir depoyu kendi bellek önbelleğinizle sarın). Jetonlar aynı origin'deki her betiğe okunabilir: sayfada güvenilmeyen betik barındırmayın.
- Oturum gerektiren bir çağrı (oyuncu API'si, plugin, `GET /v1/auth/session`, bağlama, açılır pencere başlatması) **401** alırsa SDK bir kez `POST /v1/auth/refresh` yapar (gövdede `{ "refresh_token": … }`) ve isteği bir kez yeniden gönderir (aynı gövde ve `Idempotency-Key`). Eşzamanlı 401'ler tek yenilemeyi paylaşır (jeton rotasyonlu: aynı yenileme jetonu iki kez sunulmaz); Web Locks'lu tarayıcı adaptöründe sekmeler arası da. Yenileme reddedilirse (ya da yanıtı kaybolursa) jetonlar silinir ve orijinal 401 çağırana döner; kimlik bilgisi uçları (giriş, kayıt, sıfırlama, çıkış, talep) yenilenmez. `SessionState` kendiliğinden değişmez: uygulama 401'de `restore()` çağırır.
- `session.refresh()` saklı yenileme jetonunu gövdede yollar. `session.logout()` yenileme jetonunu gövdede yollar ve depoyu siler; yanıt kaybolursa (`logoutUncertain`) jetonlar kalır ve çıkış yeniden denenebilir. 403 bu kipte yeniden gönderilmez (yenilenecek CSRF token'ı yoktur).

**Açılır pencere ile giriş ve bağlama.**

```ts
import { CrxError, OAuthPopupCode } from '@ferdiunal/open-play-ts';

signInButton.addEventListener('click', async () => {
  try {
    const session = await client.session.signInWithPopup('google'); // oturumdaki oyuncuya bağlamak için linkWithPopup('google')
    renderAuthenticatedPlayer(session.playerId);
  } catch (error) {
    if (error instanceof CrxError && error.code === OAuthPopupCode.Blocked) showPopupHelp();               // pencere engellendi
    else if (error instanceof CrxError && error.code === OAuthPopupCode.HandlerUnavailable) showStudioUrlHelp(); // 409: istemci stüdyo adresinde değil
    else throw error; // Timeout (varsayılan 300 sn), Cancelled (signal), Http/Auth (ret) ...
  }
});
```

`signInWithPopup(provider, { signal?, timeoutMs?, pollIntervalMs? })` ve `linkWithPopup(provider, options?)` `AuthenticatedSession` döndürür (`completeOAuth` ile aynı tür; oturum `GET /v1/auth/session` ile doğrulanır). **Bir tıklama işleyicisinden doğrudan çağırın:** boş pencere (`window.open("", "crx-oauth", …)`) ilk `await`'ten ÖNCE eşzamanlı açılır; tarayıcı yine engellerse çağrı ağ isteği göndermeden `CrxError(CapabilityUnavailable, code: popup_blocked)` ile biter. Sonra SDK `crypto.getRandomValues` ile 32 baytlık bir talep sırrı üretir, yalnız özetini (`base64url(SHA-256(sır baytları))`, dolgusuz) `POST /v1/auth/oauth/popup/{provider}` ile `{ "intent": "sign_in" | "link", "claim_hash": … }` olarak yollar, pencereyi dönen `url`'e götürür ve `POST /v1/auth/oauth/claim/{provider}` `{ "state", "claim_secret" }` (sır base64url) çağrısını `pollIntervalMs` (1000 ms) aralıkla sorar: `202` bekliyor, `200` giriş zarfı (jeton kipinde jetonlar saklanır; çerez kipinde yanıtın çerezleri oturumu taşır), başka her yanıt akışı durdurur. Talep CSRF başlığı taşımaz. Sağlayıcı sayfasının `Cross-Origin-Opener-Policy`'si `window.opener` bağını keser; SDK bu yüzden `popup.closed`, `window.opener` ya da pencere mesajına dayanmaz, yalnız sonda pencereyi kapatmayı dener (hata yutulur). Pencereyi kullanıcı kapatsa bile akış `timeoutMs` (300000 ms) dolana ya da `signal` iptal edilene kadar sürer: bir "Vazgeç" düğmesi `AbortController` ile `CrxError(Cancelled)` üretir. Bekleme sırasında oturum durumu değişmez. `linkWithPopup` başlatma ve talepte oturumu (Bearer ya da çerez) taşır; `authenticated` değilse pencere açmadan `CrxError(Auth)` verir. Sunucunun kesin retleri (409 kimlik başka sürücüde, 422 zaten bağlı, 429) `CrxError(Http)` olarak döner ve oturumu düşürmez. İstemci stüdyo adresinde değilse başlatma 409 `oauth_handler_unavailable` verir (`OAuthPopupCode.HandlerUnavailable`).

**Çerezden jetona geçiş.** Çerez kipinde oturum açmış oyuncu jeton kipine bir kez taşınır; eski kök, sayfayla aynı site olmalıdır (çerezler orada geçerlidir):

```ts
if (await client.session.adoptCookieSession('https://api.example.com/open-play')) await client.session.restore();
```

`adoptCookieSession(legacyRootUrl)` eski kökte `GET /v1/auth/csrf` ve ardından `POST /v1/auth/refresh` (çerezli, `x-csrf-token` + `x-crx-env`, gövdesiz) gönderir; yanıttaki jetonları saklar ve `true` döner. Eski kökte oturum yoksa (401/403) `false` döner, hata fırlatmaz. Ağ hatası, 5xx ya da zarf dışı yanıt hata fırlatır (belirsiz sonuç "oturum yok" sayılmaz). Kök `baseUrl` ile aynı kuralla doğrulanır (HTTPS, loopback'te HTTP; kimlik bilgisi/sorgu/fragment yok); jeton kipinde değilse `CrxError(Configuration)`. Oturum durumunu değiştirmez (`restore()` çağırın) ve eski çerez oturumunun yenileme jetonunu döndürür: sayfa açılışında her seferinde değil, bir kez çağırın.

**Değişiklik notu (SDK):** `PlayerClientOptions.auth` artık `{ mode: 'cookie' } | { mode: 'token', storage? }`'dir; `PlayerSession`'a `signInWithPopup`, `linkWithPopup` ve `adoptCookieSession` eklendi (yeni, geriye uyumlu). Arayüzü kendi sahtelerinde uygulayanlar bu üyeleri eklemelidir. Yeni dışa aktarımlar: `OAuthPopupCode`, `OAuthPopupOptions`, `PlayerTokenAuth`, `PlayerTokenStorage`, `PlayerCookieAuth`.


### Görünen ad ve parola

Oturum sahibinin görünen adı ve parolası, diğer mutation'larla aynı origin lock, CSRF token'ı ve
hata sınırından geçer; uygulama bu uçları ayrıca ham `fetch` ile çağırmamalıdır (strict CSRF
token'ını SDK'dan habersiz eskitir).

```ts
import { CrxError, ErrorKind } from '@ferdiunal/open-play-ts';

// Ham ad gönderilir; NFC, kırpma, boşluk tekleme ve 2..24 karakter kuralı sunucudadır.
const { displayName } = await client.session.rename({ displayName: input.value });
renderDisplayName(displayName); // yalnız sunucunun döndürdüğü normalize adı gösterin
// Aynı ad `client.session.state.displayName`'e de yazılır; abonelere yeni state bir kez bildirilir.

try {
  await client.session.changePassword({ currentPassword, newPassword });
  // Sunucu bu oyuncunun TÜM oturumlarını düşürür; state artık `signedOut`.
  showSignInForm();
} catch (error) {
  if (error instanceof CrxError && error.reason === 'current_password_rejected') showWrongCurrentPassword();
  else if (error instanceof CrxError && error.kind === ErrorKind.Http && error.status === 400) showPasswordPolicy();
  else if (error instanceof CrxError && error.kind === ErrorKind.UnknownOutcome) await client.session.restore();
  else throw error;
}
```

- **`rename`:** Başarıda sunucunun döndürdüğü ad aynı oyuncunun state'ine `displayName` olarak yazılır ve
  dinleyiciler bir kez bildirilir (ad değişmediyse yeni state yayınlanmaz; SPEC-0370). Scope, generation,
  plugin binding'leri ve realtime değişmez; SDK adı normalize etmez. Bu bildirim `generation`'ı korur:
  dinleyici yeni bir oturumu (giriş, `refresh`, `restore`) yalnız ad değişiminden `generation` farkıyla ayırt eder. Aynı ad sunucuda no-op'tur, tekrar
  çağrı güvenlidir. 400 (ad kuralı), 422, 429 (saatte 10
  değişiklik) ve 5xx `Http` + `status`; 401 `Auth` ve state `reauthRequired` (isteği gönderen session
  hâlâ güncelse); POST gönderildikten sonra yanıt kaybı, timeout veya iptal `UnknownOutcome`
  (`deliveryState: 'uncertain'`, SDK tekrar göndermez); 200 dışındaki 2xx `Contract`. Yanıt geldiğinde
  state artık aynı oyuncu için `authenticated` değilse (başka oyuncu ya da aynı oyuncunun uçuştaki
  `refresh`/`restore`'u) `ScopeChanged`; ad sunucuda kaydedilmiş olabilir, aynı adla tekrar no-op'tur.
- **`changePassword`:** Başarı (204) `logout` ile aynı geçiştir: generation +1, eski scope'un plugin
  binding'leri ve realtime'ı fence'lenir, CSRF token'ı ve oturumun `displayName`/`email` değerleri
  temizlenir, `{ status: 'signedOut' }` döner.
  Mevcut parola reddi (veya guest/OAuth-only hesap) `Http` 403 + `reason: 'current_password_rejected'`
  olur ve state değişmez; yeni parola politikası (8..128) `Http` 400'dür. 401 `Auth` + `reauthRequired`
  (isteği gönderen session hâlâ güncelse). POST gönderildikten sonra 5xx, yanıt kaybı, timeout, iptal
  veya 204 olmayan 2xx `UnknownOutcome` + `reauthRequired` (aynı oyuncu hâlâ `authenticated` ise)
  olur; parola değişmiş ve oturumlar düşmüş olabilir, gerçek durumu `restore()` belirler. Kör tekrar
  veya otomatik session probe'u yoktur.
- **Ortak:** Girdi taşıma sınırı dışındaysa (ad 1..256, parola 1..1024 UTF-16 birimi, C0/DEL yok)
  `Contract`; state `authenticated` değilse `Auth` (`status: null`); önceden ya da origin lock
  beklenirken iptal edilmiş sinyal `Cancelled` — bunlarda istek gönderilmez ve state değişmez. POST'tan
  önceki CSRF grant isteği başarısız olursa o isteğin hatası (`Network`/`Timeout`/`Http`) olduğu gibi
  döner; ad/parola gönderilmemiştir. `timeoutMs` her HTTP isteğine ayrı uygulanır (toplam deadline
  değildir); lock bekleyişi ve CSRF grant isteği caller sinyaliyle kesilmez. Her hata `operation`
  (`rename` / `change_password`) taşır. Uç hata gövdeleri JSON zarfı olmadığı için `code` `null`'dır ve sunucu metni dışarı verilmez.
  Parolalar yalnız `POST /v1/auth/change-password` gövdesine yazılır; state, listener, journal,
  `BroadcastChannel` veya hata nesnesine girmez.

### Node ve SSR

SDK import'ları SSR'de DOM veya global cookie jar açmaz. Request-local client kullanın; browser adapter gerekiyorsa memory journal'ı açıkça seçin ve aynı instance'ı istekler arasında paylaşmayın:

```ts
import { createGameClient } from '@ferdiunal/open-play-ts';
import { createBrowserAdapter } from '@ferdiunal/open-play-ts/browser';

const browser = createBrowserAdapter({ journal: 'memory' });
const requestClient = createGameClient({
  playerOptions: { baseUrl: internalApiUrl, environmentId, browser },
});
try {
  await requestClient.session.restore({ signal: request.signal });
  return requestClient.session.state;
} finally {
  await requestClient.dispose();
  await browser.dispose();
}
```

Server/admin key, cookie header ve provider secret'ı browser bundle'ına veya serialized props'a koymayın. `GameClient`'ın request-local kullanımı oyuna değil, her SSR consumer'ına ait lifecycle kuralıdır.

Reload sonrası aynı oyuncu ve schema scope'unda pending command recovery'si journal üzerinden yapılır:

```ts
const recovered = await plugin.resumeCommand(action.key, action.operation);
```

Journal yalnız payload policy izin veriyorsa canonical request taşır; sensitive/reference-only komutlarda credential, ticket ve resume capability saklanmaz. Expired, foreign veya fingerprint'i değişmiş kayıtlar güvenli storage hatasıyla durur.

## Sayılar ve JSON

- i64/u64 alanları **bigint**; 32-bit alanlar sınır kontrollü **number**. `seed` u64, version/state/stat/command değerleri i64; dry-run node_cost u64'dür.
- `9007199254740993n` wire'da `9007199254740993` JSON number olur, string'e dönüşmez. Güvensiz JS number ve yanlış sayı türü istek öncesinde reddedilir.
- Dinamik `JsonValue` integer token'ları bigint; ondalık/exponent token'ları `LosslessNumber` olarak kayıpsız tutulur. Ondalık girdisi `new LosslessNumber('0.1234567890123456789')` olabilir.
- `JSON.parse`/`JSON.stringify` ile SDK payload'ını yeniden dolaştırmayın. `parseJson`, `stringifyJson`, `encodeModel`, `decodeModel` kullanın. JSON.stringify(bigint) zaten hata verir; Number(...) dönüşümü veri kaybedebilir.
- `null`, eksik alan, enum discriminant ve required sözleşmesi korunur. DTO unknown alanları serde davranışına uygun data olarak kalır; request path/query/header zarfındaki bilinmeyen alan reddedilir.
- JSON nesneleri null-prototype kayıtlarına açılır; `__proto__`, `constructor` ve kaçışlı anahtarlar own-data olarak korunur. Tüm yinelenen decoded anahtarlar (aynı değer dahil) reddedilir; native JSON.parse yalnız string token çözümünde kullanılır, sayılarda kullanılmaz.
- Sınırlar: varsayılan JSON 2 MiB, derinlik 96, node sayısı 200.000. Getter/toJSON, prototype nesneleri, cycle, sparse array ve sembol girdileri çalıştırılmaz. Anahtarlar kod veya dosya yolu değildir.

## Timeout, retry, hata ve pagination

`ClientOptions`: baseUrl/apiKey, opsiyonel fetch/timeoutMs/maxRetries/maxResponseBytes. RequestOptions: signal/timeoutMs/maxRetries. Varsayılan toplam istek süresi **15 s**, retry **2**; retry üst sınırı 5, timeout üst sınırı 120 s. JSON response varsayılan 2 MiB, yapılandırılabilir üst sınır 16 MiB.

- HTTPS zorunlu; yerel geliştirmede localhost/127.0.0.1/[::1] HTTP. URL credentials/query/fragment, dot-segment path ve header injection reddedilir.
- Redirect `error`, credentials `omit`, cache `no-store`, referrer `no-referrer`. API key sadece Authorization'dadır; error/private debug gösteriminde yoktur.
- Retry yalnız okuma GET ve **gerçekten verilmiş aynı Idempotency-Key** ile command içindir. Payload/URL/header ilk fetch'ten önce kopyalanır; denemeler arasında değişmez.
- Geçici 408/429/500/502/503/504 ve güvenli işlemde ağ hatası sınırlı exponential backoff'a girer. Retry-After toplam deadline içindedir. **409/422 tekrar edilmez.** Create/delete/rule/webhook yazımı otomatik tekrarlanmaz; kayıp cevapta kör create tekrarı yapmayın. Realtime ticket'ını bekleyen çağıran, response-body/CSRF bekleyişi (PlayerClient'ta CSRF şeridi kilidi, grant ve tek 403 yeniden denemesi dahil) ile birlikte 5 saniyeyi aşmayan injected auth deadline içinde sonuç alır; deadline'da `Timeout` olur. Başlamış bir grant isteği kendi istek deadline'ıyla biter, deadline'dan sonra ticket gönderilmez.
- Rollback hedefi **1..<current** olmalıdır; create yanıtı version=0 olduğundan geçerli hedef değildir. SDK bu domain kuralını sunucudan değiştirmez; geçersiz hedef HTTP 400, geçerli rollback yeni event ve ileri versiyon üretir.
- If-Match backend gibi nonnegative i64 decimal/quoted decimal'dir. Rollback backend'de bu başlığı parse eder ama kendi version pin'ini kullanır; SDK davranışı değiştirmez.
- CrxError: `kind`, `status`, `attempts`, `code`, `reason`; non-2xx `application/json` gövdesi (≤ 4 KiB) yalnız `code` ve `reason` alanları `^[A-Za-z0-9._:-]{1,128}$` desenine uyuyorsa okunur (örn. plugin reddi `{ code: 'unprocessable', reason: 'insufficient_balance' }`). HTTP hata metni (`message`), fetch cause, ham response body ve credentials dışarı verilmez; gövde okunamazsa `code`/`reason` `null` kalır. 204 sonucu `undefined`'dır. Caller abort reason'ı taşınmaz.

```ts
const abort = new AbortController();
for await (const character of sdk.iterateListCharacters(
  { query: { definition: definitionKey, limit: 50 } },
  { signal: abort.signal, maxPages: 100 },
)) {
  consume(character);
  if (enough()) break; // yeni sayfa istenmez
}
```

Diğer iterator'lar: iterateListCharacterEvents, iterateGetCharacterTimeline, iterateListRules, iterateListWebhooks. Cursor opaque'dir; çevirmeyin. Döngü, boş next cursor veya maxPages tükenmesi sessiz truncation değil `pagination` hatasıdır. Limit wire'da u32; backend 1..200 aralığına clamp eder.

## `crx types generate`

Node-only `@ferdiunal/open-play-ts/codegen` browser girişinden ayrıdır. Girdi, GET definition'dan **lossless** kaydedilmiş DefinitionResponse JSON'dur; latest/network modu yoktur.

```ts
import { stringifyJson } from '@ferdiunal/open-play-ts';
import { schemaSha256, generateTypes } from '@ferdiunal/open-play-ts/codegen';
const definition = await serverSdk.getDefinition({ path: { key: definitionKey } });
const schemaHash = schemaSha256(definition);
const output = generateTypes({
  definitionJson: stringifyJson(definition),
  expectedVersion: definition.current_version,
  expectedSchemaSha256: schemaHash,
});
```

CLI (paket build'inden sonra):

```bash
node dist/cli.js types generate --input definition.json --version 1 --schema-sha256 "$SCHEMA_SHA256" --output hero.ts
node dist/cli.js types generate --input definition.json --version 1 --schema-sha256 "$SCHEMA_SHA256" --output hero.ts --check
```

`--version` ve lowercase SHA-256 açık pin'dir; değişeni onaysız kabul etmek için hash otomatik yenilenmez. Resolved schema hash'i anahtarları leksikografik sıralı, sayı token'ları kayıpsız UTF-8 JSON üzerinden hesaplanır; timestamp yoktur. `.ts` çıktı create-only, `--check` byte karşılaştırmasıdır ve yazmaz. Symlink/özel dosya/ezme reddedilir. Boş veri, bilinmeyen FieldType veya version/hash farkı güvenli hatadır.

Üretilen Attributes/Resources/Derived ve DefinitionState'e ek olarak yalnız int alanlarının adlarını kabul eden DefinitionCommand üretilir. FieldType int/timestamp → bigint, bool → boolean, string/enum → string. Eleman/ref ayrıntısı olmayan list/map/ref **JsonValue** olarak açık bırakılır; uydurma tip yoktur. Property adları quoted/escaped'dir; OpenAPI runtime tablo üretiminde özel `__proto__` literal anahtarı fail-closed, dinamik JSON/CLI property verisi ise güvenli data olarak ele alınır.

## Bildirimler ve web push (SPEC-0224 S6)

`client.notifications` mevcut cihaz ve gelen kutusu uçlarını sarar; panelden bağlanan FCM ya da OneSignal ile tarayıcı bildirimi alırsınız.
SDK Firebase/OneSignal kütüphanesini yüklemez (yeni bağımlılık yok): token'ı oyununuz üretir, SDK yalnız `GET /v1/push/config` değerlerini verir.

```ts
const client = createPlayerClient({ baseUrl, environmentId });
await client.session.signInGuest();

// Kullanıcı dokunuşuyla çağırın (örn. "Bildirimleri aç" düğmesinin click işleyicisi): izin istemi dokunuş ister.
const result = await client.notifications.enableWebPush({
  // Ortamda tek sağlayıcı açıksa `provider` gerekmez; ikisi açıksa `provider: "fcm" | "one_signal"` verin.
  tokenSource: async (config) => {
    const registration = await navigator.serviceWorker.register("/firebase-messaging-sw.js"); // oyunun KENDİ origin'inde
    const { initializeApp } = await import("firebase/app");
    const { getMessaging, getToken } = await import("firebase/messaging");
    const app = initializeApp({
      apiKey: config.fcm!.apiKey, projectId: config.fcm!.projectId,
      appId: config.fcm!.appId, messagingSenderId: config.fcm!.messagingSenderId,
    });
    return getToken(getMessaging(app), { vapidKey: config.fcm!.vapidPublicKey, serviceWorkerRegistration: registration });
  },
});
// result.status: "registered" | "unchanged" | "unsupported" | "permission_denied" | "needs_user_gesture" | "not_configured" | "provider_required"
```

Service worker örneği (`/firebase-messaging-sw.js`, oyunun kendi origin'inde ve kök yolda durmalıdır):

```js
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js");
firebase.initializeApp({ apiKey: "…", projectId: "…", appId: "…", messagingSenderId: "…" }); // GET /v1/push/config değerleri
firebase.messaging(); // arka plan bildirimini Firebase gösterir
```

Notlar:
- iOS Safari'de web push yalnız **iOS 16.4+** ve oyun **ana ekrana eklenmişse** çalışır; aksi halde `unsupported` döner.
- Aynı token ikinci kez kaydedilmez (`unchanged`); `localStorage` yalnız token'ın SHA-256 parmak izini tutar, erişilemezse her açılışta yeniden kayıt yapılır.
- `client.session.logout()` bu sayfada kayıtlı web cihazını oturumu kapatmadan önce sunucuda kapatır; silme hatası çıkışı engellemez. `disableWebPush()` aynı kapatmayı çıkışsız yapar.
- `getPushConfig()` oturum istemez; `registerDevice`, `unregisterDevice`, `inbox` ve `markRead` oturum ister. Gelen kutusu: `inbox({ status?, cursor?, limit? })` → `{ items, nextCursor }`, `markRead(id)`.

## Katalog (SPEC-0197 S3b, SDK 0.1.14)

Oyun, panelden yönetilen eşya/karakter tanımını, yazılı veri satırlarını ve modelin güncel glb adresini katalogdan okur; panelde yapılan değişiklik yeniden yayım olmadan herkese yansır. İki kitle ayrı türlerle gelir: `PlayerClient.catalog` (çerez oturumu; yalnız oyuncu satırları, `contentRevision` ve satır `visibility` yok) ve `CrxClient.catalog` (sunucu anahtarı; her satır `visibility` ve `contentRevision` ile). Okumalar koşulludur: `ifNoneMatch` önceki yanıtın `etag`'iyse sonuç `{ status: 304, etag }` olur ve gövde çözülmez.

```ts
const hit = await player.catalog.items.get("kilic");                      // { status: 200, etag, value }
const again = await player.catalog.items.get("kilic", { ifNoneMatch: hit.etag }); // { status: 304, etag }
if (hit.status === 200 && hit.value.model) fetch(player.catalog.modelUrl(hit.value.model)); // glb, içerik adresli
const stop = new AbortController();
watchCatalogEntry((o) => player.catalog.items.get("kilic", o), { onChange: (entry) => apply(entry), signal: stop.signal }); // en az 15 sn, sekme gizliyken durur
```

Çözücüler toleranslıdır: bilinmeyen alan yok sayılır, bilinmeyen `kind` (ve sunucu kitlesinde bilinmeyen `visibility`) satırı atlanır; bilinmeyen görünürlük asla oyuncu sayılmaz. Katalog uçları `outside_slice`'tır (üretilmiş `request()` değil, `Transport.conditional()` kullanılır); altın dosya `contract/catalog-golden.json`, Open Play Rust altın dosyasının bayt kopyasıdır (kayma denetimi Open Play tarafındadır).

## Katalog grupları (SPEC-0221 T10 + SPEC-0230 tablo alanı, SDK 0.1.15)

Operatörün panelden tanımlayıp **yayınladığı** içerik gruplarını (araçlar, polis birimleri, yaya kıyafetleri…) oyun `catalog.groups` ile okur; taslağa yol yoktur, oyun yalnız güncel yayını görür. İki kitle ayrı türlerle gelir: `PlayerClient.catalog.groups` (çerez oturumu; `seq`, alan `visibility`/`locked` ve yalnız-sunucu alanlar yok) ve `CrxClient.catalog.groups` (sunucu anahtarı; tam hâl + `seq`). Oyuncu çözücüsü gövdede `seq` görürse `CrxError` (`Contract`) atar. Tamsayı ve yüzde değerleri `bigint`'tir (ölçekli tamsayı; yüzde baz puan, 10000 = %100); `formatScaled(value, scale)` ondalık metne çevirir.

```ts
const groups = await player.catalog.groups.list();                       // [{ key, name, entryCount, contentSha256 }]
const hit = await player.catalog.groups.get("vehicles");                 // { status: 200, etag, value: { group, fields, entries } }
const again = await player.catalog.groups.get("vehicles", { ifNoneMatch: hit.etag }); // { status: 304, etag }
if (hit.status === 200) {
  const sedan = hit.value.entries.find((e) => e.key === "sedan");
  const speed = sedan?.values.speed;                                     // { kind: "integer", value: 4350n }
  const field = hit.value.fields.find((f) => f.key === "speed");         // kind "integer" → { scale: 2, unit: "m/s", min, max }
  if (speed?.kind === "integer" && field?.kind === "integer") console.log(formatScaled(speed.value, field.scale)); // "43.50"
}
const one = await player.catalog.groups.entry("vehicles", "sedan");      // { status: 200, etag, value: { group, fields, entry } }
const stop = new AbortController();
watchCatalogGroup((o) => player.catalog.groups.get("vehicles", o), { onChange: (snapshot) => apply(snapshot), signal: stop.signal }); // en az 15 sn, sekme gizliyken durur
```

Çözücüler toleranslıdır: bilinmeyen alan türü olan alan ve değerleri atlanır; sunucu kitlesinde bilinmeyen görünürlük atlanır ve asla oyuncu sayılmaz; bilinen türde yanlış değer tipi sözleşme ihlalidir. Uçlar `outside_slice`'tır (`Transport.conditional()`); `groups.list()` `ETag` taşımaz ve koşullu değildir. Altın dosyalar `contract/content-group-golden.json` ve `contract/content-group-table-golden.json`, Open Play Rust altın dosyalarının bayt kopyasıdır (kayma denetimi Open Play tarafındadır).

## Kullanımdan kalkan uçlar

Oyuncu organizasyonları kullanımdan kalkıyor (SPEC-0220 D3, 2026-11-01): 19 `/v1/auth/organization/*` ucu çalışmaya devam eder, davranışı değişmez; OpenAPI belgesinde `deprecated: true` işaretlidir ve her yanıtı RFC 9745 `Deprecation: @1793491200` başlığını taşır. Bu SDK'nın yüzeyi o uçları sarmaz; ham `Transport` ile çağıran istemci başlığı izlemeli ve oyuncu grupları için Klanlar'a (`/v1/clans`) geçmelidir.

## Sıralama tablosu ve `@deprecated` (SPEC-0225, SDK 0.1.15)

Oyun günlük sıralamayı çekirdek (core) leaderboard'dan, sunucu anahtarı olmadan, oyuncu oturumuyla okur:

```ts
const board = await player.leaderboard("my-game.daily-earnings", { limit: 10 });
board.leaderboard.unit;            // "money" (en küçük birim, örn. kuruş); unitSuffix "$"
board.entries[0].score;            // bigint: 2^53 üstü de kayıpsız
board.me?.rank;                    // bigint | null; null = bu sezonda puanın yok
```

`limit` 1…50'dir (aksi `CrxError(Contract)`, istek gönderilmez). Hatalar: oturum yok `Auth` (401), tablo yok/oyuncuya kapalı/Competition modülü kapalı `Http` 404, ağ `Network`, iptal `Cancelled`, bozuk gövde `Contract`. `rank` ve `score` JSON'da ondalık metindir ve `bigint` olur; yasaklı/silinmiş oyuncular satırlardan süzülür ve sıra sayfa içinde yoğun numaralanır (`me.rank` kanonik kalır). Çözücü toleranslıdır: bilinmeyen ek alan yok sayılır, zorunlu alan eksikse `Contract`.

Üreteç, artifact'ta `deprecated` işaretli işlemin üyesine `/** @deprecated <yerine geçen yüzey> */` yazar (örn. bir eklentinin eski `getLeaderboard` sorgusu → "core Leaderboard — Günlük kazanç"); işaretsiz işlemde üretilen kaynak bayt-aynı kalır. `replacement` metni JSDoc'u kapatamaz (kapatan çift kaçırılır).

## Mağaza (SPEC-0222 T1.8, SDK 0.1.15)

Operatörün panelden yönettiği vitrin ve ürünleri oyuncu `player.store.catalog()` ile okur, kendi oturumuyla `player.store.buy()` ile satın alır. Kimlik yalnız çerez oturumundan gelir; istek gövdesinde oyuncu kimliği ya da fiyat yoktur, fiyatı sunucu ürünün güncel sürümünden hesaplar. Tutarlar en küçük birimde ve **her zaman `bigint`**'tir (float yok); gösterim `price.displayDecimals` ile tamsayıdan metne çevrilir. Görsel adresleri API köküne göre mutlaklaştırılır, başka kaynaklı ya da biçimsiz adres `CrxError` (`Contract`) atar. Sunucu yeni alanları yalnız ekler: gelmeyen zengin alan (`title`, `imageUrl`, `price`, `model`, `stockRemaining`…) `null` olur.

```ts
import { createPlayerClient, storeBuyErrorCode, StoreBuyErrorCode } from "@ferdiunal/open-play-ts";

const garage = await player.store.catalog({ page: "garaj" });      // { version: 9n, pages: [{ key, title, bannerUrl, listings }] }
const listing = garage.pages[0]?.listings[0];
if (listing?.version != null && listing.price !== null) {
  try {
    // Oyuncunun gördüğü sürüm `expectedVersion` olarak gider; fiyat o arada değiştiyse 409 `listing_changed`.
    const bought = await player.store.buy(listing.id, { expectedVersion: listing.version, quantity: 1 });
    console.log(bought.balanceAfter, bought.itemInstanceIds, bought.replayed); // balanceAfter: bigint
  } catch (error) {
    switch (storeBuyErrorCode(error)) {
      case StoreBuyErrorCode.OutOfStock: /* "Stok tükendi" */ break;
      case StoreBuyErrorCode.ListingChanged: /* kataloğu yenile */ break;
      default: throw error;                                          // bilinmeyen kod genel CrxError olarak kalır
    }
  }
}
```

`buy` her çağrıda BİR `Idempotency-Key` üretir ve CSRF yeniden gönderiminde aynısını kullanır; ağ kopmasından sonra kullanıcı yeniden dener ve ikinci tahsilat olmasın istiyorsa aynı `idempotencyKey`'i kendiniz verin (`replayed: true` döner). Tipli retler: `not_visible` (404), `listing_changed` (409), `out_of_stock`, `limit_reached`, `insufficient_funds`, `inventory_full` (422; envanter doluysa işlem tamamen geri alınır). Uygulama içi (gerçek para) ürün bu uçla satın alınamaz (422). Uçlar `outside_slice`'tır; `CrxClient` (sunucu anahtarı dilimi) mağaza işlemi taşımaz. Örnek: `examples/store-buy.ts`.

**Değişiklik notu (SDK):** `player.store` eklendi (yeni, geriye uyumlu); `PlayerClient` arayüzüne `store` üyesi geldiği için arayüzü kendi sahtelerinde uygulayanlar bu üyeyi eklemelidir.

## Sunucu saati (SPEC-0249 K4, SDK 0.1.19)

`player.serverClock`, oyunun sunucu anına göre kendi saatini hizalamasını sağlar: dünyayı süren her şey (ışıklar, trafik, geri sayımlar) ham `Date.now()` yerine `now()` ile okunur. Saat `GET /v1/time` ucundan (`{"server_time_ms": <epoch ms>}`; oturum ve ortam başlığı gerekmez) gidiş-dönüş düzeltmeli örnekler alır; son 5 örnekten en kısa gidiş-dönüşlünün ofsetini kullanır ve çıktı **asla geri gitmez**. İstek yalnız `Accept` başlığı taşıyan oturumsuz bir GET'tir (`credentials: "omit"`; çapraz kökende ön kontrol gerektirmez), `player.dispose()` saati durdurur.

```ts
const clock = player.serverClock;          // tembel kurulur; start() çağrılana dek hiçbir şey istenmez
clock.onTerminal = (reason) => {           // "not_found" (404), "upgrade_required" (426) ya da "refused" (art arda 3 × 400)
  console.warn("server clock stopped", reason);   // uç yok ya da sürüm uyuşmuyor: sayfayı yenileyin ya da yerel saate dönün
};
await clock.start();                       // ilk örnek denemesini bekler; asla reddedilmez
const serverNow = clock.now();             // number | null — ilk eşitlemeye dek null, sonra sunucunun epoch milisaniyesi
```

- **Durumlar:** `clock.state` `"idle"` (başlamadı) → `"syncing"` (ilk örnek bekleniyor) → `"synced"`; ilk eşitlemeden önce başarısız örnek `"unavailable"`; `stop()` ve terminal durma `"stopped"`. Durduktan sonra da son eşleme `now()`'da yerel tabana göre ilerler.
- **Kadans:** ilk başarıdan sonra 1 sn arayla 2 ek örnek, sonra 60 sn; ilk eşitlemeye dek 5 sn'de bir yeniden dener. `resample()` hemen bir örnek alır (uçuştaki örneği paylaşır). Sayfa görünür olunca (`visibilitychange`) ve bağlantı geri gelince (`online`) saat kendiliğinden yeniden örnekler; bu dinleyiciler saatin içindedir, `stop()` kaldırır.
- **Doğruluk:** küçük düzeltmeler saniyede 50 ms kademeyle kapanır (karede sıçrama yok); 2 000 ms'den büyük ileri fark (uyku/askı sonrası) anında uygulanır. Ölçüm, tarayıcı kendi isteğinin ağ zamanlamasını (`PerformanceResourceTiming`) veriyorsa onunla, vermiyorsa JS aralığıyla yapılır; sunucu `Timing-Allow-Origin: *` gönderir. Terminal olmayan hatalar (ağ, zaman aşımı, 5xx, 429, bozuk gövde) yeniden denemeyi sürdürür.
- **Sınırlar:** uç istemci IP'si başına 120 istek / 60 sn ile sınırlıdır; tek bir sayfa saatin kadansıyla bunun çok altında kalır.

**Değişiklik notu (SDK):** `PlayerClient`'a `serverClock` üyesi eklendi (yeni, geriye uyumlu); arayüzü kendi sahtelerinde uygulayanlar bu üyeyi eklemelidir. Alt yol dışa aktarımı eklenmedi: `ServerClock` ve tipleri kök girişten (`@ferdiunal/open-play-ts`) çıkar, `./player` girişi `createPlayerClient` üzerinden ona ulaşır.

## Günlük giriş ödülü (SPEC-0249 K5, SDK 0.1.19)

Operatörün panelden "Giriş ödülü" sayfasında yazdığı takvimi (gün gün tutarlar, döngü sonu, seri kuralı) oyuncu `player.loginReward.status()` ile okur ve kendi oturumuyla `player.loginReward.claim()` ile alır. Kimlik yalnız oyuncu oturumundan (çerez ya da jeton kipi) gelir; istek gövdesinde oyuncu kimliği ya da tutar yoktur, seriyi ve tutarı sunucu hesaplar. Tutarlar en küçük birimdedir ve **her zaman `bigint`**'tir (float yok); gösterim için oyunun kendi bölme kuralını uygulayın. Çözücüler sıkıdır: bilinmeyen/eksik alan, ondalık ya da sınır dışı sayı ve bilinmeyen ödül türü `CrxError` (`Contract`) atar.

```ts
const status = await player.loginReward.status();
// { configured, claimedToday, periodDate, currentStreak, streakAlive, nextStreakDay, nextRewards: [{ type: "currency", key, amount: 1100n }], configVersion }
if (status.configured && !status.claimedToday) {
  const claim = await player.loginReward.claim();
  // { periodDate, streakDay, rewards: [{ type: "currency", key, amount }], replayed, eventId, txId }
  if (!claim.replayed) showToast(claim.rewards);          // aynı gün ikinci talep hata değildir
}
```

- **Durum:** `configured: false` ise ortamda takvim kurulu değildir (404 değil; diğer alanlar boş/sıfır). `currentStreak` seri koptuysa 0'dır; `streakAlive` bugün/dün alındıysa ya da seri kuralı `freeze` ise `true`'dur. `nextStreakDay` ve `nextRewards` bir sonraki talebindir (bugün alınmadıysa bugünkü, alındıysa yarınki; VIP çarpanı uygulanmış tutarlarla).
- **Talep:** aynı gün ikinci talep 200 ile aynı makbuzu `replayed: true` döndürür ve ikinci ödeme yapmaz (ağ kopmasından sonra güvenle yeniden denenebilir). Başka bir sistemden taşınan seri makbuzu `rewards: []` taşıyabilir. Takvim kurulu değilse `claim()` `CrxError(Http, 404)` atar; oturum yoksa `Auth` (401), CSRF/Origin reddi `Auth` (403).
- **Döngü:** takvimin döngü sonu `wrap` (başa döner) ya da `hold_last` (son günün ödülünde kalır) olabilir; ikisi de `nextRewards`'a yansır.

**Değişiklik notu (SDK):** `PlayerClient`'a `loginReward` üyesi eklendi (yeni, geriye uyumlu); arayüzü kendi sahtelerinde uygulayanlar bu üyeyi eklemelidir.

## Real-time matches: `/multiplayer` and `/server` (SDK 0.2.0)

`@ferdiunal/open-play-ts/multiplayer` holds everything a game needs for matches: matchmaking, rooms, the relay for matches without a server, and tools that keep movement smooth on a bad line. `@ferdiunal/open-play-ts/server` is for match servers on Node; it holds the server key and must never be part of a web page. Both need the `match` plugin on the server (1.1.0 or newer), rooms without a server need `relay` as well. Fields and enum values that a newer server adds do not break the client: an unknown value reads as `"unknown"`, and 64-bit numbers are `bigint`.

```ts
import { createPlayerClient } from '@ferdiunal/open-play-ts/player';
import { createNetClock, createRelayRoom, createRoomClient } from '@ferdiunal/open-play-ts/multiplayer';

const player = createPlayerClient({ baseUrl, environmentId });
const me = await player.session.signInGuest();
await player.session.rename({ displayName: 'Ayşe' }); // returns { displayName } as the server stored it

const rooms = createRoomClient({ player });
const relay = createRelayRoom({ player });
const clock = createNetClock({ intervalMs: 50 }); // the host publishes 20 times a second

// Take a seat in any room that fits, or open a new one.
const room = await rooms.quickJoinOrCreate({ name: 'Friday night', map: 'harbour', mode: 'five_v_five', build: '1.4.0' });
relay.subscribe((event) => {
  if (event.type === 'host_state') clock.observe(JSON.parse(event.body).at, performance.now());
  if (event.type === 'guest_input') applyInput(event.playerId, event.body);
  // A player whose seat the host does not know yet: ask for the seats now instead of at the next heartbeat.
  if (event.type === 'unseated_input') void rooms.heartbeatNow().catch(() => undefined);
});

if (room.created) {
  await relay.join({ ...room, hostPlayerId: me.playerId });
  rooms.startHeartbeat(room.roomId, { phase: () => (started ? 'live' : 'lobby'), relay });
  relay.publishState(JSON.stringify({ at: performance.now(), players }));
} else {
  await relay.join(room);
  rooms.startSeatWatch(room.roomId); // reports `seat_lost` and `room_lost`
  relay.publishInput(JSON.stringify({ move: 1 }));
}
```

| Part | What it does |
| --- | --- |
| `createMatchClient` | Parties, the queue, accepting a match, tickets, history, ratings, reports. It asks the server for the player's state every 2 seconds while something is going on and reports `state_changed`, `match_found`, `match_ready` and `queue_stopped`. |
| `createRoomClient` | List with filters, `create`, `join`, `quickJoin`, `leave`, `kick`, `finish`, `close`; the heartbeat of the host and the seat watch of a guest. |
| `createRelayRoom` | The two channels of a room. A body is a text of at most 3072 bytes; `publishState` and `publishInput` return `false` when it was not sent, and `lastError` says why. |
| `createNetClock`, `createSmoothing` | Which moment of the sender's time to draw, so that states that arrive unevenly still move evenly. |
| `player.realtime.link` | Round trip, jitter, traffic and a quality from `excellent` to `poor`. |
| `createSimulatedLink` | A bad line for tests: pass it as `realtime.webSocket`. It throws unless `allowSimulatedLink: true` is set, so leave that out of a release. |

Calls that were not answered are repeated with the same key. A command whose answer never came fails with the kind `unknown_outcome`: it may have worked, so read the state before you send it again.

A match server reads its settings from `CRX_API_URL`, `CRX_ENVIRONMENT_ID`, `CRX_SERVER_KEY`, `CRX_REGION`, `CRX_BUILD` and `CRX_ENDPOINT_ENET`:

```ts
import { createMatchServer, matchServerConfigFromEnvironment } from '@ferdiunal/open-play-ts/server';

const server = createMatchServer({ config: matchServerConfigFromEnvironment() });
server.subscribe((event) => {
  if (event.type === 'assignment_received') void loadMap(event.assignment.map).then(() => server.ready());
});
await server.register(); // sends a heartbeat every 5 seconds from now on
const { playerId, team } = await server.consumeTicket(ticket); // checked here first, then by Open Play
```

`createPlayerClient` also takes `profile` (`[a-z0-9_-]`, at most 32 characters), which keeps a second copy of the game on the same machine a different player, and `diagnostics`, a function that receives an event for every request, retry, deprecated call, frame and connection change. The events never hold a token, a body, an id or a query string.

The net clock, the smoothing and the link meter are adapted from [Mirror](https://github.com/MirrorNetworking/Mirror) (MIT); see `THIRD-PARTY-NOTICES.md`.

## Yeniden üretim ve kalite kapıları

Repo kökünde:

```bash
npm run build
npm run typecheck
npm test
npm run check:bundle
```

Generated model/operation/schema/API/pin dosyaları `src/generated` içindedir, elle değiştirilmez. Pin; exact OpenAPI ve çıktı SHA-256'larını bağlar. `contract/golden.json` Node ve Chromium tarafından ortak tüketilir; `test/fixtures/generic-plugin` içindeki nötr fixture generated binding drift testlerinde kullanılır ve package tarball'ına girmez.

`check_sdk.py`: pin/lock/dependency, taze DB'siz export, Python contract+generator+scope inventory, generated/golden drift, TS build+gerçek tsc dosya envanteriyle negatif type testleri, Node runtime, gerçek Chromium, spec/diff. Kurulum veya skip yoktur. `check_isolated.py` migration'dan SDK API E2E'ye kadar toplam **17 zorunlu aşama** çalıştırır; SDK yerel kapısı scope inventory'yi de içerir. SDK E2E parent kalite koşusunun etiketli PG/Redis sahipliğini ve loopback portlarını doğrular; yeni DB, gerçek API, 45 aktif operasyon ve restart/idempotency kullanır. Worker/dış webhook/ödeme/mail teslimi başlatmaz. Kaynaklar test boyunca değişirse kapı başarısızdır; cleanup kanıtı zorunludur.

**Yalnız Node unit PASS, SDK E2E/tam kapı/spec kapanışı değildir.** Son doğrulanmış ve eksik işler Open Play kaynak deposunun SPEC-0015/MEMORY/CHANGELOG kayıtlarında ayrıca tutulur.

## GitHub Packages release

Paket sürümü `package.json` içindeki semantik sürümdür. Release tag'i aynı sürümün başına `v` eklenmiş biçimde oluşturulur; Actions tag'i doğrular, build/typecheck/test/bundle kapılarını çalıştırır ve `GITHUB_TOKEN` ile GitHub Packages'a yayımlar.

```bash
gh release create v0.1.14 --repo ferdiunal/open-play-ts --target main --generate-notes
```

**API başvurusu:** https://open-play.b4klabs.dev/docs/sdk/typescript/ (kaynak yorumlardan üretilir).
