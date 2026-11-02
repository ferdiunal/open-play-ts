// SPEC-0222 T1.8 (CHG-0802 T13): the player store surface (`player.store.catalog` / `player.store.buy`) over the cookie session.
// Bodies mirror the Rust wire (`StoreVisibleCatalog`, `StorePlayerBuyResponse`); amounts are minor units and stay `bigint`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlayerClient } from '../dist/player.js';
import { CrxError, ErrorKind } from '../dist/error.js';
import { StoreBuyErrorCode, storeBuyErrorCode } from '../dist/store.js';

const env = '0192f3a0-0000-7000-8000-00000000e001';
const baseUrl = 'https://api.example.test';
const LISTING = '00000000-0000-4000-8000-0000000000b1';
const SHA = 'a'.repeat(64);
const MODEL_SHA = 'b'.repeat(64);
const isContract = (error) => error instanceof CrxError && error.kind === ErrorKind.Contract;

const sword = {
  id: LISTING,
  payment: { kind: 'currency', merchant_id: '00000000-0000-4000-8000-0000000000f1', item_definition_id: '00000000-0000-4000-8000-0000000000c1', price_currency_id: '00000000-0000-4000-8000-0000000000d1', price_amount: 125000 },
  remaining: null,
  version: 3,
  title: 'Süper Kılıç',
  description: 'Keskin',
  badge: 'sale',
  image_url: `/v1/assets/${SHA}?env=${env}`,
  thumbnail_url: `/v1/assets/${SHA}?env=${env}`,
  price: { currency_key: 'altin', currency_name: 'Altın', amount: 125000, display_decimals: 2, icon_url: `/v1/assets/${SHA}?env=${env}` },
  item: { key: 'kilic', name: 'Kılıç' },
  model: { id: '00000000-0000-4000-8000-0000000000aa', version: 1, glb: { url: `/v1/model-files/${MODEL_SHA}?env=${env}`, sha256: MODEL_SHA, byte_size: 1024 }, facts: { triangles: 100, bones: 0, clips: [] } },
  stock_remaining: 3,
};
const bare = { id: '00000000-0000-4000-8000-0000000000b2', payment: { kind: 'iap', iap_product_id: '00000000-0000-4000-8000-0000000000f3' }, remaining: 2 };
const catalogBody = (listings = [sword, bare]) => ({
  version: 9,
  pages: [{ id: '00000000-0000-4000-8000-0000000000a1', key: 'garaj', title: 'Garaj', description: 'Araçlar', banner_url: `/v1/assets/${SHA}?env=${env}`, listings }],
});

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
}
/** Records every request; `/v1/auth/csrf` issues `grant-N`; the store routes answer through `store`. */
function host(store) {
  const calls = [];
  let grants = 0;
  const fetch = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init.headers);
    const call = { url: String(url), path: u.pathname, search: u.search, method: init.method, headers, body: init.body === undefined ? undefined : JSON.parse(init.body), credentials: init.credentials };
    calls.push(call);
    if (u.pathname === '/v1/auth/csrf') return json({ token: `grant-${++grants}` });
    return store(call, calls.filter((c) => c.path !== '/v1/auth/csrf').length);
  };
  return { calls, client: createPlayerClient({ baseUrl, environmentId: env, fetch }) };
}
const buys = (calls) => calls.filter((call) => call.method === 'POST');

