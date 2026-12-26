// The player-session actions (`player.inventory`, `player.items`, `player.merchants`, `player.characters`) over the cookie session + CSRF lane.
// Bodies mirror the Rust wire (`InventoryMutationResponse`, `ItemMutationResponse`, `MerchantTradeResponse`, `CharacterResponse`); counts stay `bigint`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerClient } from '../dist/player.js';
import { CrxError, ErrorKind } from '../dist/error.js';

const env = '0192f3a0-0000-7000-8000-00000000e001';
const baseUrl = 'https://api.example.test';
const ITEM = '00000000-0000-4000-8000-0000000000b1';
const ITEM2 = '00000000-0000-4000-8000-0000000000b2';
const INV = '00000000-0000-4000-8000-0000000000c1';
const DEF = '00000000-0000-4000-8000-0000000000d1';
const isContract = (error) => error instanceof CrxError && error.kind === ErrorKind.Contract;

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}
/** Records every request; `/v1/auth/csrf` issues `grant-N`; the action routes answer through `answer`. */
function host(answer) {
  const calls = [];
  let grants = 0;
  const fetch = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init.headers);
    const call = { path: u.pathname, method: init.method, headers, body: init.body === undefined ? undefined : JSON.parse(init.body), credentials: init.credentials };
    calls.push(call);
    if (u.pathname === '/v1/auth/csrf') return json({ token: `grant-${++grants}` });
    return answer(call, calls.filter((c) => c.path !== '/v1/auth/csrf').length);
  };
  return { calls, client: createPlayerClient({ baseUrl, environmentId: env, fetch }) };
}
const posts = (calls) => calls.filter((call) => call.method === 'POST');

const inventoryBody = (replayed = false) => ({
  inventory: { id: INV, owner_type: 'player', owner_id: ITEM, capacity: 32, version: 4, created_at: '2026-11-04T00:00:00Z', updated_at: '2026-11-04T00:00:00Z' },
  slots: [{ slot_idx: 0, item_instance_id: ITEM, created_at: '2026-11-04T00:00:00Z' }, { slot_idx: 5, item_instance_id: ITEM2, created_at: '2026-11-04T00:00:00Z' }],
  event: { type: 'item_moved' },
  replayed,
});

test('inventory_actions_post_the_right_path_body_csrf_and_a_generated_key', async () => {
  const { client, calls } = host(() => json(inventoryBody()));
  const moved = await client.inventory.move(ITEM, 5);
  const post = posts(calls)[0];
  assert.equal(post.path, '/v1/player/inventory/move');
  assert.equal(post.credentials, 'include');
  assert.equal(post.headers.get('x-csrf-token'), 'grant-1');
  assert.equal(post.headers.get('x-crx-env'), env);
  assert.match(post.headers.get('idempotency-key'), /^[0-9a-f-]{36}$/);
  assert.deepEqual(post.body, { item_instance_id: ITEM, to_slot: 5 });
  assert.equal(post.body.player_id, undefined, 'the player comes from the session, never from the body');
  assert.equal(post.body.owner, undefined);
  assert.deepEqual(moved, { inventoryId: INV, version: 4n, slots: [{ slot: 0, itemInstanceId: ITEM }, { slot: 5, itemInstanceId: ITEM2 }], replayed: false });

  await client.inventory.equip(ITEM, 1);
  await client.inventory.unequip(ITEM, 2, { idempotencyKey: 'unequip-0001', ifMatch: 4n });
  await client.inventory.stack(ITEM, ITEM2);
  const [, equip, unequip, stack] = posts(calls);
  assert.equal(equip.path, '/v1/player/inventory/equip');
  assert.deepEqual(equip.body, { item_instance_id: ITEM, to_slot: 1 });
  assert.equal(unequip.path, '/v1/player/inventory/unequip');
  assert.equal(unequip.headers.get('idempotency-key'), 'unequip-0001');
  assert.equal(unequip.headers.get('if-match'), '4');
  assert.equal(stack.path, '/v1/player/inventory/stack');
  assert.deepEqual(stack.body, { from_instance_id: ITEM, to_instance_id: ITEM2 });
  assert.equal(stack.headers.get('if-match'), null);
  await client.dispose();
});

test('consume_decodes_the_remaining_instance_and_a_used_up_stack', async () => {
  const instance = { id: ITEM, definition_id: DEF, definition_version: 3, owner_type: 'player', owner_id: ITEM2, quantity: 10, metadata: {}, version: 7, created_event_id: null, created_at: 'x', updated_at: 'y' };
  const { client, calls } = host((call, n) => json({ instance: n === 1 ? instance : null, event: { type: 'item_consumed' }, replayed: n === 2 }));
  const first = await client.items.consume(ITEM, 2);
  const post = posts(calls)[0];
  assert.equal(post.path, `/v1/player/items/${ITEM}/consume`);
  assert.deepEqual(post.body, { amount: 2 });
  assert.deepEqual(first, { instance: { id: ITEM, definitionId: DEF, quantity: 10n, version: 7n }, replayed: false });
  const second = await client.items.consume(ITEM, 10n, { idempotencyKey: 'c-2' });
  assert.deepEqual(second, { instance: null, replayed: true });
  await client.dispose();
});

