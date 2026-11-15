// SPEC-0249 K4: sunucu saati (`ServerClock`): `GET /v1/time` örneklerinden gidiş-dönüş düzeltmeli, tekdüze artan sunucu zamanı.
// Algoritma: son 5 örnekten en kısa gidiş-dönüşlünün ofseti hedeftir; ilk örnek ofseti doğrudan kurar, yalnız 2 000 ms'den büyük ileri
// düzeltme anında uygulanır, diğer her fark saniyede 50 ms kademeyle kapanır; yeni örnek en iyiden 2 000 ms + (rtt_a + rtt_b) / 2'den
// fazla ayrışırsa pencere sıfırlanır; ilk başarıdan sonra 1 sn arayla 2 ek örnek, sonra 60 sn; ilk eşitlemeye dek 5 sn'de yeniden dener;
// 404/426'da hemen, art arda 3 kez 400'de durur (`onTerminal` bir kez). Ölçüm önce PerformanceResourceTiming (kendi isteği), yoksa JS aralığı.
// Tüm zaman kaynakları (saat, zamanlayıcı, fetch, gözlemci, sayfa olayları) enjekte edilir; testler gerçek ağa ve saate dokunmaz.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLOCK_BURST_INTERVAL_MS, CLOCK_BURST_SAMPLES, CLOCK_QUERY_TIMEOUT_MS, CLOCK_RESAMPLE_MS, CLOCK_RETRY_MS,
  CLOCK_SLEW_MS_PER_SECOND, CLOCK_SNAP_MS, ServerClock,
} from '../dist/server-clock.js';
import { createPlayerClient } from '../dist/player.js';

const TIME_URL = 'https://api.example.test/v1/time';
const tick = () => new Promise((resolve) => setImmediate(resolve));
const reply = (server) => new Response(JSON.stringify({ server_time_ms: Number(server) }), { status: 200, headers: { 'content-type': 'application/json' } });

/**
 * Sahte sayfa: sabit yerel taban, elle işletilen zamanlayıcılar ve kuyruktan cevap veren fetch.
 * Cevap: `{ server, rtt }` (yanıt gelince yerel taban `rtt` ilerler), `{ status }`, `Error`, `'hang'` ya da `'defer'`.
 */
function harness(answers, options = {}) {
  let local = 1_000;
  const timers = [];
  const states = [];
  const terminals = [];
  const requests = [];
  const deferred = [];
  const clock = new ServerClock({
    url: TIME_URL,
    fetch: async (url, init) => {
      requests.push({ url, init });
      const answer = answers.shift();
      if (answer === 'hang') return new Promise(() => {});
      if (answer === 'defer') return new Promise((resolve) => { deferred.push((value) => { local += value.rtt; resolve(reply(value.server)); }); });
      if (answer instanceof Error) throw answer;
      if (answer.status !== undefined) return new Response('', { status: answer.status });
      if (answer.body !== undefined) { local += answer.rtt ?? 0; return new Response(answer.body, { status: 200 }); }
      local += answer.rtt;
      return reply(answer.server);
    },
    now: () => local,
    setTimer: (callback, delay) => { const timer = { callback, delay }; timers.push(timer); return timer; },
    clearTimer: (timer) => { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); },
    PerformanceObserver: null,
    onState: (state) => states.push(state),
    onTerminal: (reason) => terminals.push(reason),
    ...options,
  });
  return {
    clock, timers, states, terminals, requests, deferred,
    advance: (ms) => { local += ms; },
    fire: async () => { const timer = timers.shift(); timer.callback(); await tick(); },
  };
}

test('before the first sample there is no server time and the state says so', async () => {
  const h = harness([new Error('offline'), { server: 50_000, rtt: 20 }]);
  assert.equal(h.clock.state, 'idle');
  await h.clock.start();
  assert.equal(h.clock.now(), null);
  assert.deepEqual(h.states, ['syncing', 'unavailable']);
  assert.equal(h.timers[0].delay, CLOCK_RETRY_MS);
  await h.fire();
  assert.equal(h.clock.state, 'synced');
  assert.notEqual(h.clock.now(), null);
  assert.deepEqual(h.states, ['syncing', 'unavailable', 'synced']);
  /* İlk başarılı örneği başlangıç patlaması izler; 60 sn kadansı ondan sonra gelir. */
  assert.equal(h.timers[0].delay, CLOCK_BURST_INTERVAL_MS);
});

