/**
 * Sayfa kare hızı (FPS) ölçümü: `requestAnimationFrame` karelerini sayıp pencere başına tek rapor üretir.
 *
 * **Neden var:** Realtime sunucusu panelin canlı izlemesi için istemcinin kendi gördüğü FPS'i ister (SPEC-0248 K9/K11).
 * Ölçüm oyun koduna dokunmadan SDK içinde yapılır; tarayıcı API'leri (`requestAnimationFrame`, saat, sayfa görünürlüğü)
 * dışarıdan verildiği için sınıf Node testlerinde deterministik koşar.
 * **Kapsam:** Kare sayımı, 1 sn'lik kovalar, pencere kapanışı ve geçersiz pencerelerin (gizli sayfa, kare boşluğu,
 * geri giden saat, `discardWindow()` ile atılanlar) atılması. Ağ, soket ve çerçeve biçimi `realtime.ts`'tedir.
 * **Kare zamanı:** `requestAnimationFrame` geri çağrısının kendi zaman damgası (vsync anı) kullanılır; geri çağrı içinde saati okumak
 * ana iş parçacığı gecikmesini ölçüme katar ve `fps`'i sistematik oynatır. Damga yoksa (çoklu doldurma) `now()`'a düşülür.
 * **Sahip olduğu tipler:** `FrameRateMeter`, `FrameRateMeterOptions`, `FrameRateWindow`.
 *
 * Değerler istemci beyanıdır: panelde "bildirilen" olarak gösterilir, oynanışta ya da hile savunmasında kullanılmaz.
 */

/** Varsayılan ölçüm penceresi (ms); sunucunun `windowMs` aralığının (1 000..=60 000) içindedir. */
const DEFAULT_WINDOW_MS = 5_000;
/** Pencere alt sınırı (ms); sunucu daha kısa pencereyi sessizce atar. */
const MIN_WINDOW_MS = 1_000;
/** Pencere üst sınırı (ms); sunucu daha uzun pencereyi sessizce atar. */
const MAX_WINDOW_MS = 60_000;
/** `fpsLow` kovasının uzunluğu (ms): en düşük TAM 1 sn'lik dilim. */
const BUCKET_MS = 1_000;
/** `fps` ve `fpsLow` üst sınırı; sunucu 1000'in üstünü kabul etmez. */
const VALUE_CAP = 1_000;
/**
 * İki kare arasında bu süreden uzun boşluk (ms) sayfanın askıya alındığını gösterir.
 *
 * Gizli sekmede tarayıcı kare üretmez; sayfa dönünce ilk karede `visible()` doğrudur ama aradaki boşluk sahte düşük
 * FPS üretirdi. Daha kısa takılmalar (örneğin 1-3 sn) gerçek ölçümdür ve `fpsLow`'a sıfır kova olarak yansır; kısa bir
 * gizlenmeyi (alt-tab) bu kural yakalayamaz, onu `visibilitychange` ile çağrılan `discardWindow()` atar.
 */
const SUSPENSION_GAP_MS = 3_000;

/** Bir pencerenin ölçüm sonucu. */
export interface FrameRateWindow {
  /**
   * Pencerede saniyedeki kare sayısı: `round(kare x 1000 / geçen ms)`, 0..=1000.
   *
   * Yuvarlanır, kesilmez: kare sayısı tam sayıdır ama geçen süre kesirlidir (5 sn'lik pencere 5 000,4 ms sürebilir), `floor` bu yüzden
   * 60 Hz'lik sağlıklı bir ekranda pencerelerin yarısından çoğunda bir eksik (59) okurdu.
   */
  readonly fps: number;
  /** Penceredeki en düşük tam 1 sn'lik kovanın kare sayısı, 0..=`fps`. */
  readonly fpsLow: number;
  /** Pencerenin gerçek uzunluğu (ms, tam sayı); kapanış karesi pencere sonunu biraz geçebilir. */
  readonly windowMs: number;
}