test('catalog_decodes_new_view_fields_and_makes_urls_absolute', async () => {
  const { client, calls } = host(() => json(catalogBody()));
  const catalog = await client.store.catalog();
  assert.equal(calls[0].path, '/v1/store/pages');
  assert.equal(calls[0].method, 'GET');
  assert.equal(calls[0].credentials, 'include');
  assert.equal(calls[0].headers.get('x-crx-env'), env);
  assert.equal(catalog.version, 9n);
  const [page] = catalog.pages;
  assert.equal(page.key, 'garaj');
  assert.equal(page.description, 'Araçlar');
  assert.equal(page.bannerUrl, `${baseUrl}/v1/assets/${SHA}?env=${env}`);
  const [first, second] = page.listings;
  assert.equal(first.id, LISTING);
  assert.equal(first.version, 3n);
  assert.equal(first.paymentKind, 'currency');
  assert.equal(first.title, 'Süper Kılıç');
  assert.equal(first.badge, 'sale');
  assert.equal(first.imageUrl, `${baseUrl}/v1/assets/${SHA}?env=${env}`);
  assert.equal(first.thumbnailUrl, `${baseUrl}/v1/assets/${SHA}?env=${env}`);
  assert.deepEqual(first.price, { currencyKey: 'altin', currencyName: 'Altın', amount: 125000n, displayDecimals: 2, iconUrl: `${baseUrl}/v1/assets/${SHA}?env=${env}` });
  assert.deepEqual(first.item, { key: 'kilic', name: 'Kılıç' });
  assert.equal(first.model.id, '00000000-0000-4000-8000-0000000000aa');
  assert.equal(first.stockRemaining, 3n);
  assert.equal(first.remaining, null);
  // A listing the server returns in the bare (additive-only) shape decodes with null rich fields.
  assert.equal(second.paymentKind, 'iap');
  assert.equal(second.version, null);
  assert.equal(second.title, null);
  assert.equal(second.imageUrl, null);
  assert.equal(second.price, null);
  assert.equal(second.item, null);
  assert.equal(second.model, null);
  assert.equal(second.stockRemaining, null);
  assert.equal(second.remaining, 2n);
  await client.dispose();
});

test('catalog_rejects_foreign_or_malformed_asset_urls_and_unknown_payment_kinds', async () => {
  for (const mutate of [
    (l) => ({ ...l, image_url: 'https://evil.example/x.png' }),
    (l) => ({ ...l, image_url: '//evil.example/x.png' }),
    (l) => ({ ...l, thumbnail_url: '/v1/assets/not-a-hash?env=x' }),
    (l) => ({ ...l, payment: { kind: 'barter' } }),
    (l) => ({ ...l, price: { ...l.price, display_decimals: 9 } }),
    (l) => ({ ...l, badge: 'huge' }),
  ]) {
    const { client } = host(() => json(catalogBody([mutate(sword)])));
    await assert.rejects(client.store.catalog(), isContract);
    await client.dispose();
  }
});

test('catalog_page_filter_query_is_encoded', async () => {
  const { client, calls } = host(() => json(catalogBody()));
  await client.store.catalog({ page: 'silah ci&x=1' });
  assert.equal(calls[0].path, '/v1/store/pages');
  assert.equal(calls[0].search, '?page=silah%20ci%26x%3D1');
  await assert.rejects(client.store.catalog({ page: '' }), isContract);
  await assert.rejects(client.store.catalog({ page: 'a\u0000b' }), isContract);
  await client.dispose();
});

test('amounts_are_bigint_and_never_float', async () => {
  const big = { ...sword, price: { ...sword.price, amount: 9007199254740993 } };
  const text = JSON.stringify(catalogBody([big])).replace('9007199254740992', '9007199254740993');
  const { client } = host(() => new Response(text, { status: 200, headers: { 'content-type': 'application/json' } }));
  const catalog = await client.store.catalog();
  assert.equal(catalog.pages[0].listings[0].price.amount, 9007199254740993n);
  assert.equal(typeof catalog.pages[0].listings[0].price.amount, 'bigint');
  assert.equal(typeof catalog.version, 'bigint');
  await client.dispose();
  const fractional = host(() => new Response(JSON.stringify(catalogBody([sword])).replace('"amount":125000', '"amount":1250.5'), { status: 200, headers: { 'content-type': 'application/json' } }));
  await assert.rejects(fractional.client.store.catalog(), isContract);
  await fractional.client.dispose();
});

const buyOk = { reservation_id: '00000000-0000-4000-8000-0000000000e1', payment_reference: '00000000-0000-4000-8000-0000000000e2', item_instance_ids: ['00000000-0000-4000-8000-0000000000e3'], balance_after: 4750000, replayed: false };