test('the request is a simple credential-less no-store GET carrying no custom header', async () => {
  const h = harness([{ server: 50_000, rtt: 20 }]);
  await h.clock.start();
  const [{ url, init }] = h.requests;
  assert.equal(url, TIME_URL);
  assert.equal(init.method, 'GET');
  assert.equal(init.credentials, 'omit');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'error');
  assert.equal(init.referrerPolicy, 'no-referrer');
  assert.ok(init.signal instanceof AbortSignal);
  /* Özel başlık (x-crx-env gibi) çapraz kökende ön kontrol (preflight) ister ve ölçümü bozar: yalnız Accept gider. */
  assert.deepEqual([...new Headers(init.headers).keys()], ['accept']);
});

test('the offset uses half the round trip of the fastest recent sample', async () => {
  const h = harness([{ server: 100_000, rtt: 40 }]);
  await h.clock.start();
  /* t0 = 1000, t1 = 1040, offset = 100000 + 20 − 1040 = 98980 → now at local 1040 = 100020 */
  assert.equal(h.clock.now(), 100_020);
});

test('a later faster sample wins and a large forward correction slews', async () => {
  const h = harness([{ server: 100_000, rtt: 400 }, { server: 160_500, rtt: 10 }]);
  await h.clock.start();
  const first = h.clock.now();
  h.advance(60_000);
  h.clock.now();
  await h.fire();
  const after = h.clock.now();
  assert.ok(after > first);
  /* ikinci ofset = 160500 + 5 − 61410 = 99095, birinci 98800: +295 ms ≤ CLOCK_SNAP_MS → kademelenir, sıçramaz */
  assert.ok(after - (61_410 + 98_800) <= 1, 'a forward correction within CLOCK_SNAP_MS is not applied at once');
  h.advance(10_000);
  assert.ok(h.clock.now() >= 71_410 + 98_800 + 295 - 1, 'slewed in at 50 ms/s');
});

test('server time never goes backwards even when the offset shrinks', async () => {
  const h = harness([{ server: 100_000, rtt: 10 }, { server: 159_000, rtt: 2 }]);
  await h.clock.start();
  let last = h.clock.now();
  h.advance(60_000);
  await h.fire();
  for (let step = 0; step < 200; step += 1) {
    h.advance(16);
    const now = h.clock.now();
    assert.ok(now >= last, `monotonic at step ${step}`);
    last = now;
  }
});

test('a hidden tab resumes on the server timeline without a jump', async () => {
  const h = harness([{ server: 100_000, rtt: 10 }]);
  await h.clock.start();
  const before = h.clock.now();
  h.advance(600_000);
  assert.equal(h.clock.now() - before, 600_000);
});

test('a failed resample keeps the last offset and falls back to the 60 s cadence', async () => {
  const h = harness([{ server: 100_000, rtt: 10 }, new Error('lost')]);
  await h.clock.start();
  h.advance(60_000);
  const expected = h.clock.now();
  await h.fire();
  assert.equal(h.clock.now(), expected);
  assert.equal(h.clock.state, 'synced');
  assert.equal(h.timers[0].delay, CLOCK_RESAMPLE_MS, 'a failed burst sample falls back to the 60 s cadence');
});

test('the body must carry a safe non-negative integer server_time_ms', async () => {
  for (const body of ['{"server_time_ms":-1}', '{"server_time_ms":1.5}', '{"server_time_ms":"5"}', '{"server_time_ms":9007199254740993}', '{}', 'not json', '[1]', '']) {
    const h = harness([{ body, rtt: 5 }]);
    await h.clock.start();
    assert.equal(h.clock.now(), null, body);
    assert.equal(h.clock.state, 'unavailable', body);
    assert.equal(h.timers[0].delay, CLOCK_RETRY_MS, `${body}: a bad body is transient, never terminal`);
    assert.deepEqual(h.terminals, [], body);
  }
});

