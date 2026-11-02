/**
 * İçerik grubu okuması (SPEC-0221 T10): operatörün panelden yayınladığı grupları (araçlar, polis birimleri, yaya kıyafetleri…) oyunun okuduğu uçlar.
 *
 * **Neden var:** Oyun yalnız **güncel yayını** görür; taslağa yol yoktur. Oyuncu istemcisi (`PlayerClient.catalog.groups`) oyuncu kitlesinin
 * gövdesini okur: yalnız-sunucu alanı, alan `visibility`/`locked` üyeleri ve yayın sayacı `seq` yoktur. Sunucu istemcisi
 * (`CrxClient.catalog.groups`) tam gövdeyi okur. İki kitlenin türleri ayrıdır: `seq` ve `visibility` yalnız sunucu türündedir.
 * **Kapsam:** tipler, toleranslı çözücüler (bilinmeyen alan türü olan alan ve değerleri atlanır; sunucu çözücüsünde bilinmeyen görünürlük
 * atlanır ve **asla oyuncu sayılmaz**), koşullu okuma (`If-None-Match` → 304), `formatScaled` ve `watchCatalogGroup` yoklama döngüsü.
 * **Sözleşme:** Tamsayı ve yüzde değerleri `bigint`'tir (ölçekli tamsayı; yüzde baz puan, 10000 = %100). Oyuncu çözücüsü gövdede `seq` görürse
 * sözleşme ihlali sayar (yanlış kitle). Yoklama en sık 15 saniyede bir yapılır ve sekme gizliyken durur (`watchCatalogEntry` sözleşmesi).
 */
import {
  HEX64,
  conditionalRead,
  decodeCatalogModel,
  safeInt,
  safeKey,
  safeText,
  segment,
  watchCatalogEntry,
  type CatalogModel,
  type CatalogReadOptions,
  type CatalogResult,
  type CatalogVisibility,
  type ConditionalTransport,
  type WatchCatalogOptions,
} from "./catalog.js";
import { contractError } from "./error.js";
import { dataRecord } from "./json.js";

/** Grup kimliği ve görünen adı. */
export interface GroupRef {
  /** Grup anahtarı. */ readonly key: string;
  /** Görünen ad. */ readonly name: string;
}

/** Her alan türünün ortak üyeleri. */
export interface GroupFieldBase {
  /** Alan anahtarı. */ readonly key: string;
  /** Görünen etiket. */ readonly label: string;
  /** Kayıtta zorunlu mu. */ readonly required: boolean;
  /** Liste sütunu mu. */ readonly listColumn: boolean;
  /** Yardım metni; yoksa `null`. */ readonly help: string | null;
}
/** Tür ayarları: skaler alan türlerinin ayarları; tablo sütunları da altı türü aynı üye adlarıyla taşır (SPEC-0230). */
interface ScalarKindSettings {
  readonly integer: { readonly kind: "integer"; readonly min: bigint; readonly max: bigint; readonly scale: number; readonly unit: string | null };
  readonly percent: { readonly kind: "percent"; readonly minBp: bigint; readonly maxBp: bigint };
  readonly text: { readonly kind: "text"; readonly maxChars: number; readonly multiline: boolean };
  readonly bool: { readonly kind: "bool" };
  readonly select: { readonly kind: "select"; readonly options: readonly { readonly key: string; readonly label: string }[]; readonly multiple: boolean };
  readonly color: { readonly kind: "color" };
  readonly model: { readonly kind: "model" };
  readonly image: { readonly kind: "image" };
  readonly reference: { readonly kind: "reference"; readonly target: string };
}

/**
 * Tablo sütununun ortak üyeleri (SPEC-0230).
 *
 * **Neden var:** Sütun, skaler alanın dar bir alt kümesidir; `visibility`/`locked`/`listColumn`/`help` yoktur (görünürlük bütün tabloya aittir).
 */
export interface TableColumnBase {
  /** Sütun anahtarı (tablo içinde tekil). */ readonly key: string;
  /** Görünen etiket. */ readonly label: string;
  /** Her satırda zorunlu mu. */ readonly required: boolean;
  /** Satırlar arasında değerleri tekil mi (tabloda en çok bir sütun). */ readonly unique: boolean;
}
/**
 * Tablo sütunu; v1'de altı tür: Tamsayı, Yüzde, Metin, Evet/Hayır, Seçenek, Bağlantı (sütunda metin tek satır, seçenek tek seçimdir; ayar üyeleri skaler alanla aynıdır).
 *
 * **Sözleşme:** Tamsayı ve yüzde ayarları `bigint`'tir. Bilinmeyen sütun türü çözücüde sütun ve hücreleriyle atlanır (ileri uyum).
 */
