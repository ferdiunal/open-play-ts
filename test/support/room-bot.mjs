/**
 * A guest that plays one serverless room match with the public API of the built package only, as a game on Node would.
 *
 *   OP_BOT_BASE_URL=http://127.0.0.1:8080 OP_BOT_ORIGIN=http://127.0.0.1:8080 OP_BOT_ENVIRONMENT_ID=<uuid> node test/support/room-bot.mjs
 *
 * Also read: OP_BOT_NAME (default "TypeScript bot"), OP_BOT_ROOM_ID (empty: quick join), OP_BOT_BUILD, OP_BOT_SECONDS (default 10)
 * and OP_BOT_SIMULATE_LINK, a JSON object such as {"latency_ms":60,"jitter_ms":20,"loss_percent":1}.
 *
 * It signs in as a guest, takes its name, joins the room and the relay, publishes {"n":<counter>,"at":<ms>} ten times a second,
 * listens to the states of the host and leaves. One line comes out, `OP_BOT {json}`; the exit code is 0 when `ok` is true.
 */
import { createPlayerClient } from '@ferdiunal/open-play-ts/player';
import { createNetClock, createRelayRoom, createRoomClient, createSimulatedLink } from '@ferdiunal/open-play-ts/multiplayer';

const INPUTS_PER_SECOND = 10;
const FRAME_MS = 16;
/** How long everything around the match may take. */
const SPARE_MS = 60_000;
/** The settings of the line as every SDK's bot reads them. */
const LINK_SETTINGS = { latency_ms: 'latencyMs', jitter_ms: 'jitterMs', loss_percent: 'lossPercent', retransmit_ms: 'retransmitMs', seed: 'seed' };

const env = process.env;
const origin = env.OP_BOT_ORIGIN;
const seconds = Number(env.OP_BOT_SECONDS || 10);
const report = { ok: false, player_id: null, room_id: null, sent: 0, heard: 0, in_order: true, rtt_ms: 0, quality: 'estimating', clock_went_back: 0, error: null };

function finish(error = null) {
  report.error = error;
  report.ok = error === null && report.sent > 0 && report.heard > 0 && report.in_order && report.clock_went_back === 0;
  process.stdout.write(`OP_BOT ${JSON.stringify(report)}\n`, () => process.exit(report.ok ? 0 : 1));
}

/** What went wrong, without anything a log should not hold. */
const describe = (error) => typeof error?.kind === 'string'
  ? [error.operation, error.kind, error.status, error.reason ?? error.code].filter((part) => part != null).join(' ')
  : String(error?.message ?? error);

/** A browser sends its origin by itself; Node has to be told. */
const fetchWithOrigin = (url, init) => {
  const headers = new Headers(init.headers);
  if (origin) headers.set('Origin', origin);
  return fetch(url, { ...init, headers });
};
const socketWithOrigin = (url, protocols) => new WebSocket(url, { protocols: [...protocols], headers: origin ? { Origin: origin } : {} });

function webSocket() {
  if (!env.OP_BOT_SIMULATE_LINK) return socketWithOrigin;
  const link = Object.fromEntries(Object.entries(JSON.parse(env.OP_BOT_SIMULATE_LINK)).map(([name, value]) => [LINK_SETTINGS[name] ?? name, value]));
  return createSimulatedLink({ allowSimulatedLink: true, link, webSocket: socketWithOrigin });
}

async function play() {
  if (!(seconds > 0)) throw new Error('OP_BOT_SECONDS must be a positive number');
  const player = createPlayerClient({
    baseUrl: env.OP_BOT_BASE_URL ?? '', environmentId: env.OP_BOT_ENVIRONMENT_ID ?? '', auth: { mode: 'token' }, fetch: fetchWithOrigin, realtime: { webSocket: webSocket() },
  });
  const rooms = createRoomClient({ player });
  const relay = createRelayRoom({ player });
  const timers = [];
  try {
    const session = await player.session.signInGuest();
    report.player_id = session.playerId;
    await player.session.rename({ displayName: env.OP_BOT_NAME || 'TypeScript bot' });

    const build = env.OP_BOT_BUILD ? { build: env.OP_BOT_BUILD } : {};
    const room = env.OP_BOT_ROOM_ID ? await rooms.join(env.OP_BOT_ROOM_ID, build) : await rooms.quickJoin(build);
    report.room_id = room.roomId;

    const clock = createNetClock({ intervalMs: 1_000 / INPUTS_PER_SECOND });
    let newest = -1;
    let drawn = Number.NEGATIVE_INFINITY;
    let restarts = 0;
    let drawnAt = performance.now();
    const lost = new Promise((_, reject) => {
      relay.subscribe((event) => {
        if (event.type === 'room_lost') { reject(new Error(`the room was lost: ${event.reason}`)); return; }
        if (event.type !== 'host_state') return;
        const state = JSON.parse(event.body);
        const [number, stamp] = [state.n ?? state.s, state.at ?? state.t];
        report.heard += 1;
        if (typeof number === 'number') {
          if (number <= newest) report.in_order = false;
          newest = number;
        }
        if (typeof stamp === 'number') clock.observe(stamp, drawnAt);
      });
    });
    lost.catch(() => undefined);
    await Promise.race([relay.join(room), lost]);

    timers.push(setInterval(() => {
      const now = performance.now();
      const shown = clock.advance(now - drawnAt);
      drawnAt = now;
      // Only a host that starts its own clock again may move the time back.
      if (clock.started && clock.restarts === restarts && shown < drawn) report.clock_went_back += 1;
      restarts = clock.restarts;
      drawn = clock.started ? shown : drawn;
    }, FRAME_MS));
    const startedAt = performance.now();
    timers.push(setInterval(() => {
      if (relay.publishInput(JSON.stringify({ n: report.sent + 1, at: Math.round(performance.now() - startedAt) }))) report.sent += 1;
    }, 1_000 / INPUTS_PER_SECOND));
    await Promise.race([new Promise((resolve) => timers.push(setTimeout(resolve, seconds * 1_000))), lost]);

    report.rtt_ms = Math.round(player.realtime.link.rttMs * 10) / 10;
    report.quality = player.realtime.link.quality;
    relay.leave();
    await rooms.leave(room.roomId);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    relay.dispose();
    rooms.dispose();
    await player.dispose();
  }
}

const watchdog = setTimeout(() => finish('the bot took too long'), (seconds > 0 ? seconds * 1_000 : 0) + SPARE_MS);
play().then(() => { clearTimeout(watchdog); finish(); }, (error) => { clearTimeout(watchdog); finish(describe(error)); });
