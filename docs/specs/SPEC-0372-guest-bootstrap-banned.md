# SPEC-0372 — Misafir bootstrap saklama, `banned` oturum durumu ve kimlik uçlarında CSRF-yalnız yeniden gönderim (SDK 0.1.10)

## Durum

uygulandı — 2026-10-22 (`CHG-0372`; yerel release kapısı yeşil, 299/299). Push, tag, PR ve yayın ana oturumdadır; hosted CI ve
yayın kanıtı bu spec'in iddiası değildir.

**Kaynak karar:** Open Play `docs/specs/SPEC-0159-*.md` S2 (Open Play `CHG-0580`), K8g (misafir bootstrap yeteneğinin saklanması),
K9 (banlı hesap), B7 (kimlik uçlarında 403'ün yalnız CSRF reddinde yeniden gönderilmesi). Bu spec o değişikliğin SDK payının bu
paketteki portudur; sunucu davranışı (`account_banned` kodu, bootstrap sahipliği, sınırlar) orada tutulur. Aynı değişikliğin repo
kopyası Open Play `sdks/typescript` içindedir (`src/guest-bootstrap.ts`, `src/player.ts`, `src/error.ts`, `src/index.ts`,
`test/guest-bootstrap.test.mjs`; port kaynağı `15854c2`).

## Amaç

0.1.9'da `signInGuest` her çağrıda yeni bir bootstrap sırrı üretir: çerez silinir ya da oturum kaybolursa dönen oyuncu her seferinde
yeni bir misafir olur. Ayrıca banlı bir hesap genel bir `Auth` reddinden ayırt edilemez ve her 403 yeniden gönderildiği için yanlış
parola (ya da reddedilen bootstrap sırrı) ikinci kez denenir. 0.1.10:

- sırrı saklar ve kaybolan oturumda yeniden sunar (aynı oyuncuya döner); depo seçilebilir ya da kapatılabilir,
- sunucu `403 account_banned` dönünce `signedOut` yerine yeni `banned` durumuna geçer ve yeni misafir açmaz,
- kimlik uçlarında 403'ü yalnız CSRF/origin reddinde yeniden gönderir.

## Invariant'lar

- [x] Sır istekten **önce** saklanır; kayıp yanıt ya da silinen çerez sonrasında aynı sır aynı misafire döner.
- [x] Varsayılan depo tarayıcıda `localStorage` (erişilemezse bellek), başka ortamda bellektir; `guestBootstrap: false` hiç saklamaz,
  `guestBootstrap: GuestBootstrapStore` özel depodur; geçersiz seçenek `Configuration` hatasıdır.
- [x] Ham sır `SessionState`'e, `CrxError`'a, JSON ve `util.inspect` çıktısına girmez.
- [x] Depo hatası oturum açmayı kesmez; SDK o istemci için belleğe düşer ve silinemeyen bayat sırrı bir daha okumaz.
- [x] Saklı sır yalnız uç işleyicisinin 403'ünde (CSRF kapısı geçilmiş, `account_banned` değil) bir kez döndürülür ve tek yeniden
  deneme yapılır; 401 ve CSRF/origin katmanı 403'ü saklı sırrı değiştirmez; bu çağrıda üretilen sırrın reddi çağırana döner.
- [x] `account_banned` (HTTP 403 + JSON `code`) hiçbir mutation'da yeniden gönderilmez; durum `banned` olur, hata `CrxError(Auth)`
  `code: ACCOUNT_BANNED_CODE` olarak döner, saklı sır silinmez, profil unutulur. `banned` terminaldir (`scopeInvalidated` onu
  `reauthRequired`'a çevirmez). `restore` banlı hesapta 401 aldığı için `signedOut` görünür.
- [x] Kayıtlı hesaba geçişte sır silinir: e-posta girişi/kaydı, başarılı `upgradeGuest`, `logout` (başarı ya da 401; 403 belirsizdir,
  korunur), `isGuest: false` oturum. İstisna: `banned` durumundan yapılan `logout` sırrı silmez; aksi halde banlı oyuncu çıkış
  yapıp yeni misafir açarak banı aşardı (Open Play K9h).
- [x] Döndürme karşılaştır-ve-değiştirdir (`rotate(rejected)`): sıra içinde depo yeniden okunur; saklı değer reddedilenden farklıysa
  başka bir sekme çoktan döndürmüştür ve o değer kullanılır (tek misafir). Depo atomik işlem sunmadığından bu en iyi çabadır.
- [x] Çözülmeyen bir depo oturum açmayı kilitlemez: her asenkron depo işlemi 3 sn ile yarıştırılır, aşımda sahip o istemci için
  belleğe düşer. `signInGuest` sırrı oturum hattı başlamadan edinir ve beklerken çağrının `timeoutMs` ve `signal` değerine uyar
  (`Timeout`, `Cancelled`); bu yerel hatalarda oturum durumu değişmez.
- [x] Eksik `crypto.getRandomValues` `Configuration` hatasıdır ve oturum durumu `reauthRequired`'a düşmez (0.1.9 ile aynı).
- [x] Depo kapsamı küçük harfli ortam kimliğiyle kurulur (`asEnvironmentId` büyük harfli UUID'yi kabul eder).
- [x] Ortam `localStorage`'ı yalnız pencere bağlamında (`typeof window !== "undefined"`) kullanılır; süreç genelinde paylaşılan sunucu
  deposu (Node `--localstorage-file`, Deno) sırrı başka oyuncuların istemcilerine sızdırırdı, SSR'da bellek kalır.
- [x] Kimlik uçları (`signInEmail`, `signUpEmail`, `signInGuest`, `upgradeGuest`) 403'ü yalnız CSRF reddinde (rotated token yok ve
  `code` yok) taze grant ile bir kez yeniden gönderir; `refresh` ve diğer mutation'ların mevcut tek-yeniden-deneme davranışı
  değişmez.
- [x] Paket ürün artefaktı veya ürün adı taşımaz (SPEC-0363); testler sahte sunucu ile koşar.

## API

- `PlayerClientOptions.guestBootstrap?: false | GuestBootstrapStore`.
- `SessionState` birliğine `{ status: "banned" }`.
- `ACCOUNT_BANNED_CODE = "account_banned"` (`.`, `./player` girişlerinden ihraç edilir).
- `createMemoryGuestBootstrapStore()`, `createStorageGuestBootstrapStore(storage)`; tipler `GuestBootstrapScope`,
  `GuestBootstrapStorageLike`, `GuestBootstrapStore` (kök girişten). `GuestBootstrapVault` `./dist/guest-bootstrap.js` içindedir,
  kök girişten ihraç edilmez.
- Kaldırılan veya daralan public yüzey yok. Davranış değişikliği: kimlik uçlarında rotated token ya da makine kodu taşıyan 403
  artık ikinci kez gönderilmez; `SessionState` üzerinde tüketen `switch`'ler yeni `banned` kolunu ele almalıdır.

## Tasarım

- `src/guest-bootstrap.ts` (yeni): depo arayüzü, bellek ve `localStorage` depoları, hata-yutan, sıralı `GuestBootstrapVault`
  (`acquire`, `rotate`, `clear`). Open Play kopyasıyla aynıdır; yalnız atıf satırları bu paketin spec numarasını taşır.
- `src/player.ts`: `signInGuest` sırrı hat başlamadan `awaitWithin` ile (çağrının `timeoutMs`/`signal` değeri) edinir;
  `signInGuest`, `upgradeGuest` ve `#emailAuth` ortak `#authenticateWithMutation(path, send, options)` hattına
  bağlanır (banned eşlemesi tek yerde); `#postGuestBootstrap` sır edinme/döndürme; `IDENTITY_MUTATION` politikası
  (`retryOnlyCsrfRejected`) kimlik uçlarına verilir; `isCsrfRejection` rotated token'a ek olarak makine kodunu da uç kararı sayar;
  `#mutation` `account_banned` 403'ünü hiçbir modda yeniden göndermez; `refresh` aynı eşlemeyi uygular; `#setState`, `#onCoordination`
  `banned` durumunu ele alır; `logout` (banlı durum hariç) ve `#establish` sırrı siler.
- `src/guest-bootstrap.ts`: `rotate(rejected)` karşılaştır-ve-değiştir; `#bounded` asenkron depo işlemini `storeTimeoutMs` ile
  yarıştırır (kurucuya üçüncü, testlerde kısaltılan parametre); kapsamdaki ortam kimliği küçük harfe çevrilir; `ambientStorage`
  pencere bağlamı arar.
- Open Play kopyasından fark: bu pakette gerçek `upgradeGuest`, `rename`, `changePassword` ve `MutationPolicy` zaten var; Open
  Play'in `csrfRejectionOnly` parametresi ve `ENDPOINT_REJECTIONS` kümesi yerine mevcut `retryOnlyCsrfRejected` ve
  `csrfAcceptedFailures` kullanılır. `upgradeGuest` sırrı siler ve kimlik politikasını alır (Open Play'de bu uç kapalı bir
  yetenek reddidir).

## Görevler

- [x] T1 `src/guest-bootstrap.ts`, `src/error.ts` (`ACCOUNT_BANNED_CODE`), `src/index.ts` ihracı.
- [x] T2 `src/player.ts` bağlama (seçenek, durum, ortak kimlik hattı, saklama temizliği, banned, CSRF-yalnız yeniden gönderim).
- [x] T3 `test/guest-bootstrap.test.mjs` (Open Play kopyasının 29 testi + inceleme turunun her iki kopyada ortak 10 testi + bu pakete
  özgü 4 test: `upgradeGuest` temizliği ve kimlik politikası, makine kodlu 403, sign-up/upgrade banned); `test/types.ts` tip sözleşmeleri. Önce 0.1.9 kaynağına karşı kırmızı.
- [x] T4 Sürüm 0.1.10 (`package.json`, `package-lock.json` kök alanları), README (saklama ve banned bölümleri, release örneği),
  CHANGELOG `CHG-0372`, MEMORY.
- [x] T5 Bağımsız inceleme bulguları (1 orta, 7 düşük): `logout` banlı durumdan sırrı silmez, karşılaştır-ve-değiştir döndürme,
  depo zaman aşımı ve çağrı bütçesi, eksik CSPRNG'de durum korunur, küçük harfli kapsam, SSR'da ortam deposu yok; README (cross-origin
  başlık şartı, sıfırlama, XSS ve SSR notları, `banned` kapsamı). Open Play yansısına aynı kod ve test düzeltmeleri.
- [ ] T6 Push, PR, `v0.1.10` tag'i ve yayın (ana oturum).

## Test planı

- Saklama: ilk çağrı sırrı istekten önce yazar ve aynı sırrı gönderir; kayıp oturumdan sonra (aynı ve yeni istemci, aynı depo) aynı
  sır yeniden sunulur; kayıp yanıt sonrası sonraki çağrı aynı misafire ulaşır; origin ve ortam ayrı kapsamdır.
- Döndürme: depodan gelen sırrın uç 403'ü bir kez siler ve yeni sırla tek yeniden deneme yapar; 401, CSRF katmanı 403'ü ve bu çağrıda
  üretilen sırrın reddi döndürmez; ikinci ret döngü kurmaz.
- Temizlik: `logout` (başarı, 401 siler; 403 korur; banlı durumdan çıkış korur), e-posta girişi/kaydı (`is_guest` bildirilmese de),
  `restore` `isGuest: false`, `upgradeGuest`; `restore` misafirde ya da bilinmeyen `is_guest`'te korur.
- İnceleme: banlı `logout` sonrası aynı sır yeniden sunulur ve yine `banned`; iki istemci aynı eski sırrla reddedilince tek yeni sırda
  buluşur; vault karşılaştır-ve-değiştir; hiç yanıt vermeyen ve geç yanıtlayan depo; takılan depoda `timeoutMs` ve iptal, durum
  değişmez; eksik CSPRNG'de durum nesnesi aynı kalır ve olay yayınlanmaz; büyük harfli ortam kimliği; `window`'suz ortam deposu.
- Depo dayanıklılığı: erişilemeyen/atan `localStorage`, her çağrıda atan özel depo, async depo sıralaması, bozuk saklı değer;
  `guestBootstrap: false` ortam deposuna dokunmaz; geçersiz seçenek `Configuration`.
- Gizlilik: ham sır durumda, hatada, JSON ve inspect çıktısında yok.
- Banned: misafir/e-posta/kayıt/`upgradeGuest`/`refresh` `account_banned` → `banned`, tek istek, sır silinmez, profil unutulur,
  `scopeInvalidated` etkisiz; düz metin 403 `signedOut` kalır; makine kodlu ama token'sız 403 ve yanlış parola 403'ü bir kez gönderilir;
  gerçek CSRF reddi tam bir kez taze grant ile yeniden gönderilir.
- Tip: `banned` durumu, `guestBootstrap` seçeneği (`false`, depo; `true` ve eksik depo derleme hatası), `ACCOUNT_BANNED_CODE` literal tipi.
- Mutation kontrolleri: saklama, tekrar sunma, döndürme, sır silme kapıları (401, CSRF 403, banned), `signedOut` ikamesi, politika ve
  temizlik mutantları; inceleme turunda `wasBanned` kaldırma, karşılaştır-ve-değiştir kaldırma, depo ve çağrı zaman aşımı kaldırma,
  hat içi durum değişimi, küçük harf ve `window` kapısı mutantları kırmızı olmalı.

## Definition of Done

- [x] `npm ci --ignore-scripts --no-audit --no-fund`, `npm run build`, `npm run typecheck`, `npm test` (299/299),
  `npm run test:browser`, `npm run test:browser:generic:owned`, `npm run check:bundle`, publish.yml'ın sürüm ve CHANGELOG
  adımları, `npm pack --ignore-scripts --dry-run`, `git diff --cached --check` yeşil (yerel, 2026-10-22).
- [x] Yeni testler önce kırmızı görüldü; mutation kontrolleri kaydedildi (CHANGELOG `CHG-0372`).
- [x] CHANGELOG `**Commit:**` hash'i koordinatör tarafından ayrı `docs(changelog): pin CHG-0372` commit'iyle doldurulur.

## Kapsam dışı

- Ürün artefaktı ve generated ürün binding'i (1.39.0 eklentisi, sürüm kapısı testi, ürün şema hash'i, iki oyunlu örnek) ile Open Play
  `src/generated/pin.json` OpenAPI hash'i: bu paket SPEC-0363 gereği bunları taşımaz; `src/generated/*` bu paketin kendi
  OpenAPI görüntüsüdür ve bu partide değişmedi.
- Sunucu tarafı: `account_banned` üretimi, bootstrap sahipliği ve oran sınırları Open Play'dedir; SDK yalnız kodu eşler.
- Tüketicinin (ArenaRace) 0.1.10'a geçişi ve `banned` ekranı.

## Etkilenen domain'ler

- TypeScript SDK oyuncu oturumu (`createPlayerClient`, `PlayerSession`), misafir kimliği saklama, CSRF mutation şeridi
