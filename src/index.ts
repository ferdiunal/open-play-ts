/** Character Runtime TypeScript SDK — SPEC-0015'in 25 core ve SPEC-0029'un 20 klan operasyonu. */
import { CrxApi } from "./generated/api.js";
import { Transport, type ClientOptions } from "./transport.js";
import { createServerCatalog, type Catalog, type ServerCatalogEntry } from "./catalog.js";
/** Tipli istemci; browser/oyunda server key değil, client key kullanılır. */
export class CrxClient extends CrxApi {
  /** Katalog okuması (SPEC-0197 S3b): sunucu kitlesi, her satır `visibility` ve `contentRevision` ile; koşullu GET (`ifNoneMatch` → 304). */
  readonly catalog: Catalog<ServerCatalogEntry>;
  /** Ağ isteği göndermeden transport'u kurar; credential private tutulur. */
  constructor(options: ClientOptions) {
    const transport = new Transport(options);
    super(transport);
    this.catalog = createServerCatalog(transport);
  }
}
export type { ClientOptions, RequestOptions } from "./transport.js";
export type { PaginationOptions } from "./pagination.js";
export { watchCatalogEntry } from "./catalog.js";
export type {
  Catalog,
  CatalogClip,
  CatalogCollection,
  CatalogDataKind,
  CatalogEntryKind,
  CatalogListOptions,
  CatalogModel,
  CatalogModelFacts,
  CatalogPage,
  CatalogReadOptions,
  CatalogResult,
  CatalogVisibility,
  PlayerCatalogEntry,
  PlayerDataEntry,
  ServerCatalogEntry,
  ServerDataEntry,
  WatchCatalogOptions,
} from "./catalog.js";
export { CrxError, ErrorKind, ACCOUNT_BANNED_CODE } from "./error.js";
export { encodeModel, decodeModel } from "./codec.js";
export { parseJson, stringifyJson, LosslessNumber } from "./json.js";
export type { JsonValue } from "./json.js";
export type * from "./generated/models.js";
export type { OperationId, OperationInputs, OperationOutputs } from "./generated/operations.js";
export { GameClient, createGameClient, assertPluginBindingCompatibility, getPluginBindingMetadata } from "./game.js";
export type {
  GameClientOptions,
  PluginBindingCompatibility,
  PluginBindingMetadata,
  PluginCompatibilityPin,
} from "./game.js";
export { createPlayerClient, OAUTH_PENDING_STORAGE_KEY, OAUTH_PENDING_TTL_MS, OAuthBindingCode, OAuthIntent } from "./player.js";
export {
  createMemoryGuestBootstrapStore,
  createStorageGuestBootstrapStore,
} from "./guest-bootstrap.js";
export type {
  GuestBootstrapScope,
  GuestBootstrapStorageLike,
  GuestBootstrapStore,
} from "./guest-bootstrap.js";
export type {
  AuthenticatedSession,
  ChangePasswordInput,
  LinkedIdentity,
  OAuthStartResult,
  PasswordResetRequestInput,
  PlayerClient,
  PlayerClientOptions,
  PlayerIdentities,
  PlayerSession,
  RenameInput,
  RenameResult,
  ResetPasswordInput,
  SessionOperationOptions,
  SessionState,
  SignInEmailInput,
  SignUpEmailInput,
  UpgradeGuestInput,
} from "./player.js";
export type {
  CommandLookupResult,
  PluginCommandAttempt,
  PluginCommandLookup,
  PluginExecuteOptions,
  PluginLogicalCommandExecutor,
  PluginRequestExecutor,
} from "./plugin.js";
export * from "./realtime.js";
