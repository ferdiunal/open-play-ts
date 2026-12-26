/**
 * Player-session actions: a signed-in player changes only their own items, trades with merchants with their own wallet, and creates their own character.
 *
 * **Why it exists:** A game client holds no server key. These calls run with the cookie session and the CSRF lane, so the server takes the player
 * identity from the session: no request carries a player or owner field, and an item that does not belong to the session player answers `404`
 * without changing anything. Player-to-player transfers and trades are not part of this surface (they stay on the game server).
 * **Scope:** typed results, strict decoders and `createPlayerActions`, which backs `PlayerClient.inventory`, `.items`, `.merchants` and `.characters`.
 * **Contract:** every call sends an `Idempotency-Key`. When you do not pass one the SDK generates ONE key per call and reuses it when the CSRF grant
 * is re-sent; the same key with the same input has one effect on the server (`replayed: true`). Counts and amounts are `bigint`; there is no float.
 */
import { contractError } from "./error.js";
import { asIdempotencyKey, newIdempotencyKey } from "./ids.js";
import { dataRecord, type JsonValue } from "./json.js";

/** Options shared by every player action. */
export interface PlayerActionOptions {
  /** Key that makes the call safe to repeat (1-128 safe characters). Omit it to let the SDK generate one per call. */ readonly idempotencyKey?: string;
  /** Cancels the call. */ readonly signal?: AbortSignal;
  /** Total time limit in milliseconds. */ readonly timeoutMs?: number;
}
/** Options for actions that accept an optimistic version check. */
export interface PlayerVersionedActionOptions extends PlayerActionOptions {
  /** Version you last read (`If-Match`); a mismatch is `409` and nothing changes. */ readonly ifMatch?: bigint | number;
}

/** One occupied inventory slot. */
export interface InventorySlot {
  /** Slot index (0-based). */ readonly slot: number;
  /** Item instance placed in the slot. */ readonly itemInstanceId: string;
}
/** Result of an inventory change. */
export interface InventoryChange {
  /** Inventory id. */ readonly inventoryId: string;
  /** Inventory version after the change (use it as `ifMatch` next time). */ readonly version: bigint;
  /** Occupied slots after the change. */ readonly slots: readonly InventorySlot[];
  /** `true` when the server replayed an earlier identical call instead of applying it again. */ readonly replayed: boolean;
}
/** Item instance after a consume. */
export interface PlayerItemInstance {
  /** Instance id. */ readonly id: string;
  /** Definition id. */ readonly definitionId: string;
  /** Quantity left. */ readonly quantity: bigint;
  /** Instance version. */ readonly version: bigint;
}
/** Result of consuming part of a stack. */
export interface ItemConsumed {
  /** The instance after the change; `null` when the whole stack was used up. */ readonly instance: PlayerItemInstance | null;
  /** `true` when the server replayed an earlier identical call. */ readonly replayed: boolean;
}
/** Result of a merchant buy or sell. */
export interface MerchantTrade {
  /** Wallet balance after the trade (minor units). */ readonly walletBalance: bigint;
  /** Wallet version after the trade. */ readonly walletVersion: bigint;
  /** Inventory id. */ readonly inventoryId: string;
  /** Inventory version after the trade. */ readonly inventoryVersion: bigint;
  /** `true` when the server replayed an earlier identical call. */ readonly replayed: boolean;
}
/** A character the player created for themselves. */
export interface PlayerCharacter {
  /** Character id. */ readonly id: string;
  /** Definition key. */ readonly definition: string;
  /** Definition version the character is pinned to. */ readonly definitionVersion: bigint;
  /** Character version (starts at 0). */ readonly version: bigint;
  /** Derived level; `null` when the definition has no progression. */ readonly level: number | null;
  /** Current state exactly as the server returns it. */ readonly state: JsonValue;
  /** Creation time (RFC 3339). */ readonly createdAt: string;
}

