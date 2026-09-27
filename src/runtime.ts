/** Üretilen şema tablolarının dar runtime modeli; genel OpenAPI yorumlayıcısı değil. */
import { copyJson, dataRecord, type JsonValue } from "./json.js";
import { contractError } from "./error.js";
/** bigint sınırları sayı literal'i olarak derlenip yuvarlanmaz. */
export type Schema = { readonly nullable?: true } & (
  | { readonly kind: "ref"; readonly name: string }
  | { readonly kind: "json" }
  | { readonly kind: "union"; readonly variants: readonly Schema[] }
  | { readonly kind: "object"; readonly properties: Readonly<Record<string, Schema>>; readonly required: readonly string[]; readonly additional: Schema | false | null }
  | { readonly kind: "array"; readonly items: Schema; readonly minItems?: number; readonly maxItems?: number }
  | { readonly kind: "integer"; readonly format: "int64" | "uint64" | "int32" | "uint32"; readonly min: string; readonly max: string }
  | { readonly kind: "string"; readonly format?: "uuid" | "date-time" | "uri"; readonly enum?: readonly string[]; readonly minLength?: number; readonly maxLength?: number }
  | { readonly kind: "boolean" }
);
/** Transport'un pinli operasyon tarifi; auth/user-supplied URL içermez. */
export interface Operation {
  /** Mevcut v0 yöntemleri. */ readonly method: "GET" | "POST" | "PATCH" | "DELETE";
  /** OpenAPI parametreli yolu. */ readonly path: string;
  /** Gerçek başarılı kod. */ readonly success: number;
  /** 204'te null; diğerlerinde model adı. */ readonly response: string | null;
  /** Girdi tip ağacı. */ readonly input: Schema;
  /** Sunucu idempotency sözleşmesi. */ readonly retry: "read" | "never" | "same-idempotency-key-only";
}
function textValid(schema: Extract<Schema, { kind: "string" }>, value: string): boolean {
  const length = [...value].length;
  if (schema.minLength !== undefined && length < schema.minLength) return false;
  if (schema.maxLength !== undefined && length > schema.maxLength) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.format === "uuid" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return false;
  if (schema.format === "date-time" && (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) || !Number.isFinite(Date.parse(value)))) return false;
  if (schema.format === "uri") { try { new URL(value); } catch { return false; } }
  return true;
}
/**
 * Required/null/enum/genişlik doğrulamalı model kopyası.
 * @param schema Üretilen kök şema.
 * @param value Parse edilmiş yanıt veya typed uygulama girdisi.
 * @param tables Yerel ref bileşenleri.
 * @param direction read: wire bigint → 32-bit number; write: typed genişlik zorunlu.
 * @returns Doğrulanmış değer; geçersizse ham değersiz CrxError.
 */
export function transform(schema: Schema, value: unknown, tables: Readonly<Record<string, Schema>>, direction: "read" | "write"): JsonValue {
  let visits = 0;
  function visit(node: Schema, current: unknown, depth: number): JsonValue {
    if (depth > 96 || ++visits > 200_000) throw contractError();
    if (node.kind === "ref") {
      if (!Object.hasOwn(tables, node.name)) throw contractError();
      return visit(tables[node.name] as Schema, current, depth + 1);
    }
    if (node.kind === "json") return copyJson(current);
    if (current === null) { if (node.nullable) return null; throw contractError(); }
    switch (node.kind) {
      case "union": {
        const record = dataRecord(current);
        const found = node.variants.filter((variant) => variant.kind === "object" && variant.properties.type?.kind === "string" && variant.properties.type.enum?.includes(record.type as string));
        if (found.length !== 1) throw contractError(); return visit(found[0] as Schema, current, depth + 1);
      }
      case "object": {
        const record = dataRecord(current);
        const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
        for (const key of node.required) if (!Object.hasOwn(record, key) || record[key] === undefined) throw contractError();
        for (const [key, child] of Object.entries(record)) {
          if (Object.hasOwn(node.properties, key)) {
            if (child === undefined) { if (node.required.includes(key)) throw contractError(); continue; }
            result[key] = visit(node.properties[key] as Schema, child, depth + 1);
          } else {
            if (node.additional === false) throw contractError();
            result[key] = node.additional === null ? copyJson(child) : visit(node.additional, child, depth + 1);
          }
        }
        return result;
      }
      case "array": {
        if (!Array.isArray(current) || Object.keys(current).length !== current.length || Object.getOwnPropertySymbols(current).length) throw contractError();
        if (node.minItems !== undefined && current.length < node.minItems) throw contractError();
        if (node.maxItems !== undefined && current.length > node.maxItems) throw contractError();
        const result: JsonValue[] = [];
        for (let index = 0; index < current.length; index++) {
          const d = Object.getOwnPropertyDescriptor(current, String(index));
          if (!d || !("value" in d)) throw contractError(); result.push(visit(node.items, d.value as unknown, depth + 1));
        }
        return result;
      }
      case "integer": {
        const wide = node.format === "int64" || node.format === "uint64";
        let integer: bigint;
        if (direction === "write") {
          if (wide) { if (typeof current !== "bigint") throw contractError(); integer = current; }
          else { if (typeof current !== "number" || !Number.isSafeInteger(current) || Object.is(current, -0)) throw contractError(); integer = BigInt(current); }
        } else { if (typeof current !== "bigint") throw contractError(); integer = current; }
        if (integer < BigInt(node.min) || integer > BigInt(node.max)) throw contractError();
        return wide ? integer : Number(integer);
      }
      case "string": if (typeof current !== "string" || !textValid(node, current)) throw contractError(); return current;
      case "boolean": if (typeof current !== "boolean") throw contractError(); return current;
    }
  }
  try { return visit(schema, value, 0); } catch { throw contractError(); }
}
