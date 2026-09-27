/**
 * Framework-neutral oyun client composition ve binding compatibility pin'i.
 *
 * **Neden var:** Oyun kodu session, private/public plugin ve realtime
 * lifecycle'ını ayrı sahiplerle kurduğunda account switch, StrictMode ve
 * dispose yarışlarında scope sızıntısı oluşur. `GameClient` bu parçaları tek
 * `PlayerClient` sahibi altında birleştirir; oyun DTO'su, reducer, ekonomi veya
 * render politikası içermez.
 * **Kapsam:** Exact plugin metadata pin'i, private/public binding kurulumu,
 * session generation fence'i ve bounded local cleanup. React, Next veya belirli
 * bir oyun motorına bağımlı değildir.
 */

import { CrxError, ErrorKind } from "./error.js";
import type {
  BoundPlugin,
  PluginBinding,
  PluginCodecProfile,
  PluginCommandMap,
  PluginModuleMap,
  PluginQueryMap,
  PublicBoundPlugin,
} from "./plugin.js";
import {
  createPlayerClient,
  type AuthenticatedSession,
  type PlayerClient,
  type PlayerClientOptions,
  type PlayerSession,
  type SessionState,
} from "./player.js";
import type { RealtimeClient } from "./realtime.js";

/** Runtime binding'in doğrulanmış metadata'sı; semver yorumlanmaz. */
export interface PluginBindingMetadata {
  /** Plugin namespace'i. */
  readonly pluginId: string;
  /** Artifact'ın exact sürümü. */
  readonly version: string | number;
  /** Exact resolved schema SHA-256. */
  readonly schemaSha256: string;
  /** Host realtime protocol major. */
  readonly protocolVersion: number;
  /** Binding'in seçtiği wire codec. */
  readonly codecProfile: PluginCodecProfile;
}

/** Bir oyunun kabul ettiği plugin binding metadata'sı. */
export interface PluginCompatibilityPin {
  /** Beklenen plugin namespace'i. */
  readonly pluginId: string;
  /** Beklenen exact resolved schema SHA-256. */
  readonly schemaSha256: string;
  /** Beklenen host protocol major. */
  readonly protocolVersion: number;
  /** Beklenen wire codec profili. */
  readonly codecProfile: PluginCodecProfile;
  /** Verilirse semver aralığı değil exact version eşleşmesi aranır. */
  readonly version?: string | number;
}

/** Compatibility pin'inin uzun adı; iki ad aynı exact-match sözleşmesini taşır. */
export type PluginBindingCompatibility = PluginCompatibilityPin;

/** Tek PlayerClient sahibi olan oyun client kurulumu. */
export interface GameClientOptions {
  /** Test veya üst lifecycle tarafından sağlanan PlayerClient; GameClient dispose etmez. */
  readonly player?: PlayerClient;
  /** PlayerClient verilmezse oluşturulacak cookie-session ayarları. */
  readonly playerOptions?: PlayerClientOptions;
}

/**
 * Binding metadata'sını okur ve yeni bir immutable değer döndürür.
 *
 * **Neden yazıldı:** Oyun manifesti doğrudan binding objesine bağlanmadan
 * release log'una ve compatibility kontrolüne güvenli metadata alabilmelidir.
 * **Kullanım:** `assertPluginBindingCompatibility` öncesi veya diagnostics
 * çıktısında çağrılır; ağ isteği yapmaz.
 *
 * # Parametreler
 * - `binding: PluginBinding` — generated, schema-pinli binding.
 *
 * # Dönüş
 * - `PluginBindingMetadata` — binding'den alınan exact compatibility alanları.
 *
 * # Hatalar
 * - `CrxError(UpgradeRequired)` — binding metadata'sı eksik veya geçersizse.
 */
export function getPluginBindingMetadata(binding: PluginBinding): PluginBindingMetadata {
  validateMetadata(binding);
  return Object.freeze({
    pluginId: binding.pluginId,
    version: binding.version,
    schemaSha256: binding.schemaSha256,
    protocolVersion: binding.protocolVersion,
    codecProfile: binding.codecProfile,
  });
}

