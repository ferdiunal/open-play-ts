import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const esbuild = join(root, 'node_modules', '.bin', 'esbuild');
const budget = 100 * 1024;
const entries = ['dist/player.js', 'dist/realtime.js', 'dist/multiplayer.js'];
const temporary = await mkdtemp(join(tmpdir(), 'open-play-sdk-bundle-'));

try {
  const results = [];
  for (const entry of entries) {
    const output = join(temporary, entry.replaceAll('/', '-'));
    const metafile = `${output}.meta.json`;
    execFileSync(esbuild, [
      entry,
      '--bundle',
      '--format=esm',
      '--platform=browser',
      '--minify',
      `--outfile=${output}`,
      `--metafile=${metafile}`,
      '--log-level=error',
    ], { cwd: root, stdio: 'inherit' });

    const bundle = await readFile(output);
    const metadata = JSON.parse(await readFile(metafile, 'utf8'));
    const inputs = Object.keys(metadata.inputs);
    if (inputs.some((input) => /(?:^|\/)(?:cli|codegen|server)\.js$/.test(input))) {
      throw new Error(`${entry}: Node-only CLI/codegen/server module reached browser bundle`);
    }
    const source = bundle.toString('utf8');
    if (/node:|\b(?:require|process|Buffer)\b/.test(source)) {
      throw new Error(`${entry}: browser bundle contains a Node runtime reference`);
    }
    const gzipBytes = gzipSync(bundle, { level: 9 }).byteLength;
    if (gzipBytes > budget) {
      throw new Error(`${entry}: gzip ${gzipBytes} B exceeds ${budget} B budget`);
    }
    results.push({ entry, bytes: bundle.byteLength, gzipBytes, inputs: inputs.length });
  }
  console.log(JSON.stringify({ status: 'PASS', budgetBytes: budget, entries: results }));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