/** Buy request: the merchant sells you `quantity` of `itemKey`, paid in `currencyKey`. */
export interface MerchantBuyInput {
  /** Item key. */ readonly itemKey: string;
  /** Currency key the price is charged in. */ readonly currencyKey: string;
  /** Quantity, at least 1. */ readonly quantity: bigint | number;
}
/** Sell request: the merchant buys the WHOLE stack of one of your placed items. */
export interface MerchantSellInput {
  /** Item instance in your own inventory. */ readonly itemInstanceId: string;
  /** Currency key you are paid in. */ readonly currencyKey: string;
}
/** Character creation input; the owner is always the signed-in player. */
export interface CreateCharacterInput {
  /** Definition key. */ readonly definition: string;
  /** Point-buy allocation (stat to spent points). */ readonly allocation?: Readonly<Record<string, bigint | number>>;
  /** Free-form JSON the game keeps on the character (64 KB at most, no floats). */ readonly custom?: JsonValue;
}

/** Transport under the actions (`PlayerClient` runs it on the cookie session and the CSRF lane). */
export interface PlayerActionsTransport {
  /** CSRF `POST`; `headers` carries `Idempotency-Key` (and `If-Match`); returns the decoded JSON body. */
  post(path: string, body: JsonValue, headers: Record<string, string>, options: PlayerActionRequestOptions): Promise<unknown>;
}
/** Request options handed to the transport. */
export interface PlayerActionRequestOptions {
  /** Cancels the call. */ readonly signal?: AbortSignal;
  /** Total time limit in milliseconds. */ readonly timeoutMs?: number;
}

/** Actions on the player's own inventory (`PlayerClient.inventory`). */
export interface PlayerInventoryActions {
  /**
   * Places one of your items into a slot, or moves it (`POST /v1/player/inventory/move`).
   *
   * # Errors
   * - `CrxError(Contract)` — an id or slot is malformed (no request is sent) or the response is unexpected
   * - `CrxError(Http)` — `404` the item is not yours or does not exist, `409` version conflict, `422` slot full or no capacity
   */
  move(itemInstanceId: string, toSlot: number, options?: PlayerVersionedActionOptions): Promise<InventoryChange>;
  /**
   * Merges two of your placed stacks (`POST /v1/player/inventory/stack`).
   *
   * # Errors
   * - `CrxError(Http)` — `404` an item is not yours, `422` the stacks cannot merge
   */
  stack(fromInstanceId: string, toInstanceId: string, options?: PlayerVersionedActionOptions): Promise<InventoryChange>;
  /**
   * Equips one of your items into a slot (`POST /v1/player/inventory/equip`).
   *
   * # Errors
   * - `CrxError(Http)` — `404` the item is not yours, `422` the equip condition rejected it or the slot is taken
   */
  equip(itemInstanceId: string, toSlot: number, options?: PlayerVersionedActionOptions): Promise<InventoryChange>;
  /**
   * Moves an equipped item of yours down to another slot (`POST /v1/player/inventory/unequip`).
   *
   * # Errors
   * - `CrxError(Http)` — `404` the item is not yours, `422` the slot is taken
   */
  unequip(itemInstanceId: string, toSlot: number, options?: PlayerVersionedActionOptions): Promise<InventoryChange>;
}
/** Actions on the player's own items (`PlayerClient.items`). */
export interface PlayerItemActions {
  /**
   * Consumes `amount` from one of your items (`POST /v1/player/items/{id}/consume`).
   *
   * # Errors
   * - `CrxError(Contract)` — the id or amount is malformed (no request is sent) or the response is unexpected
   * - `CrxError(Http)` — `404` the item is not yours, `422` not enough quantity
   */
  consume(itemInstanceId: string, amount: bigint | number, options?: PlayerVersionedActionOptions): Promise<ItemConsumed>;
}
/** Merchant trading with the player's own wallet and inventory (`PlayerClient.merchants`). */
export interface PlayerMerchantActions {
  /**
   * Buys from a merchant (`POST /v1/player/merchants/{key}/buy`).
   *
   * # Errors
   * - `CrxError(Http)` — `404` unknown merchant, item or currency, `409` out of stock, `422` no price, not enough balance or inventory full
   */
  buy(merchantKey: string, input: MerchantBuyInput, options?: PlayerActionOptions): Promise<MerchantTrade>;
  /**
   * Sells the whole stack of one of your placed items (`POST /v1/player/merchants/{key}/sell`).
   *
   * # Errors
   * - `CrxError(Http)` — `404` unknown merchant or currency, `422` the item is not placed in your inventory or the merchant does not buy it
   */
  sell(merchantKey: string, input: MerchantSellInput, options?: PlayerActionOptions): Promise<MerchantTrade>;
}
/** Character creation for the signed-in player (`PlayerClient.characters`). */
export interface PlayerCharacterActions {
  /**
   * Creates a character owned by you (`POST /v1/player/characters`); a player can hold at most five active characters.
   *
   * # Errors
   * - `CrxError(Contract)` — the input is malformed (no request is sent) or the response is unexpected
   * - `CrxError(Http)` — `404` unknown definition, `422` character limit reached or the same key with a different body
   */
  create(input: CreateCharacterInput, options?: PlayerActionOptions): Promise<PlayerCharacter>;
}
/** All player-session action groups. */
export interface PlayerActions {
  /** Own inventory. */ readonly inventory: PlayerInventoryActions;
  /** Own items. */ readonly items: PlayerItemActions;
  /** Merchant trading. */ readonly merchants: PlayerMerchantActions;
  /** Own characters. */ readonly characters: PlayerCharacterActions;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_I64 = (1n << 63n) - 1n;
const MAX_I32 = 2_147_483_647;
const MAX_KEY = 128;
const TEXT_KEY = /^[^\u0000-\u001f\u007f/?#\\]{1,256}$/;

function id(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw contractError();
  return value;
}
/** Slot index from the caller (a safe integer `number`). */
function slot(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_I32) throw contractError();
  return value;
}
/** Small integer from a response: the JSON decoder yields `bigint` or a safe `number`. */
function smallInt(value: unknown): number {
  const result = typeof value === "bigint" ? value : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : null;
  if (result === null || result < 0n || result > BigInt(MAX_I32)) throw contractError();
  return Number(result);
}
function positive(value: unknown): bigint {
  const result = typeof value === "bigint" ? value : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : null;
  if (result === null || result < 1n || result > MAX_I64) throw contractError();
  return result;
}
function text(value: unknown): string {
  if (typeof value !== "string" || !TEXT_KEY.test(value)) throw contractError();
  return value;
}
function bigintOf(value: unknown, minimum: bigint, maximum: bigint = MAX_I64): bigint {
  const result = typeof value === "bigint" ? value : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : null;
  if (result === null || result < minimum || result > maximum) throw contractError();
  return result;
}
function responseText(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 65_536) throw contractError();
  return value;
}
function replayed(record: Record<string, unknown>): boolean {
  if (typeof record.replayed !== "boolean") throw contractError();
  return record.replayed;
}

