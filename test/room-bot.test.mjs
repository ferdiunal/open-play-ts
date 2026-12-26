// The room bot as its own process against a local HTTP and WebSocket server: the real fetch and the real WebSocket of Node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { SDK_VERSION } from '../dist/server.js';
import { FakeRelayServer, guest, guestScene, host, hostScene, joinAnswer, path, roomId } from './support/match-rig.mjs';
import { env, envelope, sessionBody } from './token-mode-helpers.mjs';

const bot = fileURLToPath(new URL('./support/room-bot.mjs', import.meta.url));
const ORIGIN = 'https://game.example.test';

/** The text of one masked frame of a client, and what is left; null while it is incomplete. */
function readFrame(buffer) {
  if (buffer.length < 6) return null;
  const opcode = buffer[0] & 15;
  let length = buffer[1] & 127;
  let at = 2;
  if (length === 126) { length = buffer.readUInt16BE(2); at = 4; }
  if (buffer.length < at + 4 + length) return null;
  const mask = buffer.subarray(at, at + 4);
  const text = Buffer.from(buffer.subarray(at + 4, at + 4 + length).map((byte, index) => byte ^ mask[index % 4]));
  return { opcode, text: text.toString('utf8'), rest: buffer.subarray(at + 4 + length) };
}
function writeFrame(text) {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]);
  return Buffer.concat([head, body]);
}

/** A local stack: the calls the bot needs, and a realtime endpoint in front of the fake relay server. */
async function localStack(answers = {}) {
  const relay = new FakeRelayServer(guest);
  const seen = { requests: [], upgrades: [], sockets: new Set() };
  const answer = {
    '/v1/auth/sign-in/guest': () => { const body = envelope(1); body.player.id = guest; return body; }, '/v1/auth/session': () => sessionBody({ player_id: guest }),
    '/v1/auth/session/display-name': ({ displayName }) => ({ displayName }), '/v1/realtime/tickets': () => ({ ticket: 'one-use-ticket' }),
    [path('match.room.join')]: () => joinAnswer(), [path('match.room.quick_join')]: () => joinAnswer({ roomId }), [path('match.room.leave')]: () => ({ version: '1' }), ...answers,
  };
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = text === '' ? null : JSON.parse(text);
    seen.requests.push({ url: request.url, body, origin: request.headers.origin, agent: request.headers['user-agent'] });
    // An answer is a body, or a status with a body.
    const result = answer[request.url]?.(body) ?? [404, { code: 'not_found' }];
    const [status, value] = Array.isArray(result) ? result : [200, result];
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  });
  server.on('upgrade', (request, wire) => {
    seen.upgrades.push({ url: request.url, origin: request.headers.origin, protocol: request.headers['sec-websocket-protocol'] });
    seen.sockets.add(wire);
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    wire.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: openplay.realtime.v1\r\n\r\n`);
    const inner = relay.factory(request.url, []);
    inner.onmessage = ({ data }) => { if (wire.writable) wire.write(writeFrame(data)); };
    let buffered = Buffer.alloc(0);
    let number = 0;
    const startedAt = Date.now();
    const playing = setInterval(() => { if (relay.subscription(hostScene) !== undefined) relay.publish(hostScene, host, { body: JSON.stringify({ n: ++number, at: Date.now() - startedAt }) }); }, 50);
    wire.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (let frame = readFrame(buffered); frame !== null; frame = readFrame(buffered)) {
        buffered = frame.rest;
        if (frame.opcode === 1) inner.send(frame.text);
        else if (frame.opcode === 8) wire.end();
      }
    });
    wire.on('error', () => undefined);
    wire.on('close', () => { clearInterval(playing); seen.sockets.delete(wire); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    relay, seen, baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { for (const wire of seen.sockets) wire.destroy(); server.closeAllConnections(); server.close(resolve); }),
  };
}

/** Runs the bot to its end and reads its one line. */
async function run(stack, variables) {
  const child = spawn(process.execPath, [bot], {
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 25_000,
    env: { PATH: process.env.PATH, OP_BOT_BASE_URL: stack.baseUrl, OP_BOT_ORIGIN: ORIGIN, OP_BOT_ENVIRONMENT_ID: env, OP_BOT_NAME: 'Bot', OP_BOT_SECONDS: '1.5', ...variables },
  });
  let out = '';
  let problems = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { problems += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  const lines = out.trim().split('\n');
  assert.equal(lines.length, 1, out + problems);
  assert.ok(lines[0].startsWith('OP_BOT {'), out + problems);
  return { code, report: JSON.parse(lines[0].slice('OP_BOT '.length)) };
}

test('the bot plays a match in the room it is given', { timeout: 30_000 }, async () => {
  const stack = await localStack();
  try {
    const { code, report } = await run(stack, { OP_BOT_ROOM_ID: roomId, OP_BOT_BUILD: '1.4.0' });
    const { sent, heard, rtt_ms: rtt, quality, ...rest } = report;
    assert.deepEqual(rest, { ok: true, player_id: guest, room_id: roomId, in_order: true, clock_went_back: 0, error: null });
    assert.equal(code, 0);
    assert.ok(sent >= 8 && heard >= 8, `${sent} sent, ${heard} heard`);
    assert.ok(rtt >= 0 && rtt < 1_000 && quality !== 'unknown');
    const call = (url) => stack.seen.requests.find((request) => request.url === url);
    assert.deepEqual(call('/v1/auth/session/display-name').body, { displayName: 'Bot' });
    assert.deepEqual(call(path('match.room.join')).body, { roomId, build: '1.4.0' });
    assert.deepEqual(call(path('match.room.leave')).body, { roomId });
    assert.ok(stack.seen.requests.every(({ origin, agent }) => origin === ORIGIN && agent === `OpenPlay-TypeScript/${SDK_VERSION}`));
    assert.deepEqual(stack.seen.upgrades, [{ url: '/v1/realtime/ws', origin: ORIGIN, protocol: 'openplay.realtime.v1' }]);
    const inputs = stack.relay.inputs.map(({ subscriptionId, payload }) => ({ scene: subscriptionId === stack.relay.subscription(guestScene), ...JSON.parse(payload.body) }));
    assert.deepEqual(inputs.map(({ n }) => n), Array.from({ length: inputs.length }, (_, index) => index + 1));
    assert.ok(inputs.every(({ scene, at }) => scene && Number.isInteger(at)));
  } finally { await stack.close(); }
});

test('without a room the bot takes any, also over a bad line', { timeout: 30_000 }, async () => {
  const stack = await localStack();
  try {
    const { code, report } = await run(stack, { OP_BOT_ROOM_ID: '', OP_BOT_SECONDS: '2.5', OP_BOT_SIMULATE_LINK: '{"latency_ms":60,"jitter_ms":30,"loss_percent":5}' });
    assert.deepEqual([code, report.ok, report.error, report.room_id, report.clock_went_back], [0, true, null, roomId, 0]);
    assert.ok(report.rtt_ms >= 100, `${report.rtt_ms} ms there and back`);
    assert.deepEqual(stack.seen.requests.find(({ url }) => url === path('match.room.quick_join')).body, {});
  } finally { await stack.close(); }
});

test('a bot that cannot play says why', { timeout: 30_000 }, async () => {
  const stack = await localStack({ [path('match.room.join')]: () => [422, { code: 'unprocessable', message: 'no', reason: 'room_full' }] });
  try {
    const { code, report } = await run(stack, { OP_BOT_ROOM_ID: roomId });
    assert.deepEqual([code, report.ok, report.error], [1, false, 'room_join http 422 room_full']);
  } finally { await stack.close(); }
});
