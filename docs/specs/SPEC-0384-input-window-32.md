# SPEC-0384 — SDK 0.2.0: onay bekleyen girdi sınırı 8'den 32'ye

## Durum

`main`'de — 2026-12-27 (`CHG-0384`); kullanıcı (2026-12-27, aynen): "ts'i main'e al". Yayım 0.2.0 ile birlikte, kullanıcının bilgisayarından. Kaynak: Open Play SPEC-0265 (CHG-1267; `sdks/typescript` kopyasından port).

## Amaç

20 Hz girdi gönderen bir oyun, 0,4 sn'yi aşan kısa bir bağlantı kesintisinde de girdi göndermeyi sürdürebilsin.

## Kararlar

- `maxPendingInputs` (istemci ayarı ve `join()` seçeneği) 1..32 kabul eder; varsayılan 4 kalır.
- Sınır `MAX_REALTIME_PENDING_INPUTS` adıyla `realtime` ve `player` girişlerinden dışa açılır.
- Aktarım odasının penceresi 8 kalır. Sunucunun hız sınırı ve modülün `burst` değeri değişmez.
- 0.2.0 henüz yayımlanmadığı için sürüm numarası artmaz.

## Görev listesi

- [x] `src/realtime.ts`, `src/player.ts`, README; 32 kabul, 33 ret testleri.
- [x] Kapılar: typecheck, build, `npm test`, `check:bundle`, `npm pack --dry-run`.
- [x] `main`'e alma.
- [ ] Yayım, 0.2.0 ile birlikte (SPEC-0383).

## Definition of Done

`main` bu değişikliği taşır ve 0.2.0 paketi onunla yayımlanır.
