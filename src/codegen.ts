/** Offline definition → deterministik oyun tipleri; SHA-256 yalnız Node girişindedir. */
import { createHash } from "node:crypto";
import { decodeModel } from "./codec.js";
import { canonicalJson, parseJson, LosslessNumber, type JsonValue } from "./json.js";
import { CrxError, ErrorKind } from "./error.js";
import type { DefinitionResponse, FieldType } from "./generated/models.js";
import { assertPackageName, PUBLISHED_PACKAGE_NAME } from "./package-name.js";
import { createPluginBinding, type PluginArtifact, type PluginOperationDefinition, type PluginSchema } from "./plugin.js";
/** Local JSON + açık pinler; latest/network çözümü bilinçli yoktur. */
export interface GenerateTypesOptions {
  /** getDefinition yanıtının kayıpsız JSON kopyası. */ readonly definitionJson: string;
  /** Beklenen i64 sürüm. */ readonly expectedVersion: bigint;
  /** Kanonik resolved-schema SHA-256; zorunludur. */ readonly expectedSchemaSha256: string;
  /** Package the generated file imports from; defaults to the published package name. */ readonly packageName?: string;
}
/** Tip çıktısı ve doğrulanmış pin; dosya yazımı yapmaz. */
export interface GeneratedTypes {
  /** LF satır sonlu TS. */ readonly source: string;
  /** Doğrulanan sürüm. */ readonly version: bigint;
  /** Doğrulanan resolved özeti. */ readonly schemaSha256: string;
}
function quoted(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}
/** Rust FieldType'dan exhaustive eşleme; typed olmayan list/map/ref dürüst JsonValue. */
function fieldType(type: FieldType): string {
  switch (type) {
    case "int": case "timestamp": return "bigint";
    case "bool": return "boolean";
    case "string": case "enum": return "string";
    case "list": case "map": case "ref": return "JsonValue";
    default: { const unsupported: never = type; void unsupported; throw new CrxError(ErrorKind.Codegen); }
  }
}
function fields(title: string, mapping: Readonly<Record<string, { readonly type: FieldType }>>): string {
  let result = `/** Definition şemasından ${title}; anahtarlar veri olarak kaçırılır. */\nexport interface ${title} {\n`;
  for (const name of Object.keys(mapping).sort()) {
    const field = mapping[name];
    if (!field) throw new CrxError(ErrorKind.Codegen);
    result += `  readonly ${quoted(name)}: ${fieldType(field.type)};\n`;
  }
  return result + "}\n";
}
/** Pin hazırlığı için kanonik resolved özeti; version seçmez, ağ isteği yapmaz. */
export function schemaSha256(definition: DefinitionResponse): string {
  try { return createHash("sha256").update(canonicalJson(definition.resolved as JsonValue), "utf8").digest("hex"); }
  catch { throw new CrxError(ErrorKind.Codegen); }
}
/**
 * Local export + sürüm + schema hash → oyun tipleri. Floating latest yoktur.
 * @returns Aynı girdide byte olarak aynı TS; ham anahtarlar yorum/koda enjekte edilmez.
 * @throws CrxError(Codegen) Bozuk model, version/hash/genişlik uyuşmazlığı.
 */
