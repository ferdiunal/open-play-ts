/** Kayıpsız JSON: tamsayı token'ları bigint, ondalıklar LosslessNumber. */
import { LosslessNumber } from "lossless-json";
import { contractError } from "./error.js";
export { LosslessNumber };
/** Bilerek dinamik serde_json::Value; number girdisi yalnız güvenli tamsayı. */
export type JsonValue = null | boolean | string | number | bigint | LosslessNumber | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue };
const INTEGER = /^-?(?:0|[1-9][0-9]*)$/;
const JSON_NUMBER = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;
const MAX_DEPTH = 96;
const MAX_NODES = 200_000;
const MIN_INTEGER = -(1n << 63n);
const MAX_INTEGER = (1n << 64n) - 1n;

/** Yalnız kendi data property'lerini okur; getter/toJSON çalıştırmaz. */
export function dataRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw contractError();
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) throw contractError();
  if (Object.getOwnPropertySymbols(value).length) throw contractError();
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!("value" in descriptor) || !descriptor.enumerable) throw contractError();
    result[key] = descriptor.value as unknown;
  }
  return result;
}
/** Güvenli kopya: cycle/accessor/unsafe integer dürüst reddir; ham hata sızmaz. */
export function copyJson(value: unknown, parsed = false): JsonValue {
  let visited = 0;
  const ancestors = new Set<object>();
  function visit(current: unknown, depth: number): JsonValue {
    if (++visited > MAX_NODES || depth > MAX_DEPTH) throw contractError();
    if (current === null || typeof current === "boolean" || typeof current === "string") return current;
    if (typeof current === "bigint") {
      if (current < MIN_INTEGER || current > MAX_INTEGER) throw contractError(); return current;
    }
    if (typeof current === "number") {
      if (!Number.isSafeInteger(current) || Object.is(current, -0)) throw contractError(); return current;
    }
    if (current instanceof LosslessNumber) {
      const token: unknown = Object.getOwnPropertyDescriptor(current, "value")?.value;
      if (typeof token !== "string" || token.length > 1024 || !JSON_NUMBER.test(token)) throw contractError();
      if (INTEGER.test(token) && token !== "-0") {
        const integer = BigInt(token);
        if (integer < MIN_INTEGER || integer > MAX_INTEGER) throw contractError();
        return parsed ? integer : new LosslessNumber(token);
      }
      return new LosslessNumber(token);
    }
    if (typeof current !== "object" || ancestors.has(current)) throw contractError();
    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        if (Object.getOwnPropertySymbols(current).length || Object.keys(current).length !== current.length) throw contractError();
        const result: JsonValue[] = [];
        for (let index = 0; index < current.length; index++) {
          const d = Object.getOwnPropertyDescriptor(current, String(index));
          if (!d || !("value" in d)) throw contractError(); result.push(visit(d.value as unknown, depth + 1));
        }
        return result;
      }
      const result: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
      for (const [key, child] of Object.entries(dataRecord(current))) result[key] = visit(child, depth + 1);
      return result;
    } finally { ancestors.delete(current); }
  }
  try { return visit(value, 0); } catch { throw contractError(); }
}
/** RFC 8259 nesneleri null-prototype kurar; anahtarlar setter veya kod değildir. */
function parseDocument(text: string): JsonValue {
  let cursor = 0; let nodes = 0;
  function whitespace(): void {
    while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t" || text[cursor] === "\r" || text[cursor] === "\n")) cursor++;
  }
  function stringToken(): string {
    if (text[cursor] !== '"') throw contractError();
    const start = cursor++;
    while (cursor < text.length) {
      const char = text[cursor++];
      if (char === "\\") cursor++;
      else if (char === '"') {
        // Yalnız string çözülür: native JSON.parse'a asla sayı/nesne verilmez.
        const value: unknown = JSON.parse(text.slice(start, cursor));
        if (typeof value !== "string") throw contractError();
        return value;
      }
    }
    throw contractError();
  }
  function value(depth: number): JsonValue {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw contractError();
    whitespace();
    const first = text[cursor];
    if (first === '"') return stringToken();
    if (first === "{") {
      cursor++; whitespace();
      const record: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>;
      if (text[cursor] === "}") { cursor++; return record; }
      while (cursor < text.length) {
        const key = stringToken();
        if (Object.hasOwn(record, key)) throw contractError();
        whitespace();
        if (text[cursor++] !== ":") throw contractError();
        record[key] = value(depth + 1); whitespace();
        const next = text[cursor++];
        if (next === "}") return record;
        if (next !== ",") throw contractError();
        whitespace();
      }
      throw contractError();
    }
    if (first === "[") {
      cursor++; whitespace();
      const array: JsonValue[] = [];
      if (text[cursor] === "]") { cursor++; return array; }
      while (cursor < text.length) {
        array.push(value(depth + 1)); whitespace();
        const next = text[cursor++];
        if (next === "]") return array;
        if (next !== ",") throw contractError();
      }
      throw contractError();
    }
    for (const [keyword, result] of [["true", true], ["false", false], ["null", null]] as const) {
      if (text.startsWith(keyword, cursor)) { cursor += keyword.length; return result; }
    }
    const start = cursor;
    while (cursor < text.length && /[0-9eE.+-]/.test(text[cursor] as string)) {
      if (++cursor - start > 1024) throw contractError();
    }
    const token = text.slice(start, cursor);
    if (!JSON_NUMBER.test(token)) throw contractError();
    return new LosslessNumber(token);
  }
  const result = value(0); whitespace();
  if (cursor !== text.length) throw contractError();
  return result;
}
/** UTF-8 JSON'u yuvarlamadan okur; bozuk JSON/boyut/derinlikte CrxError. */
export function parseJson(text: string, maxBytes = 2_097_152): JsonValue {
  try {
    if (typeof text !== "string" || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || new TextEncoder().encode(text).byteLength > maxBytes) throw contractError();
    return copyJson(parseDocument(text), true);
  } catch { throw contractError(); }
}
/** Yalnız copyJson çıktısı; toJSON/duck-typed sayı işaretçileri hiçbir zaman çağrılmaz. */
function emit(value: JsonValue, sorted: boolean): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "bigint" || typeof value === "number") return value.toString();
  if (typeof value === "string") return JSON.stringify(value);
  if (value instanceof LosslessNumber) {
    const token: unknown = Object.getOwnPropertyDescriptor(value, "value")?.value;
    if (typeof token !== "string" || !JSON_NUMBER.test(token)) throw contractError();
    return token;
  }
  if (Array.isArray(value)) return '[' + value.map((child: JsonValue) => emit(child, sorted)).join(',') + ']';
  const record = value as { readonly [key: string]: JsonValue };
  const keys = sorted ? Object.keys(record).sort() : Object.keys(record);
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + emit(record[key] as JsonValue, sorted)).join(',') + '}';
}
/** JSON sayıları string'e çevirmez; accessor/unsafe number/forged marker çalıştırılmaz. */
export function stringifyJson(value: JsonValue): string {
  try { return emit(copyJson(value), false); } catch { throw contractError(); }
}
/** Şema pin'i: sayısal görünenler dahil anahtarlar leksikografik, sayı metni kayıpsız. */
export function canonicalJson(value: JsonValue): string {
  try { return emit(copyJson(value), true); } catch { throw contractError(); }
}