test('a small forward correction slews at 50 ms/s and never steps', async () => {
  const h = harness([{ server: 1_005, rtt: 10 }, { server: 61_211, rtt: 2 }]);
  await h.clock.start();
  assert.equal(h.clock.now(), 1_010, 'synced at offset 0');
  h.advance(60_000);
  let last = h.clock.now();
  assert.equal(last, 61_010);
  await h.fire();
  /* ikinci ofset = 61211 + 1 − 61012 = +200 ms ≤ CLOCK_SNAP_MS: hiçbir karede 200 ms'lik adım yok */
  let elapsed = 2;
  for (let frame = 0; frame < 300; frame += 1) {
    const now = h.clock.now();
    assert.ok(now - last <= elapsed + (elapsed * CLOCK_SLEW_MS_PER_SECOND) / 1000 + 1, `no step at frame ${frame}: +${now - last} ms in ${elapsed} ms`);
    last = now;
    elapsed = 16;
    h.advance(elapsed);
  }
  assert.equal(h.clock.now(), 65_812 + 200, 'the whole +200 ms has slewed in after 4.8 s');
});

test('stop clears the pending timer and a sample in flight schedules nothing', async () => {
  const h = harness([{ server: 100_000, rtt: 10 }, 'hang']);
  await h.clock.start();
  assert.equal(h.timers.length, 1);
  h.clock.stop();
  assert.equal(h.timers.length, 0, 'the resample timer is cleared');
  assert.equal(h.clock.state, 'stopped');
  void h.clock.start();
  assert.equal(h.timers.length, 1, 'the in-flight sample holds only its timeout');
  h.clock.stop();
  assert.equal(h.timers.length, 0, 'stop also clears the sample timeout');
  await tick();
  assert.equal(h.timers.length, 0);
});

test('a request that never answers times out and a later sample succeeds', async () => {
  const h = harness(['hang', { server: 50_000, rtt: 20 }]);
  void h.clock.start();
  assert.equal(h.timers[0].delay, CLOCK_QUERY_TIMEOUT_MS);
  await h.fire();
  assert.equal(h.clock.now(), null);
  assert.deepEqual(h.states, ['syncing', 'unavailable']);
  assert.equal(h.timers[0].delay, CLOCK_RETRY_MS);
  await h.fire();
  assert.notEqual(h.clock.now(), null);
  assert.deepEqual(h.states, ['syncing', 'unavailable', 'synced']);
});

test('the timeout aborts the request signal', async () => {
  const h = harness(['hang']);
  void h.clock.start();
  const { signal } = h.requests[0].init;
  assert.equal(signal.aborted, false);
  await h.fire();
  assert.equal(signal.aborted, true, 'the timed-out request is cancelled, not left running');
});

test('a second start while running shares the flight instead of stacking samples', async () => {
  const h = harness(['defer']);
  void h.clock.start();
  void h.clock.start();
  assert.equal(h.requests.length, 1, 'one request');
  assert.equal(h.timers.length, 1, 'one timeout');
  h.deferred[0]({ server: 100_000, rtt: 10 });
  await tick();
  assert.notEqual(h.clock.now(), null);
});

test('a sample that resolves after stop leaves the clock stopped', async () => {
  const h = harness(['defer']);
  void h.clock.start();
  h.clock.stop();
  h.deferred[0]({ server: 100_000, rtt: 10 });
  await tick();
  assert.equal(h.clock.now(), null);
  assert.deepEqual(h.states, ['syncing', 'stopped']);
  assert.equal(h.timers.length, 0, 'nothing is scheduled');
});

test('after stop the last mapping keeps answering on the local timeline', async () => {
  const h = harness([{ server: 100_000, rtt: 10 }]);
  await h.clock.start();
  const before = h.clock.now();
  h.clock.stop();
  h.advance(5_000);
  assert.equal(h.clock.now() - before, 5_000);
});