export function generateTypes(options: GenerateTypesOptions): GeneratedTypes {
  try {
    if (typeof options.expectedVersion !== "bigint" || options.expectedVersion < 1n || options.expectedVersion > (1n << 63n) - 1n || !/^[a-f0-9]{64}$/.test(options.expectedSchemaSha256)) throw new Error();
    const definition = decodeModel("DefinitionResponse", options.definitionJson);
    const hash = schemaSha256(definition);
    if (definition.current_version !== options.expectedVersion || hash !== options.expectedSchemaSha256) throw new Error();
    const pkg = assertPackageName(options.packageName ?? PUBLISHED_PACKAGE_NAME);
    let source = '// crx types generate — SPEC-0015; otomatik üretilmiştir.\n';
    const dynamic = [...Object.values(definition.resolved.attributes), ...Object.values(definition.resolved.resources)].some((field) => ["list", "map", "ref"].includes(field.type));
    source += dynamic ? `import type { CharacterState, Command, JsonValue } from "${pkg}";\n` : `import type { CharacterState, Command } from "${pkg}";\n`;
    source += `export const definitionKey = ${quoted(definition.key)} as const;\nexport const definitionVersion = ${definition.current_version}n;\nexport const resolvedSchemaSha256 = ${quoted(hash)} as const;\n`;
    source += fields("Attributes", definition.resolved.attributes) + fields("Resources", definition.resolved.resources);
    source += '/** CEL derived değerleri: domain sabit noktalı i64. */\nexport interface Derived {\n';
    for (const name of Object.keys(definition.resolved.derived).sort()) source += `  readonly ${quoted(name)}: bigint;\n`;
    source += '}\n/** Dar alan adları; response runtime doğrulaması ayrıca gerekir. */\n';
    source += 'export type DefinitionState = Omit<CharacterState, "attributes" | "resources"> & { readonly attributes: Attributes; readonly resources: Resources };\n';
    const ints = Object.keys(definition.resolved.attributes).filter((name) => definition.resolved.attributes[name]?.type === "int").sort();
    const resources = Object.keys(definition.resolved.resources).filter((name) => definition.resolved.resources[name]?.type === "int").sort();
    source += '/** SetAttribute yalnız int alanını kabul eder. */\nexport type AttributeKey = ' + (ints.length ? ints.map(quoted).join(' | ') : 'never') + ';\n';
    source += 'export type ResourceKey = ' + (resources.length ? resources.map(quoted).join(' | ') : 'never') + ';\n';
    source += 'export type DefinitionCommand = Exclude<Command, { readonly type: "set_attribute" | "add_resource" }>\n';
    source += '  | (AttributeKey extends never ? never : Omit<Extract<Command, { readonly type: "set_attribute" }>, "key"> & { readonly key: AttributeKey })\n';
    source += '  | (ResourceKey extends never ? never : Omit<Extract<Command, { readonly type: "add_resource" }>, "key"> & { readonly key: ResourceKey });\n';
    return { source, version: definition.current_version, schemaSha256: hash };
  } catch { throw new CrxError(ErrorKind.Codegen); }
}

/** Plugin artifact → generated models/maps/binding üretim seçenekleri. */
export interface GeneratePluginOptions {
  /** Yerel, ağdan çalıştırılmayan JSON artifact metni. */
  readonly artifactJson: string;
  /** Artifact'ın backend tarafından verilen exact schema SHA-256 pin'i. */
  readonly expectedSchemaSha256: string;
  /** Package the generated binding imports from; defaults to the published package name. */
  readonly packageName?: string;
}

/** Plugin codegen sonucu; dosya yazımı CLI'nin create-only katmanındadır. */
export interface GeneratedPluginBinding {
  /** LF satır sonlu deterministic TS binding. */
  readonly source: string;
  /** Doğrulanan plugin namespace'i. */
  readonly pluginId: string;
  /** Doğrulanan schema pin'i. */
  readonly schemaSha256: string;
}

/**
 * Pinli plugin artifact'ından typed binding üretir.
 *
 * **Kullanım:** Artifact ağdan yüklenmez ve yürütülmez; CI/build adımında yerel
 * JSON okunur. Runtime JS kodu veya serbest schema keyword'ü kabul edilmez.
 * **Dönüş:** Aynı artifact için byte-stabil `source` ve doğrulanmış pin.
 * **Hatalar:** `CrxError(Codegen)` — hash, artifact, schema/ref/operation veya
 * generated TypeScript identifier doğrulaması başarısızsa.
 */