function decodeInventory(body: unknown): InventoryChange {
  const record = dataRecord(body);
  const inventory = dataRecord(record.inventory);
  if (!Array.isArray(record.slots) || record.slots.length > 4096) throw contractError();
  return {
    inventoryId: id(inventory.id),
    version: bigintOf(inventory.version, 0n),
    slots: (record.slots as unknown[]).map((raw): InventorySlot => {
      const entry = dataRecord(raw);
      return { slot: smallInt(entry.slot_idx), itemInstanceId: id(entry.item_instance_id) };
    }),
    replayed: replayed(record),
  };
}
function decodeConsumed(body: unknown): ItemConsumed {
  const record = dataRecord(body);
  const raw = record.instance;
  let instance: PlayerItemInstance | null = null;
  if (raw !== null && raw !== undefined) {
    const item = dataRecord(raw);
    instance = { id: id(item.id), definitionId: id(item.definition_id), quantity: bigintOf(item.quantity, 0n), version: bigintOf(item.version, 0n) };
  }
  return { instance, replayed: replayed(record) };
}
function decodeTrade(body: unknown): MerchantTrade {
  const record = dataRecord(body);
  return {
    walletBalance: bigintOf(record.wallet_balance, -MAX_I64 - 1n),
    walletVersion: bigintOf(record.wallet_version, 0n),
    inventoryId: id(record.inventory_id),
    inventoryVersion: bigintOf(record.inventory_version, 0n),
    replayed: replayed(record),
  };
}
function decodeCharacter(body: unknown): PlayerCharacter {
  const record = dataRecord(body);
  const level = record.level === null || record.level === undefined ? null : smallInt(record.level);
  return {
    id: id(record.id),
    definition: responseText(record.definition),
    definitionVersion: bigintOf(record.definition_version, 0n),
    version: bigintOf(record.version, 0n),
    level,
    state: record.state as JsonValue,
    createdAt: responseText(record.created_at),
  };
}

