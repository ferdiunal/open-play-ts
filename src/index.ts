/** Open Play TypeScript SDK: REST client, player session, plugin bindings and realtime client. */
import { CrxApi } from "./generated/api.js";
import { Transport, type ClientOptions } from "./transport.js";
import { createServerCatalog, type ServerCatalog } from "./catalog.js";
import { createServerRewards, type ServerRewards } from "./rewards.js";
/** Tipli istemci; browser/oyunda server key değil, client key kullanılır. */
export class CrxClient extends CrxApi {
  /** Katalog okuması: sunucu kitlesi, her satır `visibility` ve `contentRevision` ile; koşullu GET (`ifNoneMatch` → 304). */
  readonly catalog: ServerCatalog;
  /** Ödül tablosu kaydı (`POST /v1/reward-tables`): yeni sürüm olarak yazar; sunucu anahtarı gerekir. */
  readonly createRewardTable: ServerRewards["createRewardTable"];
  /** Ödül tablosunun güncel sürümünü okur (`GET /v1/reward-tables/{key}`). */
  readonly getRewardTable: ServerRewards["getRewardTable"];
  /** Tablodan idempotent ödül verir (`POST /v1/reward-tables/{key}/grant`); yanıtta çekiliş tohumu yoktur. */
  readonly grantRewardTable: ServerRewards["grantRewardTable"];
  /** Ağ isteği göndermeden transport'u kurar; credential private tutulur. */
  constructor(options: ClientOptions) {
    const transport = new Transport(options);
    super(transport);
    this.catalog = createServerCatalog(transport);
    const rewards = createServerRewards(transport);
    this.createRewardTable = rewards.createRewardTable;
    this.getRewardTable = rewards.getRewardTable;
    this.grantRewardTable = rewards.grantRewardTable;
  }
}
export type { ClientOptions, RequestOptions } from "./transport.js";
export type { PaginationOptions } from "./pagination.js";
export { watchCatalogEntry } from "./catalog.js";
export { watchCatalogGroup, formatScaled } from "./catalog-groups.js";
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
  PlayerCatalog,
  PlayerCatalogEntry,
  PlayerDataEntry,
  ServerCatalog,
  ServerCatalogEntry,
  ServerDataEntry,
  WatchCatalogOptions,
} from "./catalog.js";
export type {
  CatalogGroupListOptions,
  GroupEntry,
  GroupFieldBase,
  GroupRef,
  GroupValue,
  PlayerCatalogGroups,
  PlayerGroupEntryView,
  PlayerGroupField,
  PlayerGroupSnapshot,
  PlayerGroupSummary,
  ServerCatalogGroups,
  ServerGroupEntryView,
  ServerGroupField,
  ServerGroupSnapshot,
  ServerGroupSummary,
  TableCell,
  TableColumn,
  TableColumnBase,
  TableFieldSettings,
  TableRow,
} from "./catalog-groups.js";
export type {
  LeaderboardOrder,
  LeaderboardScoreUnit,
  LeaderboardSeasonKind,
  PlayerLeaderboardInfo,
  PlayerLeaderboardOptions,
  PlayerLeaderboardRow,
  PlayerLeaderboardView,
} from "./leaderboard.js";
export { PlayerDataConflict, PlayerDataErrorCode, playerDataErrorCode } from "./player-data.js";
export type {
  PlayerData,
  PlayerDataItem,
  PlayerDataRecord,
  PlayerDataRequestOptions,
  PlayerDataValue,
  PlayerDataWritten,
} from "./player-data.js";
export type {
  CreateCharacterInput,
  InventoryChange,
  InventorySlot,
  ItemConsumed,
  MerchantBuyInput,
  MerchantSellInput,
  MerchantTrade,
  PlayerActionOptions,
  PlayerCharacter,
  PlayerCharacterActions,
  PlayerInventoryActions,
  PlayerItemActions,
  PlayerItemInstance,
  PlayerMerchantActions,
  PlayerVersionedActionOptions,
} from "./player-actions.js";
export type {
  LoginRewardAmount,
  LoginRewardClaim,
  LoginRewardRequestOptions,
  LoginRewardStatus,
  PlayerLoginReward,
} from "./login-reward.js";
export { ServerClock, ServerClockTerminalReason } from "./server-clock.js";
export type {
  ServerClockDocument,
  ServerClockEventTarget,
  ServerClockObserver,
  ServerClockObserverConstructor,
  ServerClockOptions,
  ServerClockState,
  ServerClockTimingEntry,
} from "./server-clock.js";
export { StoreBuyErrorCode, storeBuyErrorCode } from "./store.js";
export type {
  PlayerStore,
  StoreBadge,
  StoreBuyOptions,
  StoreBuyResult,
  StoreCatalog,
  StoreCatalogOptions,
  StoreItem,
  StoreListing,
  StorePage,
  StorePaymentKind,
  StorePrice,
  StoreRequestOptions,
} from "./store.js";
export type {
  RewardDrop,
  RewardDropInput,
  RewardGrant,
  RewardGrantInput,
  RewardRequestOptions,
  RewardSource,
  RewardTable,
  RewardTableDraft,
  RewardTableEntry,
  RolledReward,
  ServerRewards,
} from "./rewards.js";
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
export { createPlayerClient, OAUTH_PENDING_STORAGE_KEY, OAUTH_PENDING_TTL_MS, OAuthBindingCode, OAuthIntent, OAuthPopupCode } from "./player.js";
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
  AccountDeleteConfirmation,
  ChangePasswordInput,
  DeleteAccountInput,
  LinkedIdentity,
  OAuthPopupOptions,
  OAuthStartResult,
  PasswordResetRequestInput,
  PlayerClient,
  PlayerClientOptions,
  PlayerCookieAuth,
  PlayerIdentities,
  PlayerSession,
  PlayerTokenAuth,
  PlayerTokenStorage,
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
  DeviceRegistration,
  DevicePlatform,
  EnableWebPushInput,
  FcmPushConfig,
  InboxNotification,
  InboxPage,
  InboxQuery,
  NotificationChannelKind,
  NotificationStatus,
  OneSignalPushConfig,
  PlayerNotifications,
  PushConfig,
  PushProvider,
  RegisterDeviceInput,
  UnregisterDeviceInput,
  WebPushResult,
} from "./notifications.js";
export type {
  CommandLookupResult,
  PluginCommandAttempt,
  PluginCommandLookup,
  PluginExecuteOptions,
  PluginLogicalCommandExecutor,
  PluginRequestExecutor,
} from "./plugin.js";
export * from "./realtime.js";