test('CLOCK_SNAP_MS is the boundary: a 2 000 ms forward gap slews, a 2 001 ms gap snaps', async () => {
  for (const [gap, expected] of [[CLOCK_SNAP_MS, 61_012], [CLOCK_SNAP_MS + 1, 61_012 + CLOCK_SNAP_MS + 1]]) {
    /* ilk ofset 1005 + 5 − 1010 = 0; ikinci (rtt 2, daha hızlı) = server + 1 − 61012 = gap */
    const h = harness([{ server: 1_005, rtt: 10 }, { server: 61_011 + gap, rtt: 2 }]);
    await h.clock.start();
    h.advance(60_000);
    assert.equal(h.clock.now(), 61_010);
    await h.fire();
    assert.equal(h.clock.now(), expected, `a +${gap} ms correction`);
  }
});

/** Gerçek bir sunucu saati: sunucu = yerel + kayma. Askı sunucuyu ilerletir, yerel taban neredeyse durur. */
function liveServer(extra = {}) {
  let local = 1_000;
  let skew = 5_000_000;
  let legs = [5, 5];
  const timers = [];
  const queries = [];
  const clock = new ServerClock({
    url: TIME_URL,
    fetch: async () => {
      queries.push(local);
      local += legs[0];
      const server = local + skew;
      local += legs[1];
      return reply(server);
    },
    now: () => local,
    setTimer: (callback, delay) => { const timer = { callback, delay }; timers.push(timer); return timer; },
    clearTimer: (timer) => { const index = timers.indexOf(timer); if (index >= 0) timers.splice(index, 1); },
    PerformanceObserver: null,
    ...extra,
  });
  return {
    clock, timers, queries,
    truth: () => local + skew,
    advance: (ms) => { local += ms; },
    shift: (ms) => { skew += ms; },
    setRtt: (ms) => { legs = [ms / 2, ms / 2]; },
    setLegs: (request, response) => { legs = [request, response]; },
    suspend: (serverMs, localMs) => { local += localMs; skew += serverMs - localMs; },
    fire: async () => { const timer = timers.shift(); timer.callback(); await tick(); },
  };
}

test('a wake resample after a suspend snaps the clock forward at once and never goes back', async () => {
  const h = liveServer();
  await h.clock.start();
  await h.fire();
  await h.fire();
  let last = h.clock.now();
  assert.equal(last, h.truth(), 'three 10 ms samples sync the clock');
  /* 10 dk kapak kapalı: sunucu 600 sn ilerler, yerel taban yalnız 1 sn. */
  h.suspend(600_000, 1_000);
  const frozen = h.clock.now();
  assert.ok(frozen >= last);
  last = frozen;
  /* Uyanış örneği eski 10 ms örneklerden yavaş: eski pencere kazanmamalı. */
  h.setRtt(80);
  await h.clock.resample();
  const after = h.clock.now();
  assert.ok(after >= last, 'server time never decreased');
  assert.ok(Math.abs(after - h.truth()) <= CLOCK_SNAP_MS, `one sample brings the clock within ${CLOCK_SNAP_MS} ms (off by ${h.truth() - after} ms)`);
  last = after;
  for (let step = 0; step < 100; step += 1) {
    h.advance(16);
    const now = h.clock.now();
    assert.ok(now >= last, `monotonic at step ${step}`);
    assert.ok(Math.abs(now - h.truth()) <= CLOCK_SNAP_MS, `still on the server timeline at step ${step}`);
    last = now;
  }
});

test('a newer sample that disagrees by more than CLOCK_SNAP_MS drops the stale low-RTT window', async () => {
  const h = liveServer();
  await h.clock.start();
  h.setRtt(300);
  /* 1 sn fark CLOCK_SNAP_MS içinde: daha hızlı (10 ms) eski örnek hedef kalır. */
  h.shift(1_000);
  await h.fire();
  let before = h.clock.now();
  h.advance(1_000);
  assert.equal(h.clock.now() - before, 1_000, 'a slower sample within CLOCK_SNAP_MS does not move the target');
  /* En iyi örnekten 2,5 sn geri: pencere yeni örnekten yeniden başlar ve geri düzeltme kademelenir. */
  h.shift(-3_500);
  await h.fire();
  before = h.clock.now();
  h.advance(10_000);
  assert.equal(h.clock.now() - before, 10_000 - 10 * CLOCK_SLEW_MS_PER_SECOND, 'the stale 10 ms sample was dropped; the new target slews back at 50 ms/s');
});

