#!/usr/bin/env node
/** crx types generate: local/pinli input, create-only output; network/latest yoktur. */
import { constants } from "node:fs";
import { open, realpath, lstat } from "node:fs/promises";
import { dirname, resolve, basename } from "node:path";
import { generatePluginBinding, generateTypes } from "./codegen.js";
import { CrxError, ErrorKind } from "./error.js";
const HELP = 'crx types generate --input definition.json --version 1 --schema-sha256 HEX --output types.ts [--package-name NAME] [--check]\ncrx plugins generate --input artifact.json --schema-sha256 HEX --output binding.ts [--package-name NAME] [--check]\n';
async function safePath(raw: string): Promise<string> {
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) throw new CrxError(ErrorKind.Codegen);
  const absolute = resolve(raw);
  if (await realpath(dirname(absolute)) !== dirname(absolute)) throw new CrxError(ErrorKind.Codegen);
  return absolute;
}
async function boundedRead(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 2_097_152) throw new CrxError(ErrorKind.Codegen);
    const bytes = Buffer.alloc(2_097_153);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (!bytesRead) break; offset += bytesRead;
    }
    if (offset > 2_097_152) throw new CrxError(ErrorKind.Codegen);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset));
  } finally { await handle.close(); }
}
function parseFlags(args: readonly string[], start: number, allowed: readonly string[]): { readonly flags: Map<string, string>; readonly check: boolean } {
  const flags = new Map<string, string>();
  let check = false;
  for (let index = start; index < args.length; index++) {
    const key = args[index];
    if (key === "--check") { if (check) throw new CrxError(ErrorKind.Codegen); check = true; continue; }
    if (!key || !allowed.includes(key) || flags.has(key)) throw new CrxError(ErrorKind.Codegen);
    const value = args[++index];
    if (!value || value.startsWith("--")) throw new CrxError(ErrorKind.Codegen);
    flags.set(key, value);
  }
  return { flags, check };
}
async function writeGenerated(output: string, source: string, check: boolean, success: string): Promise<void> {
  if (check) {
    const metadata = await lstat(output);
    if (!metadata.isFile() || metadata.isSymbolicLink() || await boundedRead(output) !== source) throw new CrxError(ErrorKind.Codegen);
    process.stdout.write(`${success} CHECK PASS\n`);
    return;
  }
  const handle = await open(output, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(source, "utf8"); await handle.sync(); }
  finally { await handle.close(); }
  process.stdout.write(`${success} GENERATE PASS\n`);
}
/** `--package-name` varsa generator seçeneğine çevirir; yoksa yayımlanan paket adı kullanılır. */
function packageOption(flags: ReadonlyMap<string, string>): { readonly packageName?: string } {
  const name = flags.get("--package-name");
  return name === undefined ? {} : { packageName: name };
}
async function generateTypesCommand(args: readonly string[]): Promise<number> {
  const { flags, check } = parseFlags(args, 2, ["--input", "--version", "--schema-sha256", "--output", "--package-name"]);
  if (!["--input", "--version", "--schema-sha256", "--output"].every((key) => flags.has(key))) throw new CrxError(ErrorKind.Codegen);
  const version = flags.get("--version") as string;
  if (!/^[1-9][0-9]{0,18}$/.test(version)) throw new CrxError(ErrorKind.Codegen);
  const input = await safePath(flags.get("--input") as string);
  const output = await safePath(flags.get("--output") as string);
  if (input === output || !basename(output).endsWith(".ts")) throw new CrxError(ErrorKind.Codegen);
  const result = generateTypes({ definitionJson: await boundedRead(input), expectedVersion: BigInt(version), expectedSchemaSha256: flags.get("--schema-sha256") as string, ...packageOption(flags) });
  await writeGenerated(output, result.source, check, "CRX TYPES");
  return 0;
}
async function generatePluginCommand(args: readonly string[]): Promise<number> {
  const { flags, check } = parseFlags(args, 2, ["--input", "--schema-sha256", "--output", "--package-name"]);
  if (!["--input", "--schema-sha256", "--output"].every((key) => flags.has(key)) || !/^[a-f0-9]{64}$/.test(flags.get("--schema-sha256") as string)) throw new CrxError(ErrorKind.Codegen);
  const input = await safePath(flags.get("--input") as string);
  const output = await safePath(flags.get("--output") as string);
  if (input === output || !basename(output).endsWith(".ts")) throw new CrxError(ErrorKind.Codegen);
  const result = generatePluginBinding({ artifactJson: await boundedRead(input), expectedSchemaSha256: flags.get("--schema-sha256") as string, ...packageOption(flags) });
  await writeGenerated(output, result.source, check, "CRX PLUGINS");
  return 0;
}
async function main(args: readonly string[]): Promise<number> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) { process.stdout.write(HELP); return 0; }
  if (args[0] === "types" && args[1] === "generate") return generateTypesCommand(args);
  if (args[0] === "plugins" && args[1] === "generate") return generatePluginCommand(args);
  throw new CrxError(ErrorKind.Codegen);
}
main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch(() => {
  // fs/parse hata metni path, credential veya definition içeriği sızdırabilir.
  process.stderr.write('CRX TYPES FAIL: input/version/hash/output reddedildi; --help kullanın.\n'); process.exitCode = 1;
});