/**
 * Generated binding'i exact compatibility pin'i ile karşılaştırır.
 *
 * **Sözleşme:** Schema hash, protocol major ve codec profile her zaman exact
 * eşleşir. Version verilmişse semver range veya major/minor tahmini yapılmaz;
 * bilinmeyen binding fail-closed olarak reddedilir.
 *
 * # Parametreler
 * - `binding: PluginBinding` — çalıştırılmak istenen generated binding.
 * - `pin: PluginCompatibilityPin` — oyunun release manifestindeki beklenti.
 *
 * # Dönüş
 * - `void` — bütün exact alanlar eşleştiyse.
 *
 * # Hatalar
 * - `CrxError(UpgradeRequired)` — pin veya binding eşleşmiyorsa.
 */
export function assertPluginBindingCompatibility(binding: PluginBinding, pin: PluginCompatibilityPin): void {
  const metadata = getPluginBindingMetadata(binding);
  if (!validPin(pin) || metadata.pluginId !== pin.pluginId || metadata.schemaSha256 !== pin.schemaSha256 ||
      metadata.protocolVersion !== pin.protocolVersion || metadata.codecProfile !== pin.codecProfile ||
      pin.version !== undefined && metadata.version !== pin.version) {
    throw compatibilityError();
  }
}

/**
 * Session, plugin ve realtime lifecycle'ını tek oyun sahibi altında toplar.
 *
 * **Neden yazıldı:** Oyun-specific adapter'ların aynı account/environment
 * scope'unu kullanmasını ve session generation değişince eski private child
 * binding'lerinin etkisiz kalmasını sağlar.
 * **Kullanım:** Oyun bir kez `createGameClient` çağırır; oyun policy'si kendi
 * adapter'ında kalır, bu sınıf yalnız generic SDK composition yapar.
 *
 * # Parametreler
 * - `options: GameClientOptions` — mevcut PlayerClient veya oluşturma ayarları.
 *
 * # Hatalar
 * - `CrxError(Configuration)` — hem player hem playerOptions verilirse veya
 *   ikisi de eksikse.
 */
export class GameClient {
  readonly #player: PlayerClient;
  readonly #ownsPlayer: boolean;
  readonly #privatePlugins = new Set<{ dispose(): void }>();
  readonly #publicPlugins = new Set<{ dispose(): void }>();
  #sessionUnsubscribe: (() => void) | undefined;
  #sessionGeneration: bigint | undefined;
  #disposed = false;

  /** PlayerClient'ı kurar veya verilen tek instance'ı composition sahibi yapar. */
  constructor(options: GameClientOptions) {
    if (!options || options.player !== undefined && options.playerOptions !== undefined ||
        options.player === undefined && options.playerOptions === undefined) throw configurationError();
    this.#ownsPlayer = options.player === undefined;
    this.#player = options.player ?? createPlayerClient(options.playerOptions as PlayerClientOptions);
    const state = this.#player.session.state;
    this.#sessionGeneration = authenticatedGeneration(state);
    this.#sessionUnsubscribe = this.#player.session.subscribe((next) => this.#onSessionState(next));
  }