test('a slow asymmetric sample within its own round-trip error neither moves the target nor prunes the window', async () => {
  const h = liveServer();
  await h.clock.start();
  await h.fire();
  await h.fire();
  assert.equal(h.clock.now(), h.truth(), 'three 10 ms samples sync the clock');
  /* 6 sn gidiş-dönüş, istek bacağı 5,9 sn: ofset hatası 2,9 sn > CLOCK_SNAP_MS ama (rtt_a + rtt_b) / 2 içinde: süreksizlik değil. */
  h.setLegs(5_900, 100);
  await h.clock.resample();
  assert.equal(h.clock.now(), h.truth(), 'the slow sample does not move the target');
  h.advance(1_000);
  assert.equal(h.clock.now(), h.truth(), 'nothing slews or jumps afterwards');
  h.setRtt(300);
  h.shift(1_000);
  await h.clock.resample();
  assert.equal(h.truth() - h.clock.now(), 1_000, 'the 10 ms samples are still in the window');
});

test('a large backward correction still slews and server time never decreases', async () => {
  const h = liveServer();
  await h.clock.start();
  let last = h.clock.now();
  h.shift(-600_000);
  h.setRtt(4);
  h.advance(1_000);
  await h.fire();
  const start = h.clock.now();
  assert.ok(start >= last);
  last = start;
  for (let step = 0; step < 625; step += 1) {
    h.advance(16);
    const now = h.clock.now();
    assert.ok(now >= last, `monotonic at step ${step}`);
    last = now;
  }
  assert.ok(Math.abs(last - start - (10_000 - 10 * CLOCK_SLEW_MS_PER_SECOND)) <= 1, 'slewed at 50 ms/s');
  assert.ok(last - h.truth() > 500_000, 'a backward gap is never snapped');
});

test('resample takes one immediate sample, coalesces concurrent calls and is a no-op when stopped', async () => {
  const h = liveServer();
  await h.clock.resample();
  assert.equal(h.queries.length, 0, 'no sample before start');
  await h.clock.start();
  assert.equal(h.queries.length, 1);
  const first = h.clock.resample();
  const second = h.clock.resample();
  assert.equal(h.queries.length, 2, 'the sample is taken at once');
  await Promise.all([first, second]);
  assert.equal(h.queries.length, 2, 'concurrent calls share one sample');
  assert.equal(h.timers.length, 1, 'one follow-up timer, not one per call');
  h.clock.stop();
  await h.clock.resample();
  assert.equal(h.queries.length, 2, 'a stopped clock does not sample');
  assert.equal(h.timers.length, 0, 'a stopped clock schedules nothing');
});

test('after the first sample the clock takes two quick samples, then the 60 s cadence', async () => {
  assert.equal(CLOCK_BURST_SAMPLES, 2);
  assert.equal(CLOCK_BURST_INTERVAL_MS, 1_000);
  const h = liveServer();
  await h.clock.start();
  assert.deepEqual(h.timers.map((timer) => timer.delay), [CLOCK_BURST_INTERVAL_MS]);
  await h.fire();
  assert.deepEqual(h.timers.map((timer) => timer.delay), [CLOCK_BURST_INTERVAL_MS]);
  await h.fire();
  assert.deepEqual(h.timers.map((timer) => timer.delay), [CLOCK_RESAMPLE_MS]);
  await h.fire();
  assert.deepEqual(h.timers.map((timer) => timer.delay), [CLOCK_RESAMPLE_MS]);
  assert.equal(h.queries.length, 4);
  /* Yeni bir başlangıç (durdurup başlatma) patlamayı yeniden kurar. */
  h.clock.stop();
  await h.clock.start();
  assert.deepEqual(h.timers.map((timer) => timer.delay), [CLOCK_BURST_INTERVAL_MS]);
});

// ---------------------------------------------------------------------------------------------- terminal durumlar

