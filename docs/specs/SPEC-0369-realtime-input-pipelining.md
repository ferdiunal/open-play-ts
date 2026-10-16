# SPEC-0369 — Realtime strict input pipelining (SDK 0.1.7)

## Durum

uygulandı — 2026-10-16 (`CHG-0369`, commit `f925dd3`; yerel release kapısı yeşil). Aşama sonu inceleme bulguları
`CHG-0369 follow-up` ile uygulandı (yerel kapı yeşil, 233/233; aşağıda "Uygulama notları"). Push/tag/PR/yayın ana
oturumdadır; hosted CI ve yayın kanıtı bu spec'in iddiası değildir.

**Kaynak karar:** Open Play `docs/specs/SPEC-0146-realtime-input-pipelining.md` (kullanıcı onayı 2026-10-16, "Opsiyon 1 +
SDK düzeltmeleri"). Bu spec, o kararın bu paketteki uygulamasıdır; tasarım gerekçesi, ölçüm ve sunucu tarafı orada tutulur.
Aynı değişikliğin aynası Open Play `sdks/typescript` içindedir (Open Play T3).

> Numara notu: `CHG-0368` bu depoda publish workflow işine (`01db4fc`) ait olduğu için bu iş `SPEC-0369`/`CHG-0369`
> kullanır (bu depodaki SPEC/CHG numara eşlemesi korunur).

## Amaç

Yüksek gecikmede (RTT ~150 ms) strict input hızının `1/RTT`'ye düşmesini gidermek. SDK subscription başına yalnız bir
unresolved input'a izin veriyordu (`MAX_REALTIME_PENDING_INPUTS_PER_SUBSCRIPTION = 1`); sunucu her kabul edilen input için
simülasyonu bir 50 ms adım ilerlettiği için 150 ms RTT'de oyun gerçek zamanın ~%38'inde akıyordu. Hedef: ACK beklemeden
subscription başına en çok N (varsayılan 4) strict input; 150 ms RTT'de 20 Hz kadansta ≥ 19 input/s.

## Invariant'lar

- [x] Pencere ve istemci hız sınırı **sıra numarası harcanmadan** uygulanır; reddedilen gönderim sunucuda sıra boşluğu üretmez.
- [x] Bir recovery döngüsünde yalnız bir full resync başlar; resync'in kendisi başarısız olursa subscription `stale` olur
  ("ResyncRequired triggers one automatic full resync…" testi değişmeden geçer).
- [x] Resync başlamadan **önce** gönderilmiş input'ların `ResyncRequired` ACK'leri/hataları yeni resync başlatmaz.
- [x] SDK input'u kendiliğinden tekrar göndermez; ACK kaybı/soket kaybı yolu (`UnknownOutcome`) aynı kalır.
- [x] İstemci bucket'ı sunucununkinden sıkıdır; timer kullanmaz, enjekte `RealtimeClock.now()` ile dolar.
- [x] `exactKeys` frame doğrulaması ve wire formatı değişmez; sunucu tarafı değişmez.

## API

`RealtimeClientOptions.maxPendingInputs?: number` — tamsayı 1..8, varsayılan 4; aralık dışı/tamsayı olmayan değer
`CrxError(Configuration)` (diğer seçeneklerle aynı `bounded` doğrulaması). `PlayerClient` bunu `realtime` seçeneğinden
olduğu gibi geçirir. Başka public yüzey değişmez.

## Tasarım (Open Play SPEC-0146 D1–D4)

- **D1 pencere:** etkin derinlik `min(maxPendingInputs, descriptor.burst ?? maxPendingInputs)`. Dolu pencerede
  `input.send` `Backpressure` (`operation: "input"`) ile reddeder; `nextInputSequence()` çağrılmaz.
- **D2 istemci hız sınırı:** descriptor hem `ratePerSecond` hem `burst` taşıyorsa subscription başına token bucket:
  kapasite `max(1, burst − ceil(ratePerSecond / 2))`, dolum `ratePerSecond` token/s, `markJoined`'da dolu. Token yoksa
  `Backpressure`, sıra harcanmaz. Metadata yoksa bucket yok. Tamsayı/pozitif olmayan metadata (`createPluginBinding`
  dışından elle kurulmuş modül) `Contract` ile fail-closed reddedilir.
- **D3 resync idempotansı:** subscription `inputEpoch` sayacı tutar; `markRecovering` ve `markJoined` artırır.
  `PendingInput.inputEpoch` gönderim anındaki değerdir. `#handleAck` ve `#handleErrorFrame` input dalı yalnız
  `pending.inputEpoch === subscription.inputEpoch` iken resync ister; aksi halde input sonucu/hatasıyla kapanır.
  Korelasyonlu bir input hatası, eşleşmeyen epoch'ta "bütün subscription'lar" geri dönüşüne de düşmez.
- **D4:** CAS öncesi ret (Error frame, ör. sunucu `RateLimited` → `CapacityExceeded`) yalnız o input'u reddeder.

## Görevler

- [x] T1 `maxPendingInputs` seçeneği + doğrulama; sabit pencere kaldırıldı (`src/realtime.ts`).
- [x] T2 Gönderim kapısı: pencere + bucket sıra numarasından önce; metadata doğrulaması.
- [x] T3 `inputEpoch` ve `PendingInput.inputEpoch`; ACK ve Error frame dalları.
- [x] T4 Testler (`test/player-realtime.test.mjs`, 12 yeni), tip testi (`test/types.ts`).
- [x] T5 README "Strict input pipelining" paragrafı, sürüm 0.1.7, CHANGELOG `CHG-0369`, MEMORY.

## Test planı

- [x] 4 input uçuşta → 5. `Backpressure`, sıra harcanmaz (ACK sonrası kabul edilen input `inputSeq` 5).
- [x] Sırayla gelen pipelined ACK'ler doğru input'ları kendi sıra/revision'larıyla çözer.
- [x] 2. input `CapacityExceeded` Error alır, 3. ve 4. `ResyncRequired` → tam olarak bir ek `Join`; subscription
  `recovering` → Joined + Snapshot → `live`, hiç `stale` değil.
- [x] Aynı boşluğun üç `ResyncRequired` ACK'i → tek resync `Join`.
- [x] Resync öncesi input'un korelasyonlu `ResyncRequired` Error'u ikinci resync açmaz.
- [x] Rejoin öncesi gönderilmiş input'un `ResyncRequired` ACK'i yeniden join olmuş subscription'ı resync etmez.
- [x] Bucket (sahte saat): burst 40 / rate 20 → kapasite 30; 30 gönderim, sonra `Backpressure`; 49 ms'de hâlâ yok,
  50 ms'de bir token; rejoin'de yeniden 30. Metadata'sız descriptor'da yalnız pencere (100 ardışık ACK'li gönderim).
- [x] `maxPendingInputs`: 0, 9, 1.5, -1, NaN, `'4'` → `Configuration`; 1 ve 8 kabul; 1 eski davranış; 8 → 9. `Backpressure`.
- [x] `burst: 2` etkin pencereyi 2'ye indirir; bozuk metadata `Contract` ve hiçbir frame gitmez.
- [x] 150 ms gecikmeli sahte soket, 50 ms kadans, 5 sn: varsayılan pencerede ≥ 95 ACK (ölçülen 98), 100/100 Applied,
  0 `Backpressure`; `maxPendingInputs: 1` ile ≤ 34 ACK (ölçülen 33, ~6,6/s — sahadaki 7,6/s ölçümüyle uyumlu).
- [x] Mevcut "ResyncRequired triggers one automatic full resync and a second resync failure fences stale" testi değişmedi.

## Uygulama notları (CHG-0369 follow-up)

Aşama sonu incelemesinin iki bulgusu; her düzeltme önce kırmızı testle (yeni 3 test eski kaynakta 3/3 kırmızı).

- **M1 — saat geri adımı:** `takeInputToken` çapayı `max(bucket.at, now)`'da tutuyordu; varsayılan `Date.now()` geri
  atlarsa (NTP) saat eski çapaya yetişene kadar hiç dolum olmuyordu (5 dk geri = 5 dk `Backpressure`). Artık dolum
  `max(0, now − at)` ve çapa her çağrıda `now`; geri adım dolum üretmez ama dondurmaz. `defaultClock` değişmedi.
  Test: "client input token bucket re-anchors when the clock steps back and keeps refilling at the descriptor rate"
  (boş bucket, saat 5 dk geri, 49 ms'de hâlâ ret, 50 ms'de bir input kabul, sonraki 50 ms'de bir tane daha).
- **TD-84 — kapı sonrası yerel hata (kapandı):** Önceki "Bilinçli kapsam dışı / borç" maddesi artık geçerli değil.
  Frame boyutu `Contract` ve fırlatan `#sendFrame` (tampon `Backpressure`, kapalı soket, `socket.send` hatası) frame
  sokete verilmeden olur; `#sendInput` sırayı `rewindInputSequence(seq)` ile (yalnız `seq` hâlâ son verilen sıraysa;
  senkron yolda hep öyledir) ve token'ı `refundInputToken()` ile geri verir. Codec `Contract`'ı sıra almadan önce
  oluşur, yalnız token'ı geri verir. Sıra, session-epoch kontrolünden sonra alınır. Pending input map'i zaten
  `#sendFrame` hatasında siliniyordu. Testler: "an oversize or unencodable strict input fails with Contract and gives
  back its inputSeq and bucket token" (kapasite 1: iki `Contract` sonrası sonraki input `inputSeq` 1 ile gider, ek
  `Join` yok), "a socket buffer Backpressure or send error after the gate gives back the inputSeq and the bucket token"
  (tampon `Backpressure` ve `socket.send` hatası sonrası 29 ve 30 kabul, 31 bucket'tan ret).
- **Mutation:** CHG-0369'un 16 mutantı yine öldü; 10 yeni mutantın 9'u öldü. Hayatta kalan (`rewindInputSequence`'ta
  `#inputSeq === seq` korumasını kaldırmak) eşdeğerdir: senkron gönderim yolunda geri alınan sıra her zaman son sıradır.
  Ayrıntı `CHANGELOG.md` `[CHG-0369 follow-up]`.

## Bilinçli kapsam dışı / borç

- ArenaRace istemcisi (Open Play SPEC-0146 D6/T5) ve sunucu sabitleme testleri (T4) ayrı işlerdir.

## Definition of Done

- [x] `npm run build`, `npm run typecheck`, `npm test`, `npm run test:browser`, `npm run test:browser:generic:owned`,
  `npm run check:bundle`, `git diff --check` yerelde yeşil (RAM sınırlı; sayılar CHANGELOG `CHG-0369`'da).
- [x] Sürüm `0.1.7` (`package.json`, `package-lock.json` kök girişleri) ve README release örneği `v0.1.7`.
- [x] `CHANGELOG.md` en üstte `## [0.1.7]`, `CHG-0369`, `**Commit:**` hash'i pin'li; `MEMORY.md` `→ CHG-0369`.
- [ ] Push, tag `v0.1.7`, GitHub Packages yayını — ana oturum / kullanıcı onayı.
