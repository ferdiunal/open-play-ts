// SPEC-0248 K9–K11: sayfa FPS ölçümü (`FrameRateMeter`) ve `RealtimeClient`'ın `PerfReport` çerçevesi.
// Ölçüm kuralları: fps = yuvarlanmış (kare x 1000 / geçen ms) (tam sayı; kesirli kare zamanlarında `floor` her pencerede bir eksik
// okurdu), fpsLow = penceredeki en düşük TAM 1 sn'lik kova, kare zamanı rAF geri çağrısının kendi damgasıdır, gizlilik görülen
// ya da `visibilitychange` ile bozulan pencere atılır, değerler 1000'de kırpılır. İstemci yalnız bilet yanıtı `perf_report`
// özelliğini duyurduysa rapor yollar (eski sunucu bilinmeyen çerçevede soketi kapatır). Çerçeve biçimi, Rust'ın da okuduğu
// `realtime-client-perf-frames.json` vektörüne karşı sınanır.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FrameRateMeter } from '../dist/perf.js';
import { RealtimeClient } from '../dist/realtime.js';

const env = '00000000-0000-0000-0000-000000000001';
const player = '00000000-0000-0000-0000-000000000002';
const connectionA = '00000000-0000-0000-0000-000000000004';
const connectionB = '00000000-0000-0000-0000-000000000009';

/** Tarayıcının `requestAnimationFrame` davranışının dar sahtesi: bekleyen tek geri çağrı, elle tetiklenir. */
class FakeFrames {
  constructor() { this.callbacks = new Map(); this.nextId = 1; this.requested = 0; this.cancelled = []; this.time = 0; this.hidden = false; }
  request = (callback) => { const id = this.nextId++; this.requested++; this.callbacks.set(id, callback); return id; };
  cancel = (id) => { this.cancelled.push(id); this.callbacks.delete(id); };
  now = () => this.time;
  visible = () => !this.hidden;
  get pending() { return this.callbacks.size; }
  /** Bekleyen kare geri çağrısını çalıştırır (tarayıcının bir sonraki karesi). */
  fire() {
    const [id, callback] = this.callbacks.entries().next().value;
    this.callbacks.delete(id);
    callback(this.time);
  }
  /** Saati `time` ms'ye alıp bir kare üretir. */
  at(time) { this.time = time; this.fire(); }
}

/** `from`..`to` (dahil) arasında `step` ms aralıkla kare üretir. */
function frameRun(frames, from, to, step) { for (let time = from; time <= to; time += step) frames.at(time); }

function meterOf(frames, extra = {}) {
  const windows = [];
  const meter = new FrameRateMeter({
    raf: frames.request, caf: frames.cancel, now: frames.now, visible: frames.visible,
    onWindow: (report) => windows.push(report), ...extra,
  });
  return { meter, windows };
}

// ── FrameRateMeter ───────────────────────────────────────────────────────────────────────────

test('counts_60_frames_per_second_as_60', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.start();
  // 60 Hz: saniyede 60 kare; 1000/60 ms kesirli olduğundan kare zamanları ms'ye yuvarlanır (kova sınırları tam tutar).
  for (let index = 0; index <= 300; index++) frames.at(Math.round(index * 1000 / 60));
  assert.deepEqual(windows, [{ fps: 60, fpsLow: 60, windowMs: 5000 }]);
  meter.stop();
});

test('fps_low_is_the_worst_one_second_bucket', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.start();
  // 0-2 sn ve 3-5 sn: 50 kare/sn (20 ms); 2-3 sn: 25 kare/sn (40 ms). Toplam 225 kare / 5 sn = 45; en kötü kova 25.
  frameRun(frames, 0, 1980, 20);
  frameRun(frames, 2000, 2960, 40);
  frameRun(frames, 3000, 5000, 20);
  assert.deepEqual(windows, [{ fps: 45, fpsLow: 25, windowMs: 5000 }]);
  meter.stop();
});