export function generatePluginBinding(options: GeneratePluginOptions): GeneratedPluginBinding {
  try {
    if (typeof options.artifactJson !== "string" || !/^[a-f0-9]{64}$/.test(options.expectedSchemaSha256)) throw new Error();
    const parsed = parseJson(options.artifactJson);
    const normalized = normalizeArtifactJson(parsed);
    const artifact = normalized as unknown as PluginArtifact;
    createPluginBinding(artifact);
    if (artifact.schemaSha256 !== options.expectedSchemaSha256) throw new Error();
    const source = renderPluginBinding(artifact, normalized, assertPackageName(options.packageName ?? PUBLISHED_PACKAGE_NAME));
    return { source, pluginId: artifact.pluginId, schemaSha256: artifact.schemaSha256 };
  } catch { throw new CrxError(ErrorKind.Codegen); }
}

function normalizeArtifactJson(value: JsonValue): JsonValue {
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
  }
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" || value instanceof LosslessNumber) return value;
  if (Array.isArray(value)) return value.map((child) => normalizeArtifactJson(child));
  const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
  for (const [key, child] of Object.entries(value)) result[key] = normalizeArtifactJson(child);
  return result;
}

function typeName(raw: string, prefix: string): string {
  const words = raw.split(/[^A-Za-z0-9]+/u).filter(Boolean);
  const pascal = words.map((word) => `${word[0]?.toUpperCase() ?? ""}${word.slice(1)}`).join("") || "Value";
  const safe = /^[A-Za-z_$]/.test(pascal) ? pascal : `Value${pascal}`;
  return `${prefix}${safe}`;
}

function quotedType(raw: string): string { return quoted(raw); }

function schemaRefName(ref: string): string {
  const marker = "#/components/schemas/";
  return ref.startsWith(marker) ? ref.slice(marker.length) : ref;
}

function schemaType(schema: PluginSchema, schemaNames: ReadonlyMap<string, string>, depth = 0): string {
  if (depth > 64) throw new Error();
  if ("$ref" in schema) {
    const name = schemaNames.get(schemaRefName(schema.$ref));
    if (!name) throw new Error();
    return name;
  }
  if ("x-crx-json-value" in schema) return "JsonValue";
  if ("oneOf" in schema) return schema.oneOf.map((variant) => schemaType(variant, schemaNames, depth + 1)).join(" | ");
  if (schema.type === "null") return "null";
  if (schema.type === "boolean") return "boolean";
  if (schema.type === "number") return "number";
  if (schema.type === "string") {
    if (schema.enum && schema.enum.length > 0) return schema.enum.map(quotedType).join(" | ");
    return "string";
  }
  if (schema.type === "integer") return schema.format === "int64" || schema.format === "uint64" ? "bigint" : "number";
  if (schema.type === "array") return `ReadonlyArray<${schemaType(schema.items, schemaNames, depth + 1)}>`;
  if (schema.type === "object") {
    const fields = Object.keys(schema.properties).sort().map((key) => {
      const optional = schema.required.includes(key) ? "" : "?";
      return `readonly ${quotedType(key)}${optional}: ${schemaType(schema.properties[key] as PluginSchema, schemaNames, depth + 1)};`;
    });
    if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) fields.push(`[key: string]: ${schemaType(schema.additionalProperties, schemaNames, depth + 1)};`);
    return fields.length === 0 ? "Readonly<Record<string, never>>" : `{ ${fields.join(" ")} }`;
  }
  throw new Error();
}

/**
 * Kullanımdan kalkan (deprecated) işlem için üyenin önüne yazılan JSDoc satırı.
 *
 * **Neden yazıldı:** Üretilen bağlamadaki `queries.x`/`commands.x` çağrısı editörde üstü çizili görünür ve yerine geçen
 * yüzeyi söyler. İşaretsiz işlemde boş metin döner: üretilen kaynak bayt-aynı kalır.
 * **Kullanım:** `renderPluginBinding` her `Queries`/`Commands` üyesinden önce çağırır; `replacement` JSDoc'u kapatamaz
 * (kapatan karakter çifti ters eğik çizgiyle kaçırılır).
 *
 * # Parametreler
 * - `operation: PluginOperationDefinition` — artifact işlemi
 *
 * # Dönüş
 * - `string` — bir satırlık `@deprecated` JSDoc'u ya da boş metin
 */
