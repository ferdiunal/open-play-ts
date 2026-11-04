// SPEC-0197 S3c (CHG-0787 T23): the reference consumer page must build with esbuild and import nothing but the SDK entry and three.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const entry = resolve(root, 'examples/catalog-viewer/main.ts');
const ALLOWED_EXTERNAL = new Set([
  'three',
  'three/addons/loaders/GLTFLoader.js',
  'three/addons/controls/OrbitControls.js',
]);

async function bundle() {
  return build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    format: 'esm',
    platform: 'browser',
    logLevel: 'silent',
    alias: { '@open-play/sdk': resolve(root, 'src/index.ts'), '@ferdiunal/open-play-ts': resolve(root, 'src/index.ts') },
    external: ['three', 'three/addons/*'],
  });
}

test('the catalog viewer example bundles and imports only the SDK entry and three', async () => {
  const result = await bundle();
  const inputs = Object.keys(result.metafile.inputs).map((path) => relative(root, resolve(root, path)));
  const stray = inputs.filter((path) => !path.startsWith('examples/catalog-viewer/') && !path.startsWith('src/') && !path.startsWith('node_modules/lossless-json/'));
  assert.deepEqual(stray, [], 'only the example, the SDK sources and the SDK dependency may be bundled');
  assert.ok(inputs.includes('src/index.ts'), 'the SDK entry is imported');
  assert.ok(inputs.includes('src/catalog.ts'), 'the catalog surface comes with the SDK entry');

  const external = new Set();
  for (const input of Object.values(result.metafile.inputs)) {
    for (const imported of input.imports) if (imported.external) external.add(imported.path);
  }
  assert.ok(external.has('three'), 'three is imported');
  assert.ok(external.has('three/addons/loaders/GLTFLoader.js'), 'the GLTFLoader addon is imported');
  for (const path of external) assert.ok(ALLOWED_EXTERNAL.has(path), `unexpected external import ${path}`);
  assert.ok(![...external].some((path) => path.startsWith('node:')), 'no node builtin in a browser page');
});

test('the example reads the catalog with ETag polling and the sha-addressed glb URL', async () => {
  const source = await readFile(entry, 'utf8');
  assert.match(source, /await watchCatalogEntry(<[^>]+>)?\(/);
  assert.match(source, /catalog\.modelUrl\(/);
  assert.match(source, /setWithCredentials\(true\)/);
  assert.doesNotMatch(source, /innerHTML/, 'catalog text is rendered as text only');
});

test('index.html pins three r160 in an import map and loads the example as a module', async () => {
  const html = await readFile(resolve(root, 'examples/catalog-viewer/index.html'), 'utf8');
  assert.match(html, /<script type="importmap">/);
  assert.match(html, /three@0\.160\.0/);
  assert.match(html, /<script type="module" src="[^"]*main\.js"><\/script>/);
  assert.match(html, /<meta name="viewport"/);
});