test('fps_low_never_exceeds_fps', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.start();
  // 4 sn boyunca 50 kare/sn, sonra 1,9 sn kare yok (takılma, 3 sn'lik kesinti eşiğinin altında): pencere 5,9 sn'de kapanır.
  // Tam kovalar (ilk 5 sn) 50'dir ama toplam oran 250 x 1000 / 5900 = 42; fpsLow fps'i aşamaz (sunucu aşan raporu atar).
  frameRun(frames, 0, 4980, 20);
  frames.at(5900);
  assert.deepEqual(windows, [{ fps: 42, fpsLow: 42, windowMs: 5900 }]);
  meter.stop();
});

test('a_stall_longer_than_one_second_shows_as_a_zero_bucket', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.start();
  // 2 sn akıcı, sonra 2,5 sn kare yok, sonra akıcı: aradaki tam 1 sn'lik kova boştur; bu gerçek bir takılmadır, atılmaz.
  frameRun(frames, 0, 1980, 20);
  frames.at(4500);
  frameRun(frames, 4520, 5000, 20);
  assert.equal(windows.length, 1);
  assert.equal(windows[0].fpsLow, 0);
  assert.equal(windows[0].windowMs, 5000);
  meter.stop();
});

test('a_window_that_saw_a_hidden_page_is_dropped', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.start();
  frameRun(frames, 0, 1980, 20);
  frames.hidden = true;
  frames.at(2000); // gizli sayfada gelen kare pencereyi bozar
  frames.hidden = false;
  frameRun(frames, 2020, 5000, 20);
  assert.deepEqual(windows, [], 'gizlilik görülen pencere rapor üretmez');
  // Pencere sınırında yeni, temiz pencere başlar ve sonraki rapor normaldir.
  frameRun(frames, 5020, 10_000, 20);
  assert.deepEqual(windows, [{ fps: 50, fpsLow: 50, windowMs: 5000 }]);
  meter.stop();
});

test('a_window_that_starts_while_hidden_waits_for_the_first_visible_frame', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  frames.hidden = true;
  meter.start();
  frameRun(frames, 0, 3000, 20); // hiç görünür kare yok: ölçüm başlamaz, rapor yok
  assert.deepEqual(windows, []);
  frames.hidden = false;
  frameRun(frames, 3020, 8020, 20); // ilk görünür kare yeni pencereyi başlatır
  assert.deepEqual(windows, [{ fps: 50, fpsLow: 50, windowMs: 5000 }]);
  meter.stop();
});

test('a_long_frame_gap_is_dropped_like_a_hidden_window', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.start();
  // Sayfa gizlendiğinde tarayıcı kare üretmez; döndüğünde ilk karede `visible()` doğrudur ama aradaki boşluk
  // (20 sn) sahte düşük FPS üretirdi: kesinti eşiğini aşan boşluk pencereyi atar.
  frameRun(frames, 0, 1000, 20);
  frameRun(frames, 21_000, 26_000, 20);
  assert.deepEqual(windows, [{ fps: 50, fpsLow: 50, windowMs: 5000 }], 'yalnız dönüşten sonra başlayan pencere raporlanır');
  meter.stop();
});

test('a_clock_that_goes_backwards_restarts_the_window', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.start();
  frameRun(frames, 10_000, 12_000, 20);
  frameRun(frames, 0, 5000, 20); // saat geri sarıldı: eski pencere sahte oran üretmez
  assert.deepEqual(windows, [{ fps: 50, fpsLow: 50, windowMs: 5000 }]);
  meter.stop();
});

test('values_are_clamped_to_1000', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.start();
  frameRun(frames, 0, 5000, 0.5); // 2000 kare/sn
  assert.deepEqual(windows, [{ fps: 1000, fpsLow: 1000, windowMs: 5000 }]);
  meter.stop();
});

test('windowMs_option_changes_the_window_and_is_bounded_to_the_server_range', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames, { windowMs: 2000 });
  meter.start();
  frameRun(frames, 0, 4000, 20);
  assert.deepEqual(windows, [{ fps: 50, fpsLow: 50, windowMs: 2000 }, { fps: 50, fpsLow: 50, windowMs: 2000 }]);
  meter.stop();
  // 1 sn'den kısa pencere sunucu aralığının (1 000..=60 000) altındadır: 1 sn'ye çekilir.
  const tiny = new FakeFrames();
  const small = meterOf(tiny, { windowMs: 10 });
  small.meter.start();
  frameRun(tiny, 0, 1000, 20);
  assert.deepEqual(small.windows, [{ fps: 50, fpsLow: 50, windowMs: 1000 }]);
  small.meter.stop();
});