test('404 stops the clock at once: onTerminal fires one time, nothing is scheduled and resample is inert', async () => {
  const h = harness([{ status: 404 }, { server: 50_000, rtt: 10 }]);
  await h.clock.start();
  assert.deepEqual(h.terminals, ['not_found']);
  assert.equal(h.timers.length, 0, 'no retry timer');
  assert.equal(h.clock.state, 'stopped');
  await h.clock.resample();
  assert.equal(h.requests.length, 1, 'resample does not query a stopped clock');
  assert.deepEqual(h.terminals, ['not_found'], 'onTerminal is called once');
});

test('426 stops the clock at once with its own reason', async () => {
  const h = harness([{ status: 426 }]);
  await h.clock.start();
  assert.deepEqual(h.terminals, ['upgrade_required']);
  assert.equal(h.timers.length, 0);
});

test('three consecutive 400 answers stop the clock; a success in between resets the count', async () => {
  const h = harness([{ status: 400 }, { status: 400 }, { server: 50_000, rtt: 10 }, { status: 400 }, { status: 400 }, { status: 400 }]);
  await h.clock.start();
  assert.deepEqual(h.terminals, []);
  await h.fire();
  assert.deepEqual(h.terminals, []);
  await h.fire(); /* success: the strike count restarts */
  assert.equal(h.clock.state, 'synced');
  await h.fire();
  await h.fire();
  assert.deepEqual(h.terminals, [], 'two strikes after the reset are not enough');
  await h.fire();
  assert.deepEqual(h.terminals, ['refused']);
  assert.equal(h.timers.length, 0);
});

test('a terminal stop keeps the last mapping answering', async () => {
  const h = harness([{ server: 100_000, rtt: 10 }, { status: 404 }]);
  await h.clock.start();
  const before = h.clock.now();
  h.advance(60_000);
  await h.fire(); /* the burst sample (1 s) meets the 404 */
  /* one burst timer fired: the 404 answered */
  assert.deepEqual(h.terminals, ['not_found']);
  h.advance(1_000);
  assert.ok(h.clock.now() >= before + 61_000, 'the mapping is kept and keeps advancing');
});

test('transient failures (network, 5xx, 429) are never terminal and keep the retry cadence', async () => {
  const h = harness([new Error('offline'), { status: 500 }, { status: 503 }, { status: 429 }, { server: 50_000, rtt: 10 }]);
  await h.clock.start();
  for (let step = 0; step < 3; step += 1) {
    assert.equal(h.timers[0].delay, CLOCK_RETRY_MS);
    await h.fire();
  }
  assert.deepEqual(h.terminals, []);
  assert.equal(h.clock.state, 'unavailable');
  await h.fire();
  assert.equal(h.clock.state, 'synced');
});

test('a fresh start re-arms a terminated clock', async () => {
  const h = harness([{ status: 404 }, { server: 50_000, rtt: 10 }]);
  await h.clock.start();
  assert.equal(h.clock.state, 'stopped');
  await h.clock.start();
  assert.equal(h.clock.state, 'synced');
  assert.equal(h.requests.length, 2);
});

test('onTerminal can be assigned after construction', async () => {
  const seen = [];
  const h = harness([{ status: 426 }], { onTerminal: undefined });
  h.clock.onTerminal = (reason) => seen.push(reason);
  await h.clock.start();
  assert.deepEqual(seen, ['upgrade_required']);
});

// ---------------------------------------------------------------------------------------------- sayfa olayları

/** `addEventListener`/`removeEventListener` taşıyan en küçük olay hedefi. */
function fakeTarget(extra = {}) {
  const listeners = new Map();
  return {
    ...extra,
    listeners,
    addEventListener: (type, listener) => { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)).add(listener); },
    removeEventListener: (type, listener) => { listeners.get(type)?.delete(listener); },
    dispatch: (type) => { for (const listener of [...(listeners.get(type) ?? [])]) listener({ type }); },
    count: (type) => listeners.get(type)?.size ?? 0,
  };
}

