import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
  return result;
}

test('packed SDK installs offline, resolves every export and stays SSR-safe', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'open-play-sdk-package-'));
  const packDir = join(temporary, 'pack');
  const installDir = join(temporary, 'install');
  await mkdir(packDir);
  await mkdir(installDir);
  try {
    run('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir], root);
    const packageVersion = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
    const tarball = join(packDir, `ferdiunal-open-play-ts-${packageVersion}.tgz`);
    await access(tarball);
    run('npm', [
      'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
      '--prefix', installDir, tarball,
    ], root);

    const packageRoot = join(installDir, 'node_modules', '@ferdiunal', 'open-play-ts');
    const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    assert.equal(manifest.sideEffects, false);
    assert.deepEqual(Object.keys(manifest.exports).sort(), ['.', './browser', './codegen', './game', './multiplayer', './player', './realtime', './server']);
    await assert.rejects(access(join(packageRoot, 'test')));
    assert.match(await readFile(join(packageRoot, 'THIRD-PARTY-NOTICES.md'), 'utf8'), /MIT License/);

    const probe = [
      "const names=['@ferdiunal/open-play-ts','@ferdiunal/open-play-ts/player','@ferdiunal/open-play-ts/realtime','@ferdiunal/open-play-ts/game','@ferdiunal/open-play-ts/browser','@ferdiunal/open-play-ts/codegen','@ferdiunal/open-play-ts/multiplayer','@ferdiunal/open-play-ts/server'];",
      'for (const name of names) { const module = await import(name); if (!module) throw new Error(name); }',
      "const root = await import('@ferdiunal/open-play-ts');",
      "for (const name of ['RealtimeClient','RealtimeAckStatus','RealtimeErrorCode','RealtimeClientErrorCode','REALTIME_PROTOCOL_VERSION','MAX_REALTIME_BUFFER_BYTES']) { if (!(name in root)) throw new Error(`missing root realtime export: ${name}`); }",
      "const { createPlayerClient } = await import('@ferdiunal/open-play-ts/player');",
      "if ('window' in globalThis) throw new Error('SSR window leaked');",
      "const client = createPlayerClient({ baseUrl: 'https://api.example.test', environmentId: '00000000-0000-0000-0000-000000000001', fetch: async () => new Response(null, { status: 204 }) });",
      'await client.dispose();',
    ].join('\n');
    run(process.execPath, ['--input-type=module', '--eval', probe], installDir);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test('SDK browser entry graph excludes Node-only CLI/codegen modules and builtins', async () => {
  const packageRoot = resolve(root, 'dist');
  const seen = new Set();
  const pending = ['index.js', 'player.js', 'realtime.js', 'browser.js', 'game.js', 'multiplayer.js'];
  const importPattern = /(?:from\s*|import\s*\()(['"])([^'"]+)\1/g;
  while (pending.length > 0) {
    const relative = pending.pop();
    if (seen.has(relative)) continue;
    seen.add(relative);
    const source = await readFile(join(packageRoot, relative), 'utf8');
    assert.doesNotMatch(source, /\bnode:/);
    for (const match of source.matchAll(importPattern)) {
      const specifier = match[2];
      if (!specifier.startsWith('.')) continue;
      const child = resolve(packageRoot, dirname(relative), specifier);
      assert.ok(child.startsWith(`${packageRoot}/`));
      const childRelative = child.slice(packageRoot.length + 1).endsWith('.js')
        ? child.slice(packageRoot.length + 1)
        : `${child.slice(packageRoot.length + 1)}.js`;
      assert.doesNotMatch(childRelative, /(?:^|\/)(?:cli|codegen|server)\.js$/);
      pending.push(childRelative);
    }
  }
  assert.ok(seen.size >= 8, `unexpectedly small browser graph: ${seen.size}`);
});
