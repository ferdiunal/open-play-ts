import test from 'node:test';
import assert from 'node:assert/strict';
import { createLinkMeter, createNetClock, createSmoothing, createSimulatedLink, linkQualityOf, ErrorKind } from '../dist/multiplayer.js';
import { FakeClock, vectors } from './support/match-rig.mjs';

const { tolerance, smoothing, netClock, linkMeter, quality, traffic } = vectors('net-tools.json');
const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) <= tolerance, `${label}: ${actual} is not ${expected}`);

test('smoothing gives the shared numbers', () => {
  assert.ok(smoothing.length > 0);
  for (const { n, values, expect } of smoothing) {
    const average = createSmoothing(n);
    values.forEach((value, index) => {
      average.add(value);
      near(average.value, expect[index][0], `mean ${n}/${index}`);
      near(average.deviation, expect[index][1], `deviation ${n}/${index}`);
    });
    average.reset();
    assert.equal(average.count, 0);
    assert.equal(average.value, 0);
  }
});

test('smoothing ignores values that are no numbers', () => {
  const average = createSmoothing(8);
  average.add(5);
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY]) average.add(value);
  assert.equal(average.count, 1);
  assert.equal(average.value, 5);
});

test('the net clock gives the shared numbers and never goes back', () => {
  assert.ok(netClock.length > 0);
  for (const { name, intervalMs, tolerance: speedTolerance, minBufferMs, maxBufferMs, steps, end } of netClock) {
    const clock = createNetClock({ intervalMs, tolerance: speedTolerance, minBufferMs, maxBufferMs });
    let shown = Number.NEGATIVE_INFINITY;
    let restarts = 0;
    steps.forEach((step, index) => {
      const label = `${name}/${index}`;
      if (step[0] === 'observe') { assert.equal(clock.observe(step[1], step[2]), step[3], label); return; }
      const now = clock.advance(step[1]);
      // Only a sender that starts again may move the time back.
      if (clock.restarts === restarts && clock.started) assert.ok(now >= shown, `${label}: the clock went back`);
      shown = now;
      restarts = clock.restarts;
      if (step.length > 2) {
        near(now, step[2], `${label} shown`);
        near(clock.bufferMs, step[3], `${label} buffer`);
        near(clock.speed, step[4], `${label} speed`);
      }
    });
    for (const key of Object.keys(end)) near(clock[key], end[key], `${name} ${key}`);
  }
});

test('the net clock refuses settings that cannot work and stamps that are no numbers', () => {
  for (const options of [{ intervalMs: -1 }, { intervalMs: Number.NaN }, { intervalMs: 50, minBufferMs: -1 }]) {
    assert.throws(() => createNetClock(options), (error) => error.kind === ErrorKind.Configuration && error.reason === 'net_clock_invalid');
  }
  const clock = createNetClock({ intervalMs: 50 });
  assert.equal(clock.observe(Number.NaN, 0), false);
  assert.equal(clock.started, false);
});

test('the link meter gives the shared numbers', () => {
  assert.ok(linkMeter.length > 0);
  for (const { name, samples, expect } of linkMeter) {
    const meter = createLinkMeter({ now: () => 0 });
    samples.forEach((sample, index) => {
      meter.sample(sample);
      near(meter.rttMs, expect[index][0], `${name}/${index} rtt`);
      near(meter.jitterMs, expect[index][1], `${name}/${index} jitter`);
      assert.equal(meter.quality, expect[index][2], `${name}/${index}`);
    });
  }
  for (const [rtt, jitter, expected] of quality) assert.equal(linkQualityOf(rtt, jitter), expected, `${rtt}/${jitter}`);
});

test('the link meter counts the traffic of the latest second', () => {
  const meter = createLinkMeter();
  for (const { nowMs, sent, received, perSecond } of traffic) {
    for (const bytes of sent) meter.countSent(bytes);
    for (const bytes of received) meter.countReceived(bytes);
    meter.tick(nowMs);
    const { sentMessages, sentBytes, receivedMessages, receivedBytes } = meter.perSecond;
    [sentMessages, sentBytes, receivedMessages, receivedBytes].forEach((value, index) => near(value, perSecond[index], `${nowMs}/${index}`));
  }
});