function deprecatedDoc(operation: PluginOperationDefinition): string {
  if (operation.deprecated === undefined) return "";
  const replacement = operation.deprecated.replacement.replaceAll("*/", "*\\/");
  return `  /** @deprecated ${replacement} */\n`;
}

function renderPluginBinding(artifact: PluginArtifact, normalized: JsonValue, packageName: string): string {
  const schemas = artifact.schemas;
  const usedNames = new Set<string>();
  const reserve = (candidate: string): string => {
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(candidate) || usedNames.has(candidate)) throw new Error();
    usedNames.add(candidate);
    return candidate;
  };
  const schemaNames = new Map<string, string>();
  for (const name of Object.keys(schemas).sort()) schemaNames.set(name, reserve(typeName(name, "Schema")));
  const queryInputNames = new Map<string, string>();
  const queryOutputNames = new Map<string, string>();
  const commandInputNames = new Map<string, string>();
  const commandOutputNames = new Map<string, string>();
  const moduleNames = new Map<string, string>();
  const queryEntries = Object.entries(artifact.queries ?? {}).sort(([left], [right]) => left.localeCompare(right));
  const commandEntries = Object.entries(artifact.commands ?? {}).sort(([left], [right]) => left.localeCompare(right));
  const moduleEntries = Object.entries(artifact.modules ?? {}).sort(([left], [right]) => left.localeCompare(right));
  for (const [name] of queryEntries) {
    queryInputNames.set(name, reserve(`${typeName(name, "Query")}Input`));
    queryOutputNames.set(name, reserve(`${typeName(name, "Query")}Output`));
  }
  for (const [name] of commandEntries) {
    commandInputNames.set(name, reserve(`${typeName(name, "Command")}Input`));
    commandOutputNames.set(name, reserve(`${typeName(name, "Command")}Output`));
  }
  for (const [name] of moduleEntries) moduleNames.set(name, reserve(typeName(name, "Module")));
  const pluginTypeImports = [
    "PluginBinding as PluginBindingType",
    ...(commandEntries.length === 0 ? [] : ["PluginCommandDefinition"]),
    ...(moduleEntries.length === 0 ? [] : ["PluginMessageDescriptor"]),
    ...(queryEntries.length === 0 ? [] : ["PluginQueryDefinition"]),
    ...(moduleEntries.length === 0 ? [] : ["TypedPluginModule"]),
  ];
  const pkg = packageName;
  let source = "// crx plugins generate — SPEC-0054; otomatik üretilmiştir.\n";
  source += `import { createPluginBinding } from "${pkg}/player";\n`;
  source += `import type { ${pluginTypeImports.join(", ")} } from "${pkg}/player";\n\n`;
  const schemaSources = Object.keys(schemas).sort().map((name) => `export type ${lookup(schemaNames, name)} = ${schemaType(schemas[name] as PluginSchema, schemaNames)};\n`);
  if (schemaSources.some((schemaSource) => schemaSource.includes("JsonValue"))) {
    source = source.replace('import type { PluginBinding as PluginBindingType,', `import type { JsonValue } from "${pkg}";\nimport type { PluginBinding as PluginBindingType,`);
  }
  source += schemaSources.join("");
  source += "\n";

  for (const [name, operation] of queryEntries) {
    source += `export type ${lookup(queryInputNames, name)} = ${lookup(schemaNames, operation.requestSchema)};\n`;
    source += `export type ${lookup(queryOutputNames, name)} = ${lookup(schemaNames, operation.responseSchema)};\n`;
  }
  for (const [name, operation] of commandEntries) {
    source += `export type ${lookup(commandInputNames, name)} = ${lookup(schemaNames, operation.requestSchema)};\n`;
    source += `export type ${lookup(commandOutputNames, name)} = ${lookup(schemaNames, operation.responseSchema)};\n`;
  }
  source += "\n";
  source += "export type Queries = {\n";
  for (const [name, operation] of queryEntries) {
    const access = operation.access ?? "player";
    source += `${deprecatedDoc(operation)}  readonly ${quotedType(name)}: PluginQueryDefinition<${lookup(queryInputNames, name)}, ${lookup(queryOutputNames, name)}> & { readonly access: ${quoted(access)} };\n`;
  }
  source += "};\nexport type Commands = {\n";
  for (const [name, operation] of commandEntries) {
    const access = operation.access ?? "player";
    source += `${deprecatedDoc(operation)}  readonly ${quotedType(name)}: PluginCommandDefinition<${lookup(commandInputNames, name)}, ${lookup(commandOutputNames, name)}> & { readonly access: ${quoted(access)} };\n`;
  }
  source += "};\n";
  source += "\n";
  for (const [name, module] of moduleEntries) {
    const pluginLiteral = quoted(artifact.pluginId);
    const moduleLiteral = quoted(module.moduleId);
    const input = module.input ? lookup(schemaNames, module.input.schema) : "never";
    const state = module.state ? lookup(schemaNames, module.state.schema) : "never";
    const eventTypes = [...new Set(Object.values(module.events ?? {}).map((descriptor) => lookup(schemaNames, descriptor.schema)))];
    const signalTypes = [...new Set(Object.values(module.signals ?? {}).map((descriptor) => lookup(schemaNames, descriptor.schema)))];
    const event = eventTypes.length === 0 ? "never" : eventTypes.join(" | ");
    const signal = signalTypes.length === 0 ? "never" : signalTypes.join(" | ");
    source += `export type ${lookup(moduleNames, name)} = Omit<TypedPluginModule<${input}, ${state}, ${event}, ${signal}, ${pluginLiteral}, ${moduleLiteral}>, "input" | "state" | "events" | "signals"> & {\n`;
    source += module.input ? `  readonly input: PluginMessageDescriptor<${input}, ${pluginLiteral}, ${moduleLiteral}, ${quoted(module.input.messageType)}>;\n` : "  readonly input?: undefined;\n";
    source += module.state ? `  readonly state: PluginMessageDescriptor<${state}, ${pluginLiteral}, ${moduleLiteral}, ${quoted(module.state.messageType)}>;\n` : "  readonly state?: undefined;\n";
    source += "  readonly events: {\n";
    for (const [eventName, descriptor] of Object.entries(module.events ?? {}).sort(([left], [right]) => left.localeCompare(right))) source += `    readonly ${quotedType(eventName)}: PluginMessageDescriptor<${lookup(schemaNames, descriptor.schema)}, ${pluginLiteral}, ${moduleLiteral}, ${quoted(descriptor.messageType)}>;\n`;
    source += "  };\n  readonly signals: {\n";
    for (const [signalName, descriptor] of Object.entries(module.signals ?? {}).sort(([left], [right]) => left.localeCompare(right))) source += `    readonly ${quotedType(signalName)}: PluginMessageDescriptor<${lookup(schemaNames, descriptor.schema)}, ${pluginLiteral}, ${moduleLiteral}, ${quoted(descriptor.messageType)}>;\n`;
    source += "  };\n};\n";
  }
  source += "export type Modules = {\n";
  for (const [name] of moduleEntries) source += `  readonly ${quotedType(name)}: ${lookup(moduleNames, name)};\n`;
  source += "};\n\n";
  source += `export const pluginArtifact = ${canonicalJson(normalized)} as const;\n`;
  source += "export const binding = createPluginBinding(pluginArtifact) as PluginBindingType<Queries, Commands, Modules>;\n";
  const exportedName = typeName(artifact.pluginId, "");
  source += `export const ${exportedName}Binding = binding;\n`;
  source += `export const pluginId = ${quoted(artifact.pluginId)} as const;\n`;
  source += `export const schemaSha256 = ${quoted(artifact.schemaSha256)} as const;\n`;
  return source;
}


function lookup(map: ReadonlyMap<string, string>, key: string): string {
  const value = map.get(key);
  if (!value) throw new Error();
  return value;
}