test('buy_sends_expected_version_quantity_csrf_and_credentials', async () => {
  const { client, calls } = host(() => json(buyOk));
  const result = await client.store.buy(LISTING, { expectedVersion: 3n, quantity: 2 });
  const [csrf, post] = calls;
  assert.equal(csrf.path, '/v1/auth/csrf');
  assert.equal(post.path, `/v1/player/store/listings/${LISTING}/buy`);
  assert.equal(post.method, 'POST');
  assert.equal(post.credentials, 'include');
  assert.equal(post.headers.get('x-csrf-token'), 'grant-1');
  assert.equal(post.headers.get('x-crx-env'), env);
  assert.equal(post.headers.get('content-type'), 'application/json');
  assert.match(post.headers.get('idempotency-key'), /^[0-9a-f-]{36}$/);
  assert.deepEqual(post.body, { quantity: 2, expected_version: 3 });
  assert.equal(post.body.player_id, undefined, 'the player comes from the session, never from the body');
  assert.deepEqual(result, { reservationId: buyOk.reservation_id, paymentReference: buyOk.payment_reference, itemInstanceIds: buyOk.item_instance_ids, balanceAfter: 4750000n, replayed: false });
  // Defaults: quantity 1; a caller-chosen key is passed through untouched.
  await client.store.buy(LISTING, { expectedVersion: 3, idempotencyKey: 'order-0001' });
  const second = buys(calls)[1];
  assert.deepEqual(second.body, { quantity: 1, expected_version: 3 });
  assert.equal(second.headers.get('idempotency-key'), 'order-0001');
  await client.dispose();
});

test('buy_validates_input_before_any_request', async () => {
  const { client, calls } = host(() => json(buyOk));
  for (const [id, options] of [
    ['not-a-uuid', { expectedVersion: 1 }],
    [LISTING, { expectedVersion: -1 }],
    [LISTING, { expectedVersion: 1.5 }],
    [LISTING, { expectedVersion: 1, quantity: 0 }],
    [LISTING, { expectedVersion: 1, quantity: 1.5 }],
    [LISTING, { expectedVersion: 1, idempotencyKey: '' }],
    [LISTING, { expectedVersion: 1, idempotencyKey: 'x'.repeat(201) }],
    [LISTING, {}],
  ]) {
    await assert.rejects(client.store.buy(id, options), isContract, JSON.stringify([id, options]));
  }
  assert.equal(calls.length, 0, 'nothing leaves the client for invalid input');
  await client.dispose();
});

test('buy_generates_key_once_and_reuses_it_on_retry', async () => {
  // First attempt: CSRF layer rejects (stale grant, no rotated token) → fresh grant and ONE resend, with the SAME key.
  const { client, calls } = host((call, n) => (n === 1 ? new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } }) : json(buyOk)));
  const result = await client.store.buy(LISTING, { expectedVersion: 3 });
  assert.equal(result.replayed, false);
  const posts = buys(calls);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].headers.get('idempotency-key'), posts[1].headers.get('idempotency-key'));
  assert.equal(posts[0].headers.get('x-csrf-token'), 'grant-1');
  assert.equal(posts[1].headers.get('x-csrf-token'), 'grant-2');
  // A separate call generates a separate key.
  await client.store.buy(LISTING, { expectedVersion: 3 });
  const third = buys(calls)[2];
  assert.notEqual(third.headers.get('idempotency-key'), posts[0].headers.get('idempotency-key'));
  await client.dispose();
});

test('typed_errors_map_each_code', async () => {
  const cases = [
    ['not_visible', 404, StoreBuyErrorCode.NotVisible],
    ['listing_changed', 409, StoreBuyErrorCode.ListingChanged],
    ['out_of_stock', 422, StoreBuyErrorCode.OutOfStock],
    ['limit_reached', 422, StoreBuyErrorCode.LimitReached],
    ['insufficient_funds', 422, StoreBuyErrorCode.InsufficientFunds],
    ['inventory_full', 422, StoreBuyErrorCode.InventoryFull],
  ];
  assert.deepEqual(Object.values(StoreBuyErrorCode).sort(), cases.map((c) => c[0]).sort());
  for (const [code, status, expected] of cases) {
    const { client } = host(() => json({ code, message: 'redacted' }, status));
    const error = await client.store.buy(LISTING, { expectedVersion: 1 }).then(() => null, (e) => e);
    assert.ok(error instanceof CrxError, code);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.equal(storeBuyErrorCode(error), expected);
    await client.dispose();
  }
});

test('unknown_error_code_stays_generic_crx_error', async () => {
  const { client } = host(() => json({ code: 'brand_new_reason', message: 'x' }, 422));
  const error = await client.store.buy(LISTING, { expectedVersion: 1 }).then(() => null, (e) => e);
  assert.ok(error instanceof CrxError);
  assert.equal(error.status, 422);
  assert.equal(error.code, 'brand_new_reason');
  assert.equal(storeBuyErrorCode(error), null);
  assert.equal(storeBuyErrorCode(new Error('x')), null);
  assert.equal(storeBuyErrorCode(null), null);
  await client.dispose();
});