test('start_is_idempotent_and_stop_cancels_the_pending_frame', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.start();
  meter.start();
  assert.equal(frames.requested, 1, 'ikinci start yeni kare istemez');
  frames.at(0);
  frames.at(20);
  meter.stop();
  assert.equal(frames.pending, 0);
  assert.equal(frames.cancelled.length, 1, 'bekleyen kare iptal edildi');
  meter.stop(); // ikinci stop zararsızdır
  assert.equal(frames.cancelled.length, 1);
  // Yeniden başlayınca ölçüm sıfırdan başlar: önceki pencerenin kareleri taşınmaz.
  meter.start();
  frameRun(frames, 100_000, 105_000, 20);
  assert.deepEqual(windows, [{ fps: 50, fpsLow: 50, windowMs: 5000 }]);
  meter.stop();
});

test('an_error_thrown_by_onWindow_does_not_stop_the_meter', () => {
  const frames = new FakeFrames();
  let calls = 0;
  const { meter } = meterOf(frames, { onWindow: () => { calls++; throw new Error('uygulama geri çağrısı'); } });
  meter.start();
  frameRun(frames, 0, 10_000, 20);
  assert.equal(calls, 2, 'geri çağrı fırlatsa da ölçüm sürer');
  assert.equal(frames.pending, 1);
  meter.stop();
});

test('jittered_timestamps_read_the_true_rate', () => {
  // Gerçek ekranlar kare zamanını tam ms'ye oturtmaz: ±0,3 ms titreşimde `floor` pencerelerin ~%58'inde bir eksik (59) okurdu.
  // Her pencere gerçek hızı (60, 144, 30) okumalı; fpsLow en çok bir kare oynar ama fps'i aşmaz.
  for (const [hz, seed] of [[60, 12345], [144, 777], [30, 4242]]) {
    const frames = new FakeFrames();
    const { meter, windows } = meterOf(frames);
    meter.start();
    let state = seed;
    const jitter = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return (state / 0x100000000 - 0.5) * 0.6; };
    const frameMs = 1000 / hz;
    for (let index = 0; index <= hz * 100; index++) frames.at(index * frameMs + jitter());
    assert.ok(windows.length >= 19, `${hz} Hz: yeterli pencere`);
    for (const window of windows) {
      assert.equal(window.fps, hz, `${hz} Hz: fps ${window.fps}`);
      assert.ok(window.fpsLow <= window.fps && window.fpsLow >= hz - 2, `${hz} Hz: fpsLow ${window.fpsLow}`);
      assert.ok(window.windowMs >= 5000 && window.windowMs <= 5000 + Math.ceil(frameMs), `${hz} Hz: windowMs ${window.windowMs}`);
    }
    meter.stop();
  }
});

test('reads_the_frame_timestamp_not_the_clock', () => {
  const frames = new FakeFrames();
  // rAF'in kendi damgası vsync anıdır; geri çağrı içinde saati okumak ana iş parçacığı gecikmesini ölçüme katar.
  const { meter, windows } = meterOf(frames, { now: () => { throw new Error('now() kare geri çağrısında okunmamalı'); } });
  meter.start();
  frameRun(frames, 0, 5000, 20);
  assert.deepEqual(windows, [{ fps: 50, fpsLow: 50, windowMs: 5000 }]);
  meter.stop();
});

test('falls_back_to_the_injected_clock_when_the_callback_has_no_timestamp', () => {
  const frames = new FakeFrames();
  // Damga vermeyen bir rAF çoklu doldurması (polyfill): ölçüm enjekte edilen saate düşer.
  const { meter, windows } = meterOf(frames, { raf: (callback) => frames.request(() => callback()) });
  meter.start();
  frameRun(frames, 0, 5000, 20);
  assert.deepEqual(windows, [{ fps: 50, fpsLow: 50, windowMs: 5000 }]);
  meter.stop();
});