// ─── The simulated line ─────────────────────────────────────────────────────

class PlainSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  onopen = null; onmessage = null; onerror = null; onclose = null;
  send(data) { if (this.readyState !== 1) throw new Error('not open'); this.sent.push(data); }
  close(code, reason) { this.readyState = 3; this.onclose?.({ code, reason }); }
}

function line(link, clock = new FakeClock()) {
  const inner = new PlainSocket();
  const socket = createSimulatedLink({ allowSimulatedLink: true, link, clock, webSocket: () => inner })('wss://x', ['p']);
  const received = [];
  socket.onmessage = (event) => received.push({ at: clock.now(), data: event.data });
  return { clock, inner, received, socket };
}

test('the line is only made worse where the game allows it', () => {
  for (const options of [undefined, {}, { link: { latencyMs: 10 } }, { allowSimulatedLink: 'yes', link: {} }, { allowSimulatedLink: false, link: {} }]) {
    assert.throws(() => createSimulatedLink(options), (error) => error.kind === ErrorKind.Configuration && error.reason === 'simulate_link_not_allowed');
  }
});

test('settings outside the limits are refused by name', () => {
  const refused = [
    [null, 'simulate_link_invalid'], [[], 'simulate_link_invalid'], [{ latency: 5 }, 'simulate_link_option_unknown'],
    [{ latencyMs: -1 }, 'simulate_link_latency_ms_out_of_range'], [{ latencyMs: 2_001 }, 'simulate_link_latency_ms_out_of_range'],
    [{ jitterMs: 1_001 }, 'simulate_link_jitter_ms_out_of_range'], [{ lossPercent: 51 }, 'simulate_link_loss_percent_out_of_range'],
    [{ lossPercent: 0.5 }, 'simulate_link_loss_percent_out_of_range'], [{ retransmitMs: 5_001 }, 'simulate_link_retransmit_ms_out_of_range'],
    [{ seed: -1 }, 'simulate_link_seed_out_of_range'],
  ];
  for (const [link, reason] of refused) {
    assert.throws(() => createSimulatedLink({ allowSimulatedLink: true, link }), (error) => error.kind === ErrorKind.Configuration && error.reason === reason, reason);
  }
});

test('both directions are late by the latency', async () => {
  const { clock, inner, received, socket } = line({ latencyMs: 100 });
  const start = clock.now();
  socket.send('a');
  inner.onmessage({ data: 'b' });
  await clock.advance(99);
  assert.deepEqual([inner.sent, received], [[], []]);
  await clock.advance(1);
  assert.deepEqual(inner.sent, ['a']);
  assert.deepEqual(received, [{ at: start + 100, data: 'b' }]);
});

test('jitter and loss never change the order, and a seed repeats them', async () => {
  const run = async () => {
    const { clock, inner, received } = line({ latencyMs: 20, jitterMs: 200, lossPercent: 30, retransmitMs: 400, seed: 7 });
    for (let index = 0; index < 60; index++) { inner.onmessage({ data: index }); await clock.advance(10); }
    await clock.advance(2_000);
    return received;
  };
  const first = await run();
  assert.deepEqual(first.map(({ data }) => data), Array.from({ length: 60 }, (_, index) => index));
  assert.ok(new Set(first.map(({ at }, index) => at - index * 10)).size > 5, 'the delays differ');
  assert.deepEqual(await run(), first);
});

test('closing loses what is on its way, and a closed socket refuses as before', async () => {
  const { clock, inner, received, socket } = line({ latencyMs: 50 });
  let closed = 0;
  socket.onclose = () => { closed += 1; };
  socket.send('late');
  inner.onmessage({ data: 'late' });
  socket.close(1000, 'bye');
  await clock.advance(500);
  assert.deepEqual([inner.sent, received, closed, clock.pending], [[], [], 1, 0]);
  assert.throws(() => socket.send('x'));
});