export type TableColumn =
  | (TableColumnBase & ScalarKindSettings["integer"])
  | (TableColumnBase & ScalarKindSettings["percent"])
  | (TableColumnBase & ScalarKindSettings["text"])
  | (TableColumnBase & ScalarKindSettings["bool"])
  | (TableColumnBase & ScalarKindSettings["select"])
  | (TableColumnBase & ScalarKindSettings["reference"]);

/** Tablo alanı ayarları: sütunlar (şema sırasıyla) ve satır sınırları (0..=100). */
export interface TableFieldSettings {
  /** Tür adı. */ readonly kind: "table";
  /** Tanınan sütunlar, şema sırasıyla (bilinmeyen türlüler atlanmıştır). */ readonly columns: readonly TableColumn[];
  /** En az satır sayısı; yalnız tabloda değer varken uygulanır. */ readonly minRows: number;
  /** En çok satır sayısı. */ readonly maxRows: number;
}

/** Oyuncuya görünen alan tanımı; tür adına göre ayrışan birleşimdir (`kind`). */
export type PlayerGroupField =
  | (GroupFieldBase & ScalarKindSettings["integer"])
  | (GroupFieldBase & ScalarKindSettings["percent"])
  | (GroupFieldBase & ScalarKindSettings["text"])
  | (GroupFieldBase & ScalarKindSettings["bool"])
  | (GroupFieldBase & ScalarKindSettings["select"])
  | (GroupFieldBase & ScalarKindSettings["color"])
  | (GroupFieldBase & ScalarKindSettings["model"])
  | (GroupFieldBase & ScalarKindSettings["image"])
  | (GroupFieldBase & ScalarKindSettings["reference"])
  | (GroupFieldBase & TableFieldSettings);
/** Sunucu kitlesinde alan tanımı: oyuncu alanı + görünürlük ve kilit. */
export type ServerGroupField = PlayerGroupField & { readonly visibility: CatalogVisibility; readonly locked: boolean };

/** Tablo hücresi: altı skaler değer türünden biri (tamsayı, yüzde, metin, evet/hayır, seçenek, bağlantı). */
export type TableCell =
  | { readonly kind: "integer"; readonly value: bigint }
  | { readonly kind: "percent"; readonly value: bigint }
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "select"; readonly value: readonly string[] }
  | { readonly kind: "reference"; readonly value: { readonly group: string; readonly key: string } };
/** Tablo satırı: sütun anahtarına göre hücreler; boş bırakılan (tel biçiminde olmayan) hücre yoktur. */
export type TableRow = Readonly<Record<string, TableCell>>;

/** Bir kayıt değeri; alanın türüyle çözülür. */
export type GroupValue =
  | { readonly kind: "table"; readonly value: readonly TableRow[] }
  | { readonly kind: "integer"; readonly value: bigint }
  | { readonly kind: "percent"; readonly value: bigint }
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "select"; readonly value: readonly string[] }
  | { readonly kind: "color"; readonly value: string }
  | { readonly kind: "model"; readonly value: CatalogModel }
  | { readonly kind: "image"; readonly value: { readonly sha256: string; readonly contentType: string; readonly url: string } }
  | { readonly kind: "reference"; readonly value: { readonly group: string; readonly key: string } };

/** Bir içerik grubu kaydı. */
export interface GroupEntry {
  /** Kayıt anahtarı. */ readonly key: string;
  /** Görünen ad. */ readonly name: string;
  /** Sıra. */ readonly position: number;
  /** Alan anahtarına göre çözülmüş değerler; tanınan alanı olmayan değer yoktur. */
  readonly values: Readonly<Record<string, GroupValue>>;
}