test('discardWindow_drops_the_running_window_and_the_next_frame_opens_a_clean_one', () => {
  const frames = new FakeFrames();
  const { meter, windows } = meterOf(frames);
  meter.discardWindow(); // durmuşken zararsız
  meter.start();
  frameRun(frames, 0, 2000, 20);
  meter.discardWindow();
  frameRun(frames, 2020, 7020, 20);
  assert.deepEqual(windows, [{ fps: 50, fpsLow: 50, windowMs: 5000 }], 'yalnız atıştan sonra açılan temiz pencere raporlanır');
  meter.stop();
  meter.discardWindow();
});

// ── RealtimeClient: PerfReport ───────────────────────────────────────────────────────────────

class FakeWebSocket {
  static instances = [];
  constructor(url, protocols) { this.url = url; this.protocols = protocols; this.readyState = 0; this.bufferedAmount = 0; this.sent = []; FakeWebSocket.instances.push(this); }
  send(data) { this.sent.push(JSON.parse(data)); }
  open() { this.readyState = 1; this.onopen?.({}); }
  receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  close(code = 1000, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
}

class FakeClock {
  constructor() { this.time = 0; this.timers = []; this.order = 0; }
  now = () => this.time;
  setTimeout = (callback, milliseconds) => {
    const timer = { at: this.time + milliseconds, callback, cancelled: false, order: this.order++ };
    this.timers.push(timer);
    return timer;
  };
  clearTimeout = (timer) => { if (timer) timer.cancelled = true; };
  advance(milliseconds) {
    this.time += milliseconds;
    while (true) {
      const due = this.timers.filter((timer) => !timer.cancelled && timer.at <= this.time)
        .sort((left, right) => left.at - right.at || left.order - right.order)[0];
      if (!due) return;
      due.cancelled = true;
      this.timers = this.timers.filter((timer) => timer !== due);
      due.callback();
    }
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** `header`: her bilet isteği için `x-crx-realtime-features` değeri (`undefined` = başlık yok); dizi ise n. bilet n. değeri alır. */
function setup({ header, ...extra } = {}) {
  FakeWebSocket.instances.length = 0;
  const clock = new FakeClock();
  const tickets = { count: 0 };
  const fetch = async () => {
    const value = Array.isArray(header) ? header[tickets.count] : header;
    tickets.count++;
    const headers = { 'content-type': 'application/json', ...(value === undefined ? {} : { 'x-crx-realtime-features': value }) };
    return new Response(JSON.stringify({ ticket: 'one-use-ticket' }), { status: 200, headers });
  };
  const realtime = new RealtimeClient({
    baseUrl: 'https://api.example.test', environmentId: env, fetch,
    getSession: () => ({ environmentId: env, playerId: player, generation: 1n }),
    webSocket: (url, protocols) => new FakeWebSocket(url, protocols),
    heartbeatMs: 60_000, clock, random: () => 0, maxReconnectAttempts: 3,
    ...extra,
  });
  return { realtime, clock, tickets };
}

async function openRealtime(realtime, connectionId = connectionA) {
  const connecting = realtime.connect();
  await tick();
  const socket = FakeWebSocket.instances.at(-1);
  assert.ok(socket);
  socket.open();
  assert.deepEqual(socket.sent[0], { type: 'Authenticate', protocolVersion: 1, ticket: 'one-use-ticket' });
  socket.receive({ type: 'Ready', protocolVersion: 1, connectionId, playerId: player, sessionEpoch: '7', authorityGeneration: '3' });
  await connecting;
  return socket;
}

/** Tarayıcı kare API'sini sahteyle değiştirir; geri alma işlevini döndürür. */
function installFrames(frames) {
  const saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
  globalThis.requestAnimationFrame = frames.request;
  globalThis.cancelAnimationFrame = frames.cancel;
  return () => {
    if (saved.raf === undefined) Reflect.deleteProperty(globalThis, 'requestAnimationFrame'); else globalThis.requestAnimationFrame = saved.raf;
    if (saved.caf === undefined) Reflect.deleteProperty(globalThis, 'cancelAnimationFrame'); else globalThis.cancelAnimationFrame = saved.caf;
  };
}

/** Saati `to` ms'ye ilerleterek (kare başına `step`) kare üretir; kare zamanı rAF damgasıdır (`frames.at`), saat zamanlayıcıları da ilerler. */
function clientFrames(frames, clock, from, to, step) {
  for (let time = from; time <= to; time += step) {
    clock.advance(time - clock.time);
    frames.at(time);
  }
}

const perfReports = (socket) => socket.sent.filter((frame) => frame.type === 'PerfReport');
const steady = { type: 'PerfReport', protocolVersion: 1, fps: 50, fpsLow: 50, windowMs: 5000 };

test('never_sends_without_the_feature_header', async () => {
  for (const header of [undefined, '', 'unknown_feature', 'unknown_feature, another_one']) {
    const frames = new FakeFrames();
    const restore = installFrames(frames);
    try {
      const { realtime } = setup({ header });
      const socket = await openRealtime(realtime);
      assert.equal(frames.requested, 0, `${JSON.stringify(header)}: ölçüm hiç başlamadı`);
      assert.deepEqual(perfReports(socket), []);
      assert.equal(socket.readyState, 1, 'eski sunucu + yeni SDK: soket açık kalır');
      assert.equal(realtime.state.status, 'ready');
      await realtime.close();
    } finally { restore(); }
  }
});

test('sends_perf_reports_every_window_when_advertised', async () => {
  const frames = new FakeFrames();
  const restore = installFrames(frames);
  try {
    // Başlık virgülle ayrılmış listedir; bilinmeyen değerler yok sayılır.
    const { realtime, clock } = setup({ header: 'future_feature, perf_report' });
    const socket = await openRealtime(realtime);
    assert.equal(frames.pending, 1, 'ölçüm bağlanınca başladı');
    assert.deepEqual(perfReports(socket), [], 'ilk pencere dolmadan rapor yok');
    clientFrames(frames, clock, 0, 10_000, 20);
    assert.deepEqual(perfReports(socket), [steady, steady], 'her 5 sn pencere sonunda bir rapor');
    assert.equal(realtime.state.status, 'ready');
    await realtime.close();
  } finally { restore(); }
});

test('perf_report_false_disables_it', async () => {
  const frames = new FakeFrames();
  const restore = installFrames(frames);
  try {
    const { realtime } = setup({ header: 'perf_report', perfReport: false });
    const socket = await openRealtime(realtime);
    assert.equal(frames.requested, 0);
    assert.deepEqual(perfReports(socket), []);
    await realtime.close();
  } finally { restore(); }
});

test('no_raf_no_reports', async () => {
  assert.equal(typeof globalThis.requestAnimationFrame, 'undefined', 'Node ortamında kare API\'si yoktur');
  const { realtime } = setup({ header: 'perf_report' });
  const socket = await openRealtime(realtime);
  assert.equal(realtime.state.status, 'ready', 'kare API\'si yoksa bağlantı yine kurulur');
  assert.deepEqual(socket.sent.map((frame) => frame.type), ['Authenticate']);
  await realtime.close();

  // `cancelAnimationFrame` olmadan ölçüm güvenle durdurulamaz: başlatılmaz.
  const frames = new FakeFrames();
  globalThis.requestAnimationFrame = frames.request;
  try {
    const second = setup({ header: 'perf_report' });
    const next = await openRealtime(second.realtime);
    assert.equal(frames.requested, 0);
    assert.deepEqual(perfReports(next), []);
    await second.realtime.close();
  } finally { Reflect.deleteProperty(globalThis, 'requestAnimationFrame'); }
});

test('stops_on_disconnect', async () => {
  const frames = new FakeFrames();
  const restore = installFrames(frames);
  try {
    const { realtime, clock } = setup({ header: 'perf_report' });
    const first = await openRealtime(realtime);
    clientFrames(frames, clock, 0, 2000, 20);
    assert.equal(frames.pending, 1);
    first.close(1006, 'network lost');
    assert.equal(frames.pending, 0, 'soket kopunca bekleyen kare iptal edildi');
    assert.equal(frames.cancelled.length, 1);
    assert.deepEqual(perfReports(first), []);
    await realtime.close();
  } finally { restore(); }
});

test('stops_on_dispose', async () => {
  const frames = new FakeFrames();
  const restore = installFrames(frames);
  try {
    const { realtime } = setup({ header: 'perf_report' });
    await openRealtime(realtime);
    assert.equal(frames.pending, 1);
    await realtime.close();
    assert.equal(frames.pending, 0);
    assert.equal(frames.cancelled.length, 1);
  } finally { restore(); }
});

test('reconnect_reads_the_header_again_and_never_double_starts_the_meter', async () => {
  const frames = new FakeFrames();
  const restore = installFrames(frames);
  try {
    // 1. bilet özelliği duyurur, 2. bilet duyurmaz (sunucu izlemeyi kapattı), 3. bilet yine duyurur.
    const { realtime, clock, tickets } = setup({ header: ['perf_report', undefined, 'perf_report'] });
    const first = await openRealtime(realtime);
    assert.equal(frames.pending, 1);
    first.close(1006, 'network lost');
    assert.equal(frames.pending, 0);

    clock.advance(1000);
    await tick();
    const second = FakeWebSocket.instances.at(-1);
    second.open();
    second.receive({ type: 'Ready', protocolVersion: 1, connectionId: connectionB, playerId: player, sessionEpoch: '8', authorityGeneration: '3' });
    await tick();
    await tick();
    assert.equal(tickets.count, 2);
    assert.equal(realtime.state.status, 'ready');
    assert.equal(frames.pending, 0, '2. bilet başlıksızdır: ölçüm yeniden başlamadı');

    second.close(1006, 'network lost');
    clock.advance(2000);
    await tick();
    const third = FakeWebSocket.instances.at(-1);
    third.open();
    third.receive({ type: 'Ready', protocolVersion: 1, connectionId: connectionB, playerId: player, sessionEpoch: '9', authorityGeneration: '3' });
    await tick();
    await tick();
    assert.equal(tickets.count, 3);
    assert.equal(frames.pending, 1, '3. bilet özelliği duyurdu: ölçüm yeniden başladı, tek örnek');
    clientFrames(frames, clock, clock.time, clock.time + 5000, 20);
    assert.deepEqual(perfReports(third), [steady]);
    assert.deepEqual(perfReports(first), []);
    assert.deepEqual(perfReports(second), []);
    await realtime.close();
  } finally { restore(); }
});

test('a_blocked_socket_buffer_skips_the_report_and_keeps_the_connection', async () => {
  const frames = new FakeFrames();
  const restore = installFrames(frames);
  try {
    const { realtime, clock } = setup({ header: 'perf_report' });
    const socket = await openRealtime(realtime);
    socket.bufferedAmount = 64 * 1024 * 1024; // tampon dolu: oyun çerçeveleri öncelikli, rapor atlanır
    clientFrames(frames, clock, 0, 5000, 20);
    assert.deepEqual(perfReports(socket), []);
    assert.equal(realtime.state.status, 'ready', 'rapor gönderilememesi bağlantıyı bozmaz');
    assert.equal(socket.readyState, 1);
    socket.bufferedAmount = 0;
    clientFrames(frames, clock, 5020, 10_000, 20);
    assert.deepEqual(perfReports(socket), [steady]);
    await realtime.close();
  } finally { restore(); }
});

// ── RealtimeClient: sekme gizlenmesi ve ortak tel vektörü ─────────────────────────────────────

/** `visibilitychange` dinleyicilerini sayan dar `document` sahtesi. */
function fakeDocument() {
  const listeners = new Map();
  return {
    visibilityState: 'visible',
    addEventListener(type, listener) { const set = listeners.get(type) ?? new Set(); set.add(listener); listeners.set(type, set); },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    count: () => listeners.get('visibilitychange')?.size ?? 0,
    /** Görünürlüğü değiştirip `visibilitychange` olayını yollar. */
    set(state) { this.visibilityState = state; for (const listener of [...(listeners.get('visibilitychange') ?? [])]) listener({ type: 'visibilitychange' }); },
  };
}

/** `globalThis.document`'i sahteyle değiştirir; geri alma işlevini döndürür. */
function installDocument(document) {
  const had = Object.hasOwn(globalThis, 'document');
  const saved = globalThis.document;
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: document });
  return () => { if (had) globalThis.document = saved; else Reflect.deleteProperty(globalThis, 'document'); };
}

test('a_short_hide_drops_the_running_window_and_the_next_one_is_clean', async () => {
  const frames = new FakeFrames();
  const restoreFrames = installFrames(frames);
  const document = fakeDocument();
  const restoreDocument = installDocument(document);
  try {
    const { realtime, clock } = setup({ header: 'perf_report' });
    const socket = await openRealtime(realtime);
    assert.equal(document.count(), 1, 'ölçüm başlayınca tek visibilitychange dinleyicisi');
    // 2 sn akıcı kare, sonra oyuncu 1,5 sn başka sekmeye geçer (tarayıcı rAF'i durdurur: gizli sayfada hiçbir kare `visible() === false` görmez).
    clientFrames(frames, clock, 0, 2000, 20);
    document.set('hidden');
    clock.advance(1500);
    document.set('visible');
    clientFrames(frames, clock, 3520, 9000, 20);
    // 3 sn'lik boşluk kuralı bu kısa gizlenmeyi yakalayamaz; yarım kalan pencere atılır, dönüşten sonraki temiz pencere raporlanır.
    assert.deepEqual(perfReports(socket), [steady]);
    await realtime.close();
  } finally { restoreDocument(); restoreFrames(); }
});

test('the_visibility_listener_follows_the_meter', async () => {
  const frames = new FakeFrames();
  const restoreFrames = installFrames(frames);
  const document = fakeDocument();
  const restoreDocument = installDocument(document);
  try {
    // Başlık yoksa ölçüm yoktur, dinleyici de yoktur.
    const bare = setup({ header: undefined });
    await openRealtime(bare.realtime);
    assert.equal(document.count(), 0);
    await bare.realtime.close();

    // Soket kopunca dinleyici kalkar; yeniden bağlanıp özellik duyurulunca yeniden tek dinleyici olur.
    const { realtime, clock } = setup({ header: 'perf_report' });
    const first = await openRealtime(realtime);
    assert.equal(document.count(), 1);
    first.close(1006, 'network lost');
    assert.equal(document.count(), 0, 'soket kopunca ölçümle birlikte kalktı');
    clock.advance(1000);
    await tick();
    const second = FakeWebSocket.instances.at(-1);
    second.open();
    second.receive({ type: 'Ready', protocolVersion: 1, connectionId: connectionB, playerId: player, sessionEpoch: '8', authorityGeneration: '3' });
    await tick();
    await tick();
    assert.equal(document.count(), 1, 'yeniden başlayan ölçüm tek dinleyici ekler');
    await realtime.close();
    assert.equal(document.count(), 0, 'kapanışta kalktı');
  } finally { restoreDocument(); restoreFrames(); }
});

/** Rust'ın da okuduğu ortak PerfReport vektörleri: Open Play'de `sdks/contract/`, yayımlanan SDK deposunda `contract/` altındadır. */
const perfVectorPath = [
  new URL('../../contract/realtime-client-perf-frames.json', import.meta.url),
  new URL('../contract/realtime-client-perf-frames.json', import.meta.url),
].map((url) => fileURLToPath(url)).find((path) => existsSync(path));

test('perf_report_frame_matches_the_shared_wire_vector', async () => {
  assert.ok(perfVectorPath, 'realtime-client-perf-frames.json bulunamadı');
  const vector = JSON.parse(readFileSync(perfVectorPath, 'utf8')).frames.find((frame) => frame.label === 'perf-report-typical');
  assert.ok(vector, 'perf-report-typical vektörü yok');
  const wire = JSON.parse(vector.wire);
  assert.deepEqual(wire, vector.expect, 'vektörün kendi wire ve expect alanları aynı çerçeveyi anlatır');
  const frames = new FakeFrames();
  const restore = installFrames(frames);
  try {
    const { realtime, clock } = setup({ header: 'perf_report' });
    const socket = await openRealtime(realtime);
    // Ölçümü vektörün değerlerine sür: `fps` Hz'de düzenli kareler, `windowMs` uzunluğunda tek pencere.
    clientFrames(frames, clock, 0, vector.expect.windowMs, 1000 / vector.expect.fps);
    const sent = perfReports(socket);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0], wire);
    assert.deepEqual(sent[0], vector.expect);
    assert.deepEqual(Object.keys(sent[0]).sort(), Object.keys(wire).sort(), 'anahtar kümesi tel anahtar kümesiyle birebir aynı');
    await realtime.close();
  } finally { restore(); }
});