test('a visible page and a restored connection resample at once; a hidden page does not', async () => {
  const doc = fakeTarget({ visibilityState: 'hidden' });
  const win = fakeTarget();
  const h = liveServer({ document: doc, window: win });
  await h.clock.start();
  assert.equal(h.queries.length, 1);
  doc.dispatch('visibilitychange');
  await tick();
  assert.equal(h.queries.length, 1, 'hidden: nothing');
  doc.visibilityState = 'visible';
  doc.dispatch('visibilitychange');
  await tick();
  assert.equal(h.queries.length, 2, 'visible: one sample');
  win.dispatch('online');
  await tick();
  assert.equal(h.queries.length, 3, 'online: one sample');
});

test('listeners live inside the clock: one per start, removed on stop', async () => {
  const doc = fakeTarget({ visibilityState: 'visible' });
  const win = fakeTarget();
  const h = liveServer({ document: doc, window: win });
  assert.equal(doc.count('visibilitychange') + win.count('online'), 0, 'nothing before start');
  await h.clock.start();
  await h.clock.start();
  assert.equal(doc.count('visibilitychange'), 1);
  assert.equal(win.count('online'), 1);
  h.clock.stop();
  assert.equal(doc.count('visibilitychange'), 0);
  assert.equal(win.count('online'), 0);
  doc.dispatch('visibilitychange');
  await tick();
  assert.equal(h.queries.length, 1, 'a stopped clock ignores page events');
});

// ---------------------------------------------------------------------------------------------- ağ düzeyi zamanlama

/** Sahte PerformanceObserver: `deliver` geri çağrıyla, `queue` yalnız `takeRecords()` ile verir. */
function resourceTimeline(options = {}) {
  const state = { observed: null, disconnected: 0, instances: 0 };
  let pending = [];
  let callback = null;
  class Observer {
    constructor(onEntries) { callback = onEntries; state.instances += 1; }
    observe(config) { if (options.failObserve) throw new TypeError('unsupported'); state.observed = config; }
    takeRecords() { if (options.failTake) throw new Error('takeRecords exploded'); const records = pending; pending = []; return records; }
    disconnect() { state.disconnected += 1; }
  }
  return { Observer, state, deliver: (list) => callback({ getEntries: () => list }), queue: (list) => { pending.push(...list); } };
}
const resource = (startTime, requestStart, responseStart, responseEnd, name = TIME_URL) => ({ name, startTime, requestStart, responseStart, responseEnd });

test('a stalled response is timed by the network pair, not the late JS observation', async () => {
  const net = resourceTimeline();
  /* kendi isteği t0'da başladı (1000): ağ çifti [1001, 1005]; JS çifti ana iş parçacığı takılması yüzünden [1000, 6000]. */
  net.queue([resource(1_000, 1_001, 1_005, 1_006)]);
  const h = harness([{ server: 100_000, rtt: 5_000 }], { PerformanceObserver: net.Observer });
  await h.clock.start();
  /* ağ ofseti = 100000 + 2 − 1005; JS çifti (100000 + 2500 − 6000) saati 2,5 sn geride bırakırdı */
  const expected = 100_000 + (6_000 - 1_005) + 2;
  const actual = h.clock.now();
  assert.ok(Math.abs(actual - expected) <= 3, `now ${actual} vs network-timed ${expected}`);
  assert.deepEqual(net.state.observed, { type: 'resource', buffered: true });
  assert.deepEqual(h.timers.map((timer) => timer.delay), [CLOCK_BURST_INTERVAL_MS], 'no extra wait when the entry is already there');
});

test('a timing entry that lands one task later is used after one zero-delay wait', async () => {
  const net = resourceTimeline();
  const h = harness([{ server: 100_000, rtt: 5_000 }], { PerformanceObserver: net.Observer });
  const started = h.clock.start();
  await tick();
  assert.deepEqual(h.timers.map((timer) => timer.delay), [0], 'one zero-delay wait for the entry');
  assert.equal(h.clock.now(), null, 'the sample is not accepted before the second try');
  net.queue([resource(1_000, 1_001, 1_005, 1_006)]);
  await h.fire();
  await started;
  const expected = 100_000 + (6_000 - 1_005) + 2;
  assert.ok(Math.abs(h.clock.now() - expected) <= 3);
  assert.deepEqual(h.timers.map((timer) => timer.delay), [CLOCK_BURST_INTERVAL_MS]);
});