  /** GameClient'ın tek PlayerClient sahibi. */
  get player(): PlayerClient { return this.#player; }

  /** Player session lifecycle'ı. */
  get session(): PlayerSession { return this.#player.session; }

  /** Player'a ait tek generic realtime bağlantısı. */
  get realtime(): RealtimeClient { return this.#player.realtime; }

  /**
   * Private generated binding'i current authenticated generation'a bağlar.
   *
   * # Parametreler
   * - `binding: PluginBinding` — generated plugin binding.
   * - `pin: PluginCompatibilityPin | undefined` — varsa exact release pin'i.
   *
   * # Dönüş
   * - `BoundPlugin` — session-scoped query/command/module descriptor façade'ı.
   *
   * # Hatalar
   * - `CrxError(UpgradeRequired)` — compatibility pin uyuşmazsa.
   * - `CrxError(Auth|Disposed)` — session authenticated değilse veya client kapalıysa.
   */
  plugin<
    TQueries extends PluginQueryMap,
    TCommands extends PluginCommandMap,
    TModules extends PluginModuleMap,
  >(
    binding: PluginBinding<TQueries, TCommands, TModules>,
    pin?: PluginCompatibilityPin,
  ): BoundPlugin<TQueries, TCommands, TModules> {
    this.#assertAlive();
    if (pin !== undefined) assertPluginBindingCompatibility(binding, pin);
    const plugin = this.#player.plugin(binding);
    this.#privatePlugins.add(plugin);
    return plugin;
  }

  /**
   * Public generated binding'i credential'sız query façade'sına bağlar.
   *
   * # Parametreler
   * - `binding: PluginBinding` — public query metadata'sı taşıyan generated binding.
   * - `pin: PluginCompatibilityPin | undefined` — varsa exact release pin'i.
   *
   * # Dönüş
   * - `PublicBoundPlugin` — yalnız anonymous/public query'leri taşıyan façade.
   *
   * # Hatalar
   * - `CrxError(UpgradeRequired)` — compatibility pin uyuşmazsa.
   * - `CrxError(Disposed)` — client kapalıysa.
   */
  publicPlugin<
    TQueries extends PluginQueryMap,
    TCommands extends PluginCommandMap,
    TModules extends PluginModuleMap,
  >(
    binding: PluginBinding<TQueries, TCommands, TModules>,
    pin?: PluginCompatibilityPin,
  ): PublicBoundPlugin<TQueries, TCommands, TModules> {
    this.#assertAlive();
    if (pin !== undefined) assertPluginBindingCompatibility(binding, pin);
    const plugin = this.#player.publicPlugin(binding);
    this.#publicPlugins.add(plugin);
    return plugin;
  }

  /**
   * Child façade'ları ve GameClient'ın oluşturduğu PlayerClient'ı kapatır.
   *
   * # Dönüş
   * - `Promise<void>` — local cleanup tamamlandığında çözülür; server logout yapmaz.
   */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#sessionUnsubscribe?.();
    this.#sessionUnsubscribe = undefined;
    this.#disposeChildren(this.#privatePlugins);
    this.#disposeChildren(this.#publicPlugins);
    if (this.#ownsPlayer) await this.#player.dispose();
  }

  #onSessionState(state: SessionState): void {
    if (this.#disposed) return;
    const nextGeneration = authenticatedGeneration(state);
    if (nextGeneration === undefined || this.#sessionGeneration !== undefined && nextGeneration !== this.#sessionGeneration) {
      this.#disposeChildren(this.#privatePlugins);
    }
    this.#sessionGeneration = nextGeneration;
  }

  #disposeChildren(children: Set<{ dispose(): void }>): void {
    for (const child of children) child.dispose();
    children.clear();
  }

  #assertAlive(): void {
    if (this.#disposed) throw new CrxError(ErrorKind.Disposed);
  }
}

/** Game-neutral composition factory. */
export function createGameClient(options: GameClientOptions): GameClient {
  return new GameClient(options);
}

function authenticatedGeneration(state: SessionState): bigint | undefined {
  return state.status === "authenticated" ? (state as AuthenticatedSession).generation : undefined;
}

function validateMetadata(binding: PluginBinding): void {
  if (!binding || typeof binding.pluginId !== "string" || binding.pluginId.length === 0 ||
      !(typeof binding.version === "string" || typeof binding.version === "number") ||
      typeof binding.schemaSha256 !== "string" || !/^[a-f0-9]{64}$/.test(binding.schemaSha256) ||
      !Number.isSafeInteger(binding.protocolVersion) || binding.protocolVersion < 1 ||
      binding.codecProfile !== "rest-v0-lossless-number" && binding.codecProfile !== "plugin-v1-decimal-int64") {
    throw compatibilityError();
  }
}

function validPin(pin: PluginCompatibilityPin): boolean {
  return Boolean(pin) && typeof pin.pluginId === "string" && pin.pluginId.length > 0 &&
    typeof pin.schemaSha256 === "string" && /^[a-f0-9]{64}$/.test(pin.schemaSha256) &&
    Number.isSafeInteger(pin.protocolVersion) && pin.protocolVersion >= 1 &&
    (pin.codecProfile === "rest-v0-lossless-number" || pin.codecProfile === "plugin-v1-decimal-int64") &&
    (pin.version === undefined || typeof pin.version === "string" && pin.version.length > 0 || typeof pin.version === "number" && Number.isSafeInteger(pin.version));
}

function compatibilityError(): CrxError {
  return new CrxError(ErrorKind.UpgradeRequired, null, 0, { code: "plugin_binding_mismatch", operation: "game_binding" });
}

function configurationError(): CrxError {
  return new CrxError(ErrorKind.Configuration, null, 0, { operation: "game_client" });
}