/** Oyuncu kitlesinin grup yayını. Yayın sayacı `seq` ve alan görünürlüğü yoktur. */
export interface PlayerGroupSnapshot {
  /** Grup kimliği. */ readonly group: GroupRef;
  /** Oyuncuya görünen alanlar (şema sırasıyla). */ readonly fields: readonly PlayerGroupField[];
  /** Kayıtlar (`position`, `key` sırasıyla). */ readonly entries: readonly GroupEntry[];
}
/** Sunucu kitlesinin grup yayını: tam hâl + yayın sayacı. */
export interface ServerGroupSnapshot {
  /** Grup kimliği. */ readonly group: GroupRef;
  /** Bütün alanlar, görünürlük ve kilitle. */ readonly fields: readonly ServerGroupField[];
  /** Kayıtlar. */ readonly entries: readonly GroupEntry[];
  /** Yayın sayacı. */ readonly seq: number;
}
/** Oyuncu kitlesinde tek kayıt görünümü. */
export interface PlayerGroupEntryView {
  /** Grup kimliği. */ readonly group: GroupRef;
  /** Alanlar. */ readonly fields: readonly PlayerGroupField[];
  /** İstenen kayıt. */ readonly entry: GroupEntry;
}
/** Sunucu kitlesinde tek kayıt görünümü. */
export interface ServerGroupEntryView {
  /** Grup kimliği. */ readonly group: GroupRef;
  /** Alanlar. */ readonly fields: readonly ServerGroupField[];
  /** İstenen kayıt. */ readonly entry: GroupEntry;
  /** Yayın sayacı. */ readonly seq: number;
}
/** Oyuncu kitlesinin liste satırı. */
export interface PlayerGroupSummary {
  /** Grup anahtarı. */ readonly key: string;
  /** Görünen ad. */ readonly name: string;
  /** Yayındaki kayıt sayısı. */ readonly entryCount: number;
  /** Oyuncu gövdesinin SHA-256'sı (grup ucunun `ETag`'iyle aynı); değişim algılamak için. */ readonly contentSha256: string;
}
/** Sunucu kitlesinin liste satırı. */
export interface ServerGroupSummary extends PlayerGroupSummary {
  /** Yayın sayacı. */ readonly seq: number;
}

/** Liste okuması seçenekleri. */
export type CatalogGroupListOptions = Pick<CatalogReadOptions, "signal" | "timeoutMs">;
/** Bir kitlenin içerik grubu yüzeyi. */
export interface CatalogGroups<S, V, L> {
  /** Yayınlanmış grupları listeler (`key` sırasıyla). */
  list(options?: CatalogGroupListOptions): Promise<readonly L[]>;
  /** Bir grubun güncel yayınını okur; yoksa ya da hiç yayınlanmamışsa `CrxError` (HTTP 404). `ifNoneMatch` eşitse `{ status: 304 }`. */
  get(groupKey: string, options?: CatalogReadOptions): Promise<CatalogResult<S>>;
  /** Güncel yayındaki tek kaydı okur; yoksa `CrxError` (HTTP 404). */
  entry(groupKey: string, key: string, options?: CatalogReadOptions): Promise<CatalogResult<V>>;
}
/** Oyuncu kitlesinin içerik grubu yüzeyi. */
export type PlayerCatalogGroups = CatalogGroups<PlayerGroupSnapshot, PlayerGroupEntryView, PlayerGroupSummary>;
/** Sunucu kitlesinin içerik grubu yüzeyi. */
export type ServerCatalogGroups = CatalogGroups<ServerGroupSnapshot, ServerGroupEntryView, ServerGroupSummary>;

const COLOR = /^#[0-9a-fA-F]{6}$/;
const MAX_FIELDS = 256;
const MAX_ENTRIES = 4096;
const MAX_OPTIONS = 64;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 64;
const TABLE_COLUMN_KINDS: ReadonlySet<string> = new Set(["integer", "percent", "text", "bool", "select", "reference"]);
const MAX_SCALE = 18;

/**
 * Ölçekli tamsayıyı ondalık metne çevirir.
 *
 * **Neden yazıldı:** Integer alan değerleri `bigint` ve ölçekli taşınır (`4350`, ölçek 2 → `"43.50"`); float'a çevirmek kayıp ve sapma getirir.
 * **Kullanım:** `formatScaled(entry.values.speed.value, field.scale)`. Altın vektörler `contracts/content-group-golden.json` `scaled` bölümündedir.
 *
 * # Parametreler
 * - `value: bigint` — ölçekli tamsayı değer
 * - `scale: number` — ondalık hane sayısı, 0..=18 tamsayı
 *
 * # Dönüş
 * - `string` — işaret + tam kısım + (ölçek > 0 ise) `.` + `scale` hane; `0` her zaman işaretsizdir
 *
 * # Hatalar
 * - `CrxError` (`Contract`) — `value` bigint değil ya da `scale` aralık dışı
 */
