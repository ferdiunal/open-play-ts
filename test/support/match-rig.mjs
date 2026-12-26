/**
 * Test support for the match clients: a clock that is moved by hand, a signed-in player over a fake API, and a fake
 * realtime server that answers like the relay plugin. Not a test file: the runner does not pick it up.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPlayerClient } from '../../dist/player.js';
import { fakeSessionStorage } from '../fake-session-storage.mjs';
import { baseUrl, createApi, env, envelope, json, sessionBody } from '../token-mode-helpers.mjs';

export const uuid = (suffix) => `0192a3b4-0000-7000-8000-0000000000${suffix}`;
export const host = uuid('b0');
export const guest = uuid('b1');
export const other = uuid('b2');
export const stranger = uuid('b9');
export const roomId = uuid('c1');
export const hostScene = uuid('d1');
export const guestScene = uuid('d2');
export const matchId = uuid('a1');

export const vectors = (name) => JSON.parse(readFileSync(new URL(`../../contract/${name}`, import.meta.url), 'utf8'));

/** Lets everything that is ready run, the thread pool of the crypto module included. */
export async function settle(rounds = 6) {
  for (let round = 0; round < rounds; round++) {
    await crypto.subtle.digest('SHA-256', new Uint8Array(1));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

export async function rejection(promise) {
  try { await promise; } catch (error) { return error; }
  return assert.fail('expected a rejection');
}

/** Time that only moves by `advance`; every timer runs at its own time. */
export class FakeClock {
  #timers = [];
  #order = 0;
  time;
  constructor(start = 1_000) { this.time = start; }
  now = () => this.time;
  setTimeout = (callback, delay) => {
    const timer = { at: this.time + delay, callback, order: this.#order++ };
    this.#timers.push(timer);
    return timer;
  };
  clearTimeout = (timer) => { this.#timers = this.#timers.filter((other) => other !== timer); };
  get pending() { return this.#timers.length; }
  /** Moves the time and lets the promises of every timer settle before the next one. */
  async advance(milliseconds) {
    const end = this.time + milliseconds;
    await settle();
    while (true) {
      const [next] = this.#timers.filter((timer) => timer.at <= end).sort((left, right) => left.at - right.at || left.order - right.order);
      if (next === undefined) break;
      this.clearTimeout(next);
      this.time = Math.max(this.time, next.at);
      next.callback();
      await settle();
    }
    this.time = end;
  }
}

/** The path of a match message. */
export const path = (message, kind = 'commands') => `/v1/plugins/match/${kind}/${message}.input`;
export const queryPath = (message) => path(message, 'queries');
/** A refusal of the plugin. */
export const refusal = (reason, status = 422, code = 'unprocessable') => json({ code, message: 'refused', reason }, status);

/**
 * A signed-in player over a fake API. `messages` maps a message id to `(request, count) => Response`; `extra` goes to
 * `createPlayerClient`.
 */
export async function signedIn({ playerId = guest, messages = {}, clock = new FakeClock(), routes = {}, ...extra } = {}) {
  const byPath = Object.fromEntries(Object.entries(messages).flatMap(([message, answer]) => [[path(message), answer], [queryPath(message), answer]]));
  const api = createApi({
    '/v1/auth/session': () => json(sessionBody({ player_id: playerId })),
    '/v1/auth/sign-in/guest': () => { const body = envelope(1); body.player.id = playerId; return json(body); },
    '/v1/realtime/tickets': () => json({ ticket: 'one-use-ticket' }),
    ...byPath, ...routes,
  });
  const { realtime, ...rest } = extra;
  const player = createPlayerClient({
    baseUrl, environmentId: env, fetch: api.fetch, auth: { mode: 'token', storage: fakeSessionStorage() }, guestBootstrap: false,
    ...(realtime === undefined ? {} : { realtime: { clock, random: () => 0, ...realtime } }), ...rest,
  });
  await player.session.signInGuest();
  /** The requests of one message, oldest first. */
  const sent = (message) => api.requests.filter((request) => request.path === path(message) || request.path === queryPath(message));
  return { api, clock, player, sent };
}

/** Collects the events of a client. */
export function record(client) {
  const events = [];
  client.subscribe((event) => events.push(event));
  // Not enumerable, so that the list still compares equal to a plain one.
  return Object.defineProperty(events, 'of', { value: (type) => events.filter((event) => event.type === type) });
}

/** The seat of a player in an answer. */
export const seat = (playerId) => ({ playerId, displayName: `Player ${playerId.slice(-2)}`, joinedAtMs: '1766650000000' });
export const joinAnswer = (extra = {}) => ({ version: '1', hostSceneId: hostScene, guestSceneId: guestScene, hostPlayerId: host, seats: [seat(host), seat(guest)], seatRev: '2', ...extra });
export const summary = (extra = {}) => ({
  roomId, name: 'Friday night', map: 'harbour', mode: 'five_v_five', seatCount: 2, capacity: 10, bots: 0, botDifficulty: 'medium', hasPassword: false,
  hostPlayerId: host, hostDisplayName: 'Host', phase: 'lobby', createdAtMs: '1766650000000', ...extra,
});

/** A realtime server with relay scenes. It answers by itself; `publish` sends what a player of the scene published. */
export class FakeRelayServer {
  sockets = [];
  joins = [];
  inputs = [];
  leaves = [];
  #serial = 0x100;
  #revision = 0n;
  /** Replaces the answer to a join: return a frame, or null to stay silent. */
  onJoin = null;
  answersPings = true;
  answersInputs = true;

  constructor(playerId) { this.playerId = playerId; }

  factory = (url, protocols) => {
    const server = this;
    const socket = {
      url, protocols, readyState: 0, bufferedAmount: 0, sent: [], onopen: null, onmessage: null, onerror: null, onclose: null,
      send(data) { this.sent.push(data); server.#answer(this, JSON.parse(data)); },
      close(code = 1000, reason = '') {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.closed = { code, reason };
        this.onclose?.({ code, reason });
      },
      receive(frame) { if (this.readyState === 1) this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) }); },
    };
    this.sockets.push(socket);
    queueMicrotask(() => { if (socket.readyState === 0) { socket.readyState = 1; socket.onopen?.({}); } });
    return socket;
  };

  get socket() { return this.sockets.at(-1); }
  /** The subscription of a scene on the newest connection. */
  subscription(sceneId) { return this.joins.findLast((join) => join.sceneId === sceneId && join.socket === this.socket)?.subscriptionId; }

  publish(sceneId, sender, payload, { streamEpoch = '1', revision = String(++this.#revision) } = {}) {
    this.socket.receive({
      type: 'Snapshot', subscriptionId: this.subscription(sceneId), resourceId: sender, messageType: 'relay.channel.state', schemaVersion: 1, streamEpoch, revision, payload,
    });
  }

  #answer(socket, frame) {
    const reply = (value) => queueMicrotask(() => socket.receive(value));
    switch (frame.type) {
      case 'Authenticate':
        reply({ type: 'Ready', protocolVersion: 1, connectionId: this.#id(), playerId: this.playerId, sessionEpoch: '7', authorityGeneration: '3' });
        return;
      case 'Join': {
        const { requestId, target } = frame;
        const joined = { socket, requestId, sceneId: target.sceneId, subscriptionId: this.#id() };
        const answer = this.onJoin === null ? undefined : this.onJoin(joined, this.joins.length);
        this.joins.push(joined);
        if (answer !== null) reply(answer ?? { type: 'Joined', requestId, subscriptionId: joined.subscriptionId, target });
        return;
      }
      case 'Leave':
        this.leaves.push(frame.subscriptionId);
        reply({ type: 'Left', requestId: frame.requestId, subscriptionId: frame.subscriptionId });
        return;
      case 'Input':
        this.inputs.push(frame);
        if (this.answersInputs) reply({ type: 'Ack', requestId: frame.requestId, inputSeq: frame.inputSeq, status: 'Applied', revision: '1' });
        return;
      case 'Ping':
        if (this.answersPings) reply({ type: 'Pong', nonce: frame.nonce });
        return;
      default:
    }
  }

  #id() { return `00000000-0000-4000-8000-${(this.#serial++).toString(16).padStart(12, '0')}`; }
}
