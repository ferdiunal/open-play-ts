# SPEC-0370 — Oturum bütünlüğü: ticket CSRF şeridi ve oturumda profil alanları (SDK 0.1.8)

## Durum

uygulandı — 2026-10-17 (`CHG-0370`; yerel release kapısı yeşil, 253/253; kod incelemesi bulguları aynı kayıtta uygulandı). Commit, push, tag, PR ve yayın ana
oturumdadır; hosted CI ve yayın kanıtı bu spec'in iddiası değildir.

**Kaynak karar:** Open Play `docs/specs/SPEC-0147-session-integrity.md` D1 ve D3 (kullanıcı kararı 2026-10-16: "şimdi problem
giriş/kayıt ve profil gösterimi güncelleme vs buna odaklanalım"; görev T6). Bu spec o kararın bu paketteki portudur; kanıt,
tasarım gerekçesi ve sunucu tarafı (D2 tek aktif oturum, `SessionDto` alanları) orada tutulur. Aynı değişikliğin repo kopyası
Open Play `sdks/typescript` içindedir (Open Play T1/T4).

## Amaç

1. Canlıda (0.1.7) oturumun "kendiliğinden düşmesini" bitirmek. PlayerClient ticket isteği için SPEC-0362'nin kilitsiz
   `getCsrfToken`/`refreshCsrfToken`/`onCsrfToken` yolunu kullanıyordu. Ticket bu yüzden tek kullanımlık strict CSRF token'ını
   eşzamanlı mutation'larla (oyun komutları) yarıştırıyor; kaybeden 403 alıyor, bu 403 tüm oyuncu oturumunu
   `reauthRequired`'a düşürüyor ve `refresh` → yeni bilet → yeni yarış döngüsü başlıyordu.
2. İstemcinin kendi görünen adını ve e-postasını sayfa yenilemesinden sonra da oturum state'inden okuyabilmesi.

## Invariant'lar

- [x] SDK aynı CSRF token'ını iki istekte eşzamanlı kullanmaz; ticket dahil her PlayerClient mutation'ı tek origin kilidinden geçer.
- [x] Ticket yanıtının rotate ettiği token kilit bırakılmadan benimsenir; kilit sırasında arkadaki istek taze token görür.
- [x] Ticket 403'ü taze grant ile tam bir kez yeniden denenir; ikinci 403 ve her 401 `reauthRequired`'dır, 401 yeniden denenmez.
- [x] 403 sonrası taze grant ve yeniden gönderim (ticket ve her mutation) tek kilit bölümündedir; başka sekmenin grant'i
  araya girip tek CSRF çerezini değiştiremez (inceleme bulgusu, MEDIUM).
- [x] Kilit alındığında, grant'ten ve gönderimden önce deadline ve oturum scope'u denetlenir; dolmuş/değişmişse grant dahil
  hiçbir istek gönderilmez (inceleme bulgusu, LOW).
- [x] `authTimeoutMs` deadline'ı kilit beklemesi, grant alma ve yeniden deneme dahil tüm alışverişi sınırlar; deadline'ı dolan
  ticket sonradan ağa çıkmaz ve `Timeout` oturumu düşürmez.
- [x] Bağımsız `RealtimeClient` (kanca yok) davranışı değişmez: `getCsrfToken`/`onCsrfToken`, verilmişse `refreshCsrfToken`
  ile tek kilitsiz 403 yeniden denemesi (SPEC-0362).
- [x] Profil alanları yalnız gösterim verisidir: bozuk değer yok sayılır, oturumu asla düşürmez.
- [x] Profil alanları başka oyuncuya, `logout`/`changePassword`/`signedOut` sonrasına veya kapanmış client'a taşınmaz.
- [x] `rename` scope'u (oyuncu, session) ve generation'ı değiştirmez; yalnız aynı oyuncunun state'ine onaylanan adı yazar.

## API

- `RealtimeCsrfResponse` (yeni tip): `status`, `headers.get`, `body.cancel` — Fetch `Response` yapısal olarak karşılar.
- `RealtimeCsrfExchange` (yeni tip):
  `<R extends RealtimeCsrfResponse>(send: (csrfToken: string | undefined) => Promise<R>, context: RealtimeCsrfExchangeContext) => Promise<R>`.
- `RealtimeCsrfExchangeContext` (yeni tip): `signal` (ticket `authTimeoutMs` deadline'ı), `generation` (ticket'ın oturumu).
- `RealtimeClientOptions.csrfExchange?: RealtimeCsrfExchange` — verilirse `getCsrfToken`/`refreshCsrfToken`/`onCsrfToken`
  kullanılmaz. `PlayerClientOptions.realtime` Omit listesine `"csrfExchange"` eklendi (PlayerClient'a aittir).
- `AuthenticatedSession.displayName?: string`, `AuthenticatedSession.email?: string | null`.
- Kaldırılan public yüzey yok; `refreshCsrfToken` bağımsız kullanım için kalır.

## Tasarım

- **D1 (Open Play D1):** PlayerClient realtime'a yalnız `csrfExchange` verir. `#csrfExchange` `#mutation` ile aynı
  `originLockName` kilidini alır, kilit içinde `#csrfToken ?? #issueCsrf()` ile `send(token)` çağırır, yanıtın
  `x-csrf-token`'ını kilit içinde benimser. İlk yanıt 403 ise gövdesini iptal eder ve **tek** kilit bölümünde token'ı temizler,
  taze grant alır, bir kez daha gönderir (`#mutation`'ın 403 kurtarması da aynı; `#refreshCsrfAfterForbidden` kaldırıldı).
  Her bölümün başında ve grant'ten sonra `context.signal` ve `context.generation` denetlenir. `#issueTicket` kancayı `abortable(..., signal)` ile sarar; `send` deadline dolmuşsa
  fetch etmeden `Timeout` ile reddeder. `#ensureCsrf`/`#csrfFlight` (yalnız ticket yolunda kullanılıyordu) silindi.
- **D3 (Open Play D3):** `GET /v1/auth/session` gövdesindeki camelCase `displayName` (string, `validDisplayNameText`: 1..256,
  C0/DEL yok) ve `email` (string 3..320 C0/DEL yok, ya da `null`) okunur; bozuk değer yok sayılır. `#establish`, alan eksik ya
  da bozuksa aynı `playerId`'nin son değerini (`#profile`) korur. `#setState` `signedOut`/`disposed`'da profili siler
  (`logout`, `changePassword` → `#endAllSessions`, restore 401). Başarılı `rename`, `guard()` sonrası aynı oyuncunun güncel
  state'ine onaylanan adı yazar ve dinleyicileri bir kez bildirir; ad değişmediyse yeni state yayınlanmaz. `upgradeGuest`,
  giriş/kayıt, misafir girişi ve OAuth tamamlama aynı `#readSession` → `#establish` yolundan geçer.

## Görevler

- [x] T1 `csrfExchange` kancası, `#issueTicket` geçişi, PlayerClient bağlantısı, Omit listesi (`src/realtime.ts`, `src/player.ts`).
- [x] T2 `displayName`/`email` çözümleme, koruma, temizleme; `rename` state güncellemesi (`src/player.ts`).
- [x] T3 Testler önce kırmızı: `test/player-realtime.test.mjs` (12 yeni), `test/player-session-account.test.mjs` (2 yeni;
  R1/R18/P16 yeni sözleşmeye göre güncellendi, R11 güçlendirildi), `test/types.ts`.
- [x] T4 README ("Ticket CSRF şeridi", "Oturum profil alanları", rename/changePassword maddeleri, release örneği),
  sürüm 0.1.8, CHANGELOG `CHG-0370`, MEMORY.
- [x] T4b Kod incelemesi bulguları: atomik 403 kurtarma (ticket + `#mutation`), kilit içi deadline/scope denetimi, README
  deadline cümlesi ve rename `generation` notu, tek çerezli test sahtesi; 6 yeni test önce kırmızı.
- [ ] T5 Commit + `**Commit:**` hash'i, PR, `v0.1.8` tag'i ve yayın (ana oturum).

## Test planı

- Ticket + eşzamanlı command aynı token'ı kullanmaz (iki yönde kilit sırası); ticket yanıtının token'ı kilit içinde benimsenir.
- Ticket 403 → `GET /v1/auth/csrf` → tek yeniden deneme → oturum `authenticated`, realtime `ready`; iki 403 → `reauthRequired`;
  401 → yeniden deneme yok; kilit beklerken deadline → `Timeout`, ticket hiç gönderilmez.
- Bağımsız client: kancasız eski yol; `refreshCsrfToken` ile SPEC-0362 tek yeniden denemesi.
- Profil: restore/giriş/kayıt/misafir/upgrade sonrası alanlar; refresh'te korunma; başka oyuncuya geçmeme; bozuk değerler;
  logout ve changePassword sonrası temizlik; rename state güncellemesi ve aynı adda yayın olmaması.
- Mutation kontrolleri: kilit kaldırma, 403 yeniden denemesi kaldırma, 401'i yeniden deneme, kilit sonrası benimseme ve D3
  koruma/temizlik/rename mutantları kırmızı olmalı.

## Definition of Done

- [x] `npm run build`, `npm run typecheck`, `npm test` (253/253), `npm run check:bundle`, `npm run test:browser`,
  `npm run test:browser:generic:owned`, `git diff --check` yeşil (yerel, 2026-10-17).
- [x] Yeni testler önce kırmızı görüldü; mutation kontrolleri kaydedildi (CHANGELOG `CHG-0370`).
- [ ] CHANGELOG `**Commit:**` hash'i (ana oturum commit'iyle doldurulur).

## Kapsam dışı

- Sunucu tarafı (`SessionDto` alanları, tek aktif oturum) — Open Play SPEC-0147 D2/D3 sunucu yarısı.
- OpenAPI türevli `src/generated/*` ve `contract/*`: oturum ucu üretilen dilimin dışındadır, bu port hiçbirini değiştirmez.
- ArenaRace istemcisinin 0.1.8'e geçişi (ArenaRace `specs/042-session-integrity-profile.md`).
- Ticket'ın rotated token taşıyan 403'ünü (CSRF kabul, handler reddi) yeniden denememe istisnası: ticket ucu 403'ü hem oturum
  hem CSRF reddi için kullanır (Open Play SPEC-0147 Bağlam); sözleşme repo kopyasıyla aynı tutuldu.

## Etkilenen domain'ler

- TypeScript SDK realtime transport (ticket alışverişi)
- TypeScript SDK cookie/session ve CSRF façade'ı (oturum state'i, `rename`, `changePassword`)