/**
 * Builds the player-session actions.
 *
 * # Parameters
 * - `transport: PlayerActionsTransport` — CSRF `POST` on the cookie session
 *
 * # Returns
 * - `PlayerActions` — `inventory`, `items`, `merchants` and `characters`
 */
export function createPlayerActions(transport: PlayerActionsTransport): PlayerActions {
  /** One idempotency key per call: the caller's, or a generated one that CSRF re-sends reuse. */
  const key = (options: PlayerActionOptions | undefined): string => {
    let value: string;
    try {
      value = options?.idempotencyKey === undefined ? newIdempotencyKey() : asIdempotencyKey(options.idempotencyKey);
    } catch {
      throw contractError();
    }
    if (value.length > MAX_KEY) throw contractError();
    return value;
  };
  const post = async <T>(path: string, body: JsonValue, options: PlayerVersionedActionOptions | undefined, decode: (value: unknown) => T): Promise<T> => {
    const headers: Record<string, string> = { "Idempotency-Key": key(options) };
    if (options?.ifMatch !== undefined) headers["If-Match"] = bigintOf(options.ifMatch, 0n).toString();
    const { signal, timeoutMs } = options ?? {};
    return decode(await transport.post(path, body, headers, { ...(signal === undefined ? {} : { signal }), ...(timeoutMs === undefined ? {} : { timeoutMs }) }));
  };
  const placed = async (action: string, itemInstanceId: string, toSlot: number, options?: PlayerVersionedActionOptions): Promise<InventoryChange> => {
    const item = id(itemInstanceId);
    const target = slot(toSlot);
    return post(`/v1/player/inventory/${action}`, { item_instance_id: item, to_slot: target }, options, decodeInventory);
  };
  return {
    inventory: {
      move: async (itemInstanceId, toSlot, options) => placed("move", itemInstanceId, toSlot, options),
      equip: async (itemInstanceId, toSlot, options) => placed("equip", itemInstanceId, toSlot, options),
      unequip: async (itemInstanceId, toSlot, options) => placed("unequip", itemInstanceId, toSlot, options),
      stack: async (fromInstanceId, toInstanceId, options) => {
        const from = id(fromInstanceId);
        const to = id(toInstanceId);
        return post("/v1/player/inventory/stack", { from_instance_id: from, to_instance_id: to }, options, decodeInventory);
      },
    },
    items: {
      consume: async (itemInstanceId, amount, options) => {
        const item = id(itemInstanceId);
        const quantity = positive(amount);
        return post(`/v1/player/items/${item}/consume`, { amount: quantity }, options, decodeConsumed);
      },
    },
    merchants: {
      buy: async (merchantKey, input, options) => {
        const merchant = text(merchantKey);
        const body = { item_key: text(input?.itemKey), currency_key: text(input?.currencyKey), quantity: positive(input?.quantity) };
        return post(`/v1/player/merchants/${encodeURIComponent(merchant)}/buy`, body, options, decodeTrade);
      },
      sell: async (merchantKey, input, options) => {
        const merchant = text(merchantKey);
        const body = { item_instance_id: id(input?.itemInstanceId), currency_key: text(input?.currencyKey) };
        return post(`/v1/player/merchants/${encodeURIComponent(merchant)}/sell`, body, options, decodeTrade);
      },
    },
    characters: {
      create: async (input, options) => {
        const body: Record<string, JsonValue> = { definition: text(input?.definition) };
        if (input.allocation !== undefined) {
          const allocation: Record<string, JsonValue> = {};
          for (const [stat, points] of Object.entries(input.allocation)) allocation[text(stat)] = bigintOf(points, -MAX_I64 - 1n);
          body.allocation = allocation;
        }
        if (input.custom !== undefined) body.custom = input.custom;
        return post("/v1/player/characters", body, options, decodeCharacter);
      },
    },
  };
}