/** `FrameRateMeter` kurulumu; tarayıcı API'leri dışarıdan verilir. */
export interface FrameRateMeterOptions {
  /** `requestAnimationFrame` eşdeğeri; bekleyen kareyi tanımlayan tutamacı döndürür. */
  readonly raf: (callback: (timestamp: number) => void) => number;
  /** `cancelAnimationFrame` eşdeğeri. */
  readonly caf: (handle: number) => void;
  /** Milisaniye cinsinden saat; yalnız `raf` geri çağrısı zaman damgası vermezse kare zamanı bundan okunur. */
  readonly now: () => number;
  /** Sayfa şu an görünür mü (`document.visibilityState !== "hidden"`). */
  readonly visible: () => boolean;
  /** Ölçüm penceresi (ms); varsayılan 5 000, 1 000..=60 000 aralığına çekilir. */
  readonly windowMs?: number;
  /** Her geçerli pencere kapanınca bir kez çağrılır; fırlattığı hata yutulur ve ölçüm sürer. */
  readonly onWindow: (report: FrameRateWindow) => void;
}

/**
 * Kare sayarak pencere başına FPS ve en kötü 1 sn'lik kova üretir.
 *
 * **Neden yazıldı:** Sunucu yalnız istemcinin görebildiği değeri (ekranda çizilen kare hızı) ister; ağ gecikmesinden
 * ya da sunucu tick'inden türetilemez.
 * **Kullanım:** `start()` kare döngüsünü başlatır, `stop()` bekleyen kareyi iptal eder. Pencereler ardışıktır: kapanış
 * karesi bir sonraki pencerenin ilk karesidir, kare kaybolmaz. Gizli sayfa görülen, kare boşluğu içeren ya da saati
 * geri giden pencere rapor üretmeden atılır; sıfır ya da uydurma değer yazılmaz. Sayfa gizlenip dönünce tarayıcı kare
 * üretmez ve hiçbir kare gizliliği görmez: `visibilitychange` olayını dinleyen çağıran `discardWindow()` ile yarım pencereyi atar.
 */
export class FrameRateMeter {
  readonly #raf: (callback: (timestamp: number) => void) => number;
  readonly #caf: (handle: number) => void;
  readonly #now: () => number;
  readonly #visible: () => boolean;
  readonly #windowMs: number;
  readonly #onWindow: (report: FrameRateWindow) => void;
  /** Pencerenin 1 sn'lik kovalarındaki kare sayıları; kapanış karesi hiçbir kovaya girmez. */
  readonly #buckets: number[];
  #running = false;
  #handle: number | undefined;
  /** Geçerli pencerenin ilk karesinin zamanı; pencere yoksa `undefined`. */
  #origin: number | undefined;
  /** Son karenin zamanı; boşluk ve geri giden saat denetimi için. */
  #last: number | undefined;
  /** Geçerli pencerede sayılan kare. */
  #frames = 0;
  /** Pencerede gizli sayfa ya da kare boşluğu görüldü: pencere atılacak. */
  #tainted = false;

  /**
   * Ölçüm sınıfını kurar; kare döngüsü `start()` ile başlar.
   *
   * # Parametreler
   * - `options: FrameRateMeterOptions` — tarayıcı API'leri, pencere süresi ve sonuç geri çağrısı
   */
  constructor(options: FrameRateMeterOptions) {
    this.#raf = options.raf;
    this.#caf = options.caf;
    this.#now = options.now;
    this.#visible = options.visible;
    this.#onWindow = options.onWindow;
    const requested = options.windowMs;
    this.#windowMs = requested === undefined || !Number.isFinite(requested)
      ? DEFAULT_WINDOW_MS
      : Math.min(MAX_WINDOW_MS, Math.max(MIN_WINDOW_MS, Math.trunc(requested)));
    this.#buckets = new Array<number>(Math.ceil(this.#windowMs / BUCKET_MS)).fill(0);
  }