test('with no timing entry after the wait the sample keeps the JS round trip', async () => {
  const net = resourceTimeline();
  const h = harness([{ server: 100_000, rtt: 40 }], { PerformanceObserver: net.Observer });
  const started = h.clock.start();
  await tick();
  assert.deepEqual(h.timers.map((timer) => timer.delay), [0]);
  await h.fire();
  await started;
  assert.equal(h.clock.now(), 100_020, 'the JS pair, exactly as without a timing source');
});

test('a sample never pairs with an entry that started before its own request or with another resource', async () => {
  const net = resourceTimeline();
  /* t0 = 1000: önceki istekten kalma kayıt (500) ve başka bir kaynak bu örneğin değildir. */
  net.queue([resource(500, 501, 590, 600), resource(1_000, 1_001, 1_003, 1_004, 'https://api.example.test/v1/other')]);
  const h = harness([{ server: 100_000, rtt: 5_000 }], { PerformanceObserver: net.Observer });
  const started = h.clock.start();
  await tick();
  assert.deepEqual(h.timers.map((timer) => timer.delay), [0], 'nothing matches: wait one task for the own entry');
  net.queue([resource(1_000, 1_001, 1_005, 1_006)]);
  await h.fire();
  await started;
  assert.ok(Math.abs(h.clock.now() - (100_000 + (6_000 - 1_005) + 2)) <= 3);
});

test('an entry without detailed timing (cross-origin without Timing-Allow-Origin) falls back to the JS interval', async () => {
  const net = resourceTimeline();
  net.queue([resource(1_000, 0, 0, 1_040)]);
  const h = harness([{ server: 100_000, rtt: 40 }], { PerformanceObserver: net.Observer });
  const started = h.clock.start();
  await tick();
  await h.fire();
  await started;
  assert.equal(h.clock.now(), 100_020);
});

test('a timing source whose observer cannot be built or throws never stops the clock', async () => {
  for (const options of [{ failObserve: true }, { failTake: true }]) {
    const net = resourceTimeline(options);
    const h = harness([{ server: 100_000, rtt: 40 }], { PerformanceObserver: net.Observer });
    const started = h.clock.start();
    await tick();
    if (h.timers.length > 0 && h.timers[0].delay === 0) await h.fire();
    await started;
    assert.equal(h.clock.now(), 100_020, `${JSON.stringify(options)}: the JS sample is accepted`);
    assert.deepEqual(h.timers.map((timer) => timer.delay), [CLOCK_BURST_INTERVAL_MS]);
  }
});

test('stop disconnects the observer and a clock stopped during the timing wait accepts nothing', async () => {
  const net = resourceTimeline();
  const h = harness([{ server: 100_000, rtt: 5_000 }], { PerformanceObserver: net.Observer });
  const started = h.clock.start();
  await tick();
  assert.deepEqual(h.timers.map((timer) => timer.delay), [0]);
  h.clock.stop();
  assert.equal(net.state.disconnected, 1);
  if (h.timers.length) await h.fire();
  await started;
  assert.equal(h.clock.now(), null, 'the stale generation returns before accepting');
  assert.equal(h.timers.length, 0);
});

// ---------------------------------------------------------------------------------------------- PlayerClient

test('PlayerClient.serverClock is lazy, credential-less, rooted at the API base and stopped by dispose', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return reply(1_700_000_000_000);
  };
  const client = createPlayerClient({ baseUrl: 'https://api.example.test/api/acme', environmentId: '0192f3a0-0000-7000-8000-00000000e001', fetch });
  assert.equal(calls.length, 0, 'nothing is requested before start');
  const clock = client.serverClock;
  assert.equal(client.serverClock, clock, 'one instance per client');
  assert.equal(clock.state, 'idle');
  await clock.start();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.example.test/api/acme/v1/time');
  assert.equal(calls[0].init.credentials, 'omit');
  assert.equal(new Headers(calls[0].init.headers).has('x-crx-env'), false);
  assert.ok(clock.now() >= 1_700_000_000_000);
  await client.dispose();
  assert.equal(clock.state, 'stopped');
});
