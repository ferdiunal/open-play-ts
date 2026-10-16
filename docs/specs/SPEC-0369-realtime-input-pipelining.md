# SPEC-0369 — Realtime strict input pipelining (SDK 0.1.7)

## Durum

uygulandı — 2026-10-16 (`CHG-0369`, commit `f925dd3`; yerel release kapısı yeşil). Push/tag/PR/yayın ana oturumdadır; hosted CI ve
yayın kanıtı bu spec'in iddiası değildir.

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

## Bilinçli kapsam dışı / borç

- Gönderim kapısından **sonra** oluşan yerel hatalar (frame boyutu `Contract`, `#sendFrame` buffer `Backpressure`/soket
  hatası) sıra numarasını zaten harcamış olur (P0'dan beri böyle); sonraki input'un `ResyncRequired` ACK'i D3 sayesinde
  tek bir resync'e dönüşür. Bucket token'ı da bu durumda harcanmış sayılır (yalnız istemciyi daha muhafazakâr yapar).
- ArenaRace istemcisi (Open Play SPEC-0146 D6/T5) ve sunucu sabitleme testleri (T4) ayrı işlerdir.

## Definition of Done

- [x] `npm run build`, `npm run typecheck`, `npm test`, `npm run test:browser`, `npm run test:browser:generic:owned`,
  `npm run check:bundle`, `git diff --check` yerelde yeşil (RAM sınırlı; sayılar CHANGELOG `CHG-0369`'da).
- [x] Sürüm `0.1.7` (`package.json`, `package-lock.json` kök girişleri) ve README release örneği `v0.1.7`.
- [x] `CHANGELOG.md` en üstte `## [0.1.7]`, `CHG-0369`, `**Commit:**` hash'i pin'li; `MEMORY.md` `→ CHG-0369`.
- [ ] Push, tag `v0.1.7`, GitHub Packages yayını — ana oturum / kullanıcı onayı.