export function formatScaled(value: bigint, scale: number): string {
  if (typeof value !== "bigint" || !Number.isSafeInteger(scale) || scale < 0 || scale > MAX_SCALE) throw contractError();
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString();
  const sign = negative ? "-" : "";
  if (scale === 0) return sign + digits;
  const padded = digits.padStart(scale + 1, "0");
  return `${sign}${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}

/** Tamsayı değeri `bigint` olarak okur: JSON ayrıştırıcısı bigint ya da güvenli tamsayı verir; ondalık, metin ve diğerleri sözleşme ihlalidir. */
function bigintOf(value: unknown): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw contractError();
}

function optionalText(value: unknown, maximum: number): string | null {
  return value === undefined || value === null ? null : safeText(value, maximum);
}

function decodeRef(value: unknown): GroupRef {
  const record = dataRecord(value);
  return { key: safeKey(record.key), name: safeText(record.name, 1024) };
}

/** Skaler tür ayarlarını çözer (alan ve tablo sütunu ortak yolu); bilinmeyen tür için `null`. */
function decodeScalarSettings(record: Record<string, unknown>): ScalarKindSettings[keyof ScalarKindSettings] | null {
  switch (record.kind) {
    case "integer": {
      const scale = safeInt(record.scale, 0, MAX_SCALE);
      return { kind: "integer", min: bigintOf(record.min), max: bigintOf(record.max), scale, unit: optionalText(record.unit, 64) };
    }
    case "percent": return { kind: "percent", minBp: bigintOf(record.min_bp), maxBp: bigintOf(record.max_bp) };
    case "text": return { kind: "text", maxChars: safeInt(record.max_chars, 0, 65_535), multiline: record.multiline === true };
    case "bool": return { kind: "bool" };
    case "select": {
      const rawOptions = record.options;
      if (!Array.isArray(rawOptions) || rawOptions.length > MAX_OPTIONS) throw contractError();
      const options = (rawOptions as unknown[]).map((item) => {
        const option = dataRecord(item);
        return { key: safeKey(option.key), label: safeText(option.label, 1024) };
      });
      return { kind: "select", options, multiple: record.multiple === true };
    }
    case "color": return { kind: "color" };
    case "model": return { kind: "model" };
    case "image": return { kind: "image" };
    case "reference": {
      // Hedef: kullanıcı grubu `{ group }` ya da yerleşik hedef (`"builtin_item"`, `"builtin_character"`); bağlantı değerindeki `group` metniyle aynıdır.
      const target = record.target;
      const text = typeof target === "string" ? target : dataRecord(target).group;
      return { kind: "reference", target: safeKey(text) };
    }
    default: return null;
  }
}

/**
 * Tablo sütununu çözer; v1 altı tür dışında (bilinmeyen ya da ileride eklenecek tür) `null` döner ve sütun hücreleriyle atlanır.
 *
 * **Neden yazıldı:** Sütun ayarları skaler alanla aynı üye adlarını taşır; çözüm `decodeScalarSettings` ile paylaşılır (kopya yok).
 */
function decodeTableColumn(raw: unknown): TableColumn | null {
  const record = dataRecord(raw);
  if (typeof record.kind !== "string" || !TABLE_COLUMN_KINDS.has(record.kind)) return null;
  const settings = decodeScalarSettings(record);
  if (settings === null) return null;
  const base: TableColumnBase = {
    key: safeKey(record.key),
    label: safeText(record.label, 1024),
    required: record.required === true,
    unique: record.unique === true,
  };
  return { ...base, ...settings } as TableColumn;
}

/** Tablo alanı ayarlarını çözer; tanınan sütun yoksa `null` (alan atlanır). */
function decodeTableSettings(record: Record<string, unknown>): TableFieldSettings | null {
  const rawColumns = record.columns;
  if (!Array.isArray(rawColumns) || rawColumns.length > MAX_TABLE_COLUMNS) throw contractError();
  const columns: TableColumn[] = [];
  const seen = new Set<string>();
  for (const raw of rawColumns as unknown[]) {
    const column = decodeTableColumn(raw);
    if (column === null) continue;
    if (seen.has(column.key)) throw contractError();
    seen.add(column.key);
    columns.push(column);
  }
  if (columns.length === 0) return null;
  return { kind: "table", columns, minRows: safeInt(record.min_rows, 0, MAX_TABLE_ROWS), maxRows: safeInt(record.max_rows, 0, MAX_TABLE_ROWS) };
}

/** Bir alan tanımını çözer; bilinmeyen tür (ve sunucu çözücüsünde bilinmeyen görünürlük) için `null` (alan atlanır). */
function decodeField(raw: unknown, server: boolean): PlayerGroupField | ServerGroupField | null {
  const record = dataRecord(raw);
  let visibility: CatalogVisibility | null = null;
  if (server) {
    // Bilinmeyen ya da eksik görünürlük asla oyuncu sayılmaz: alan atlanır.
    if (record.visibility !== "player" && record.visibility !== "server") return null;
    visibility = record.visibility;
  } else if (record.visibility === "server") {
    // Savunma: oyuncu gövdesinde yalnız-sunucu alanı görülürse (yanlış kitle) oyuncuya açılmaz.
    return null;
  }
  const base: GroupFieldBase = {
    key: safeKey(record.key),
    label: safeText(record.label, 1024),
    required: record.required === true,
    listColumn: record.list_column === true,
    help: optionalText(record.help, 4096),
  };
  let field: PlayerGroupField;
  if (record.kind === "table") {
    const table = decodeTableSettings(record);
    // Hiçbir sütunu tanınmayan tablo alanı (ve değerleri) atlanır.
    if (table === null) return null;
    field = { ...base, ...table };
  } else {
    const settings = decodeScalarSettings(record);
    if (settings === null) return null;
    field = { ...base, ...settings } as PlayerGroupField;
  }
  if (!server) return field;
  return { ...field, visibility: visibility as CatalogVisibility, locked: record.locked === true } as ServerGroupField;
}

/** Bir kayıt değerini alanın türüyle çözer; bilinen türde yanlış değer tipi sözleşme ihlalidir. */
function decodeValue(field: PlayerGroupField, raw: unknown): GroupValue {
  switch (field.kind) {
    case "table": return { kind: "table", value: decodeTableRows(field.columns, raw) };
    case "integer": return { kind: "integer", value: bigintOf(raw) };
    case "percent": return { kind: "percent", value: bigintOf(raw) };
    case "text": return { kind: "text", value: safeText(raw, 65_536) };
    case "bool":
      if (typeof raw !== "boolean") throw contractError();
      return { kind: "bool", value: raw };
    case "select": {
      if (!field.multiple) return { kind: "select", value: [safeKey(raw)] };
      if (!Array.isArray(raw) || raw.length > MAX_OPTIONS) throw contractError();
      return { kind: "select", value: (raw as unknown[]).map((item) => safeKey(item)) };
    }
    case "color": {
      const color = safeText(raw, 7);
      if (!COLOR.test(color)) throw contractError();
      return { kind: "color", value: color };
    }
    case "model": {
      const model = decodeCatalogModel(raw);
      if (model === null) throw contractError();
      return { kind: "model", value: model };
    }
    case "image": {
      const record = dataRecord(raw);
      const sha256 = safeText(record.sha256, 64);
      if (!HEX64.test(sha256)) throw contractError();
      return { kind: "image", value: { sha256, contentType: safeText(record.content_type, 256), url: safeText(record.url, 512) } };
    }
    case "reference": {
      const record = dataRecord(raw);
      return { kind: "reference", value: { group: safeKey(record.group), key: safeKey(record.key) } };
    }
  }
}

/**
 * Tablo değerini satır dizisine çözer: 100 satırdan fazlası kesilir, bilinmeyen sütunun hücresi atlanır; kapsayıcı ya da satır biçimi
 * bozuksa ve tanınan sütunun hücresi yanlış tipteyse sözleşme ihlalidir.
 */
function decodeTableRows(columns: readonly TableColumn[], raw: unknown): readonly TableRow[] {
  if (!Array.isArray(raw)) throw contractError();
  const byKey = new Map(columns.map((column) => [column.key, column] as const));
  return (raw as unknown[]).slice(0, MAX_TABLE_ROWS).map((rawRow) => {
    const source = dataRecord(rawRow);
    const row: Record<string, TableCell> = Object.create(null) as Record<string, TableCell>;
    for (const [key, cell] of Object.entries(source)) {
      const column = byKey.get(key);
      if (column !== undefined) row[key] = decodeCell(column, cell);
    }
    return row;
  });
}

/** Bir hücreyi sütun türüyle çözer; skaler değer çözücüsünü paylaşır (sütun türleri tablo içermez). */
function decodeCell(column: TableColumn, raw: unknown): TableCell {
  const scalar = { ...column, listColumn: false, help: null, multiple: false } as unknown as PlayerGroupField;
  return decodeValue(scalar, raw) as TableCell;
}

function decodeEntry(raw: unknown, fields: ReadonlyMap<string, PlayerGroupField>): GroupEntry {
  const record = dataRecord(raw);
  const source = dataRecord(record.values);
  const values: Record<string, GroupValue> = Object.create(null) as Record<string, GroupValue>;
  for (const [key, value] of Object.entries(source)) {
    const field = fields.get(key);
    // Tanınan alanı olmayan değer (bilinmeyen tür, bilinmeyen görünürlük, oyuncuya kapalı alan) atlanır.
    if (field !== undefined) values[key] = decodeValue(field, value);
  }
  return { key: safeKey(record.key), name: safeText(record.name, 1024), position: safeInt(record.position, 0, 4_294_967_295), values };
}

interface DecodedSnapshot<F> {
  readonly group: GroupRef;
  readonly fields: readonly F[];
  readonly entries: readonly GroupEntry[];
  readonly seq: number | null;
}

function decodeSnapshot(body: unknown, server: boolean): DecodedSnapshot<PlayerGroupField | ServerGroupField> {
  const record = dataRecord(body);
  // Oyuncu gövdesinde yayın sayacı olmaz: yanlış kitle sözleşme ihlalidir; sunucu gövdesinde zorunludur.
  if (!server && "seq" in record) throw contractError();
  const rawFields = record.fields;
  const rawEntries = record.entries;
  if (!Array.isArray(rawFields) || rawFields.length > MAX_FIELDS || !Array.isArray(rawEntries) || rawEntries.length > MAX_ENTRIES) throw contractError();
  const fields: (PlayerGroupField | ServerGroupField)[] = [];
  const byKey = new Map<string, PlayerGroupField>();
  for (const raw of rawFields as unknown[]) {
    const field = decodeField(raw, server);
    if (field === null) continue;
    fields.push(field);
    byKey.set(field.key, field);
  }
  const entries = (rawEntries as unknown[]).map((raw) => decodeEntry(raw, byKey));
  return { group: decodeRef(record.group), fields, entries, seq: server ? safeInt(record.seq, 0) : null };
}

/** Oyuncu kitlesinin grup gövdesini çözer; gövdede `seq` varsa `CrxError` (`Contract`). */
export function decodePlayerGroupSnapshot(body: unknown): PlayerGroupSnapshot {
  const { group, fields, entries } = decodeSnapshot(body, false);
  return { group, fields: fields as readonly PlayerGroupField[], entries };
}
/** Sunucu kitlesinin grup gövdesini çözer; `seq` zorunludur, bilinmeyen görünürlüklü alan atlanır. */
export function decodeServerGroupSnapshot(body: unknown): ServerGroupSnapshot {
  const { group, fields, entries, seq } = decodeSnapshot(body, true);
  return { group, fields: fields as readonly ServerGroupField[], entries, seq: seq as number };
}

function singleEntry(decoded: DecodedSnapshot<PlayerGroupField | ServerGroupField>): GroupEntry {
  const [entry] = decoded.entries;
  if (decoded.entries.length !== 1 || entry === undefined) throw contractError();
  return entry;
}
/** Oyuncu kitlesinin tek kayıt gövdesini çözer (`entries` tam bir kayıt taşımalıdır). */
export function decodePlayerGroupEntry(body: unknown): PlayerGroupEntryView {
  const decoded = decodeSnapshot(body, false);
  return { group: decoded.group, fields: decoded.fields as readonly PlayerGroupField[], entry: singleEntry(decoded) };
}
/** Sunucu kitlesinin tek kayıt gövdesini çözer. */
export function decodeServerGroupEntry(body: unknown): ServerGroupEntryView {
  const decoded = decodeSnapshot(body, true);
  return { group: decoded.group, fields: decoded.fields as readonly ServerGroupField[], entry: singleEntry(decoded), seq: decoded.seq as number };
}

function decodeSummaries(body: unknown, server: boolean): (PlayerGroupSummary | ServerGroupSummary)[] {
  const record = dataRecord(body);
  const raw = record.groups;
  if (!Array.isArray(raw) || raw.length > MAX_ENTRIES) throw contractError();
  return (raw as unknown[]).map((item) => {
    const row = dataRecord(item);
    if (!server && "seq" in row) throw contractError();
    const contentSha256 = safeText(row.content_sha256, 64);
    if (!HEX64.test(contentSha256)) throw contractError();
    const base = { key: safeKey(row.key), name: safeText(row.name, 1024), entryCount: safeInt(row.entry_count), contentSha256 };
    return server ? { ...base, seq: safeInt(row.seq, 0) } : base;
  });
}

function build<S, V, L>(
  transport: ConditionalTransport,
  server: boolean,
  decodeGroup: (body: unknown) => S,
  decodeEntryView: (body: unknown) => V,
): CatalogGroups<S, V, L> {
  return {
    async list(options: CatalogGroupListOptions = {}) {
      // Liste `ETag` taşımaz; koşullu okuma yoktur, gövde her seferinde çözülür.
      const result = await transport.conditional("/v1/catalog/groups", {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      });
      if (result.status !== 200) throw contractError();
      return decodeSummaries(result.body, server) as L[];
    },
    get(groupKey: string, options: CatalogReadOptions = {}) {
      return conditionalRead(transport, `/v1/catalog/groups/${segment(groupKey)}`, options, decodeGroup);
    },
    entry(groupKey: string, key: string, options: CatalogReadOptions = {}) {
      return conditionalRead(transport, `/v1/catalog/groups/${segment(groupKey)}/entries/${segment(key)}`, options, decodeEntryView);
    },
  };
}

/** Oyuncu kitlesinin içerik grubu yüzeyini kurar (`PlayerClient.catalog.groups`). */
export function createPlayerCatalogGroups(transport: ConditionalTransport): PlayerCatalogGroups {
  return build<PlayerGroupSnapshot, PlayerGroupEntryView, PlayerGroupSummary>(transport, false, decodePlayerGroupSnapshot, decodePlayerGroupEntry);
}
/** Sunucu kitlesinin içerik grubu yüzeyini kurar (`CrxClient.catalog.groups`). */
export function createServerCatalogGroups(transport: ConditionalTransport): ServerCatalogGroups {
  return build<ServerGroupSnapshot, ServerGroupEntryView, ServerGroupSummary>(transport, true, decodeServerGroupSnapshot, decodeServerGroupEntry);
}

/**
 * Bir içerik grubunu yoklayıp değişimde haber verir.
 *
 * **Neden yazıldı:** Oyun, panelden yapılan yayını yeniden dağıtım olmadan görmeli; koşullu okuma ucuzdur (304 gövdesizdir).
 * **Kullanım:** `watchCatalogGroup((o) => catalog.groups.get("vehicles", o), { onChange, signal })`. Sözleşme `watchCatalogEntry` ile aynıdır:
 * ilk okuma hemen yapılır, sonra her `intervalMs`'te (en az 15000) `If-None-Match` ile sorulur; sekme gizliyken durur, görünür olunca sürer.
 * Yoklama oyuncunun oturumunu ya da sunucuyu 15 saniyeden sık yormaz.
 *
 * # Parametreler
 * - `get` — `ifNoneMatch` ve `signal` kabul eden okuma (`catalog.groups.get(key, o)` gibi)
 * - `options` — aralık (en az 15000 ms), `onChange`, `onError` ve zorunlu `signal`
 *
 * # Dönüş
 * - `Promise<void>` — `signal` iptal edilince çözülür; hiç reddedilmez
 *
 * # Hatalar
 * - `CrxError` (`Configuration`) — eşzamanlı olarak: aralık 15000 ms'den kısa ya da `signal` yok
 */
export function watchCatalogGroup<S>(
  get: (options: { readonly ifNoneMatch?: string; readonly signal: AbortSignal }) => Promise<CatalogResult<S>>,
  options: WatchCatalogOptions<S>,
): Promise<void> {
  return watchCatalogEntry(get, options);
}
