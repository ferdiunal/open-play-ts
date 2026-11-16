# SPEC-0382 — SDK 0.1.20: sıralı `join()` ve ayırt edici `connection_not_ready` hatası

## Durum

yayımlandı — 2026-11-16 (`CHG-0382`). Kaynak: Open Play SPEC-0253 S4 (TD-2095, CHG-1135; `sdks/typescript` kopyasından port). Kullanıcı kararı (2026-11-16, Open Play SPEC-0253, aynen): "bendeki iş haricindekileri bekleme yap pr'ını merge'ini yap, dağıtmıını da yap" — yayım yerelden yapılır (hosted CI faturalama engelli).
## Amaç

`RealtimeClient.join()` yalnız bağlantı fazı `ready`/`live` iken kabul ediyordu. Durum bildiren (`state`) bir modüle katılınca bağlantı, ilk anlık görüntü gelene kadar `recovering` olur; soket sağlıklı olduğu hâlde ikinci `join()` kodsuz bir `Realtime` hatasıyla düşüyordu. 0.1.20:

- `join()` soket açık ve oturum dönemi (`sessionEpoch`) kurulmuşken `ready`, `live` ve yalnız ilk anlık görüntüyü beklemekten doğan `recovering` fazında kabul edilir. Gerçek yeniden bağlanmada (soket yok ya da `#recoverSubscriptions`/`resume`/tam resync uçuşu sürüyor) ve diğer fazlarda reddedilir; hata `CrxError(Realtime)` olarak kalır ve artık `code === RealtimeClientErrorCode.ConnectionNotReady` (`connection_not_ready`) taşır.
- `leave()` aynı kök nedenle düzeltilir: soket açıkken `Leave` çerçevesi gider; yalnız soket yokken abonelik yerelde kapatılır.

## Invariant'lar

- Genel `CrxError` türü ve `ErrorKind` değişmez; yeni dışa aktarım yalnız `RealtimeClientErrorCode` enum'udur (ana host `RealtimeErrorCode` kümesine karışmaz).
- Girdi, sinyal, komut ve `resume` kuralları değişmez.
- SPEC-0363 sınırı: kaynakta, README'de ve testlerde ürün adı geçmez; `src/generated/pin.json` alınmaz.

## Görev listesi

- [x] `src/realtime.ts` `#controlChannelOpen`, `#canJoin`, `#leaveOnce`, `RealtimeClientErrorCode`; yedi `TD-2095:` testi (`test/player-realtime.test.mjs`), `test/types.ts` ve `test/package.test.mjs` dışa aktarım denetimi; README bölümü; sürüm 0.1.20.
- [x] Kapılar (Node 22.23.5): typecheck, build, `npm test` 621/621, `check:bundle`, `npm pack --dry-run` ürün adı taraması.
- [ ] PR, merge, tag `v0.1.20`, GitHub release, yerel `npm publish`, `npm view` doğrulaması (kullanıcının sözüyle).

## Test planı

`npm run typecheck`, `npm run build`, `npm test` (yeni: iki sahneye sıralı katılım ilk anlık görüntüden önce geçer; soket yokken, `backoff`'ta ve kurtarma uçuşu sürerken `connection_not_ready`, kurtarma bitince kabul; çoklanmış bağlantıda `Leave` çerçevesi; soket yokken yerel ayrılma), `npm run check:bundle`, `npm pack --dry-run` içerik taraması.

## Definition of Done

Yerel kapılar yeşil; paket GitHub Packages'ta `0.1.20` olarak görünür; tag ve release var; Open Play ride'daki SDK yolu senaryosu (sıralı iki katılım) 0.1.20 ile koşmuş.
