# SPEC-0371 — Realtime modülünde state keep-alive ve saklama süresi alanları (SDK 0.1.9)

## Durum

uygulandı — 2026-10-17 (`CHG-0371`; yerel release kapısı yeşil, 256/256). Push, tag, PR ve yayın ana oturumdadır; hosted CI
ve yayın kanıtı bu spec'in iddiası değildir.

**Kaynak karar:** Open Play `docs/specs/SPEC-0148-package-ride-engine-parity.md` S1b, K20 (Open Play `CHG-0522`, `319f37f`). Bu
spec o değişikliğin SDK payının bu paketteki portudur; host tasarımı (lease ile state TTL'inin ayrılması, Redis renew/CAS
betikleri, drain etkisi) ve ürün eklentisinin opt-in'i orada tutulur. Aynı değişikliğin repo kopyası Open Play `sdks/typescript`
içindedir (`src/plugin.ts`, `src/player.ts`, `test/plugin-state-keepalive.test.mjs`).

## Amaç

Rust host artefaktının realtime modül tanımı iki isteğe bağlı alan kazandı: `stateKeepalive` (state'i neyin canlı tuttuğu) ve
`stateRetentionMs` (bağlantı kapandıktan sonra state'in saklandığı süre). 0.1.8 bu alanları tanımaz: modül tanımında anahtar
allowlist'i olmadığından artefaktı kabul eder ama alanları ne doğrular ne de `binding.modules.*`'a taşır. 0.1.9 alanları tiplenmiş
olarak taşır ve Rust descriptor doğrulamasının aynısıyla fail-closed denetler; böylece bozuk ya da Rust'ın reddedeceği bir artefakt
SDK'da da `CrxError(Codegen)` olur.

## Invariant'lar

- [x] Tel adları Rust serde adlarıdır: `input_only`, `lease_heartbeat`; Rust varyant adı (`LeaseHeartbeat`) reddedilir.
- [x] Alan yoksa modül 0.1.8'deki gibidir; binding'de alan oluşmaz (Rust varsayılanı artefakta yazmaz).
- [x] `stateRetentionMs` güvenli tamsayıdır ve `stateTtlMs ≤ değer ≤ 900 000`'dir (Rust `MAX_REALTIME_STATE_RETENTION_MS`).
- [x] `lease_heartbeat` yalnız state mesajı olan modülde geçerlidir.
- [x] `stateTtlMs` (lease ve üyelik TTL'i) anlamı ve sınırı (`1..=300 000`) değişmez.
- [x] Şema SHA-256'sı, codec ve wire formatı değişmez; generated binding kaynağı alanları kanonik artefakt JSON'unda zaten
  taşıyordu, codegen çıktısı aynı artefakt için 0.1.8 ile bayt bayt aynıdır.
- [x] Paket ürün artefaktı veya ürün adı taşımaz (SPEC-0363); testler generic fixture üzerinde koşar.

## API

- `PluginStateKeepalive = "input_only" | "lease_heartbeat"` (yeni tip; `./player` girişinden de ihraç edilir).
- `PluginModuleDefinition.stateKeepalive?: PluginStateKeepalive`, `PluginModuleDefinition.stateRetentionMs?: number`; aynı alanlar
  `TypedPluginModule`'e (o arayüzü genişlettiği için) geçer.
- Kaldırılan veya daralan public yüzey yok; root (`.`), `./browser`, `./game` girişleri plugin tiplerini ihraç etmez, değişmedi.

## Tasarım

- `src/plugin.ts`: `MAX_STATE_RETENTION_MS = 15 * 60 * 1_000`; `validateModule` mevcut alan denetiminden sonra
  `validateStateKeepalive(module)` çağırır (Rust `RealtimeModuleDescriptor::validate_state_keepalive` eşi); `buildModules`
  alanları yalnız tanımlıysa dondurulmuş typed modüle kopyalar.
- `src/player.ts`: diğer plugin tipleriyle aynı `export type { … }` listesine `PluginStateKeepalive` eklenir.
- Kod Open Play `a2f29a5` repo kopyasıyla birebir aynıdır; iki repo arasındaki önceden var olan yorum farkları korunur.

## Görevler

- [x] T1 `src/plugin.ts` tip, sabit, alanlar, doğrulama, `buildModules` geçişi; `src/player.ts` re-export.
- [x] T2 `test/plugin-state-keepalive.test.mjs` (3 test, Open Play kopyasının generic fixture'a uyarlanmış hali); `test/types.ts`
  tip sözleşmesi. Önce 0.1.8 kaynağına karşı kırmızı.
- [x] T3 Sürüm 0.1.9 (`package.json`, `package-lock.json` kök alanları), README release örneği, CHANGELOG `CHG-0371`, MEMORY.
- [ ] T4 Push, PR, `v0.1.9` tag'i ve yayın (ana oturum).

## Test planı

- Generic fixture'ın `primary` modülüne `lease_heartbeat` + 600 000 ms eklenince binding alanları taşır, modül dondurulmuştur,
  alan taşımayan `secondary` ve değiştirilmemiş fixture alan kazanmaz; `stateTtlMs` 30 000'de kalır.
- `generatePluginBinding` kaynağı alanları kanonik JSON'da taşır; açık `input_only` kabul edilir.
- Fail-closed: bilinmeyen ad, Rust varyant adı, `null`, `stateTtlMs` altı, tavan üstü, kesirli ve string saklama, state'siz modülde
  `lease_heartbeat` → `CrxError(Codegen)`; state'siz modülde `input_only`, saklama = `stateTtlMs` ve saklama = tavan geçerlidir.
- Tip: `PluginStateKeepalive` `./player`'dan import edilir; `PluginModuleDefinition` alanları tiplidir; `'LeaseHeartbeat'` derleme
  hatasıdır.
- Mutation kontrolleri: doğrulama çağrısı, iki geçiş, bilinmeyen ad, state'siz `lease_heartbeat`, tamsayı denetimi, alt sınır ve
  tavan mutantları kırmızı olmalı.

## Definition of Done

- [x] `npm ci --ignore-scripts --no-audit --no-fund`, `npm run build`, `npm run typecheck`, `npm test` (256/256),
  `npm run test:browser`, `npm run test:browser:generic:owned`, `npm run check:bundle`, publish.yml'ın sürüm ve CHANGELOG
  adımları, `git diff --check` yeşil (yerel, 2026-10-17).
- [x] Yeni testler önce kırmızı görüldü; mutation kontrolleri kaydedildi (CHANGELOG `CHG-0371`).
- [x] CHANGELOG `**Commit:**` hash'i ayrı `docs(changelog): pin CHG-0371` commit'iyle doldurulur.

## Kapsam dışı

- Ürün artefaktı ve generated ürün binding'i (eklenti 1.38.0, street şema 9), sürüm kapısı testi ve iki oyunlu yaşam döngüsü
  örneği: Open Play'de `examples/package-ride.generated.ts`, `examples/two-game-lifecycle.ts`,
  `test/package-ride-street-upgrade.test.mjs` ve `test/rust-artifact-contract.test.mjs`'in ürün hash'i değişti. Bu paket
  SPEC-0363 gereği bunları taşımaz; karşılığı olan generic fixture ve hash'i (`ccc…`) değişmez. Ürün binding'i tüketici deposunun
  işidir.
- SDK istemci davranışı: keep-alive ve saklama sunucu tarafıdır; realtime client bu alanları okumaz, wire'a yazmaz.
- Tüketicinin (ArenaRace) 0.1.9'a geçişi.

## Etkilenen domain'ler

- TypeScript SDK plugin artefaktı / binding doğrulaması (`createPluginBinding`, `generatePluginBinding`)
