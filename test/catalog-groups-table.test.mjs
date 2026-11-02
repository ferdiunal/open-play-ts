// SPEC-0230 T12 (CHG-0830): the table field kind in the TypeScript SDK group decoder. The bodies come from the Rust golden file
// (contract/content-group-table-golden.json, a byte copy of Open Play's Rust golden, drift checked on the Open Play side).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { CrxError, ErrorKind } from '../dist/error.js';
import { decodePlayerGroupSnapshot, decodeServerGroupSnapshot } from '../dist/catalog-groups.js';

const golden = JSON.parse(await readFile(new URL('../contract/content-group-table-golden.json', import.meta.url), 'utf8'));
const isContract = (error) => error instanceof CrxError && error.kind === ErrorKind.Contract;
const snapshot = (name) => golden.snapshots.find((s) => s.name === name);
const withSeq = (text, seq) => text.replace(/^\{/, `{"seq":${seq},`);

const column = (key, kind, extra = {}) => ({ key, kind, label: key, required: false, unique: false, ...extra });
const levelColumn = column('level', 'integer', { min: 1, max: 99, scale: 0, required: true, unique: true });
const tableField = (columns, extra = {}) => ({ key: 'curve', kind: 'table', label: 'curve', required: false, list_column: false, min_rows: 0, max_rows: 20, columns, ...extra });
const body = (fields, rows, extra = {}) => JSON.stringify({ group: { key: 'g', name: 'G' }, fields, entries: [{ key: 'e', name: 'E', position: 0, values: { curve: rows } }], ...extra });

test('decodes_table_field_and_rows_from_the_golden_snapshot_for_both_audiences', () => {
  const c = snapshot('numeric_table_cells_and_rows_in_order');
  const player = decodePlayerGroupSnapshot(JSON.parse(c.expect.player_body));
  const server = decodeServerGroupSnapshot(JSON.parse(withSeq(c.expect.server_body, 3)));
  for (const view of [player, server]) {
    const curve = view.fields.find((f) => f.key === 'curve');
    assert.equal(curve.kind, 'table');
    assert.deepEqual(curve.columns.map((col) => [col.key, col.kind, col.required, col.unique]), [
      ['level', 'integer', true, true],
      ['damage', 'integer', false, false],
      ['element', 'select', false, false],
    ]);
    assert.equal(curve.minRows, 0);
    assert.equal(curve.maxRows, 20);
    const sword = view.entries.find((e) => e.key === 'sword');
    assert.equal(sword.values.curve.kind, 'table');
    // Row order is the wire order, and each row carries only the cells present on the wire.
    assert.deepEqual(sword.values.curve.value.map((row) => Object.keys(row).sort()), [['damage', 'element', 'level'], ['damage', 'level']]);
    assert.deepEqual(sword.values.curve.value[0].element, { kind: 'select', value: ['ice'] });
  }
  assert.equal('visibility' in player.fields[1], false);
  assert.equal(server.fields[1].visibility, 'player');
  assert.equal(server.fields[1].locked, false);
});

test('integer_and_percent_cells_are_bigint', () => {
  const fields = [tableField([levelColumn, column('rate', 'percent', { min_bp: 0, max_bp: 10000 })])];
  // A plain JSON.parse gives numbers; a lossless parse gives bigint (beyond 2^53). Both decode to bigint cells.
  const plain = decodePlayerGroupSnapshot(JSON.parse(body(fields, [{ level: 77, rate: 2500 }])));
  assert.deepEqual(plain.entries[0].values.curve.value[0].rate, { kind: 'percent', value: 2500n });
  assert.deepEqual(plain.entries[0].values.curve.value[0].level, { kind: 'integer', value: 77n });
  const raw = JSON.parse(body(fields, [{ level: 1 }]));
  raw.entries[0].values.curve[0].level = 9007199254740993n;
  const big = decodePlayerGroupSnapshot(raw).entries[0].values.curve.value[0].level;
  assert.equal(typeof big.value, 'bigint');
  assert.equal(big.value, 9007199254740993n);
});

test('reference_cell_decodes_to_group_key_and_select_cell_to_string_array', () => {
  const c = snapshot('reference_column_resolves_to_group_key_link');
  const view = decodePlayerGroupSnapshot(JSON.parse(c.expect.player_body));
  const loot = view.fields[0].columns.find((col) => col.key === 'loot');
  assert.deepEqual([loot.kind, loot.target], ['reference', 'builtin_item']);
  const [first, second] = view.entries[0].values.curve.value;
  assert.deepEqual(first.loot, { kind: 'reference', value: { group: 'builtin_item', key: 'iron_ore' } });
  assert.deepEqual(second.loot, first.loot);
  const text = body(
    [tableField([levelColumn, column('element', 'select', { options: [{ key: 'fire', label: 'Fire' }] })])],
    [{ level: 1, element: 'fire' }],
  );
  assert.deepEqual(decodePlayerGroupSnapshot(JSON.parse(text)).entries[0].values.curve.value[0].element, { kind: 'select', value: ['fire'] });
});

test('unknown_column_kind_is_skipped_with_its_cells', () => {
  const text = body(
    [tableField([levelColumn, column('hologram', 'hologram_v9', { depth: 3 })])],
    [{ level: 1, hologram: { anything: [1, 2, 3] } }, { level: 2 }],
  );
  const view = decodePlayerGroupSnapshot(JSON.parse(text));
  assert.deepEqual(view.fields[0].columns.map((col) => col.key), ['level']);
  assert.deepEqual(view.entries[0].values.curve.value.map((row) => Object.keys(row)), [['level'], ['level']]);
});

test('table_with_no_known_columns_is_skipped_entirely', () => {
  const text = body([tableField([column('hologram', 'hologram_v9')]), { key: 'power', kind: 'bool', label: 'p', required: false, list_column: false }], [{ hologram: 1 }]);
  const view = decodePlayerGroupSnapshot(JSON.parse(text));
  assert.deepEqual(view.fields.map((f) => f.key), ['power']);
  assert.deepEqual(Object.keys(view.entries[0].values), []);
});

test('rows_beyond_100_are_truncated', () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({ level: (i % 99) + 1 }));
  const view = decodePlayerGroupSnapshot(JSON.parse(body([tableField([levelColumn])], rows)));
  assert.equal(view.entries[0].values.curve.value.length, 100);
  assert.deepEqual(view.entries[0].values.curve.value[99].level, { kind: 'integer', value: 1n });
});