  /** Kare döngüsünü başlatır; çalışırken tekrar çağrılması etkisizdir. İlk görünür kare ilk pencereyi açar. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#last = undefined;
    this.#resetWindow();
    this.#handle = this.#raf(this.#tick);
  }

  /** Bekleyen kareyi iptal eder ve yarım pencereyi atar; durmuşken çağrılması etkisizdir. */
  stop(): void {
    if (!this.#running) return;
    this.#running = false;
    const handle = this.#handle;
    this.#handle = undefined;
    this.#resetWindow();
    if (handle !== undefined) this.#caf(handle);
  }

  /**
   * Yarım kalan pencereyi atar; sonraki görünür kare temiz bir pencere açar. Durmuşken çağrılması zararsızdır.
   *
   * **Neden var:** Gizli sekmede tarayıcı `requestAnimationFrame`'i durdurur; hiçbir kare `visible() === false` görmez ve 3 sn'den kısa
   * gizlenme (alt-tab) kare boşluğu kuralına da takılmaz. Pencere sahte düşük `fps` ve boş kovayla raporlanırdı. Çağıran sayfa
   * görünürlüğü değişince (`visibilitychange`) bunu çağırır.
   */
  discardWindow(): void {
    this.#resetWindow();
  }

  /** Her karede çalışır: önce sonraki kareyi ister (geri çağrı hata verse de döngü sürer), sonra kareyi işler; kare zamanı geri çağrının damgasıdır (yoksa `now()`). */
  readonly #tick = (timestamp: number): void => {
    if (!this.#running) return;
    this.#handle = this.#raf(this.#tick);
    this.#onFrame(typeof timestamp === "number" && Number.isFinite(timestamp) ? timestamp : this.#now(), this.#visible());
  };

  /** Bir kareyi pencereye işler; pencere süresi dolduysa kapatır ve kapanış karesinden yenisini açar. */
  #onFrame(time: number, visible: boolean): void {
    const last = this.#last;
    this.#last = time;
    const origin = this.#origin;
    if (origin === undefined || time < origin || (last !== undefined && time < last)) {
      // Pencere yok (ilk kare ya da gizli başlangıç) ya da saat geri gitti: bu kareden temiz başla (görünürse).
      this.#resetWindow();
      if (visible) this.#begin(time);
      return;
    }
    if (!visible || (last !== undefined && time - last > SUSPENSION_GAP_MS)) this.#tainted = true;
    const elapsed = time - origin;
    if (elapsed >= this.#windowMs) {
      if (!this.#tainted) this.#emit(elapsed);
      this.#resetWindow();
      if (visible) this.#begin(time);
      return;
    }
    if (visible) this.#count(elapsed);
  }

  /** Yeni pencereyi `time` karesiyle açar; açılış karesi pencerenin ilk kovasında sayılır. */
  #begin(time: number): void {
    this.#origin = time;
    this.#count(0);
  }

  /** Pencere içindeki bir kareyi toplam sayaca ve kendi 1 sn'lik kovasına ekler. */
  #count(elapsed: number): void {
    this.#frames += 1;
    const index = Math.floor(elapsed / BUCKET_MS);
    if (index < this.#buckets.length) this.#buckets[index] = (this.#buckets[index] ?? 0) + 1;
  }

  /** Geçerli pencereyi boşaltır; `#last` korunur. */
  #resetWindow(): void {
    this.#origin = undefined;
    this.#frames = 0;
    this.#tainted = false;
    this.#buckets.fill(0);
  }

  /** Kapanan geçerli pencerenin sonucunu hesaplayıp geri çağrıya verir. */
  #emit(elapsed: number): void {
    const fps = Math.min(VALUE_CAP, Math.round((this.#frames * 1000) / elapsed));
    // Yalnız TAM kovalar sayılır; kovası hiç kare almamış dilim (takılma) sıfır sayılır.
    const fullBuckets = Math.floor(elapsed / BUCKET_MS);
    let lowest = Number.POSITIVE_INFINITY;
    for (let index = 0; index < fullBuckets; index++) lowest = Math.min(lowest, this.#buckets[index] ?? 0);
    const fpsLow = Math.min(fps, Math.min(VALUE_CAP, lowest));
    const windowMs = Math.min(MAX_WINDOW_MS, Math.round(elapsed));
    try { this.#onWindow({ fps, fpsLow, windowMs }); } catch { /* uygulama geri çağrısı ölçümü durduramaz */ }
  }
}
