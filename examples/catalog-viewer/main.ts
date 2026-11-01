/**
 * # examples::catalog-viewer
 *
 * **Neden var:** Bir oyunun (ya da başka bir tüketicinin) panelden yönetilen eşya tanımını, veri satırlarını ve 3B modelini
 * yalnız SDK ile okuyup gösterebildiğini kanıtlayan en küçük referans sayfa (SPEC-0197 S3c; `docs/oyun-katalog-entegrasyonu.md`).
 * **Kapsam:** oyuncu oturumu (çerez), `catalog.items` okuması, ilk eşyanın veri satırları, `three` r160 `GLTFLoader` ile glb ve
 * `watchCatalogEntry` ile 60 saniyelik koşullu yoklama; panelde veri ya da model değişince sayfa yeniden yüklenmeden güncellenir.
 * **Sahip olduğu tipler:** yok; yalnız `start` bu dosyanın girişidir.
 *
 * Sayfa adresi: `index.html?base=<API kökü>&env=<environment UUID>`. Katalog metinleri yalnız `textContent` ile yazılır.
 */
import { createPlayerClient, watchCatalogEntry, type PlayerCatalogEntry } from "@open-play/sdk";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";

const params = new URLSearchParams(location.search);
const baseUrl = params.get("base") ?? location.origin;
const environmentId = params.get("env") ?? "";

const statusEl = document.getElementById("status") as HTMLElement;
const dataEl = document.getElementById("data") as HTMLElement;
const canvasHost = document.getElementById("viewer") as HTMLElement;

/** Durum satırını düz metin olarak yazar. */
function say(text: string): void {
  statusEl.textContent = text;
}

/** Veri satırlarını `anahtar = değer` listesi olarak (düz metin) çizer. */
function renderData(entry: PlayerCatalogEntry): void {
  dataEl.replaceChildren();
  const heading = document.createElement("h2");
  heading.textContent = `${entry.name ?? entry.key} (sürüm ${entry.definitionVersion})`;
  dataEl.append(heading);
  const list = document.createElement("ul");
  for (const row of entry.data) {
    const item = document.createElement("li");
    item.textContent = `${row.key} = ${String(row.value)}`;
    list.append(item);
  }
  dataEl.append(list);
}

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
canvasHost.append(renderer.domElement);
const scene = new THREE.Scene();
scene.add(new THREE.HemisphereLight(0xffffff, 0x444466, 2));
const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1000);
camera.position.set(0, 1, 3);
const controls = new OrbitControls(camera, renderer.domElement);
const clock = new THREE.Clock();
let mixer: THREE.AnimationMixer | null = null;
let current: THREE.Object3D | null = null;
let loadedSha = "";

/** Canvas'ı kapsayıcıya sığdırır. */
function resize(): void {
  const width = Math.max(canvasHost.clientWidth, 1);
  const height = Math.max(Math.round(width * 0.66), 1);
  renderer.setSize(width, height, false);
  renderer.domElement.style.width = "100%";
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}
window.addEventListener("resize", resize);
resize();
renderer.setAnimationLoop(() => {
  mixer?.update(clock.getDelta());
  controls.update();
  renderer.render(scene, camera);
});

/**
 * glb'yi yükler; adres içeriğe göredir (`sha256`), bu yüzden aynı sha tekrar indirilmez.
 *
 * # Parametreler
 * - `entry: PlayerCatalogEntry` — modeli olan ya da olmayan katalog satırı
 */
async function showModel(entry: PlayerCatalogEntry, url: string | null): Promise<void> {
  const sha = entry.model?.glb.sha256 ?? "";
  if (sha === loadedSha) return;
  loadedSha = sha;
  if (current) { scene.remove(current); current = null; mixer = null; }
  if (entry.model === null || url === null) return;
  const loader = new GLTFLoader();
  loader.setWithCredentials(true);
  const gltf = await loader.loadAsync(url);
  current = gltf.scene;
  scene.add(current);
  const first = gltf.animations[0];
  if (first) { mixer = new THREE.AnimationMixer(current); mixer.clipAction(first).play(); }
  const box = new THREE.Box3().setFromObject(current);
  const size = box.getSize(new THREE.Vector3()).length() || 1;
  controls.target.copy(box.getCenter(new THREE.Vector3()));
  camera.position.copy(controls.target).add(new THREE.Vector3(0, size * 0.3, size * 1.2));
}

/** Oturum açar, ilk eşyayı okur ve değişimi izler. */
async function start(): Promise<void> {
  if (environmentId === "") { say("env parametresi gerekli."); return; }
  const player = createPlayerClient({ baseUrl, environmentId });
  await player.signInGuest();
  const catalog = player.catalog;
  const page = await catalog.items.list({ limit: 1 });
  if (page.status !== 200 || page.value.items.length === 0) { say("Katalogda eşya yok."); return; }
  const key = page.value.items[0]!.key;
  say(`İzleniyor: ${key}`);
  const abort = new AbortController();
  window.addEventListener("pagehide", () => abort.abort());
  await watchCatalogEntry<PlayerCatalogEntry>((options) => catalog.items.get(key, options), {
    intervalMs: 60_000,
    signal: abort.signal,
    onChange: (entry, etag) => {
      renderData(entry);
      say(`Güncellendi (${etag})`);
      const url = entry.model === null ? null : catalog.modelUrl(entry.model);
      showModel(entry, url).catch(() => say("Model yüklenemedi."));
    },
    onError: () => say("Katalog okunamadı; yeniden denenecek."),
  });
}

start().catch(() => say("Başlatılamadı."));