test('merchant_buy_and_sell_encode_the_key_and_decode_bigint_balances', async () => {
  const trade = { event: { type: 'merchant_purchase' }, wallet_balance: 900, wallet_version: 3, inventory_id: INV, inventory_version: 2, replayed: false };
  const { client, calls } = host(() => json(trade));
  const bought = await client.merchants.buy('demirci usta', { itemKey: 'kilic', currencyKey: 'altin', quantity: 2 });
  const sold = await client.merchants.sell('demirci usta', { itemInstanceId: ITEM, currencyKey: 'altin' });
  const [buy, sell] = posts(calls);
  assert.equal(buy.path, '/v1/player/merchants/demirci%20usta/buy');
  assert.deepEqual(buy.body, { item_key: 'kilic', currency_key: 'altin', quantity: 2 });
  assert.equal(sell.path, '/v1/player/merchants/demirci%20usta/sell');
  assert.deepEqual(sell.body, { item_instance_id: ITEM, currency_key: 'altin' });
  assert.equal(buy.body.player_id, undefined);
  assert.deepEqual(bought, { walletBalance: 900n, walletVersion: 3n, inventoryId: INV, inventoryVersion: 2n, replayed: false });
  assert.equal(sold.walletBalance, 900n);
  await client.dispose();
});

test('character_create_sends_only_what_the_game_chose', async () => {
  const character = { id: ITEM, definition: 'savasci', definition_version: 2, external_id: null, version: 0, level: 1, state: { attributes: { strength: 10 } }, created_at: '2026-11-04T00:00:00Z' };
  const { client, calls } = host(() => json(character, 201));
  const created = await client.characters.create({ definition: 'savasci' });
  assert.deepEqual(posts(calls)[0].body, { definition: 'savasci' });
  assert.equal(posts(calls)[0].path, '/v1/player/characters');
  assert.equal(created.id, ITEM);
  assert.equal(created.definition, 'savasci');
  assert.equal(created.definitionVersion, 2n);
  assert.equal(created.version, 0n);
  assert.equal(created.level, 1);
  assert.equal(created.state.attributes.strength, 10n, 'the state is returned exactly as the server sent it (integers are bigint)');
  assert.equal(created.createdAt, '2026-11-04T00:00:00Z');
  await client.characters.create({ definition: 'savasci', allocation: { strength: 3 }, custom: { avatar: 'a1' } });
  assert.deepEqual(posts(calls)[1].body, { definition: 'savasci', allocation: { strength: 3 }, custom: { avatar: 'a1' } });
  await client.dispose();
});

test('actions_validate_input_before_any_request', async () => {
  const { client, calls } = host(() => json(inventoryBody()));
  const cases = [
    () => client.inventory.move('nope', 1),
    () => client.inventory.move(ITEM, -1),
    () => client.inventory.move(ITEM, 1.5),
    () => client.inventory.move(ITEM, 2 ** 31),
    () => client.inventory.stack(ITEM, 'nope'),
    () => client.inventory.equip(ITEM, 0, { idempotencyKey: '' }),
    () => client.inventory.equip(ITEM, 0, { idempotencyKey: 'x'.repeat(129) }),
    () => client.inventory.unequip(ITEM, 0, { ifMatch: -1 }),
    () => client.items.consume(ITEM, 0),
    () => client.items.consume(ITEM, 1.5),
    () => client.items.consume('nope', 1),
    () => client.merchants.buy('', { itemKey: 'k', currencyKey: 'g', quantity: 1 }),
    () => client.merchants.buy('a/b', { itemKey: 'k', currencyKey: 'g', quantity: 1 }),
    () => client.merchants.buy('m', { itemKey: 'k', currencyKey: 'g', quantity: 0 }),
    () => client.merchants.buy('m', { itemKey: '', currencyKey: 'g', quantity: 1 }),
    () => client.merchants.sell('m', { itemInstanceId: 'nope', currencyKey: 'g' }),
    () => client.merchants.sell('m', { itemInstanceId: ITEM, currencyKey: '' }),
    () => client.characters.create({ definition: '' }),
    () => client.characters.create({ definition: 'd', allocation: { strength: 1.5 } }),
  ];
  for (const [index, run] of cases.entries()) {
    await assert.rejects(run(), isContract, `case ${index}`);
  }
  assert.equal(calls.length, 0, 'nothing leaves the client for invalid input');
  await client.dispose();
});

test('the_generated_key_is_reused_on_a_csrf_resend', async () => {
  const { client, calls } = host((call, n) => (n === 1 ? new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } }) : json(inventoryBody(true))));
  const result = await client.inventory.move(ITEM, 5);
  assert.equal(result.replayed, true);
  const sent = posts(calls);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].headers.get('idempotency-key'), sent[1].headers.get('idempotency-key'));
  assert.equal(sent[0].headers.get('x-csrf-token'), 'grant-1');
  assert.equal(sent[1].headers.get('x-csrf-token'), 'grant-2');
  await client.dispose();
});

test('an_item_that_is_not_yours_is_a_404_crx_error_and_a_bad_body_is_a_contract_error', async () => {
  const missing = host(() => new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } }));
  const error = await missing.client.items.consume(ITEM, 1).then(() => null, (e) => e);
  assert.ok(error instanceof CrxError);
  assert.equal(error.status, 404);
  await missing.client.dispose();

  const broken = host(() => json({ inventory: { id: 'not-a-uuid', version: 1 }, slots: [], replayed: false }));
  await assert.rejects(broken.client.inventory.move(ITEM, 1), isContract);
  await broken.client.dispose();
});
