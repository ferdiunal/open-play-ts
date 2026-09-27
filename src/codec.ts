/** Pinli modellerin kayıpsız encode/decode yüzeyi; transport ve CLI ortak. */
import type { Models } from "./generated/models.js";
import { schemas } from "./generated/schemas.js";
import { parseJson, stringifyJson } from "./json.js";
import { transform } from "./runtime.js";
import { contractError } from "./error.js";
/** Typed model → JSON sayı biçimini koruyan string; uyuşmazlık CrxError. */
export function encodeModel<K extends keyof Models>(name: K, value: Models[K]): string {
  if (!Object.hasOwn(schemas, name) || !schemas[name]) throw contractError();
  return stringifyJson(transform(schemas[name], value, schemas, "write"));
}
/** JSON → required/null/enum/genişlik doğrulanmış model; ham hata sızdırmaz. */
export function decodeModel<K extends keyof Models>(name: K, text: string): Models[K] {
  if (!Object.hasOwn(schemas, name) || !schemas[name]) throw contractError();
  return transform(schemas[name], parseJson(text), schemas, "read") as Models[K];
}