test('unknown_visibility_is_never_treated_as_player', () => {
  for (const visibility of ['everyone', undefined, 'Player']) {
    const field = tableField([levelColumn], { locked: false, ...(visibility === undefined ? {} : { visibility }) });
    const view = decodeServerGroupSnapshot(JSON.parse(body([field], [{ level: 1 }], { seq: 1 })));
    assert.deepEqual(view.fields, [], String(visibility));
    assert.deepEqual(Object.keys(view.entries[0].values), [], String(visibility));
  }
});

test('wrong_cell_type_for_a_known_column_is_a_contract_error', () => {
  for (const [col, cell] of [
    [levelColumn, 'one'],
    [levelColumn, 1.5],
    [column('flag', 'bool'), 'yes'],
    [column('note', 'text', { max_chars: 10, multiline: false }), 7],
    [column('loot', 'reference', { target: 'builtin_item' }), 'iron_ore'],
    [column('element', 'select', { options: [] }), ['fire']],
  ]) {
    const text = body([tableField([col])], [{ [col.key]: cell }]);
    assert.throws(() => decodePlayerGroupSnapshot(JSON.parse(text)), isContract, `${col.kind}:${JSON.stringify(cell)}`);
  }
  // The rows container and each row have fixed shapes.
  for (const rows of [{ level: 1 }, [1], [[{ level: 1 }]], 'x']) {
    assert.throws(() => decodePlayerGroupSnapshot(JSON.parse(body([tableField([levelColumn])], rows))), isContract, JSON.stringify(rows));
  }
});

test('server_only_table_is_absent_from_the_player_decode', () => {
  const c = snapshot('server_only_table_absent_from_player_body');
  const player = decodePlayerGroupSnapshot(JSON.parse(c.expect.player_body));
  assert.deepEqual(player.fields.map((f) => f.key), ['curve']);
  assert.equal('secret_curve' in player.entries[0].values, false);
  const server = decodeServerGroupSnapshot(JSON.parse(withSeq(c.expect.server_body, 9)));
  assert.deepEqual(server.fields.map((f) => [f.key, f.visibility]), [['curve', 'player'], ['secret_curve', 'server']]);
  assert.equal(server.entries[0].values.secret_curve.value[0].damage.value, 7n);
  // Defensive: a server-only table that leaks into a player body is dropped with its values.
  const leaked = decodePlayerGroupSnapshot(JSON.parse(c.expect.server_body));
  assert.deepEqual(leaked.fields.map((f) => f.key), ['curve']);
  assert.equal('secret_curve' in leaked.entries[0].values, false);
});
