/**
 * Cookie tabanlı oyuncu istemcisi ve generic plugin HTTP bağlayıcısı.
 *
 * **Neden var:** Oyuncu session'ı, developer API anahtarı ve realtime ticket'ı
 * birbirinin yerine kullanılamaz. Bu modül mevcut OpenPlay auth uçlarını
 * `credentials: include` ile tüketir; token gövdesini public state'e taşımaz.
 * **Kapsam:** Misafir (guest) girişi, e-posta + parola girişi/kaydı, misafir→e-posta
 * terfisi, parola değiştirme ve parola sıfırlama (forgot/reset)
 * (the email/password option stays available), Google OAuth giriş/bağlama/kimlik devri akışları (başlangıç + callback
 * tamamlama, binding to the browser), bağlı kimlik listesi, session restore,
 * CSRF rotation, refresh/logout lifecycle'ı, scope generation fence'i ve
 * `PluginBinding` için güvenli HTTP executor.
 * Jeton kipi (`auth: { mode: "token" }`): oturum çerez yerine `Authorization: Bearer` ile taşınır
 * (`credentials: "omit"`, CSRF çağrısı yok), jetonlar `player-tokens.ts` deposunda durur, 401'de tek yenileme + tek tekrar
 * yapılır; açılır pencere girişi (`signInWithPopup`/`linkWithPopup`, yardımcılar `oauth-popup.ts`) ve çerezden jetona tek
 * seferlik geçiş (`adoptCookieSession`) buradadır.
 */

import { canonicalJson, dataRecord, parseJson, type JsonValue } from "./json.js";
import {
  asEnvironmentId,
  asPlayerId,
  asSessionId,
  type EnvironmentId,
  type PlayerId,
  type SessionId,
} from "./ids.js";
import { Diagnostics, type AttemptOptions, type DiagnosticListener } from "./diagnostics.js";
import { ACCOUNT_BANNED_CODE, CrxError, ErrorKind, readErrorEnvelope } from "./error.js";
import { GuestBootstrapVault, type AcquiredGuestBootstrap, type GuestBootstrapStore } from "./guest-bootstrap.js";
import {
  createBoundPlugin,
  createPublicBoundPlugin,
  type BoundPlugin,
  type BoundPluginOptions,
  type PluginBinding,
  type PluginCommandAttempt,
  type PluginCommandLookup,
  type PluginCommandMap,
  type PluginExecuteOptions,
  type PluginLogicalCommandExecutor,
  type PluginModuleMap,
  type PluginOperationDefinition,
  type PluginQueryMap,
  type PluginRequestExecutor,
  type PublicBoundPlugin,
} from "./plugin.js";
import {
  OAuthIntent,
  assertOAuthStorageAvailable,
  consumePendingOAuth,
  writePendingOAuth,
} from "./oauth-binding.js";
import {
  OAuthPopupIntent,
  base64UrlEncode,
  claimSecretDigest,
  closeOAuthPopup,
  createClaimSecret,
  navigateOAuthPopup,
  openOAuthPopup,
  pause,
  type OAuthPopupOptions,
} from "./oauth-popup.js";
import { identify } from "./platform.js";
import { PlayerTokenVault, playerTokenStorageKey, type PlayerTokenSet, type PlayerTokenStorage } from "./player-tokens.js";
import {
  MemoryJournalStore,
  type BrowserAdapter,
  type LockCoordinator,
} from "./browser.js";
import type { RequestOptions } from "./transport.js";
import { createPlayerCatalog, type PlayerCatalog } from "./catalog.js";
import { createPlayerNotifications, type PlayerNotifications, type PlayerNotificationsController } from "./notifications.js";
import {
  decodePlayerLeaderboardView,
  PLAYER_LEADERBOARD_MAX_LIMIT,
  PLAYER_LEADERBOARD_MIN_LIMIT,
  type PlayerLeaderboardOptions,
  type PlayerLeaderboardView,
} from "./leaderboard.js";
import { createPlayerActions, type PlayerCharacterActions, type PlayerInventoryActions, type PlayerItemActions, type PlayerMerchantActions } from "./player-actions.js";
import { createPlayerStore, type PlayerStore } from "./store.js";
import { ServerClock } from "./server-clock.js";
import { createPlayerLoginReward, type PlayerLoginReward } from "./login-reward.js";
import { createPlayerData, type PlayerData } from "./player-data.js";
import {
  RealtimeClient,
  type RealtimeClientOptions,
  type RealtimeCsrfExchangeContext,
  type RealtimeCsrfResponse,
  type RealtimeSession,
} from "./realtime.js";

export { createPluginBinding, PluginCodec } from "./plugin.js";
export { ACCOUNT_BANNED_CODE } from "./error.js";
export { DIAGNOSTIC_KINDS } from "./diagnostics.js";
export type { DiagnosticEvent, DiagnosticKind, DiagnosticListener } from "./diagnostics.js";
export { LINK_QUALITIES } from "./link-meter.js";
export type { LinkQuality, LinkStatus, LinkTraffic } from "./link-meter.js";
export { MAX_REALTIME_PENDING_INPUTS } from "./realtime.js";
export { SDK_VERSION } from "./platform.js";
export { OAUTH_PENDING_STORAGE_KEY, OAUTH_PENDING_TTL_MS, OAuthBindingCode, OAuthIntent } from "./oauth-binding.js";
export { OAuthPopupCode } from "./oauth-popup.js";
export type { OAuthPopupOptions } from "./oauth-popup.js";
export type { PlayerTokenStorage } from "./player-tokens.js";
export type {
  BoundCommandMap,
  BoundPlugin,
  BoundPluginOptions,
  BoundQueryMap,
  CommandLookupResult,
  CommandHandle,
  CommandInput,
  CommandOutput,
  PluginArtifact,
  PluginAuthorityMode,
  PluginBinding,
  PluginCodecProfile,
  PluginCommandDefinition,
  PluginCommandAttempt,
  PluginCommandLookup,
  PluginCommandMap,
  PluginExecuteOptions,
  PluginLogicalCommandExecutor,
  PluginDeliveryClass,
  PluginInterestPolicy,
  PluginModuleDefinition,
  PluginModuleMap,
  PluginDeprecation,
  PluginOperationDefinition,
  PluginQueryDefinition,
  PluginQueryMap,
  PluginRequestExecutor,
  PluginMessageDefinition,
  PluginMessageDescriptor,
  PluginSchema,
  PluginSequencePolicy,
  PluginStateKeepalive,
  PublicBoundPlugin,
  PublicBoundQueryMap,
  PublicQueryKeys,
  PublicQueryMap,
  QueryInput,
  QueryOutput,
  TypedPluginModule,
} from "./plugin.js";

/** Browser cookie authentication (the default): the session lives in `HttpOnly` cookies and never reaches JavaScript. */
export interface PlayerCookieAuth {
  /** Uses the browser cookie jar; session and refresh tokens never reach JavaScript storage. */
  readonly mode: "cookie";
}

/**
 * Token authentication for a game whose page and API are different sites (for example a game on its own domain talking to
 * `https://<studio>.open-play.tech/api`), where `SameSite` cookies are not sent.
 *
 * Every request uses `credentials: "omit"` and carries `Authorization: Bearer <session token>` once a session is stored; the
 * CSRF double-submit lane is not used (`/v1/auth/csrf` is never called). The session and refresh tokens from every sign-in
 * response are kept in `storage`; a `401` on any call that needs a session triggers one `POST /v1/auth/refresh` and one retry.
 * The tokens are readable by any script of your origin, so keep the page free of untrusted scripts.
 */
export interface PlayerTokenAuth {
  /** Carries the session as a bearer token instead of a cookie. */
  readonly mode: "token";
  /**
   * Where the session and refresh tokens are kept (`getItem`/`setItem`/`removeItem`, synchronous; `localStorage` and
   * `sessionStorage` fit as they are). When omitted the browser uses `localStorage` under a key bound to the API root and the
   * environment id, and SSR/Node use memory. If the storage throws, this client falls back to memory.
   */
  readonly storage?: PlayerTokenStorage;
}

/** Settings for sharing the CSRF token between tabs. */
export interface PlayerCsrfOptions {
  /**
   * When `true`, every CSRF token the server returns is broadcast to other tabs of the same origin over a
   * `BroadcastChannel` named `crx-csrf:<origin>:<environmentId>`, and tokens received from them are adopted.
   * A string sets the channel name. The token is never written to `localStorage`. Without `BroadcastChannel`
   * the option is silently disabled.
   */
  readonly channel?: boolean | string;
}

/** Player client configuration; carries the fixed environment and API root. */
export interface PlayerClientOptions {
  /** HTTPS API root; plain HTTP is accepted only for localhost and loopback during development. */
  readonly baseUrl: string;
  /** Environment id; validated as a UUID. */
  readonly environmentId: string;
  /** Authentication mode: `{ mode: "cookie" }` (the default) or `{ mode: "token" }`; server keys are not accepted by this client. */
  readonly auth?: PlayerCookieAuth | PlayerTokenAuth;
  /** Custom `fetch` implementation; the global `fetch` is not read before the client is created. */
  readonly fetch?: typeof globalThis.fetch;
  /** Browser adapter for the command journal and the origin lock; an in-memory adapter is used when omitted. */
  readonly browser?: BrowserAdapter;
  /** Default total request time in milliseconds. */
  readonly timeoutMs?: number;
  /** Upper byte limit for successful plugin responses. */
  readonly maxResponseBytes?: number;
  /** Keeps the rotating CSRF token in sync between tabs of the same origin. Ignored in token mode (there is no CSRF token). */
  readonly csrf?: PlayerCsrfOptions;
  /**
   * Where the guest bootstrap secret is stored. When omitted the browser uses `localStorage` (memory if it is
   * unavailable) and SSR/Node use memory. `false` stores nothing, so every `signInGuest` creates a new guest;
   * a `GuestBootstrapStore` is a custom store. The secret never enters `SessionState`, errors or JSON/inspect
   * output, and it is deleted when the player moves to a registered account (email sign-in or sign-up,
   * `upgradeGuest`, a session with `isGuest: false`, `logout`).
   */
  readonly guestBootstrap?: false | GuestBootstrapStore;
  /**
   * Realtime transport settings; the WebSocket factory and clock exist for testing only. The ticket's CSRF
   * lane (`csrfExchange`) and the auth hooks belong to the player client and cannot be supplied.
   */
  readonly realtime?: Omit<RealtimeClientOptions, "baseUrl" | "environmentId" | "fetch" | "getSession" | "getCsrfToken" | "refreshCsrfToken" | "onCsrfToken" | "csrfExchange" | "onAuthFailure" | "diagnostics">;
  /**
   * Keeps the stored identity of this client apart from others on the same machine: two copies of a game with two profiles
   * are two players. 1 to 32 characters of `a-z`, `0-9`, `_` and `-`. Without it the stored identity is the usual one.
   * In cookie mode the session cookie is still shared by the whole browser: use token mode to tell two copies in it apart.
   */
  readonly profile?: string;
  /**
   * Receives an event for every request, retry, realtime state change and realtime frame, for a log or an overlay. The
   * events never carry a token, a body, a password, a query string or the id of a player, a room or a scene.
   */
  readonly diagnostics?: DiagnosticListener;
}

/** Verified public authentication state; carries no secret or token. */
export interface AuthenticatedSession {
  /** Discriminating status. */
  readonly status: "authenticated";
  /** The client's fixed environment. */
  readonly environmentId: EnvironmentId;
  /** The player id verified by the server. */
  readonly playerId: PlayerId;
  /** The opaque session id verified by the server. */
  readonly sessionId: SessionId;
  /** Process-local generation counter that fences scope changes. */
  readonly generation: bigint;
  /** Guest flag; present only when the backend reports it. */
  readonly isGuest?: boolean;
  /**
   * The player's display name from the `GET /v1/auth/session` response. Absent when the server does not report
   * it or the value is malformed; a `refresh` for the same player keeps the last valid value.
   */
  readonly displayName?: string;
  /**
   * The email of a credential account; `null` for guests and for OAuth accounts without an email. Absent when
   * the server does not report it or the value is malformed; a `refresh` for the same player keeps the last
   * valid value. It is meant for the player's own UI only and must not be logged or sent to telemetry.
   */
  readonly email?: string | null;
}

/** Discriminated state of the player authentication lifecycle. */
export type SessionState =
  | { readonly status: "signedOut" }
  | { readonly status: "authenticating" }
  | AuthenticatedSession
  | { readonly status: "refreshing" }
  | { readonly status: "reauthRequired" }
  | { readonly status: "signingOut" }
  | { readonly status: "logoutUncertain" }
  /**
   * The server rejected the account as banned (HTTP 403 + `account_banned`). No new guest is created and the
   * stored bootstrap secret is kept; only `signInEmail`, `signUpEmail`, `upgradeGuest`, `signInGuest` and
   * `refresh` can move the session to this state.
   */
  | { readonly status: "banned" }
  | { readonly status: "disposed" };

/** Listener for session state changes. */
export type SessionListener = (state: SessionState) => void;

/** Email sign-up request. */
export interface SignUpEmailInput {
  /** The user's email address; the server normalizes it. */
  readonly email: string;
  /** The raw password; never written to logs, the journal or errors. */
  readonly password: string;
  /** In-game display name. */
  readonly displayName: string;
}

/** Email sign-in request. */
export interface SignInEmailInput {
  /** The user's email address. */
  readonly email: string;
  /** Ham parola; log/journal/error içine yazılmaz. */
  readonly password: string;
}

/** Request to upgrade a guest session to a permanent email identity on the same player id. */
export interface UpgradeGuestInput {
  /** The new email address; the server normalizes it and rejects conflicts atomically. */
  readonly email: string;
  /** Ham parola; log/journal/error içine yazılmaz. */
  readonly password: string;
  /** Display name to keep or update on the guest profile. */
  readonly displayName: string;
}

/** Request to change the session owner's password. */
export interface ChangePasswordInput {
  /** The current password; verified by the server. Never written to logs, state, errors or the journal. */
  readonly currentPassword: string;
  /** The new password; the policy (8..128 characters) is enforced by the server. Never written to logs, state, errors or the journal. */
  readonly newPassword: string;
}

/** The confirmation value for account deletion, as it appears on the wire. */
export type AccountDeleteConfirmation = "delete_my_account";

/** Request to change the session owner's display name. */
export interface RenameInput {
  /**
   * The raw requested display name. NFC, trimming, inner-space collapsing and the 2..24 character rule live
   * on the server; the SDK enforces only the transport bound (1..256 UTF-16 units, no C0/DEL).
   */
  readonly displayName: string;
}

/** Result of a display name change; identical for a real change and for the same name (no-op). */
export interface RenameResult {
  /** The normalized name the server stored; the UI should show only this. */
  readonly displayName: string;
}

/** Request to delete the session owner's own account (`deleteAccount`). */
export interface DeleteAccountInput {
  /** Explicit confirmation: only `"delete_my_account"` is accepted; any other value is a `Contract` error before any request is sent. */
  readonly confirm: AccountDeleteConfirmation;
}

/** Request for a password reset link (`requestPasswordReset`). */
export interface PasswordResetRequestInput {
  /** The address the link is sent to; the server normalizes it and gives the same answer for unknown addresses. */
  readonly email: string;
}

/** Request that completes a password reset (`resetPassword`). */
export interface ResetPasswordInput {
  /** The single-use reset token from the email (64 lowercase hex characters); never written to logs, state or errors. */
  readonly token: string;
  /** The new password; the policy (8..128 characters) is enforced by the server. Never written to logs, state or errors. */
  readonly newPassword: string;
}

/** Options for a public authentication operation. */
export interface SessionOperationOptions extends RequestOptions {}

/**
 * Result of starting an OAuth flow (`startOAuth`, `linkOAuth`, `startIdentityTransfer`).
 *
 * The caller redirects the browser to `url`. On return the callback's `state` must match the record the SDK
 * kept in `sessionStorage`, so the caller does not need to store `state` separately.
 */
export interface OAuthStartResult {
  /** The provider's authorize URL; produced by the backend and never contains a client secret. */
  readonly url: string;
  /** Opaque state to send back to the callback; the SDK has also written the same value to `sessionStorage`. */
  readonly state: string;
}

/**
 * One provider identity linked to the player.
 *
 * An "account" screen can show which providers are linked; the email, name, avatar and the provider's `sub`
 * are neither returned nor stored.
 */
export interface LinkedIdentity {
  /** Provider name such as `google`; matches `[a-z][a-z0-9-]{0,63}`. */
  readonly provider: string;
  /** When the identity was linked; an RFC 3339 string, exactly as the server sent it. */
  readonly linkedAt: string;
}

/**
 * Result of `listIdentities`: the signed-in player and their linked identities.
 *
 * Use this list to decide on linking and unlinking in the UI (protecting the last provider, an "already
 * linked" notice); the response is validated strictly.
 */
export interface PlayerIdentities {
  /** UUID of the signed-in player. */
  readonly playerId: string;
  /** Linked provider identities; may be empty for a guest. */
  readonly identities: ReadonlyArray<LinkedIdentity>;
}

/** The player session: authentication lifecycle and account operations. */
export interface PlayerSession {
  /** The current authentication state; carries no token or cookie value. */
  readonly state: SessionState;
  /** Listens to state changes; the returned unsubscribe function is idempotent. */
  subscribe(listener: SessionListener): () => void;
  /** Probes the session (cookie, or bearer token in token mode) without creating a guest. A banned account shows up here as `signedOut`, not `banned` (the server answers 401). */
  restore(options?: SessionOperationOptions): Promise<SessionState>;
  /**
   * Opens a cookie session through a replay-safe guest bootstrap scoped to the environment. The bootstrap
   * secret is stored and presented again after a lost session (the same guest returns). If the server rejects
   * it (expired or retired) the secret is deleted once and one retry is made with a fresh secret;
   * `account_banned` moves the state to `banned`.
   */
  signInGuest(options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /**
   * Signs up with email and password (`POST /v1/auth/sign-up/email`) and opens a cookie session. The password
   * is written only to the request body; on success the stored guest bootstrap secret is deleted.
   * `account_banned` moves the state to `banned`.
   */
  signUpEmail(input: SignUpEmailInput, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /**
   * Signs in with email and password (`POST /v1/auth/sign-in/email`). A wrong password (a 403 that passed the
   * CSRF layer) is not retried; on success the stored guest bootstrap secret is deleted. `account_banned`
   * moves the state to `banned`.
   */
  signInEmail(input: SignInEmailInput, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /**
   * Upgrades the signed-in guest to an email identity on the same player id (`POST /v1/auth/guest/upgrade/email`).
   * The server revokes the old sessions and issues a new one, and the stored bootstrap secret is deleted on
   * success. Throws `CrxError(Auth)` without a request when the SDK is not `authenticated`; definite server
   * rejections (400/409/422/429) do not end the session.
   */
  upgradeGuest(input: UpgradeGuestInput, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /** Changes the password (`POST /v1/auth/change-password`); the server ends all sessions and the state becomes `signedOut`. */
  changePassword(input: ChangePasswordInput, options?: SessionOperationOptions): Promise<SessionState>;
  /**
   * Deletes the player's own account (`POST /v1/auth/account/delete`); this cannot be undone. On success the
   * server revokes every session, detaches the linked identities and erases the player's data, and the state
   * becomes `signedOut`. For an account with a linked identity (email or Google) whose sign-in is older than
   * 10 minutes it fails with `CrxError(Http, 403, reason: "recent_sign_in_required")`: sign the player in
   * again and repeat the call. A guest account is deleted directly.
   */
  deleteAccount(input: DeleteAccountInput, options?: SessionOperationOptions): Promise<SessionState>;
  /**
   * Changes the player's own display name; the result and `state.displayName` carry the name as the server stored it (`POST /v1/auth/session/display-name`).
   * Guests can change theirs too. The server trims the name and makes every run of spaces one space; 2 to 24 characters
   * without control or invisible ones are allowed, and 10 changes an hour. A name that was refused changes nothing, and
   * repeating the call after a lost answer is safe. Names are not unique: tell players apart by their player id.
   */
  rename(input: RenameInput, options?: SessionOperationOptions): Promise<RenameResult>;
  /**
   * Requests a password reset link (`POST /v1/auth/forgot-password`). The server does not reveal whether the
   * account exists and always answers 200. No session is needed and the session state does not change.
   */
  requestPasswordReset(input: PasswordResetRequestInput, options?: SessionOperationOptions): Promise<void>;
  /**
   * Sets a new password with the token from the email (`POST /v1/auth/reset-password`). The token is
   * single-use and the server revokes ALL of that player's sessions. No session is needed; the SDK does not
   * change the session state, and if this client is signed in as that player `restore()` finds the real state.
   */
  resetPassword(input: ResetPasswordInput, options?: SessionOperationOptions): Promise<void>;
  /**
   * Starts an OAuth sign-in; the provider credential never reaches the SDK. The returned `state` is bound to
   * the browser by a `{state, provider, intent: signin, startedAt}` record in `sessionStorage`; without that
   * storage `CrxError(Storage)` is thrown before any request is sent.
   */
  startOAuth(provider: string, callbackUrl: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /** Starts a Google authorize flow; spares the caller the generic provider string. */
  startGoogleOAuth(callbackUrl: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /**
   * Starts linking a provider identity to the signed-in player, guest or registered
   * (`POST /v1/auth/link/{provider}`). Throws `CrxError(Auth)` without a request when the SDK is not
   * `authenticated`; the stored intent is `link`.
   */
  linkOAuth(provider: string, callbackUrl: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /**
   * Starts an identity transfer with a single-use code issued by an operator
   * (`POST /v1/auth/identity-transfer/start/{provider}`); no session is needed and the stored intent is
   * `transfer`. The code never appears in any error, state or record.
   */
  startIdentityTransfer(provider: string, callbackUrl: string, code: string, options?: SessionOperationOptions): Promise<OAuthStartResult>;
  /**
   * Exchanges the OAuth callback code for a cookie session and returns only a verified session. If `provider`
   * and `state` do not match the pending `sessionStorage` record a `CrxError` is thrown before any request is
   * sent; the record is deleted before the network call (single use).
   */
  completeOAuth(input: { provider: string; code: string; state: string }, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /** Completes a Google callback; a shortcut for `completeOAuth` with the Google provider. */
  completeGoogleOAuth(code: string, state: string, options?: SessionOperationOptions): Promise<AuthenticatedSession>;
  /**
   * Signs in through a small provider window instead of a full-page redirect, for a game that stays on its own domain while
   * the API lives at the studio address (`https://<studio>.open-play.tech/api`). **Call it straight from a click handler:** the
   * blank window is opened synchronously, before the first `await` (browsers block it otherwise); if the browser still blocks
   * it the call rejects with `CrxError(CapabilityUnavailable, code: OAuthPopupCode.Blocked)` and no request is sent.
   *
   * The SDK makes a 32-byte claim secret, sends only its SHA-256 digest to `POST /v1/auth/oauth/popup/{provider}`, points the
   * window at the provider and then asks `POST /v1/auth/oauth/claim/{provider}` every `pollIntervalMs` until the studio's
   * return page has handed the result over (the provider's `Cross-Origin-Opener-Policy` cuts `window.opener`, so nothing relies on
   * it or on `popup.closed`). The window is closed at the end (best effort). In token mode the tokens of the sign-in are stored;
   * in cookie mode the cookies set by the response carry the session. The returned session is verified by `GET /v1/auth/session`.
   *
   * The session state does not change while the player is in the window. A refused start or claim (for example `409` with
   * `code: OAuthPopupCode.HandlerUnavailable` when the client is not on a studio address), a cancel (`CrxError(Cancelled)`) and a
   * timeout (`CrxError(Timeout)`) leave it untouched.
   */
  signInWithPopup(provider: string, options?: OAuthPopupOptions): Promise<AuthenticatedSession>;
  /**
   * Links a provider identity to the signed-in player (guest or registered) through the same provider window as
   * `signInWithPopup`; the start and claim calls carry the player's session. Rejects with `CrxError(Auth)` without opening a
   * window or sending a request when the SDK is not `authenticated`. Server refusals (409 identity bound to another player, 422
   * already linked, 429) surface as `CrxError(Http)` and keep the current session.
   */
  linkWithPopup(provider: string, options?: OAuthPopupOptions): Promise<AuthenticatedSession>;
  /**
   * One-time migration of a player who is signed in by cookie at the OLD API root to token mode: `GET {legacyRootUrl}/v1/auth/csrf`
   * and `POST {legacyRootUrl}/v1/auth/refresh` are sent with `credentials: "include"` (the old root must be same-site with the
   * page), and the tokens of the response replace the stored ones. Resolves `true` when tokens were stored (call `restore()`
   * next), `false` when the old root has no session (401/403). Network failures and unexpected answers reject. The refresh
   * rotates the old cookie session's refresh token, so call it once, not on every page load.
   *
   * Throws `CrxError(Configuration)` when the client is not in token mode or `legacyRootUrl` is not an HTTPS (or loopback HTTP)
   * API root without credentials, query or fragment.
   */
  adoptCookieSession(legacyRootUrl: string, options?: SessionOperationOptions): Promise<boolean>;
  /**
   * Reads the signed-in player's linked provider identities (`GET /v1/auth/identities`) without changing the
   * state machine. The response is validated strictly (a malformed type is `Contract`); if the session changes
   * while the call is in flight it fails with `ScopeChanged`.
   */
  listIdentities(options?: SessionOperationOptions): Promise<PlayerIdentities>;
  /** Rotates the refresh token (in token mode the stored refresh token goes in the request body); after a lost response the old token is never retried blindly. */
  refresh(options?: SessionOperationOptions): Promise<SessionState>;
  /** Signs out on the server (in token mode the refresh token goes in the body and the stored tokens are deleted); a lost response shows up as `logoutUncertain`. */
  logout(options?: SessionOperationOptions): Promise<SessionState>;
}

/** The public, game-neutral surface of the player client. */
export interface PlayerClient {
  /** Cookie session lifecycle. */
  readonly session: PlayerSession;
  /** Binds a plugin binding to the current authenticated scope. */
  plugin<
    TQueries extends PluginQueryMap,
    TCommands extends PluginCommandMap,
    TModules extends PluginModuleMap,
  >(binding: PluginBinding<TQueries, TCommands, TModules>): BoundPlugin<TQueries, TCommands, TModules>;
  /** Binds a plugin binding for anonymous, public queries; no credentials are sent. */
  publicPlugin<
    TQueries extends PluginQueryMap,
    TCommands extends PluginCommandMap,
    TModules extends PluginModuleMap,
  >(binding: PluginBinding<TQueries, TCommands, TModules>): PublicBoundPlugin<TQueries, TCommands, TModules>;
  /** The authenticated realtime client; a session is required before `connect`. */
  readonly realtime: RealtimeClient;
  /**
   * Catalog reads for the player audience, using the cookie session: only player rows, without `contentRevision`
   * or `visibility`. Without a session the call fails with 401 (`CrxError`, `Auth`). Conditional GET: when
   * `ifNoneMatch` matches, the result is `{ status: 304 }`. `catalog.groups` reads the content groups the operator published.
   */
  readonly catalog: PlayerCatalog;
  /**
   * Notifications: device registration, enabling and disabling browser web push, and the inbox.
   * `session.logout()` releases the web device registered on this page on the server BEFORE the session ends (a failure does not block the sign-out).
   */
  readonly notifications: PlayerNotifications;
  /**
   * Reads a core leaderboard with the player session: the first page of the board and the player's own row.
   *
   * A game HUD can show the daily ranking without a server key. Only boards visible to players
   * (`player_visible`) are readable; banned and deleted players are filtered out. `rank` and `score` are
   * lossless `bigint` values.
   *
   * # Parameters
   * - `key: string` — the board key (for example `my-game.daily-earnings`); escaped into the URL
   * - `options.limit?: number` — number of rows, 1…50 (otherwise `CrxError(Contract)` and no request is sent)
   * - `options.signal?: AbortSignal` — cancellation
   *
   * # Returns
   * - `Promise<PlayerLeaderboardView>` — the summary, the rows and `me` (`null`: no score this season)
   *
   * # Errors
   * - `CrxError(Auth)` — no session (401); `CrxError(Http)` — the board does not exist, is not visible or its
   *   module is off (404); `CrxError(Network|Timeout|Cancelled)`; `CrxError(Contract)` — malformed body
   */
  leaderboard(key: string, options?: PlayerLeaderboardOptions): Promise<PlayerLeaderboardView>;
  /**
   * Store: the storefronts the player can see (`store.catalog`) and purchases with the player's own session
   * (`store.buy`). Identity comes only from the cookie session; amounts are `bigint`. A purchase carries an
   * `Idempotency-Key` (generated by the SDK when omitted), and typed rejections are told apart with `storeBuyErrorCode(error)`.
   */
  readonly store: PlayerStore;
  /**
   * Player data (cloud save): the player's own key-value records, read and written with the player's own session.
   * A value is an opaque JSON object the server does not interpret (at most 64 KiB, 16 keys); writes are versioned
   * (`create` only if the key is absent, `update`/`delete` only if the version matches) and a mismatch throws `PlayerDataConflict`.
   */
  readonly data: PlayerData;
  /**
   * Own inventory: `move`, `stack`, `equip` and `unequip` act only on the signed-in player's own items. The owner comes from the session; an item that is not
   * yours answers `404` and nothing changes. Calls carry an `Idempotency-Key` (generated when omitted) and, on a cookie session, the CSRF lane.
   */
  readonly inventory: PlayerInventoryActions;
  /** Own items: `consume` uses up quantity from one of the signed-in player's items. */
  readonly items: PlayerItemActions;
  /** Merchant trading with the player's own wallet and inventory: `buy` and `sell`. Player-to-player trades stay on the game server. */
  readonly merchants: PlayerMerchantActions;
  /** Character creation for the signed-in player: `create` (at most five active characters per player). */
  readonly characters: PlayerCharacterActions;
  /**
   * The server clock: monotonic server time aligned from `GET /v1/time` samples (round-trip corrected, slewed, never going backwards).
   * Created on first access (nothing is requested until `start()`), anonymous (`credentials: "omit"`, no session needed), and stopped by `dispose()`.
   * `await clock.start()` waits for the first sample attempt; `clock.now()` is `null` until a sample is accepted, then the server's epoch milliseconds.
   */
  readonly serverClock: ServerClock;
  /**
   * The daily login reward for the signed-in player: `status()` reads today's state (claimed, live streak, next rewards) and `claim()` takes today's reward.
   * Identity comes only from the cookie session; amounts are `bigint`. A second claim on the same day is not an error: it returns the same receipt with
   * `replayed: true` and pays nothing again.
   */
  readonly loginReward: PlayerLoginReward;
  /** Releases the local client resources; this is not a server sign-out. */
  dispose(): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_TOKEN = /^[\x21-\x7e]{1,4096}$/;
const SAFE_IDENTIFIER = /^[A-Za-z0-9._:-]{1,256}$/;
const SAFE_PROVIDER = /^[a-z][a-z0-9-]{0,63}$/;
const TRANSFER_CODE = /^[A-Za-z0-9_-]{1,128}$/;
const RFC3339_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_LINKED_IDENTITIES = 64;
const SAFE_HEADER = /^[\x21-\x7e]{1,256}$/;
const MAX_DEFAULT_RESPONSE = 2_097_152;
const MAX_REQUEST = 2_097_152;
const MAX_I64 = (1n << 63n) - 1n;
const LOOKUP_ACCEPTED_STATUSES = [202, 404, 409, 410, 422] as const;
/** E-postayla gelen tek kullanımlık token'ın (gerçek biçim 64 küçük hex) yerelde kabul edilen kümesi; URL-güvenli. */
const EMAIL_LINK_TOKEN = /^[A-Za-z0-9_-]{1,512}$/;

/** Oturum sahibinin parolasını değiştiren ve tüm oturumları düşüren Open Play ucu. */
const CHANGE_PASSWORD_PATH = "/v1/auth/change-password";
/** Oturum sahibinin kendi hesabını silen Open Play ucu. */
const DELETE_ACCOUNT_PATH = "/v1/auth/account/delete";
/** Misafiri aynı PlayerId üzerinde e-posta kimliğine yükselten Open Play ucu. */
const UPGRADE_GUEST_PATH = "/v1/auth/guest/upgrade/email";
/** Parola sıfırlama bağlantısı isteyen Open Play ucu. */
const FORGOT_PASSWORD_PATH = "/v1/auth/forgot-password";
/** Parolayı e-postadaki token ile sıfırlayan Open Play ucu. */
const RESET_PASSWORD_PATH = "/v1/auth/reset-password";

/** Açılır pencere akışının başlatma ve talep uçlarının yol önekleri (sağlayıcı adı sona eklenir). */
const OAUTH_POPUP_START_PATH = "/v1/auth/oauth/popup/";
const OAUTH_POPUP_CLAIM_PATH = "/v1/auth/oauth/claim/";
/** Sonuç sorgulama aralığı varsayılanı (ms). */
const POPUP_POLL_INTERVAL_MS = 1_000;
/** Oyuncunun pencerede işi bitirmesi için varsayılan toplam bekleme (ms); sunucu `state` ömrünün (10 dk) yarısı. */
const POPUP_TIMEOUT_MS = 300_000;
/** Oturum yenileme jetonunun sunucu uçları. */
const REFRESH_PATH = "/v1/auth/refresh";
const CSRF_PATH = "/v1/auth/csrf";

/**
 * Jeton kipinde 401'in "oturum yok" değil "kimlik bilgisi/jeton reddi" anlamına geldiği ya da yenilemenin kendisi olduğu
 * auth uçlarının yol önekleri: bunlarda oturumu yenileyip isteği yeniden denemek anlamsızdır (ya da döngü yaratır).
 */
const NO_REFRESH_RETRY_PREFIXES = [
  REFRESH_PATH,
  "/v1/auth/logout",
  CSRF_PATH,
  "/v1/auth/sign-in/",
  "/v1/auth/sign-up/",
  "/v1/auth/forgot-password",
  "/v1/auth/reset-password",
  "/v1/auth/identity-transfer/",
  "/v1/auth/callback/",
  OAUTH_POPUP_CLAIM_PATH,
] as const;

/** Hata etiketleri (`CrxError.operation`); `safeMetadata` desenine uyan sabit değerlerdir. */
const SIGN_UP_EMAIL_OPERATION = "sign_up_email";
const SIGN_IN_EMAIL_OPERATION = "sign_in_email";
const UPGRADE_GUEST_OPERATION = "upgrade_guest";
const RENAME_OPERATION = "rename";
const RENAME_PATH = "/v1/auth/session/display-name";
/** The shortest display name the server takes; it checks the longest one itself. */
const PROFILE = /^[a-z0-9_-]{1,32}$/;
const CHANGE_PASSWORD_OPERATION = "change_password";
const DELETE_ACCOUNT_OPERATION = "delete_account";
const FORGOT_PASSWORD_OPERATION = "forgot_password";
const RESET_PASSWORD_OPERATION = "reset_password";
/** CSRF katmanınca kabul edilmiş 403'ün parola değiştirme akışındaki SDK türevi nedeni. */
const CURRENT_PASSWORD_REJECTED = "current_password_rejected";
/** Hesap silmede sunucunun "yeniden giriş yap" kodu (403 gövdesindeki `code`); `CrxError.reason` olarak sunulur. */
const RECENT_SIGN_IN_REQUIRED = "recent_sign_in_required";
/** CSRF katmanınca kabul edilmiş 403'ün parola sıfırlama akışındaki SDK türevi nedeni (token geçersiz/kullanılmış/süresi dolmuş). */
const RESET_TOKEN_REJECTED = "reset_token_rejected";

/** `#mutation` için çağrı başına politika; boş nesne mevcut davranıştır. */
interface MutationPolicy {
  /**
   * Origin lock içinde, her HTTP denemesinden önce (ve deneme için CSRF grant'i
   * alındıysa gönderimden hemen önce bir kez daha) çalışır; atarsa istek gönderilmez.
   */
  readonly beforeAttempt?: () => void;
  /**
   * Origin lock içinde, CSRF token'ı elde edildikten ve son `beforeAttempt`'ten sonra, isteği
   * `#request`'e vermeden hemen önce çalışır; atarsa istek gönderilmez. Bu nokta ile `fetch` arasında
   * `await` yoktur, bu yüzden çağıran "istek gönderildi mi" bilgisini burada kesin olarak işaretler.
   */
  readonly beforeSend?: () => void;
  /**
   * Origin lock içinde, 2xx yanıt alındıktan hemen sonra ve lock bırakılmadan çalışır. Bir state
   * geçişi burada yapılırsa sıradaki mutation'ın `beforeAttempt` kontrolü onu görür.
   */
  readonly afterResponse?: (result: HttpResult) => void;
  /**
   * `true` ise 403 yalnız CSRF katmanının reddiyse taze grant ile yeniden gönderilir: rotated
   * `x-csrf-token` taşıyan (CSRF katmanınca kabul edilmiş) ya da JSON makine kodu (`code`) taşıyan
   * 403 uç işleyicisinin kararıdır ve yeniden denenmez (`isCsrfRejection`).
   */
  readonly retryOnlyCsrfRejected?: boolean;
  /**
   * `true` ise gövdesiz ve içerik türsüz `200` başarı sayılır (`body: null`): forgot/reset uçları
   * sabit, gövdesiz 200 döner. Gövde varsa ve JSON değilse sözleşme ihlalidir; JSON ve `204` her zamanki gibi kabul edilir.
   */
  readonly acceptEmptyOk?: boolean;
}

/**
 * Kimlik uçlarının (e-posta girişi/kaydı, misafir girişi, `upgradeGuest`, kimlik devri) mutation politikası.
 *
 * **Neden yazıldı:** Yanlış parola ya da reddedilen bootstrap sırrı uç işleyicisinin 403'üdür; her 403
 * yeniden gönderilirse kimlik bilgisi ikinci kez denenir ve sunucu tarafı sınırlar yarıya iner
 *. Yalnız CSRF katmanı reddi bir kez yeniden gönderilir.
 */
const IDENTITY_MUTATION: MutationPolicy = Object.freeze({ retryOnlyCsrfRejected: true });

function configuration(): CrxError { return new CrxError(ErrorKind.Configuration); }
function contract(): CrxError { return new CrxError(ErrorKind.Contract); }
function disposed(): CrxError { return new CrxError(ErrorKind.Disposed); }
function scopeChanged(): CrxError { return new CrxError(ErrorKind.ScopeChanged); }

function rootUrl(raw: string): string {
  try {
    if (typeof raw !== "string" || raw.trim() !== raw || /[\u0000-\u001f\u007f\\]/.test(raw)) throw new Error();
    const url = new URL(raw);
    if (url.username || url.password || url.search || url.hash) throw new Error();
    const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new Error();
    return url.href.replace(/\/+$/, "");
  } catch { throw configuration(); }
}

function bounded(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < minimum || selected > maximum) throw configuration();
  return selected;
}

function safeToken(value: unknown, maximum = 4096): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || !SAFE_TOKEN.test(value)) throw contract();
  return value;
}

function validateBindingReference(binding: { readonly pluginId: string; readonly schemaSha256: string } | null | undefined): void {
  if (!binding || !SAFE_IDENTIFIER.test(binding.pluginId) || typeof binding.schemaSha256 !== "string" || !/^[a-f0-9]{64}$/.test(binding.schemaSha256)) throw contract();
}

function safeProvider(value: string): string {
  if (!SAFE_PROVIDER.test(value)) throw contract();
  return value;
}

function safeOAuthPart(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 4096 || value.trim() !== value || !SAFE_TOKEN.test(value)) throw contract();
  return value;
}

/**
 * Operatörün verdiği kimlik devri kodunu yerelde doğrular ve olduğu gibi döndürür.
 *
 * **Neden yazıldı:** Kod bir sırdır; geçersiz biçimin ağa çıkmasına gerek yoktur ve doğrulama hatası kodu
 * göstermemelidir (sabit mesajlı `Contract`). Gerçek biçim base64url/hex'tir.
 *
 * # Parametreler
 * - `value: unknown` — çağıranın verdiği kod.
 *
 * # Dönüş
 * - `string` — 1..128 karakter `[A-Za-z0-9_-]` kodu.
 *
 * # Hatalar
 * - `CrxError(Contract)` — tip, uzunluk ya da karakter kümesi uymuyorsa (kod hataya girmez).
 */
function safeTransferCode(value: unknown): string {
  if (typeof value !== "string" || !TRANSFER_CODE.test(value)) throw contract();
  return value;
}

/**
 * E-postayla gelen tek kullanımlık sıfırlama token'ını yerelde doğrular ve olduğu gibi döndürür.
 *
 * **Neden yazıldı:** Token bir sırdır; geçersiz biçimin ağa çıkmasına gerek yoktur ve
 * doğrulama hatası token'ı göstermemelidir (sabit mesajlı `Contract`). Kümeyi dar tutmak query/başlık enjeksiyonunu da
 * engeller. Gerçek biçim 64 küçük hex'tir; sunucu biçimi değişirse SDK'nın kırılmaması için `[A-Za-z0-9_-]` kabul edilir.
 *
 * # Parametreler
 * - `value: unknown` — çağıranın verdiği token.
 *
 * # Dönüş
 * - `string` — 1..512 karakter `[A-Za-z0-9_-]` token'ı.
 *
 * # Hatalar
 * - `CrxError(Contract)` — tip, uzunluk ya da karakter kümesi uymuyorsa (token hataya girmez).
 */
function safeEmailLinkToken(value: unknown): string {
  if (typeof value !== "string" || !EMAIL_LINK_TOKEN.test(value)) throw contract();
  return value;
}

function safeCallbackUrl(value: string): string {
  try {
    if (typeof value !== "string" || value.trim() !== value || value.length > 2048) throw new Error();
    const url = new URL(value);
    if (url.username || url.password || url.hash || url.search) throw new Error();
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error();
    return url.href;
  } catch { throw contract(); }
}

function safeOAuthUrl(value: unknown): string {
  try {
    if (typeof value !== "string" || value.trim() !== value || value.length > 4096) throw new Error();
    const url = new URL(value);
    if (url.username || url.password || url.hash || url.protocol !== "https:") throw new Error();
    return url.href;
  } catch { throw contract(); }
}

function originLockName(origin: string): string {
  if (!origin || origin.length > 512) throw configuration();
  let hash = 14_695_981_039_346_656_037n;
  for (const character of origin) {
    hash ^= BigInt(character.codePointAt(0) ?? 0);
    hash = (hash * 1_099_511_628_211n) & ((1n << 64n) - 1n);
  }
  const name = `auth-origin-${hash.toString(16).padStart(16, "0")}`;
  if (!SAFE_IDENTIFIER.test(name)) throw configuration();
  return name;
}

function validateHeaderToken(value: string | null): string | undefined {
  if (value === null) return undefined;
  return SAFE_HEADER.test(value) ? value : undefined;
}

function isAuthStatus(status: number): boolean { return status === 401 || status === 403; }

/**
 * Jeton kipinde bir yolun 401'inin "oturum yenilenip yeniden denenebilir" olup olmadığını söyler.
 *
 * **Neden yazıldı:** Oturum gerektiren her çağrı (oyuncu API'si, plugin, `GET /v1/auth/session`, bağlama) süresi dolan jetonda
 * 401 alır ve yenilenebilir; kimlik bilgisi uçlarının (giriş, kayıt, sıfırlama, yenilemenin kendisi, talep) 401'i ise yenilemeyle
 * düzelmez ya da döngü yaratır.
 *
 * # Parametreler
 * - `path: string` — API köküne göre göreli istek yolu (sorgu olabilir).
 *
 * # Dönüş
 * - `boolean` — yalnız `NO_REFRESH_RETRY_PREFIXES` dışındaysa `true`.
 */
function refreshRetryable(path: string): boolean {
  const bare = path.split("?")[0] ?? path;
  return !NO_REFRESH_RETRY_PREFIXES.some((prefix) => bare.startsWith(prefix));
}

async function readResponseBody(response: Response, maximum: number, signal: AbortSignal): Promise<string> {
  if (!response.body) throw contract();
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    void response.body.cancel().catch(() => undefined);
    throw contract();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let complete = false;
  let result = "";
  try {
    while (true) {
      if (signal.aborted) throw new CrxError(ErrorKind.Cancelled);
      const chunk = await reader.read();
      if (chunk.done) { complete = true; return result + decoder.decode(); }
      bytes += chunk.value.byteLength;
      if (bytes > maximum) throw contract();
      result += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function abortError(signal: AbortSignal, timeout: boolean): CrxError {
  return new CrxError(signal.aborted ? (timeout ? ErrorKind.Timeout : ErrorKind.Cancelled) : ErrorKind.Network);
}

interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly body: JsonValue | null;
}

interface SessionWire {
  readonly environmentId: EnvironmentId;
  readonly playerId: PlayerId;
  readonly sessionId: SessionId;
  readonly isGuest?: boolean;
  readonly displayName?: string;
  readonly email?: string | null;
}

/**
 * Bir oyuncunun son doğrulanmış profil alanları.
 *
 * **Neden yazıldı:** Oturum okuması alanları taşımadığında veya bozuk taşıdığında aynı oyuncunun
 * son geçerli değerleri korunur; başka oyuncuya ya da çıkıştan sonraki oturuma taşınmaz.
 */
interface SessionProfile {
  /** Profilin ait olduğu oyuncu; yalnız aynı oyuncunun yeni oturumunda kullanılır. */
  readonly playerId: PlayerId;
  /** Son geçerli görünen ad; hiç bilinmiyorsa yoktur. */
  readonly displayName?: string;
  /** Son geçerli e-posta veya `null`; hiç bilinmiyorsa yoktur. */
  readonly email?: string | null;
}

interface SessionControllerPort {
  getState(): SessionState;
  subscribe(listener: SessionListener): () => void;
  restore(options: SessionOperationOptions): Promise<SessionState>;
  signInGuest(options: SessionOperationOptions): Promise<AuthenticatedSession>;
  signUpEmail(input: SignUpEmailInput, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  signInEmail(input: SignInEmailInput, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  upgradeGuest(input: UpgradeGuestInput, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  changePassword(input: ChangePasswordInput, options: SessionOperationOptions): Promise<SessionState>;
  deleteAccount(input: DeleteAccountInput, options: SessionOperationOptions): Promise<SessionState>;
  rename(input: RenameInput, options: SessionOperationOptions): Promise<RenameResult>;
  requestPasswordReset(input: PasswordResetRequestInput, options: SessionOperationOptions): Promise<void>;
  resetPassword(input: ResetPasswordInput, options: SessionOperationOptions): Promise<void>;
  startOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  startGoogleOAuth(callbackUrl: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  linkOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  startIdentityTransfer(provider: string, callbackUrl: string, code: string, options: SessionOperationOptions): Promise<OAuthStartResult>;
  completeOAuth(input: { provider: string; code: string; state: string }, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  completeGoogleOAuth(code: string, state: string, options: SessionOperationOptions): Promise<AuthenticatedSession>;
  signInWithPopup(provider: string, options: OAuthPopupOptions): Promise<AuthenticatedSession>;
  linkWithPopup(provider: string, options: OAuthPopupOptions): Promise<AuthenticatedSession>;
  adoptCookieSession(legacyRootUrl: string, options: SessionOperationOptions): Promise<boolean>;
  listIdentities(options: SessionOperationOptions): Promise<PlayerIdentities>;
  refresh(options: SessionOperationOptions): Promise<SessionState>;
  logout(options: SessionOperationOptions): Promise<SessionState>;
}

class SessionFacade implements PlayerSession {
  readonly #port: SessionControllerPort;
  constructor(port: SessionControllerPort) { this.#port = port; }
  get state(): SessionState { return this.#port.getState(); }
  subscribe(listener: SessionListener): () => void { return this.#port.subscribe(listener); }
  restore(options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.restore(options); }
  signInGuest(options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.signInGuest(options); }
  signUpEmail(input: SignUpEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.signUpEmail(input, options); }
  signInEmail(input: SignInEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.signInEmail(input, options); }
  upgradeGuest(input: UpgradeGuestInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.upgradeGuest(input, options); }
  changePassword(input: ChangePasswordInput, options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.changePassword(input, options); }
  deleteAccount(input: DeleteAccountInput, options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.deleteAccount(input, options); }
  rename(input: RenameInput, options: SessionOperationOptions = {}): Promise<RenameResult> { return this.#port.rename(input, options); }
  requestPasswordReset(input: PasswordResetRequestInput, options: SessionOperationOptions = {}): Promise<void> { return this.#port.requestPasswordReset(input, options); }
  resetPassword(input: ResetPasswordInput, options: SessionOperationOptions = {}): Promise<void> { return this.#port.resetPassword(input, options); }
  startOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.startOAuth(provider, callbackUrl, options); }
  startGoogleOAuth(callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.startGoogleOAuth(callbackUrl, options); }
  linkOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.linkOAuth(provider, callbackUrl, options); }
  startIdentityTransfer(provider: string, callbackUrl: string, code: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> { return this.#port.startIdentityTransfer(provider, callbackUrl, code, options); }
  completeOAuth(input: { provider: string; code: string; state: string }, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.completeOAuth(input, options); }
  completeGoogleOAuth(code: string, state: string, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> { return this.#port.completeGoogleOAuth(code, state, options); }
  // The popup openers call straight through (no `await`, no wrapper): `window.open` must run inside the caller's click handler.
  signInWithPopup(provider: string, options: OAuthPopupOptions = {}): Promise<AuthenticatedSession> { return this.#port.signInWithPopup(provider, options); }
  linkWithPopup(provider: string, options: OAuthPopupOptions = {}): Promise<AuthenticatedSession> { return this.#port.linkWithPopup(provider, options); }
  adoptCookieSession(legacyRootUrl: string, options: SessionOperationOptions = {}): Promise<boolean> { return this.#port.adoptCookieSession(legacyRootUrl, options); }
  listIdentities(options: SessionOperationOptions = {}): Promise<PlayerIdentities> { return this.#port.listIdentities(options); }
  refresh(options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.refresh(options); }
  logout(options: SessionOperationOptions = {}): Promise<SessionState> { return this.#port.logout(options); }
}

/** Cookie tabanlı, scope-fenced oyuncu client'ı. */
export class PlayerClientImpl implements PlayerClient, SessionControllerPort {
  readonly #root: string;
  readonly #origin: string;
  readonly #environmentId: EnvironmentId;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #browser: BrowserAdapter;
  readonly #ownsBrowser: boolean;
  readonly #locks: LockCoordinator;
  readonly #listeners = new Set<SessionListener>();
  readonly #controllers = new Set<AbortController>();
  readonly #plugins = new Set<BoundPlugin<PluginQueryMap, PluginCommandMap, PluginModuleMap>>();
  readonly #publicPlugins = new Set<{ dispose(): void }>();
  readonly #realtimeClient: RealtimeClient;
  readonly #guestBootstrap: GuestBootstrapVault;
  readonly #diagnostics: Diagnostics;
  #serverClock: ServerClock | undefined;
  /** Jeton kipinde oturum/yenileme jetonlarının sahibi; çerez kipinde `undefined`. */
  readonly #tokens: PlayerTokenVault | undefined;
  readonly session: PlayerSession;
  #browserUnsubscribe: (() => void) | undefined;
  #csrfChannel: CsrfChannelPort | undefined;
  #state: SessionState = { status: "signedOut" };
  #generation = 0n;
  #profile: SessionProfile | undefined;
  #csrfToken: string | undefined;
  #refreshFlight: Promise<SessionState> | undefined;
  #authAttempt = 0n;
  #disposed = false;

  /** Client config'ini validate eder; ağ isteğini constructor'da başlatmaz. */
  constructor(options: PlayerClientOptions) {
    this.#root = rootUrl(options.baseUrl);
    this.#origin = new URL(this.#root).origin;
    this.#environmentId = asEnvironmentId(options.environmentId);
    const auth = options.auth;
    if (auth !== undefined && (auth === null || typeof auth !== "object" || (auth.mode !== "cookie" && auth.mode !== "token"))) throw configuration();
    const profile = options.profile;
    if (profile !== undefined && (typeof profile !== "string" || !PROFILE.test(profile))) throw configuration();
    this.#diagnostics = new Diagnostics(options.diagnostics);
    this.#tokens = auth?.mode === "token" ? new PlayerTokenVault(auth.storage, playerTokenStorageKey(this.#root, this.#environmentId as string, profile)) : undefined;
    const fetcher = options.fetch ?? globalThis.fetch;
    if (typeof fetcher !== "function") throw configuration();
    this.#fetch = fetcher.bind(globalThis);
    this.#timeoutMs = bounded(options.timeoutMs, 15_000, 1, 120_000);
    this.#maxResponseBytes = bounded(options.maxResponseBytes, MAX_DEFAULT_RESPONSE, 1, 16_777_216);
    this.#guestBootstrap = new GuestBootstrapVault(options.guestBootstrap, {
      origin: this.#origin, environmentId: this.#environmentId as string, ...(profile === undefined ? {} : { profile }),
    });
    if (options.browser) {
      this.#browser = options.browser;
      this.#ownsBrowser = false;
    } else {
      this.#browser = createLocalBrowserAdapter();
      this.#ownsBrowser = true;
    }
    this.#locks = this.#browser.locks;
    this.#browserUnsubscribe = this.#browser.subscribe((event) => this.#onCoordination(event));
    // Token mode has no CSRF double-submit, so there is no token to share between tabs.
    this.#csrfChannel = this.#tokens === undefined ? openCsrfChannel(options.csrf, this.#origin, this.#environmentId, (token) => this.#adoptCsrfToken(token)) : undefined;
    const realtimeOptions: RealtimeClientOptions = {
      ...(options.realtime ?? {}),
      baseUrl: this.#root,
      environmentId: this.#environmentId,
      fetch: this.#tokens === undefined ? this.#fetch : this.#bearerFetch,
      getSession: (): RealtimeSession | null => {
        const state = this.#state;
        if (state.status !== "authenticated") return null;
        return { environmentId: state.environmentId, playerId: state.playerId, generation: state.generation };
      },
      csrfExchange: <R extends RealtimeCsrfResponse>(
        send: (csrfToken: string | undefined) => Promise<R>,
        context: RealtimeCsrfExchangeContext,
      ): Promise<R> => this.#csrfExchange(send, context),
      onAuthFailure: (): void => { if (!this.#disposed) this.#setState({ status: "reauthRequired" }); },
      ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
    };
    this.#realtimeClient = new RealtimeClient(realtimeOptions);
    this.session = new SessionFacade(this);
  }

  /** Realtime façade; aynı PlayerClient için tek soket sahibi. */
  get realtime(): RealtimeClient { return this.#realtimeClient; }

  /** Katalog yüzeyi; her okuma çerez oturumuyla `#request` üzerinden gider ve 304'ü kabul eder. */
  readonly catalog: PlayerCatalog = createPlayerCatalog({
    resolve: (path: string): string => {
      if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) throw contract();
      return this.#root + path;
    },
    conditional: async (path, options) => {
      const headers: Record<string, string> = {};
      if (options.ifNoneMatch !== undefined) headers["If-None-Match"] = options.ifNoneMatch;
      try {
        const result = await this.#request(path, "GET", undefined, {
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        }, undefined, headers, "include", [304]);
        const etag = result.headers.get("etag");
        if (result.status === 304) return { status: 304, etag, body: null };
        if (result.status !== 200) throw contract();
        return { status: 200, etag, body: result.body };
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
  });

  readonly #notificationsController: PlayerNotificationsController = createPlayerNotifications({
    origin: (): string => this.#origin,
    environmentId: (): string => this.#environmentId as string,
    read: async (path, options) => {
      const result = await this.#request(path, "GET", undefined, options);
      return { status: result.status, body: result.body };
    },
    write: async (path, method, body, options) => {
      const result = await this.#mutation(path, body, options, {}, method);
      return { status: result.status, body: result.body };
    },
  });

  /** Bildirim yüzeyi (cihaz kaydı, web push, gelen kutusu); çıkış kancası `logout` içindedir. */
  get notifications(): PlayerNotifications { return this.#notificationsController; }

  /** Çekirdek leaderboard okuması; `catalog` gibi çerez oturumuyla tek `#request` GET'idir. */
  async leaderboard(key: string, options: PlayerLeaderboardOptions = {}): Promise<PlayerLeaderboardView> {
    if (typeof key !== "string" || key.length < 1 || key.length > 200 || /[\u0000-\u001f\u007f]/.test(key)) throw contract();
    const limit = options.limit;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < PLAYER_LEADERBOARD_MIN_LIMIT || limit > PLAYER_LEADERBOARD_MAX_LIMIT)) throw contract();
    const path = `/v1/player/leaderboards/${encodeURIComponent(key)}${limit === undefined ? "" : `?limit=${limit}`}`;
    try {
      const result = await this.#request(path, "GET", undefined, options.signal === undefined ? {} : { signal: options.signal });
      if (result.status !== 200) throw contract();
      return decodePlayerLeaderboardView(result.body);
    } catch (error: unknown) {
      throw normalizePlayerError(error);
    }
  }

  /** Mağaza yüzeyi; okuma çerez oturumuyla `#request`, satın alma CSRF şeridi (`#mutation`) üzerinden gider. */
  readonly store: PlayerStore = createPlayerStore({
    resolve: (path: string): string => {
      if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) throw contract();
      return this.#root + path;
    },
    get: async (path, options) => {
      try {
        return (await this.#request(path, "GET", undefined, options)).body;
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
    post: async (path, body, headers, options) => {
      try {
        return (await this.#mutation(path, body, options, headers)).body;
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
  });

  /** Oyuncunun kendi eşya/ticaret/karakter işlemleri; hepsi CSRF şeridi (`#mutation`) üzerinden gider ve `Idempotency-Key` taşır. */
  readonly #actions = createPlayerActions({
    post: async (path, body, headers, options) => {
      try {
        return (await this.#mutation(path, body, options, headers)).body;
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
  });
  readonly inventory: PlayerInventoryActions = this.#actions.inventory;
  readonly items: PlayerItemActions = this.#actions.items;
  readonly merchants: PlayerMerchantActions = this.#actions.merchants;
  readonly characters: PlayerCharacterActions = this.#actions.characters;

  /** Günlük giriş ödülü yüzeyi; okuma çerez oturumuyla `#request`, talep CSRF şeridi (`#mutation`) üzerinden gider. */
  readonly loginReward: PlayerLoginReward = createPlayerLoginReward({
    get: async (path, options) => {
      try {
        return (await this.#request(path, "GET", undefined, options)).body;
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
    post: async (path, options) => {
      try {
        return (await this.#mutation(path, undefined, options)).body;
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
  });

  /** Sunucu saati: tembel kurulur; her örnek oturumsuz, yalnız `Accept` başlıklı basit bir GET'tir (`credentials: "omit"`); `dispose()` durdurur. */
  get serverClock(): ServerClock {
    this.#assertAlive();
    this.#serverClock ??= new ServerClock({ url: `${this.#root}/v1/time`, fetch: this.#fetch });
    return this.#serverClock;
  }

  /** Oyuncu verisi yüzeyi; okuma çerez oturumuyla `#request`, PUT/DELETE CSRF şeridi (`#mutation`) üzerinden gider. */
  readonly data: PlayerData = createPlayerData({
    get: async (path, options) => {
      try {
        return (await this.#request(path, "GET", undefined, options)).body;
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
    write: async (method, path, body, headers, options) => {
      try {
        const result = await this.#mutation(path, body, options, headers, method);
        return { status: result.status, body: result.body };
      } catch (error: unknown) {
        throw normalizePlayerError(error);
      }
    },
  });

  /** Current generation'ı internal transport fence'i için verir. */
  get generation(): bigint { return this.#generation; }

  /** Binding'i doğrulanmış player/session scope'una bağlar. */
  plugin<TQueries extends PluginQueryMap, TCommands extends PluginCommandMap, TModules extends PluginModuleMap>(
    binding: PluginBinding<TQueries, TCommands, TModules>,
  ): BoundPlugin<TQueries, TCommands, TModules> {
    this.#assertAlive();
    const state = this.#state;
    if (state.status !== "authenticated") throw new CrxError(ErrorKind.Auth);
    validateBindingReference(binding);
    const ownerGeneration = this.#generation;
    const executor = this.#pluginExecutor(binding, ownerGeneration);
    const scope = {
      origin: this.#origin,
      environmentId: state.environmentId as string,
      playerId: state.playerId as string,
      pluginId: binding.pluginId,
      schemaHash: binding.schemaSha256,
    };
    const pluginOptions: BoundPluginOptions = {
      scope,
      journal: this.#browser.journal,
      locks: this.#locks,
    };
    const bound = createBoundPlugin(binding, executor, pluginOptions);
    this.#plugins.add(bound as unknown as BoundPlugin<PluginQueryMap, PluginCommandMap, PluginModuleMap>);
    return bound;
  }

  /**
   * Generated binding'in yalnız anonim/public query yüzeyini bağlar.
   *
   * **Neden yazıldı:** Public şehir/katalog/paylaşım okumaları authenticated
   * player scope'una veya legacy bearer'a ihtiyaç duymamalıdır. Bu metot
   * session signed-out iken de çalışır; command/module/private query erişimi
   * binding ve runtime capability katmanında reddedilir.
   *
   * # Parametreler
   * - `binding: PluginBinding<TQueries, PluginCommandMap, PluginModuleMap>` —
   *   backend artifact'ından üretilmiş plugin binding'i.
   *
   * # Dönüş
   * - `PublicBoundPlugin<TQueries>` — credential'sız public query façade'ı.
   *
   * # Hatalar
   * - `CrxError(CapabilityUnavailable)` — private query çalıştırılmaya
   *   çalışılırsa.
   * - `CrxError(Contract)` — binding metadata'sı geçersizse.
   */
  publicPlugin<
    TQueries extends PluginQueryMap,
    TCommands extends PluginCommandMap,
    TModules extends PluginModuleMap,
  >(binding: PluginBinding<TQueries, TCommands, TModules>): PublicBoundPlugin<TQueries, TCommands, TModules> {
    this.#assertAlive();
    validateBindingReference(binding);
    const bound = createPublicBoundPlugin(binding, this.#publicPluginExecutor());
    this.#publicPlugins.add(bound);
    return bound;
  }

  /** Client'i kapatır; local socket/journal adapter'ı dışında server logout çağırmaz. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    ++this.#authAttempt;
    ++this.#generation;
    for (const controller of this.#controllers) controller.abort();
    this.#controllers.clear();
    this.#realtimeClient.dispose();
    this.#serverClock?.stop();
    for (const plugin of this.#plugins) plugin.dispose();
    this.#plugins.clear();
    for (const plugin of this.#publicPlugins) plugin.dispose();
    this.#publicPlugins.clear();
    this.#browserUnsubscribe?.();
    this.#browserUnsubscribe = undefined;
    try { this.#csrfChannel?.close(); } catch { /* channel close is best-effort local cleanup */ }
    this.#csrfChannel = undefined;
    this.#setState({ status: "disposed" });
    if (this.#ownsBrowser) await this.#browser.dispose();
  }

  /** SessionControllerPort: state'i ve listener'ları yönetir. */
  getState(): SessionState { return this.#state; }
  subscribe(listener: SessionListener): () => void {
    this.#assertAlive();
    if (typeof listener !== "function") throw configuration();
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  async restore(options: SessionOperationOptions = {}): Promise<SessionState> {
    this.#assertAlive();
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    this.#setState({ status: "authenticating" });
    try {
      const result = await this.#request("/v1/auth/session", "GET", undefined, options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = decodeSession(result.body, this.#environmentId);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (safe.status !== null && isAuthStatus(safe.status)) {
        this.#setState({ status: "signedOut" });
        return this.#state;
      }
      this.#setState({ status: "reauthRequired" });
      throw safe;
    }
  }

  async signInGuest(options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    this.#assertAlive();
    // The secret is acquired before the auth lane starts: a missing CSPRNG, a store that never answers
    // (bounded by the call's own timeout and signal) or a cancel is a local failure and leaves the state untouched.
    const acquired = await awaitWithin(this.#guestBootstrap.acquire(), options.timeoutMs ?? this.#timeoutMs, options.signal);
    this.#assertAlive();
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    this.#setState({ status: "authenticating" });
    try {
      await this.#postGuestBootstrap(acquired, owner, authAttempt, options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = await this.#readSession(options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      if (!session) throw new CrxError(ErrorKind.Auth);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (isAccountBanned(safe)) { this.#setState({ status: "banned" }); throw safe; }
      if (safe.kind === ErrorKind.Network || safe.kind === ErrorKind.Timeout || safe.kind === ErrorKind.Cancelled) {
        try {
          const session = await this.#readSession(options);
          if (session) { this.#assertAuthAttempt(authAttempt); return this.#establish(session); }
        } catch { /* response loss remains uncertain; the persisted capability is replayed only by the next explicit call */ }
        this.#setState({ status: "reauthRequired" });
        throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation: "/v1/auth/sign-in/guest", deliveryState: "uncertain" });
      }
      this.#setState(safe.kind === ErrorKind.Auth ? { status: "signedOut" } : { status: "reauthRequired" });
      throw safe;
    }
  }

  /**
   * Misafir bootstrap sırrını sunucuya gönderir; saklı sır reddedilirse bir kez yenisiyle dener.
   *
   * **Neden yazıldı:** Sır saklanıp yeniden sunulduğunda sunucu onu süresi dolmuş
   * ya da emekli diye reddedebilir; bu durumda misafir kimliği kurtarılamaz ve oyuncunun yeni bir
   * misafirle devam edebilmesi gerekir. Sır istekten **önce** depoya yazıldığı için kayıp yanıt aynı
   * misafire döner.
   * **Kullanım:** Yalnız `signInGuest` çağırır. `account_banned` reddi yeniden denenmez ve sır silinmez
   * (banlı oyuncu yeni misafir açamaz, K9h). Yalnız **depodan gelen** sır reddi yeni sır üretir;
   * bu çağrıda üretilen sırrın reddi çağırana döner. Yalnız uç işleyicisinin 403'ü (CSRF kapısı
   * geçilmiş, döndürülmüş token taşıyor, `account_banned` değil) sırrı döndürür; 401 (`x-crx-env`
   * eksik ya da bozuk) ve CSRF/origin katmanı 403'ü hatayı olduğu gibi çağırana verir ve saklı sır
   * değişmez. Döngü yoktur: en çok iki istek. Döndürme karşılaştır-ve-değiştirdir: başka bir sekme
   * sırrı çoktan döndürdüyse onun değeri kullanılır (tek misafir). Döndürmedeki depo beklemesi yalnız
   * deponun kendi zaman aşımıyla sınırlıdır; ardından giden istek çağrının `timeoutMs` ve `signal` değerine uyar.
   *
   * # Parametreler
   * - `acquired: AcquiredGuestBootstrap` — `signInGuest`'in oturum hattı başlamadan edindiği sır ve depodan gelip gelmediği.
   * - `owner: bigint` — çağrının başındaki scope generation'ı; değişirse yeniden deneme yapılmaz.
   * - `authAttempt: bigint` — çağrının auth deneme sayacı; yeni bir deneme başladıysa yeniden deneme yapılmaz.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Hatalar
   * - `CrxError` — ikinci denemenin ya da yeniden denenmeyen ilk denemenin hatası.
   */
  async #postGuestBootstrap(acquired: AcquiredGuestBootstrap, owner: bigint, authAttempt: bigint, options: SessionOperationOptions): Promise<void> {
    const send = (token: string): Promise<HttpResult> => this.#mutation("/v1/auth/sign-in/guest", { bootstrap_token: token }, options, {}, "POST", IDENTITY_MUTATION);
    try {
      await send(acquired.token);
    } catch (error: unknown) {
      if (!acquired.stored || !isEndpointGuestRejection(error)) throw error;
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const fresh = await this.#guestBootstrap.rotate(acquired.token);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      await send(fresh);
    }
  }

  /**
   * Email + parola ile kayıt olur ve cookie session açar (`POST /v1/auth/sign-up/email`).
   *
   * **Neden yazıldı:** e-posta/parola seçeneği oyuncuya açık kalır ve SDK sunucunun gerçekten sunduğu bu ucu tüketir.
   * **Kullanım:** Parola yalnız istek gövdesine yazılır; state, listener, `BroadcastChannel`, journal ya da hata içine
   * girmez. 403 yalnız CSRF katmanı reddiyse bir kez taze grant ile yeniden gönderilir (kimlik denemesi ikinci kez
   * yapılmaz). Başarıda kayıtlı misafir bootstrap sırrı silinir. Yanıt kaybında kör tekrar yoktur: en çok bir session
   * probe'u yapılır. `account_banned` (403 + makine kodu) durumu `banned` yapar, yeniden gönderilmez ve sır silinmez.
   * İstek hiç gönderilmeden (CSRF grant hatası, iptal) biten çağrı durumu çağrıdan önceki haline döndürür.
   *
   * # Parametreler
   * - `input: SignUpEmailInput` — email (3..320), parola (1..1024) ve görünen ad (1..256); C0/DEL yok. Politika sunucudadır.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış, token içermeyen session.
   *
   * # Hatalar
   * Her hata `operation: "sign_up_email"` taşır; parola ve ham sunucu metni taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında (istek yok).
   * - `CrxError(Auth)` — 401/403 (state `signedOut`); `code: account_banned` ise state `banned`.
   * - `CrxError(Http)` — 400 (politika), 409 (adres kayıtlı), 429 ve diğer retler (state `reauthRequired`).
   * - `CrxError(UnknownOutcome)` — yanıt kaybı ve session probe'u da sonuçsuz (`deliveryState: "uncertain"`).
   * - `CrxError(ScopeChanged|Disposed)` — çağrı sürerken oturum ya da client değişti.
   */
  async signUpEmail(input: SignUpEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.#labelled(SIGN_UP_EMAIL_OPERATION, () => {
      this.#assertAlive();
      const credentials = readEmailCredentials(input);
      const displayName = (input as { readonly displayName?: unknown }).displayName;
      if (!validDisplayNameText(displayName)) throw contract();
      return this.#emailAuth("/v1/auth/sign-up/email", SIGN_UP_EMAIL_OPERATION, { ...credentials, display_name: displayName }, options);
    });
  }

  /**
   * Email + parola ile giriş yapar ve cookie session açar (`POST /v1/auth/sign-in/email`).
   *
   * **Neden yazıldı:** `signUpEmail` ile aynı karar; kayıtlı e-posta hesabıyla dönen oyuncu için giriş kapısı.
   * **Kullanım:** `signUpEmail` ile aynı kurallar: yanlış parola (CSRF katmanı geçilmiş 403) ikinci kez denenmez,
   * başarıda misafir bootstrap sırrı silinir, `account_banned` `banned` yapar. Parolası doğru banlı hesap dışında
   * ret ayrımı sızmaz (düz metin 403).
   *
   * # Parametreler
   * - `input: SignInEmailInput` — email (3..320) ve parola (1..1024); C0/DEL yok.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış, token içermeyen session.
   *
   * # Hatalar
   * Her hata `operation: "sign_in_email"` taşır; `signUpEmail` ile aynı eşleme (409 yoktur).
   */
  async signInEmail(input: SignInEmailInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.#labelled(SIGN_IN_EMAIL_OPERATION, () => {
      this.#assertAlive();
      return this.#emailAuth("/v1/auth/sign-in/email", SIGN_IN_EMAIL_OPERATION, readEmailCredentials(input), options);
    });
  }

  /**
   * Oturumdaki misafiri aynı PlayerId üzerinde email kimliğine yükseltir (`POST /v1/auth/guest/upgrade/email`).
   *
   * **Neden yazıldı:** Misafir ilerlemesi korunarak kalıcı hesap açılır; sunucu tek transaction'da credential ekler,
   * oyuncuyu `is_guest = false` yapar, eski session'ları iptal eder ve replacement session verir.
   * **Kullanım:** SDK durumu `authenticated` olmalıdır (aksi halde ağsız `CrxError(Auth)`). Parola yalnız gövdeye girer.
   * Başarıda kayıtlı bootstrap sırrı silinir. Sunucunun kesin retleri (400/409/422/429: adres kayıtlı, politika, oran)
   * ve hiç gönderilmeyen istek (CSRF grant hatası, iptal) oturumu düşürmez: durum çağrıdan önceki haline döner
   * (`linkOAuth` ile aynı ilke). 401/403 durumu `signedOut`, `account_banned` `banned` yapar (sır silinmez). Yanıt
   * kaybında VE 5xx'te (sunucu commit'ten sonra da 500 verebilir, geçidin 502/504'ü commit edilmiş yanıtı yutabilir)
   * en çok bir session probe'u yapılır: `is_guest = false` oturum başarıdır; hâlâ misafir oturum
   * `UnknownOutcome` ile döner (oturum canlı kalır); oturum yoksa `reauthRequired` (yeni giriş `signInEmail` iledir).
   *
   * # Parametreler
   * - `input: UpgradeGuestInput` — email (3..320), parola (1..1024), görünen ad (1..256); C0/DEL yok.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — aynı `playerId`, yeni `sessionId`, `isGuest: false`.
   *
   * # Hatalar
   * Her hata `operation: "upgrade_guest"` taşır; parola ve ham sunucu metni taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında (istek yok).
   * - `CrxError(Auth)` — SDK `authenticated` değil (`status: null`, istek yok) ya da 401/403.
   * - `CrxError(Http)` — 400/409/422/429 ve diğer 4xx retleri (oturum olduğu gibi kalır).
   * - `CrxError(UnknownOutcome)` — yanıt kaybı ya da 5xx, sonuç belirsiz (`status` 5xx ise görünür kalır).
   * - `CrxError(ScopeChanged|Disposed)` — çağrı sürerken oturum ya da client değişti.
   */
  async upgradeGuest(input: UpgradeGuestInput, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.#labelled(UPGRADE_GUEST_OPERATION, () => {
      this.#assertAlive();
      const credentials = readEmailCredentials(input);
      const displayName = (input as { readonly displayName?: unknown }).displayName;
      if (!validDisplayNameText(displayName)) throw contract();
      this.#requireAuthenticated();
      const body: JsonValue = { ...credentials, display_name: displayName };
      return this.#authenticateWithMutation(
        UPGRADE_GUEST_OPERATION,
        async (policy) => {
          await this.#mutation(UPGRADE_GUEST_PATH, body, options, {}, "POST", policy);
          // The upgrade was accepted: the player owns a registered identity now, so the guest capability is dropped.
          void this.#guestBootstrap.clear();
        },
        options,
        { registeredOnly: true, keepSessionOnRejection: true },
      );
    });
  }

  /**
   * Parolayı değiştirir; başarıda sunucunun tüm oturumları düşürdüğünü yansıtıp `signedOut` döner.
   *
   * **Neden yazıldı:** `POST /v1/auth/change-password` başarısında Open Play çağıranınki dahil oyuncunun tüm session
   * ailelerini iptal eder ve session/refresh cookie'lerini siler. SDK dışı ham çağrı, SDK state'ini ölü bir session
   * ile `authenticated` bırakır ve CSRF reddini "mevcut parola yanlış" ile karıştırır.
   * **Kullanım:** Yalnız `authenticated` state'te çağrılır; misafir/parolasız hesapta sunucu reddeder. Başarıda `logout`
   * ile aynı geçiş uygulanır (generation +1, `scopeInvalidated` yayını, realtime fence'i, CSRF token temizliği, state
   * `signedOut`); uygulama oyuncuyu yeni parolayla yeniden giriş ekranına götürür. Parolalar yalnız bu isteğin gövdesine
   * yazılır; state, listener, journal, `BroadcastChannel` ya da hata içine girmez. Yanlış mevcut parola K2 kilidine
   * sayılır: CSRF katmanı geçilmiş 403 asla yeniden gönderilmez. Belirsiz sonuçta kör tekrar ve otomatik session probe'u
   * yoktur; gerçek durumu uygulamanın `restore()` çağrısı belirler.
   *
   * # Parametreler
   * - `input: ChangePasswordInput` — mevcut ve yeni parola (her biri 1..1024, C0/DEL yok); politika (8..128) sunucudadır.
   * - `options: SessionOperationOptions` — her HTTP isteği için ayrı deadline ve caller iptali; lock bekleyişi ve CSRF
   *   grant isteği caller sinyaliyle kesilmez (bekleyişte gelen iptal, lock alınınca istek gönderilmeden `Cancelled` olur).
   *
   * # Dönüş
   * - `SessionState` — her zaman `{ status: "signedOut" }`.
   *
   * # Hatalar
   * Her hata `operation: "change_password"` taşır; parola ve ham sunucu metni taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında (istek yok).
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce ya da lock beklenirken iptal edildi (istek yok, state değişmez).
   * - `CrxError(Http, 403, reason: "current_password_rejected")` — CSRF katmanı isteği kabul etti, sunucu mevcut parolayı
   *   ya da credential hesabını reddetti; parola bir kez gönderildi, state değişmez.
   * - `CrxError(Http)` — 400 (yeni parola politikası), 429 ve diğer 4xx; state değişmez.
   * - `CrxError(Auth)` — state `authenticated` değil (`status: null`, istek yok), 401 (isteği gönderen session hâlâ
   *   güncelse state `reauthRequired`) ya da iki kez CSRF reddi (403, `reason: null`).
   * - `CrxError(ScopeChanged)` — istek gönderilmeden önce oturum başka oyuncuya geçmişti.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra 5xx, yanıt kaybı/timeout/iptal ya da 204 olmayan 2xx;
   *   `deliveryState: "uncertain"`, state aynı oyuncu için hâlâ `authenticated` ise `reauthRequired`.
   * - POST gönderilmeden CSRF grant isteği başarısız olursa o isteğin hatası olduğu gibi döner; parola gönderilmemiştir.
   * - `CrxError(Disposed)` — client kapalıysa ya da uçuşta kapatıldıysa (state `disposed` kalır).
   */
  async changePassword(input: ChangePasswordInput, options: SessionOperationOptions = {}): Promise<SessionState> {
    return this.#labelled(CHANGE_PASSWORD_OPERATION, () => this.#changePassword(input, options));
  }

  /**
   * Oyuncunun kendi hesabını siler; başarıda sunucunun tüm oturumları düşürdüğünü yansıtıp `signedOut` döner.
   *
   * **Neden yazıldı:** Mağaza ve gizlilik beklentisi: oyuncu hesabını oyunun içinden silebilmelidir.
   * `POST /v1/auth/account/delete` başarısında sunucu oyuncunun tüm oturumlarını iptal eder, kimlikleri ayırır, oyuncu
   * verisini siler ve çerezleri temizler; SDK state'i ölü bir oturumla `authenticated` kalmamalıdır.
   * **Kullanım:** Yalnız `authenticated` state'te çağrılır. Başarıda `changePassword` ile aynı geçiş uygulanır (generation +1,
   * `scopeInvalidated`, realtime fence'i, CSRF token temizliği, state `signedOut`); uygulama oyuncuyu giriş ekranına götürür.
   * Geri alınamaz: arayüz çağrıdan önce açık onay almalıdır. Bağlı kimlikli hesapta giriş 10 dakikadan eskiyse sunucu 403
   * `recent_sign_in_required` döner ve hiçbir şey silinmez; uygulama oyuncuyu yeniden giriş yaptırıp çağrıyı tekrarlar (state
   * değişmez). Belirsiz sonuçta kör tekrar ve otomatik probe yoktur; gerçek durumu `restore()` belirler.
   *
   * # Parametreler
   * - `input: DeleteAccountInput` — `{ confirm: "delete_my_account" }`; başka değer ağsız `Contract` hatasıdır.
   * - `options: SessionOperationOptions` — her HTTP isteği için deadline ve caller iptali.
   *
   * # Dönüş
   * - `SessionState` — her zaman `{ status: "signedOut" }`.
   *
   * # Hatalar
   * Her hata `operation: "delete_account"` taşır.
   * - `CrxError(Contract)` — `confirm` beklenen değer değil (istek yok).
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce ya da lock beklenirken iptal edildi (istek yok, state değişmez).
   * - `CrxError(Http, 403, reason: "recent_sign_in_required")` — yeniden giriş gerekli; hesap silinmedi, state değişmez.
   * - `CrxError(Http)` — 422, 429 ve diğer 4xx; state değişmez.
   * - `CrxError(Auth)` — state `authenticated` değil (istek yok), 401 (state `reauthRequired`) ya da iki kez CSRF reddi.
   * - `CrxError(ScopeChanged)` — istek gönderilmeden önce oturum başka oyuncuya geçmişti.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra 5xx, yanıt kaybı/timeout ya da 204 olmayan 2xx; hesap silinmiş
   *   olabilir (`deliveryState: "uncertain"`, state `reauthRequired`).
   * - `CrxError(Disposed)` — client kapalıysa ya da uçuşta kapatıldıysa.
   */
  async deleteAccount(input: DeleteAccountInput, options: SessionOperationOptions = {}): Promise<SessionState> {
    return this.#labelled(DELETE_ACCOUNT_OPERATION, () => this.#deleteAccount(input, options));
  }

  /**
   * Oturum sahibinin görünen adını Open Play'de değiştirir ve sunucunun kaydettiği adı döndürür.
   *
   * **Neden yazıldı:** Consumer'lar `POST /v1/auth/session/display-name` ucunu SDK'nın origin
   * lock'u, CSRF token'ı ve tek retry politikası dışında ham `fetch` ile çağırıyordu; bu, SDK'nın
   * elindeki strict CSRF token'ını habersizce eskitiyordu (SPEC-0367).
   * **Kullanım:** Yalnız `authenticated` state'te çağrılır. Başarıda sunucunun döndürdüğü ad, aynı
   * oyuncunun güncel `AuthenticatedSession`'ına `displayName` olarak yazılır ve dinleyiciler bir kez
   * bildirilir (ad değişmediyse yeni state yayınlanmaz; SPEC-0370). Scope (oyuncu, session),
   * generation, plugin binding'leri ve realtime bağlantısı değişmez; SDK adı normalize etmez — arayüz
   * dönen veya state'teki `displayName`'i göstermelidir. Aynı ad sunucuda no-op'tur, aynı çağrı güvenle tekrarlanır.
   * Rotated CSRF token'ı taşıyan 403 (CSRF katmanı isteği kabul etmiş, ret handler'dan) yeniden
   * denenmez; yalnız token'sız 403 tek bir taze grant ile bir kez yeniden denenir.
   *
   * # Parametreler
   * - `input: RenameInput` — ham görünen ad (1..256 UTF-16 birimi, C0/DEL yok); asıl kural sunucudadır.
   * - `options: SessionOperationOptions` — her HTTP isteği için ayrı deadline (`timeoutMs`) ve caller
   *   iptali; lock bekleyişi ve CSRF grant isteği caller sinyaliyle kesilmez (bekleyişte gelen iptal,
   *   lock alınınca istek gönderilmeden `Cancelled` olur).
   *
   * # Dönüş
   * - `RenameResult` — sunucunun döndürdüğü normalize görünen ad.
   *
   * # Hatalar
   * Her hata `operation: "rename"` taşır; ham sunucu metni ve girdi taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışındaysa (istek yok), 200 gövdesi bozuksa veya
   *   yanıt 200 dışında bir 2xx ise (`status` ile).
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce ya da origin lock beklenirken iptal edilmişse (istek yok).
   * - `CrxError(Auth)` — state `authenticated` değilse (`status: null`), 401 (isteği gönderen session hâlâ
   *   güncelse state `reauthRequired`) veya 403.
   * - `CrxError(ScopeChanged)` — istek öncesinde oturum başka oyuncuya geçmişse (istek yok) ya da yanıt
   *   geldiğinde state artık aynı oyuncu için `authenticated` değilse (başka oyuncu ya da aynı oyuncunun
   *   uçuştaki `refresh`/`restore`'u); ikinci durumda ad sunucuda kaydedilmiş olabilir, aynı adla tekrar no-op'tur.
   * - `CrxError(Http)` — 400 (ad kuralı), 422, 429 (saatlik sınır), 5xx ve diğer HTTP retleri.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra yanıt kaybı/timeout/iptal;
   *   `deliveryState: "uncertain"`.
   * - POST gönderilmeden CSRF grant isteği başarısız olursa o isteğin hatası (`Network`/`Timeout`/`Http`)
   *   olduğu gibi döner; ad gönderilmemiştir, state değişmez.
   * - `CrxError(Disposed)` — client kapalıysa veya uçuşta kapatıldıysa.
   */
  async rename(input: RenameInput, options: SessionOperationOptions = {}): Promise<RenameResult> {
    return this.#labelled(RENAME_OPERATION, () => this.#rename(input, options));
  }

  /**
   * Parola sıfırlama bağlantısı ister (`POST /v1/auth/forgot-password`).
   *
   * **Neden yazıldı:** Parolasını unutan oyuncunun oturumu yoktur; sunucu hesabın varlığını sızdırmayan
   * sabit bir 200 verir.
   * **Kullanım:** Oturum gerekmez ve oturum durumu değişmez. Yanıt gövdesizdir. 403 yalnız CSRF katmanı reddiyse bir kez
   * taze grant ile yeniden gönderilir. Yanıt kaybında kör tekrar yoktur (`UnknownOutcome`); bağlantı e-postayla gelir.
   *
   * # Parametreler
   * - `input: PasswordResetRequestInput` — email (3..320, C0/DEL yok).
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `void` — sunucu isteği kabul etti (adres kayıtlı olmasa da aynı yanıt).
   *
   * # Hatalar
   * Her hata `operation: "forgot_password"` taşır.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında ya da yanıt beklenmeyen gövde taşıyor.
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce iptal edildi (istek yok).
   * - `CrxError(Http)` — 429 (oran sınırı) ve diğer retler; `CrxError(Auth)` — 403.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra yanıt kaybı.
   */
  async requestPasswordReset(input: PasswordResetRequestInput, options: SessionOperationOptions = {}): Promise<void> {
    return this.#labelled(FORGOT_PASSWORD_OPERATION, () => {
      this.#assertAlive();
      const email = (input as { readonly email?: unknown } | null | undefined)?.email;
      if (!validEmailText(email)) throw contract();
      return this.#recoveryMutation(FORGOT_PASSWORD_PATH, { email }, FORGOT_PASSWORD_OPERATION, options, undefined);
    });
  }

  /**
   * E-postadaki token ile yeni parola yazar (`POST /v1/auth/reset-password`).
   *
   * **Neden yazıldı:** Parola sıfırlama akışının ikinci yarısı; token tek kullanımlıktır ve başarıda sunucu o oyuncunun
   * TÜM oturumlarını iptal eder.
   * **Kullanım:** Oturum gerekmez. SDK oturum durumunu değiştirmez: sıfırlanan hesap bu istemcinin oturumundaki oyuncu
   * olabilir de olmayabilir de; gerçek durumu `restore()` belirler. Token ve parola yalnız gövdeye girer (URL'ye, state'e,
   * hataya, günlüğe girmez). Politika reddi (400) token'ı yakmaz; aynı bağlantı yeniden denenebilir. CSRF katmanı geçilmiş
   * 403 token'ın geçersiz/kullanılmış/süresi dolmuş olduğudur (ayrım sızmaz) ve yeniden gönderilmez. Yanıt kaybında token
   * harcanmış olabilir: `UnknownOutcome`, kör tekrar yok.
   *
   * # Parametreler
   * - `input: ResetPasswordInput` — token (1..512, `[A-Za-z0-9_-]`) ve yeni parola (1..1024, C0/DEL yok).
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `void` — parola değişti, tüm oturumlar düştü.
   *
   * # Hatalar
   * Her hata `operation: "reset_password"` taşır; token, parola ve ham sunucu metni taşınmaz.
   * - `CrxError(Contract)` — girdi taşıma sınırı dışında ya da yanıt beklenmeyen gövde taşıyor (istek yok / yanıt).
   * - `CrxError(Cancelled)` — sinyal çağrıdan önce iptal edildi (istek yok).
   * - `CrxError(Http, 403, reason: "reset_token_rejected")` — CSRF katmanı isteği kabul etti, sunucu token'ı reddetti.
   * - `CrxError(Http)` — 400 (parola politikası), 429 ve diğer retler.
   * - `CrxError(UnknownOutcome)` — POST gönderildikten sonra yanıt kaybı.
   */
  async resetPassword(input: ResetPasswordInput, options: SessionOperationOptions = {}): Promise<void> {
    return this.#labelled(RESET_PASSWORD_OPERATION, () => {
      this.#assertAlive();
      const record = input as { readonly token?: unknown; readonly newPassword?: unknown } | null | undefined;
      const token = safeEmailLinkToken(record?.token);
      const newPassword = record?.newPassword;
      if (!validPasswordText(newPassword)) throw contract();
      return this.#recoveryMutation(RESET_PASSWORD_PATH, { token, new_password: newPassword }, RESET_PASSWORD_OPERATION, options, RESET_TOKEN_REJECTED);
    });
  }

  /**
   * E-posta kimlik uçlarının ortak gövdesi (sign-in, sign-up): mutation'ı gönderir, session'ı doğrular.
   *
   * **Neden yazıldı:** İki uç aynı yaşam döngüsünü paylaşır (generation fence'i, tek session probe'u, `banned`
   * eşlemesi); yalnız gövde ve yol değişir.
   * **Kullanım:** Yalnız `signUpEmail`/`signInEmail` çağırır. 403 yalnız CSRF katmanı reddiyse yeniden gönderilir
   * (`IDENTITY_MUTATION`). Sunucu kimlik bilgisini kabul ettiği an kayıtlı misafir bootstrap sırrı silinir.
   *
   * # Parametreler
   * - `path: string` — kimlik ucunun yolu.
   * - `operation: string` — hata etiketi.
   * - `body: JsonValue` — istek gövdesi (parola içerir; hata yoluna taşınmaz).
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış yeni state.
   *
   * # Hatalar
   * - `CrxError` — `#authenticateWithMutation` ile aynı.
   */
  async #emailAuth(path: string, operation: string, body: JsonValue, options: SessionOperationOptions): Promise<AuthenticatedSession> {
    return this.#authenticateWithMutation(
      operation,
      async (policy) => {
        await this.#mutation(path, body, options, {}, "POST", policy);
        // The server accepted the e-mail credential: the player now owns a registered identity, so the guest capability is dropped.
        void this.#guestBootstrap.clear();
      },
      options,
    );
  }

  /**
   * Public metodun hatalarını sabit bir operasyon etiketiyle döndürür.
   *
   * **Neden yazıldı:** Hesap işlemlerinin hataları `CrxError.operation` ile hangi çağrıdan geldiğini söylemelidir; iç
   * katmanların ürettiği hata nesneleri etiketsizdir.
   * **Kullanım:** Yalnız public e-posta/parola metotlarının en dış sarmalayıcısı. Etiket yalnız `CrxError`'a eklenir.
   *
   * # Parametreler
   * - `operation: string` — `safeMetadata` desenine uyan sabit etiket.
   * - `run: () => Promise<T>` — çağrının gövdesi (eşzamanlı fırlatma da yakalanır).
   *
   * # Dönüş
   * - `Promise<T>` — gövdenin sonucu.
   *
   * # Hatalar
   * - `CrxError` — gövdenin hatası, `operation` etiketiyle.
   */
  async #labelled<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error: unknown) {
      throw withOperation(normalizePlayerError(error), operation);
    }
  }

  /**
   * Oturum açan bir kimlik mutation'ını çalıştırır, cookie session'ı doğrulayıp state'e yükseltir.
   *
   * **Neden yazıldı:** E-posta girişi/kaydı ve `upgradeGuest` aynı yaşam döngüsünü paylaşır (generation
   * fence'i, yanıt kaybında tek session probe'u, `banned` eşlemesi); yalnız gönderilen istek değişir.
   * **Kullanım:** Çağrı `authenticating` ile başlar. `send` verilen politikayı `#mutation`'a geçirir: istek hiç
   * gönderilmeden biten çağrı (CSRF grant hatası, iptal) sunucuda hiçbir şeyi değiştirmemiştir ve durum çağrıdan önceki
   * haline döner (önceki durum başka bir akışın geçici durumuysa — `authenticating`, `refreshing`, `signingOut` — o akış
   * bu çağrıyla fence'lenmiştir ve dönülecek yer `reauthRequired` olur). Politika `IDENTITY_MUTATION`'ı taşır.
   * `account_banned` (403 + makine kodu) `banned` yapar ve yeniden denenmez. Ağ/zaman aşımı/iptal sonrası (ve
   * `keepSessionOnRejection` kipinde 5xx sonrası) en çok bir session probe'u yapılır, kimlik bilgisi ikinci kez
   * gönderilmez. Dispose, çağrı sürerken kazanır.
   *
   * # Parametreler
   * - `operation: string` — `UnknownOutcome` için hata etiketi.
   * - `send: (policy: MutationPolicy) => Promise<void>` — mutation'ı verilen politikayla gönderen ve başarıda gerekli
   *   saklama temizliğini yapan adım.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   * - `mode.registeredOnly: boolean` — `true` ise (`upgradeGuest`) probe'un bulduğu misafir oturum başarı sayılmaz.
   * - `mode.keepSessionOnRejection: boolean` — `true` ise (`upgradeGuest`) sunucunun 4xx `Http` retleri durumu değiştirmez;
   *   5xx kesin ret sayılmaz (commit sonrası da üretilebilir) ve yanıt kaybı gibi tek probe ile çözülür.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış yeni state.
   *
   * # Hatalar
   * - `CrxError(ScopeChanged|Disposed)` — çağrı sürerken scope/auth denemesi değişti ya da client kapandı.
   * - `CrxError(Auth)` — banlı hesap (`code: ACCOUNT_BANNED_CODE`), reddedilen kimlik bilgisi veya session yok.
   * - `CrxError(UnknownOutcome)` — yanıt kaybı ve session probe'u da sonuçsuz.
   */
  async #authenticateWithMutation(
    operation: string,
    send: (policy: MutationPolicy) => Promise<void>,
    options: SessionOperationOptions,
    mode: { readonly registeredOnly?: boolean; readonly keepSessionOnRejection?: boolean } = {},
  ): Promise<AuthenticatedSession> {
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    // An in-flight flow's transient state is not a place to return to: this attempt just fenced that flow, nobody would settle it.
    const before = this.#state;
    const previous: SessionState = before.status === "authenticating" || before.status === "refreshing" || before.status === "signingOut"
      ? { status: "reauthRequired" }
      : before;
    // `sent` is true only while the latest attempt's request has been handed to `fetch` (a CSRF re-send resets it).
    let sent = false;
    const policy: MutationPolicy = {
      ...IDENTITY_MUTATION,
      beforeAttempt: () => { sent = false; },
      beforeSend: () => {
        // An already-aborted signal never reaches the network: nothing was sent, so nothing is uncertain.
        if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
        sent = true;
      },
    };
    this.#setState({ status: "authenticating" });
    try {
      await send(policy);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = await this.#readSession(options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      if (!session) throw new CrxError(ErrorKind.Auth);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (isAccountBanned(safe)) { this.#setState({ status: "banned" }); throw safe; }
      if (!sent) { this.#setState(previous); throw safe; }
      if (isTransportLoss(safe) || (mode.keepSessionOnRejection === true && isServerFault(safe))) {
        // The credential may have been applied (a lost answer, or a 5xx the server raised after its commit, or a gateway
        // 502/504 that swallowed a committed answer); probe the cookie jar once and never re-send it.
        let probed: SessionWire | null = null;
        try { probed = await this.#readSession(options); } catch { /* response loss stays uncertain */ }
        if (this.#disposed) throw disposed();
        if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
        if (probed !== null && (mode.registeredOnly !== true || probed.isGuest === false)) return this.#establish(probed);
        if (probed !== null) this.#establish(probed); else this.#setState({ status: "reauthRequired" });
        throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation, deliveryState: "uncertain" });
      }
      // Only a 4xx is a definite refusal that proves nothing changed on the server (5xx took the probe branch above).
      if (mode.keepSessionOnRejection === true && safe.kind === ErrorKind.Http) { this.#setState(previous); throw safe; }
      this.#setState(safe.kind === ErrorKind.Auth ? { status: "signedOut" } : { status: "reauthRequired" });
      throw safe;
    }
  }

  /**
   * Oturumsuz kurtarma isteklerinin (forgot, reset) ortak gövdesi.
   *
   * **Neden yazıldı:** İki uç da gövdesiz sabit 200 döner, oturum durumunu değiştirmez ve aynı CSRF/yeniden gönderim
   * kurallarını ister; kör tekrarın token ya da posta kotası yakacağı yerde "belirsiz" sonuç tek yerde işaretlenir.
   * **Kullanım:** Yalnız `requestPasswordReset`/`resetPassword` çağırır. 403 yalnız CSRF katmanı
   * reddiyse bir kez taze grant ile yeniden gönderilir. Gönderimden sonra ağ/zaman aşımı/iptal kaybı `UnknownOutcome`
   * olur. Gönderimden önce biten çağrı (iptal, CSRF grant hatası) olduğu gibi döner.
   *
   * # Parametreler
   * - `path: string` — ucun yolu.
   * - `body: JsonValue` — istek gövdesi (sır içerebilir; hata yoluna taşınmaz).
   * - `operation: string` — hata etiketi.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   * - `rejectedReason: string | undefined` — verilirse CSRF katmanı geçilmiş 403 bu `reason` ile `Http` olur.
   *
   * # Hatalar
   * - `CrxError` — yukarıdaki eşleme; etiket public sarmalayıcıdadır.
   */
  async #recoveryMutation(path: string, body: JsonValue, operation: string, options: SessionOperationOptions, rejectedReason: string | undefined): Promise<void> {
    if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    let sent = false;
    try {
      await this.#mutation(path, body, options, {}, "POST", {
        retryOnlyCsrfRejected: true,
        acceptEmptyOk: true,
        beforeSend: () => {
          if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
          sent = true;
        },
      });
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      const safe = normalizePlayerError(error);
      if (!sent) throw safe;
      if (rejectedReason !== undefined && safe.status === 403 && ENDPOINT_REJECTIONS.has(safe) && !isAccountBanned(safe)) {
        throw new CrxError(ErrorKind.Http, 403, safe.attempts, { reason: rejectedReason });
      }
      if (isTransportLoss(safe)) throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation, deliveryState: "uncertain" });
      throw safe;
    }
  }

  /** `rename` akışı; hata etiketlemesi public sarmalayıcıdadır. */
  async #rename(input: RenameInput, options: SessionOperationOptions): Promise<RenameResult> {
    this.#assertAlive();
    const displayName: unknown = input?.displayName;
    if (!validDisplayNameText(displayName)) throw contract();
    if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    const owner = this.#requireAuthenticated();
    const guard = (): void => this.#assertSamePlayer(owner.playerId);
    // True only once the current attempt's POST is handed to `#request`, which reaches `fetch` without awaiting.
    let sent = false;
    let result: HttpResult;
    try {
      result = await this.#mutation(RENAME_PATH, { displayName }, options, {}, "POST", {
        beforeAttempt: () => { sent = false; guard(); },
        beforeSend: () => {
          if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
          sent = true;
        },
        retryOnlyCsrfRejected: true,
      });
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      const safe = normalizePlayerError(error);
      // Nothing left the client (cancelled in the lock queue, CSRF grant failed, scope moved): no outcome to doubt.
      if (!sent) throw safe;
      if (safe.kind === ErrorKind.Auth && safe.status === 401) this.#markReauthRequired(owner);
      // The name may already be stored; the SDK never resends it on its own.
      if (isTransportLoss(safe)) throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { deliveryState: "uncertain" });
      throw safe;
    }
    guard();
    if (result.status !== 200) throw new CrxError(ErrorKind.Contract, result.status);
    const confirmed = dataRecord(result.body).displayName;
    if (!validDisplayNameText(confirmed)) throw contract();
    // SPEC-0370 (Open Play SPEC-0147 D3): `guard()` above proved the state is still this player's session.
    const current = this.#requireAuthenticated();
    if (current.displayName !== confirmed) {
      const renamed: AuthenticatedSession = { ...current, displayName: confirmed };
      this.#profile = {
        playerId: renamed.playerId,
        displayName: confirmed,
        ...(renamed.email === undefined ? {} : { email: renamed.email }),
      };
      this.#setState(renamed);
    }
    return { displayName: confirmed };
  }

  /** `changePassword` akışı; hata etiketlemesi public sarmalayıcıdadır. */
  async #changePassword(input: ChangePasswordInput, options: SessionOperationOptions): Promise<SessionState> {
    this.#assertAlive();
    const record = input as { readonly currentPassword?: unknown; readonly newPassword?: unknown } | null | undefined;
    const currentPassword = record?.currentPassword;
    const newPassword = record?.newPassword;
    if (!validPasswordText(currentPassword) || !validPasswordText(newPassword)) throw contract();
    if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    const owner = this.#requireAuthenticated();
    let ended: SessionState | undefined;
    // True only once the current attempt's POST is handed to `#request`, which reaches `fetch` without awaiting.
    let sent = false;
    let result: HttpResult;
    try {
      result = await this.#mutation(
        CHANGE_PASSWORD_PATH,
        { old_password: currentPassword, new_password: newPassword },
        options,
        {},
        "POST",
        {
          beforeAttempt: () => { sent = false; this.#assertSamePlayer(owner.playerId); },
          beforeSend: () => {
            if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
            sent = true;
          },
          // Every session of this player is gone once the server answers 204. Publish that
          // before the origin lock is released so no queued mutation runs on the dead session.
          afterResponse: (response) => { if (response.status === 204 && !this.#disposed) ended = this.#endAllSessions(); },
          retryOnlyCsrfRejected: true,
        },
      );
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      const safe = normalizePlayerError(error);
      if (safe.kind === ErrorKind.ScopeChanged || safe.kind === ErrorKind.Disposed) throw safe;
      // Nothing left the client (cancelled in the lock queue or the CSRF grant failed): the password is unchanged.
      if (!sent) throw safe;
      if (safe.status === 403 && ENDPOINT_REJECTIONS.has(safe) && !isAccountBanned(safe)) {
        // CSRF accepted the request and the session is valid (otherwise 401): the
        // handler refused the current password or the account has no credential.
        throw new CrxError(ErrorKind.Http, 403, safe.attempts, { reason: CURRENT_PASSWORD_REJECTED });
      }
      if (safe.status !== null && safe.status >= 400 && safe.status <= 499) {
        if (safe.status === 401) this.#markReauthRequired(owner);
        throw safe;
      }
      // 5xx, transport loss or an unreadable reply: the password and the session
      // revocation may have committed (they are separate server calls), so a newer
      // session of the same player may be gone as well.
      this.#markReauthRequired(owner, false);
      throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { deliveryState: "uncertain" });
    }
    if (this.#disposed) throw disposed();
    if (result.status !== 204 || ended === undefined) {
      this.#markReauthRequired(owner, false);
      throw new CrxError(ErrorKind.UnknownOutcome, result.status, 0, { deliveryState: "uncertain" });
    }
    return ended;
  }

  async #deleteAccount(input: DeleteAccountInput, options: SessionOperationOptions): Promise<SessionState> {
    this.#assertAlive();
    const confirm = (input as { readonly confirm?: unknown } | null | undefined)?.confirm;
    if (confirm !== "delete_my_account") throw contract();
    if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    const owner = this.#requireAuthenticated();
    let ended: SessionState | undefined;
    // True only once the current attempt's POST is handed to `#request`, which reaches `fetch` without awaiting.
    let sent = false;
    let result: HttpResult;
    try {
      result = await this.#mutation(
        DELETE_ACCOUNT_PATH,
        { confirm },
        options,
        {},
        "POST",
        {
          beforeAttempt: () => { sent = false; this.#assertSamePlayer(owner.playerId); },
          beforeSend: () => {
            if (options?.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
            sent = true;
          },
          // Every session of this player is gone once the server answers 204. Publish that
          // before the origin lock is released so no queued mutation runs on the dead session.
          afterResponse: (response) => {
            if (response.status !== 204 || this.#disposed) return;
            ended = this.#endAllSessions();
            // The deleted player's guest capability is dead: the next signInGuest mints a fresh secret and a new player.
            void this.#guestBootstrap.clear();
          },
          retryOnlyCsrfRejected: true,
        },
      );
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      const safe = normalizePlayerError(error);
      if (safe.kind === ErrorKind.ScopeChanged || safe.kind === ErrorKind.Disposed) throw safe;
      // Nothing left the client (cancelled in the lock queue or the CSRF grant failed): the account is untouched.
      if (!sent) throw safe;
      if (safe.status === 403 && ENDPOINT_REJECTIONS.has(safe) && !isAccountBanned(safe) && safe.code === RECENT_SIGN_IN_REQUIRED) {
        // CSRF accepted the request and the session is valid: the handler asks for a fresh sign-in. Nothing was deleted.
        throw new CrxError(ErrorKind.Http, 403, safe.attempts, { code: RECENT_SIGN_IN_REQUIRED, reason: RECENT_SIGN_IN_REQUIRED });
      }
      if (safe.status !== null && safe.status >= 400 && safe.status <= 499) {
        if (safe.status === 401) this.#markReauthRequired(owner);
        throw safe;
      }
      // 5xx, transport loss or an unreadable reply: the deletion may have committed.
      this.#markReauthRequired(owner, false);
      throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { deliveryState: "uncertain" });
    }
    if (this.#disposed) throw disposed();
    if (result.status !== 204 || ended === undefined) {
      this.#markReauthRequired(owner, false);
      throw new CrxError(ErrorKind.UnknownOutcome, result.status, 0, { deliveryState: "uncertain" });
    }
    return ended;
  }

  /**
   * OAuth giriş akışını başlatır ve dönen `state`'i bu tarayıcıya bağlar.
   *
   * **Neden yazıldı:** Giriş niyetinde sunucu `state`'i yalnız bir kez tüketir ama başlatan tarayıcıyı
   * bilmez; `{state, provider, intent: signin, startedAt}` kaydı `sessionStorage`'a yazılmadan
   * `completeOAuth` bu `state`'i kabul etmez (saldırganın `code`/`state` çiftini kurbana tamamlatma
   * saldırısı, login CSRF).
   * **Kullanım:** Dönen `url`'e tarayıcıyı yönlendirmeden önce çağrılır; aynı sekmede `completeOAuth` ile
   * tamamlanır. Yalnız en son başlatılan akış tamamlanabilir (yeni başlatma eskisinin kaydını ezer);
   * kayıt 10 dakika sonra geçersizdir. `sessionStorage` yoksa (SSR/Node, izin reddi) ağ isteği
   * gönderilmez; sunucuda boşa `state` üretilmez ve tamamlanamayacak bir akışa girilmez. Oturum durumu değişmez.
   *
   * # Parametreler
   * - `provider: string` — `[a-z][a-z0-9-]{0,63}` sağlayıcı adı (`google`).
   * - `callbackUrl: string` — oyun domaininde HTTPS (ya da loopback HTTP) callback adresi; sorgu/fragment yok.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — güvenli authorize URL'i ve opaque `state`.
   *
   * # Hatalar
   * - `CrxError(Storage, code: oauth_storage_unavailable)` — `sessionStorage` erişilemez ya da yazılamıyor.
   * - `CrxError(Contract)` — provider/callback ya da sunucu yanıtı sözleşmeye uymuyor.
   * - `CrxError(Http|Auth|Network|Timeout|Cancelled|Disposed)` — istek hataları (örn. 429 oran sınırı).
   */
  async startOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> {
    this.#assertAlive();
    const normalizedProvider = safeProvider(provider);
    const callback = safeCallbackUrl(callbackUrl);
    return this.#startBrowserFlow(OAuthIntent.SignIn, `/v1/auth/sign-in/oauth/${encodeURIComponent(normalizedProvider)}`, normalizedProvider, { callback_url: callback }, options);
  }

  /**
   * Oturumdaki oyuncuya bir sağlayıcı kimliği bağlama akışını başlatır (`POST /v1/auth/link/{provider}`).
   *
   * **Neden yazıldı:** Misafir ilerlemesini koruyarak Google'a bağlanmak için sunucu callback'i, linki
   * başlatan oturumla eşler; bu yüzden başlangıç mevcut oturum çerezini kullanır ve SDK oturumsuzken hiç denemez.
   * **Kullanım:** `startOAuth` ile aynı biçim ve aynı `sessionStorage` bağı; kayıt niyeti `link`.
   * Başlangıçta 422 `provider_already_linked` (oyuncuda bu sağlayıcı zaten bağlı) ve 429 `CrxError(Http)` olarak
   * döner; `message` SDK'da taşınmaz, ayrım HTTP durumuyladır. Oturum durumu değişmez.
   *
   * # Parametreler
   * - `provider: string` — sağlayıcı adı.
   * - `callbackUrl: string` — oyun domaininde callback adresi.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — authorize URL'i ve opaque `state`.
   *
   * # Hatalar
   * - `CrxError(Auth)` — SDK durumu `authenticated` değil (ağ isteği gönderilmez, durum değişmez).
   * - `CrxError(Storage, code: oauth_storage_unavailable)` — `sessionStorage` erişilemez ya da yazılamıyor.
   * - `CrxError(Contract|Http|Auth|Network|Timeout|Cancelled|Disposed)` — `startOAuth` ile aynı.
   */
  async linkOAuth(provider: string, callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> {
    this.#assertAlive();
    const normalizedProvider = safeProvider(provider);
    const callback = safeCallbackUrl(callbackUrl);
    if (this.#state.status !== "authenticated") throw new CrxError(ErrorKind.Auth);
    return this.#startBrowserFlow(OAuthIntent.Link, `/v1/auth/link/${encodeURIComponent(normalizedProvider)}`, normalizedProvider, { callback_url: callback }, options);
  }

  /**
   * Operatörün verdiği tek kullanımlık kodla kimlik devri akışını başlatır
   * (`POST /v1/auth/identity-transfer/start/{provider}`).
   *
   * **Neden yazıldı:** E-postasız kurtarmada operatör oyuncuya bir devir kodu verir; oyuncu yeni
   * sağlayıcı kimliğini o koda bağlayarak eski sürücüsüne girer. Oturum gerekmez.
   * **Kullanım:** `startOAuth` ile aynı biçim ve aynı `sessionStorage` bağı; kayıt niyeti `transfer`.
   * Kod yalnız istek gövdesine girer: hata mesajına, `CrxError` alanlarına, oturum durumuna, `sessionStorage`
   * kaydına ya da günlüğe yazılmaz. Yerel doğrulama: 1..128 karakter `[A-Za-z0-9_-]`.
   * Tamamlama aynı `completeOAuth` ile yapılır. Oturum durumu değişmez.
   *
   * # Parametreler
   * - `provider: string` — sağlayıcı adı.
   * - `callbackUrl: string` — oyun domaininde callback adresi.
   * - `code: string` — operatörün verdiği tek kullanımlık devir kodu (base64url/hex); sır olarak ele alınır.
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — authorize URL'i ve opaque `state`.
   *
   * # Hatalar
   * - `CrxError(Contract)` — `code` biçimi geçersiz (ağ isteği gönderilmez; mesajda kod yoktur) ya da diğer sözleşme ihlalleri.
   * - `CrxError(Storage, code: oauth_storage_unavailable)` — `sessionStorage` erişilemez ya da yazılamıyor.
   * - `CrxError(Http|Auth|Network|Timeout|Cancelled|Disposed)` — istek hataları (yanlış/tüketilmiş kod, 429).
   */
  async startIdentityTransfer(provider: string, callbackUrl: string, code: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> {
    this.#assertAlive();
    const normalizedProvider = safeProvider(provider);
    const callback = safeCallbackUrl(callbackUrl);
    const transferCode = safeTransferCode(code);
    return this.#startBrowserFlow(OAuthIntent.Transfer, `/v1/auth/identity-transfer/start/${encodeURIComponent(normalizedProvider)}`, normalizedProvider, { callback_url: callback, code: transferCode }, options);
  }

  /**
   * Üç OAuth başlangıcının ortak gövdesi: depo denetimi, istek, yanıt doğrulaması, bağ kaydı.
   *
   * **Neden yazıldı:** Giriş, bağlama ve devir aynı biçimi paylaşır; bağ kaydının yazılmadan sonuç
   * döndürülmemesi tek yerde garanti edilir.
   * **Kullanım:** Yalnız `startOAuth`/`linkOAuth`/`startIdentityTransfer` çağırır. Depo, ağdan önce
   * denetlenir; kayıt, sunucu yanıtı doğrulandıktan sonra ve çağırana dönmeden önce yazılır. Kayıt yazılamazsa
   * sonuç döndürülmez. Devir kodu bir kimlik bilgisidir: devir başlangıcında 403 yalnız gerçek bir CSRF
   * reddiyse (`#mutation` `IDENTITY_MUTATION`) taze grant ile yeniden gönderilir, yanlış kod ikinci kez denenmez.
   *
   * # Parametreler
   * - `intent: OAuthIntent` — kayda yazılacak niyet.
   * - `path: string` — başlangıç ucunun yolu.
   * - `provider: string` — normalize edilmiş provider.
   * - `body: JsonValue` — istek gövdesi (devirde kodu içerir; hata yoluna taşınmaz).
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — doğrulanmış authorize URL'i ve `state`.
   *
   * # Hatalar
   * - `CrxError(Storage)` — depo erişilemez/yazılamaz; `CrxError(Contract)` — yanıt sözleşmeye uymuyor; istek hataları.
   */
  async #startBrowserFlow(intent: OAuthIntent, path: string, provider: string, body: JsonValue, options: SessionOperationOptions): Promise<OAuthStartResult> {
    assertOAuthStorageAvailable();
    const result = await this.#mutation(path, body, options, {}, "POST", intent === OAuthIntent.Transfer ? IDENTITY_MUTATION : {});
    this.#assertAlive();
    const record = dataRecord(result.body);
    const started: OAuthStartResult = { url: safeOAuthUrl(record.url), state: safeToken(record.state, 512) };
    writePendingOAuth(started.state, provider, intent);
    return started;
  }

  /**
   * Google OAuth başlangıcını generic provider yüzeyine güvenli biçimde bağlar.
   *
   * **Neden yazıldı:** Oyunlar provider adını serbest metin olarak tekrar
   * etmeden aynı OAuth sözleşmesini kullanabilmelidir.
   * **Kullanım:** Backend'in döndürdüğü authorize URL'i browser'a yönlendirmeden
   * önce çağrılır; callback/session exchange bu SDK'nın dışında, backend'e aittir.
   *
   * # Parametreler
   * - `callbackUrl: string` — backend callback'inin HTTPS veya loopback adresi.
   * - `options: SessionOperationOptions` — timeout ve iptal sinyali.
   *
   * # Dönüş
   * - `OAuthStartResult` — güvenli authorize URL'i ve opaque state.
   *
   * # Hatalar
   * - `CrxError` — client kapalı, callback sözleşmesi veya backend yanıtı geçersizse.
   */
  startGoogleOAuth(callbackUrl: string, options: SessionOperationOptions = {}): Promise<OAuthStartResult> {
    return this.startOAuth("google", callbackUrl, options);
  }

  /**
   * OAuth callback kodunu backend callback endpoint'ine teslim eder ve session'ı
   * yalnız `/v1/auth/session` probe'u ile doğrular.
   *
   * **Neden yazıldı:** OAuth provider cevabındaki token/secret SDK public
   * state'ine taşınmadan, browser cookie session'ı ile tamamlanabilmelidir.
   * **Kullanım:** Uygulamanın callback route'u `code` ve `state` değerlerini
   * aldıktan sonra, akışı başlatan **aynı sekmede** çağırır; nonce/PKCE ve replay kontrolü
   * backend'e aittir. Ağdan önce `provider`/`state`, `startOAuth`/`linkOAuth`/`startIdentityTransfer`'in
   * yazdığı `sessionStorage` kaydıyla eşleştirilir: kayıt yok, 10 dakikadan eski,
   * bozuk ya da farklıysa veya depo erişilemezse `CrxError` fırlatılır, **ağ isteği gönderilmez ve
   * oturum durumu değişmez**. Eşleşen kayıt ağ isteğinden ÖNCE silinir (tek kullanım): aynı çağrının
   * tekrarı yerelde reddedilir. Eşleşmeyen çağrı gerçek kaydı silmez. Callback yanıtı
   * kaybolursa SDK aynı code'u körlemesine tekrar göndermez, en fazla bir kontrollü session probe'u yapar.
   * Link niyetinde sunucunun kesin ret cevabı (409 `account_already_linked`: kimlik başka sürücüde,
   * birleştirme yok; 422 `provider_already_linked`; 429) mevcut oturumu düşürmez: durum çağrıdan önceki
   * haline döner (diğer niyetlerde ret `signedOut`/`reauthRequired` olur). `message` SDK'da taşınmaz; ayrım HTTP durumuyladır.
   *
   * # Parametreler
   * - `input: { provider: string; code: string; state: string }` — doğrulama
   *   için backend'e iletilecek bounded OAuth callback değerleri.
   * - `options: SessionOperationOptions` — toplam deadline ve caller iptali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — cookie ile doğrulanmış, token içermeyen session.
   *
   * # Hatalar
   * - `CrxError(Auth, code: oauth_binding_missing)` — bekleyen kayıt yok/süresi dolmuş/bozuk (ağsız).
   * - `CrxError(Auth, code: oauth_binding_mismatch)` — provider ya da state kayıtla uyuşmuyor (ağsız).
   * - `CrxError(Storage, code: oauth_storage_unavailable)` — `sessionStorage` erişilemez; bağ kanıtlanamaz (ağsız).
   * - `CrxError(UnknownOutcome)` — callback uygulanmış olabilir ancak session
   *   probe'u kesinleşmemişse.
   * - `CrxError(Auth|Http|Contract|Network|Timeout|Cancelled)` — callback veya
   *   session sözleşmesi başarısızsa.
   */
  async completeOAuth(
    input: { provider: string; code: string; state: string },
    options: SessionOperationOptions = {},
  ): Promise<AuthenticatedSession> {
    this.#assertAlive();
    const provider = safeProvider(input?.provider);
    const code = safeOAuthPart(input?.code);
    const state = safeOAuthPart(input?.state);
    // G10: the binding is proven (and the record spent) before any state change or network request.
    const intent = consumePendingOAuth(provider, state);
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    const callbackPath = `/v1/auth/callback/${encodeURIComponent(provider)}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`;
    let callbackReturned = false;
    const previous = this.#state;
    this.#setState({ status: "authenticating" });
    try {
      // The response body is intentionally ignored. It may contain a provider
      // credential or implementation-specific secret; only the cookie session
      // probe below is promoted to the SDK's public state.
      await this.#request(callbackPath, "GET", undefined, options);
      callbackReturned = true;
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = await this.#readSession(options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      if (!session) throw new CrxError(ErrorKind.Auth);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (!callbackReturned && (safe.kind === ErrorKind.Network || safe.kind === ErrorKind.Timeout)) {
        // A lost callback response can still mean the provider exchange committed.
        // Probe the current cookie jar once; never resend code/state.
        try {
          const session = await this.#readSession(options);
          if (session) { this.#assertAuthAttempt(authAttempt); return this.#establish(session); }
        } catch { /* The callback outcome remains unknown. */ }
        this.#setState({ status: "reauthRequired" });
        throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation: "oauth_callback", deliveryState: "uncertain" });
      }
      // A refused link (409/422/429) never touched the cookie session: the player stays where they were.
      if (intent === OAuthIntent.Link && !callbackReturned && safe.kind === ErrorKind.Http) {
        this.#setState(previous);
        throw safe;
      }
      this.#setState(safe.kind === ErrorKind.Auth ? { status: "signedOut" } : { status: "reauthRequired" });
      throw safe;
    }
  }

  /** Google callback'ini generic provider completion sözleşmesine bağlar. */
  completeGoogleOAuth(code: string, state: string, options: SessionOperationOptions = {}): Promise<AuthenticatedSession> {
    return this.completeOAuth({ provider: "google", code, state }, options);
  }

  /**
   * Sağlayıcı penceresiyle giriş yapar (tam sayfa yönlendirmesi yok); sonuç sunucu üzerinden oyun sekmesine aktarılır.
   *
   * **Neden yazıldı:** Oyun müşterinin alan adında kalır, oyuncu API'si stüdyonun adresindedir; sağlayıcı dönüşü stüdyonun
   * `/auth/callback/<sağlayıcı>` sayfasına gider ve oyun sayfası hiç yönlenmez.
   * **Kullanım:** Bir tıklama işleyicisinden doğrudan çağrılır: boş pencere ilk `await`'ten ÖNCE eşzamanlı açılır. Sonra talep sırrı
   * üretilir, özeti `POST /v1/auth/oauth/popup/{provider}` ile gönderilir, pencere dönen adrese götürülür ve
   * `POST /v1/auth/oauth/claim/{provider}` her `pollIntervalMs` sorulur (202 = bekliyor). Pencere sonunda kapatılmaya çalışılır;
   * `popup.closed` ve `window.opener` kullanılmaz (sağlayıcının COOP'u keser). Jeton kipinde giriş yanıtının jetonları saklanır,
   * çerez kipinde yanıtın çerezleri oturumu taşır; dönen oturum `GET /v1/auth/session` ile doğrulanır. Bekleme sırasında oturum
   * durumu değişmez.
   *
   * # Parametreler
   * - `provider: string` — `[a-z][a-z0-9-]{0,63}` sağlayıcı adı (`google`).
   * - `options: OAuthPopupOptions` — `signal`, toplam `timeoutMs` (300000) ve `pollIntervalMs` (1000).
   *
   * # Dönüş
   * - `AuthenticatedSession` — doğrulanmış yeni oturum.
   *
   * # Hatalar
   * - `CrxError(CapabilityUnavailable, code: popup_blocked)` — tarayıcı pencereyi engelledi (ağ isteği yok).
   * - `CrxError(Configuration)` — ortamda `window.open`/`crypto.subtle` yok ya da seçenek aralık dışı.
   * - `CrxError(Http|Auth)` — başlatma ya da talep reddi (ör. 409 `oauth_handler_unavailable`: istemci stüdyo adresinde değil);
   *   talep ucu hata dönünce sorgulama durur.
   * - `CrxError(Timeout)` — `timeoutMs` doldu; `CrxError(Cancelled)` — `signal` iptal edildi; `CrxError(Disposed)` — client kapandı.
   * - `CrxError(Auth|Network|…)` — talep başarılı ama oturum doğrulaması başarısız (durum `reauthRequired`).
   */
  signInWithPopup(provider: string, options: OAuthPopupOptions = {}): Promise<AuthenticatedSession> {
    return this.#popupFlow(OAuthPopupIntent.SignIn, provider, options);
  }

  /**
   * Oturumdaki oyuncuya sağlayıcı kimliğini pencereyle bağlar; `signInWithPopup` ile aynı akış, başlatma ve talep oturumu taşır.
   *
   * **Neden yazıldı:** Misafir ilerlemesini koruyarak Google'a bağlamanın, oyun sayfasından ayrılmayan karşılığıdır (`linkOAuth`).
   * **Kullanım:** `authenticated` değilse pencere açılmadan ve istek gönderilmeden `CrxError(Auth)` ile biter. Sunucunun kesin retleri
   * (409 kimlik başka sürücüde, 422 zaten bağlı, 429) `CrxError(Http)` olarak döner ve mevcut oturumu düşürmez.
   *
   * # Parametreler
   * - `provider: string` — sağlayıcı adı.
   * - `options: OAuthPopupOptions` — `signInWithPopup` ile aynı.
   *
   * # Dönüş
   * - `AuthenticatedSession` — bağlama sonrası doğrulanmış oturum (aynı oyuncu).
   *
   * # Hatalar
   * - `CrxError(Auth)` — SDK durumu `authenticated` değil; diğerleri `signInWithPopup` ile aynı.
   */
  linkWithPopup(provider: string, options: OAuthPopupOptions = {}): Promise<AuthenticatedSession> {
    return this.#popupFlow(OAuthPopupIntent.Link, provider, options);
  }

  /**
   * İki popup yolunun ortak gövdesi: pencere, başlatma, sorgulama, oturum doğrulaması.
   *
   * **Neden yazıldı:** Giriş ve bağlama yalnız `intent` değerinde ve bağlamada oturum gerektirmesinde ayrışır.
   * **Kullanım:** Yalnız `signInWithPopup`/`linkWithPopup` çağırır. `async` bir işlev ilk `await`'e kadar çağıranın yığınında
   * çalışır: doğrulamalar ve `openOAuthPopup()` eşzamanlıdır, bu yüzden pencere tıklama işleyicisinin içinde açılır. Bekleme boyunca
   * `authAttempt` çitlenmez (süresince çağrılan bir `restore()` başarılı bir girişi öldürmesin); çit yalnız talep başarılı olunca,
   * oturum doğrulamasında kurulur. Bekleyen istekler dispose'da `#controllers` ile iptal edilir.
   *
   * # Parametreler
   * - `intent: OAuthPopupIntent` — `sign_in` ya da `link`.
   * - `provider: string` — sağlayıcı adı.
   * - `options: OAuthPopupOptions` — `signal`, `timeoutMs`, `pollIntervalMs`.
   *
   * # Dönüş
   * - `AuthenticatedSession` — doğrulanmış yeni oturum.
   *
   * # Hatalar
   * - `signInWithPopup`'taki tüm hatalar; bağlamada ek olarak `CrxError(Auth)` (SDK `authenticated` değil).
   */
  async #popupFlow(intent: OAuthPopupIntent, provider: string, options: OAuthPopupOptions): Promise<AuthenticatedSession> {
    this.#assertAlive();
    const normalizedProvider = safeProvider(provider);
    const pollIntervalMs = bounded(options.pollIntervalMs, POPUP_POLL_INTERVAL_MS, 1, 60_000);
    const timeoutMs = bounded(options.timeoutMs, POPUP_TIMEOUT_MS, 1, 600_000);
    if (intent === OAuthPopupIntent.Link) this.#requireAuthenticated();
    if (options.signal?.aborted) throw new CrxError(ErrorKind.Cancelled);
    // No `await` may run before this line: the window must open inside the caller's user gesture.
    const popup = openOAuthPopup();
    const flow = new AbortController();
    let timedOut = false;
    const cancel = (): void => flow.abort();
    options.signal?.addEventListener("abort", cancel, { once: true });
    const timer = setTimeout(() => { timedOut = true; flow.abort(); }, timeoutMs);
    this.#controllers.add(flow);
    try {
      const secret = createClaimSecret();
      const claimHash = await claimSecretDigest(secret);
      const started = await this.#mutation(
        `${OAUTH_POPUP_START_PATH}${encodeURIComponent(normalizedProvider)}`,
        { intent, claim_hash: claimHash },
        { signal: flow.signal },
        {},
        "POST",
        IDENTITY_MUTATION,
      );
      this.#assertAlive();
      const record = dataRecord(started.body);
      const url = safeOAuthUrl(record.url);
      const claim: JsonValue = { state: safeToken(record.state, 512), claim_secret: base64UrlEncode(secret) };
      navigateOAuthPopup(popup, url);
      const claimPath = `${OAUTH_POPUP_CLAIM_PATH}${encodeURIComponent(normalizedProvider)}`;
      for (;;) {
        await pause(pollIntervalMs, flow.signal);
        this.#assertAlive();
        // 202 = the studio's return page has not handed the result over yet; 200 = the sign-in envelope (tokens are stored by `#requestOnce`).
        const answer = await this.#request(claimPath, "POST", claim, { signal: flow.signal }, undefined, {}, "include", [202]);
        if (answer.status === 200) break;
        if (answer.status !== 202) throw contract();
      }
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      if (flow.signal.aborted) throw new CrxError(timedOut ? ErrorKind.Timeout : ErrorKind.Cancelled);
      throw normalizePlayerError(error);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      this.#controllers.delete(flow);
      closeOAuthPopup(popup);
    }
    return this.#establishFromPopup(options.signal === undefined ? {} : { signal: options.signal });
  }

  /**
   * Başarılı talepten sonra oturumu `/v1/auth/session` ile doğrular ve state'e yükseltir.
   *
   * **Neden yazıldı:** SDK yanıt gövdesini auth state'e yükseltmez (`completeOAuth` ile aynı ilke); yalnız jeton ya da çerezle
   * doğrulanmış oturum yayınlanır. Talep sırrı zaten kanıtlanmıştır, bu yüzden hata `signedOut` değil `reauthRequired` bırakır:
   * sunucu oturumu açmış olabilir, `restore()` gerçek durumu bulur.
   *
   * # Parametreler
   * - `options: RequestOptions` — doğrulama isteğinin iptal sinyali.
   *
   * # Dönüş
   * - `AuthenticatedSession` — doğrulanmış yeni state.
   *
   * # Hatalar
   * - `CrxError(ScopeChanged|Disposed)` — doğrulama sürerken scope değişti ya da client kapandı.
   * - `CrxError(Auth|Network|Timeout|Cancelled|Contract|Http)` — doğrulama başarısız (durum `reauthRequired`).
   */
  async #establishFromPopup(options: RequestOptions): Promise<AuthenticatedSession> {
    this.#assertAlive();
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    this.#setState({ status: "authenticating" });
    try {
      const session = await this.#readSession(options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      if (!session) throw new CrxError(ErrorKind.Auth);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      this.#setState({ status: "reauthRequired" });
      throw normalizePlayerError(error);
    }
  }

  /**
   * Eski çerez kökünde oturumu olan oyuncuyu jeton kipine bir kez taşır.
   *
   * **Neden yazıldı:** Oyun çerez kipinden jeton kipine (stüdyo adresine) geçerken oyuncu çıkış yapmış görünmemeli: eski kök aynı
   * siteyse çerezler orada hâlâ geçerlidir ve `POST /v1/auth/refresh` onları jetonlara çevirir.
   * **Kullanım:** Yalnız jeton kipinde. `GET {eski kök}/v1/auth/csrf` sonra `POST {eski kök}/v1/auth/refresh` (CSRF başlığı, gövdesiz),
   * ikisi de `credentials: "include"`. Başarıda zarfın jetonları saklanır (varsa üzerine yazılır). Oturum durumu değişmez: çağıran
   * `true` sonrası `restore()` çağırır. Yenileme eski çerez oturumunun yenileme jetonunu döndürür; bu yüzden bir kez çağrılır.
   *
   * # Parametreler
   * - `legacyRootUrl: string` — eski API kökü; `baseUrl` ile aynı kural (HTTPS ya da loopback HTTP; kimlik bilgisi/sorgu/fragment yok).
   * - `options: SessionOperationOptions` — her istek için deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `boolean` — `true`: jetonlar saklandı; `false`: eski kökte oturum yok (401/403).
   *
   * # Hatalar
   * - `CrxError(Configuration)` — jeton kipinde değil ya da `legacyRootUrl` geçersiz.
   * - `CrxError(Network|Timeout|Cancelled|Http|Contract|Disposed)` — 401/403 dışındaki hatalar (belirsiz sonuç `false` sayılmaz).
   */
  async adoptCookieSession(legacyRootUrl: string, options: SessionOperationOptions = {}): Promise<boolean> {
    this.#assertAlive();
    const vault = this.#tokens;
    if (vault === undefined) throw configuration();
    const root = rootUrl(legacyRootUrl);
    const legacy = { root, origin: new URL(root).origin };
    try {
      const grant = await this.#request(CSRF_PATH, "GET", undefined, options, undefined, {}, "include", [], false, legacy);
      const csrf = validateHeaderToken(grant.headers.get("x-csrf-token")) ?? safeToken(dataRecord(grant.body).token, 512);
      const refreshed = await this.#request(REFRESH_PATH, "POST", undefined, options, csrf, {}, "include", [], false, legacy);
      const issued = PlayerClientImpl.#envelopeTokens(refreshed.body);
      if (issued === undefined) throw contract();
      this.#assertAlive();
      vault.write(issued);
      return true;
    } catch (error: unknown) {
      if (this.#disposed) throw disposed();
      const safe = normalizePlayerError(error);
      if (safe.status === 401 || safe.status === 403) return false;
      throw safe;
    }
  }

  /**
   * Oturumdaki oyuncunun bağlı sağlayıcı kimliklerini okur (`GET /v1/auth/identities`).
   *
   * **Neden yazıldı:** "Hesabım" ekranı ve link kararı (zaten bağlı mı, son sağlayıcı mı) sunucunun
   * tek doğruluk kaynağına bakmalıdır; liste yalnız sağlayıcı adı ve bağlanma anını taşır.
   * **Kullanım:** Salt okunur; oturum durumunu değiştirmez (401 yalnız çağırana `CrxError(Auth)` olarak döner).
   * Sunucu bu yanıtı `private, no-store` verir; SDK de `cache: no-store` ile ister. Çağrı sürerken oturum
   * çıkış/yenileme/başka oyuncuyla değişirse sonuç eski scope'a ait sayılır ve atılır.
   *
   * # Parametreler
   * - `options: SessionOperationOptions` — deadline ve iptal sinyali.
   *
   * # Dönüş
   * - `PlayerIdentities` — `playerId` ve `identities` (`provider` + `linkedAt`), camelCase.
   *
   * # Hatalar
   * - `CrxError(Contract)` — yanıt biçimi beklenenden farklı (tip, UUID, sağlayıcı adı, RFC 3339, uzunluk).
   * - `CrxError(ScopeChanged)` — çağrı sürerken oturum scope'u değişti.
   * - `CrxError(Auth|Http|Network|Timeout|Cancelled|Disposed)` — istek hataları.
   */
  async listIdentities(options: SessionOperationOptions = {}): Promise<PlayerIdentities> {
    this.#assertAlive();
    const owner = this.#generation;
    const result = await this.#request("/v1/auth/identities", "GET", undefined, options);
    this.#assertGeneration(owner);
    return decodeIdentities(result.body);
  }

  refresh(options: SessionOperationOptions = {}): Promise<SessionState> {
    this.#assertAlive();
    if (this.#refreshFlight) return this.#refreshFlight;
    const owner = this.#generation;
    const authAttempt = ++this.#authAttempt;
    const operation = this.#refreshOnce(owner, authAttempt, options);
    this.#refreshFlight = operation;
    void operation.finally(() => { if (this.#refreshFlight === operation) this.#refreshFlight = undefined; }).catch(() => undefined);
    return operation;
  }

  async logout(options: SessionOperationOptions = {}): Promise<SessionState> {
    this.#assertAlive();
    if (this.#state.status === "signedOut") return this.#state;
    if (this.#state.status === "disposed") throw disposed();
    // SPEC-0224 T23: the registered web push device is released BEFORE the session ends (the delete needs the session).
    // Only awaited when a device exists, so the logout timing is unchanged otherwise; no failure here can block the exit.
    if (this.#notificationsController.hasRegisteredDevice) await this.#notificationsController.releaseForLogout(options);
    // A banned player leaves through logout without the stored guest secret: dropping it would let the same
    // player open a fresh guest and walk around the ban (SPEC-0159 K9h).
    const wasBanned = this.#state.status === "banned";
    const authAttempt = ++this.#authAttempt;
    const previousGeneration = this.#generation;
    ++this.#generation;
    const owner = this.#generation;
    this.#browser.publish({ type: "scopeInvalidated", generation: previousGeneration });
    this.#setState({ status: "signingOut" });
    this.#realtimeClient.invalidate();
    try {
      if (this.#tokens === undefined) {
        await this.#mutation("/v1/auth/logout", {}, options);
      } else {
        // Token mode: the refresh token goes in the body (there is no cookie). Nothing stored means nothing the server can revoke.
        const held = this.#tokens.read();
        if (held !== undefined) await this.#mutation("/v1/auth/logout", { refresh_token: held.refreshToken }, options);
      }
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      this.#csrfToken = undefined;
      this.#tokens?.clear();
      if (!wasBanned) void this.#guestBootstrap.clear();
      this.#setState({ status: "signedOut" });
      return this.#state;
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (safe.status !== null && isAuthStatus(safe.status)) {
        this.#csrfToken = undefined;
        this.#tokens?.clear();
        // 401 = oturum sunucuda zaten yok (çıkış tamam); 403 belirsizdir (CSRF/yetki), misafir kimliği silinmez.
        if (safe.status === 401 && !wasBanned) void this.#guestBootstrap.clear();
        this.#setState({ status: "signedOut" });
        return this.#state;
      }
      this.#setState({ status: "logoutUncertain" });
      throw new CrxError(ErrorKind.UnknownOutcome, safe.status, safe.attempts, { operation: "logout", deliveryState: "uncertain" });
    }
  }

  /** Auth state değişiminde realtime ve eski plugin işleri için fence noktası. */
  invalidate(): void { if (!this.#disposed) this.#realtimeClient.invalidate(); }

  async #refreshOnce(owner: bigint, authAttempt: bigint, options: SessionOperationOptions): Promise<SessionState> {
    this.#setState({ status: "refreshing" });
    try {
      if (this.#tokens === undefined) await this.#mutation(REFRESH_PATH, {}, options);
      else if (!(await this.#rotateTokens(options))) throw new CrxError(ErrorKind.Auth);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      const session = await this.#readSession(options);
      this.#assertGeneration(owner);
      this.#assertAuthAttempt(authAttempt);
      if (!session) throw new CrxError(ErrorKind.Auth);
      return this.#establish(session);
    } catch (error: unknown) {
      if (this.#generation !== owner || this.#authAttempt !== authAttempt) throw scopeChanged();
      const safe = normalizePlayerError(error);
      if (isAccountBanned(safe)) { this.#setState({ status: "banned" }); throw safe; }
      if (safe.kind === ErrorKind.Network || safe.kind === ErrorKind.Timeout || safe.kind === ErrorKind.Cancelled || safe.kind === ErrorKind.UnknownOutcome) {
        // Refresh rotation may have committed. Probe once with the browser's current
        // cookie jar; the old refresh token is never sent a second time by this path.
        try {
          const session = await this.#readSession(options);
          if (session) { this.#assertAuthAttempt(authAttempt); return this.#establish(session); }
        } catch { /* reauthRequired is the honest state */ }
      }
      this.#setState({ status: "reauthRequired" });
      throw safe.kind === ErrorKind.Auth ? safe : new CrxError(ErrorKind.Auth, safe.status, safe.attempts);
    }
  }

  async #readSession(options: RequestOptions): Promise<SessionWire | null> {
    try {
      const result = await this.#request("/v1/auth/session", "GET", undefined, options);
      return decodeSession(result.body, this.#environmentId);
    } catch (error: unknown) {
      const safe = normalizePlayerError(error);
      if (safe.status !== null && isAuthStatus(safe.status)) return null;
      throw safe;
    }
  }

  #establish(session: SessionWire): AuthenticatedSession {
    // A registered (non-guest) identity must not stay reachable through the stored guest capability (SPEC-0159 K8g).
    if (session.isGuest === false) void this.#guestBootstrap.clear();
    const previousGeneration = this.#generation;
    const generation = ++this.#generation;
    this.#browser.publish({ type: "scopeInvalidated", generation: previousGeneration });
    this.#realtimeClient.invalidate();
    // SPEC-0147 D3: an omitted or malformed profile field keeps the same player's last valid value.
    const known = this.#profile?.playerId === session.playerId ? this.#profile : undefined;
    const displayName = session.displayName ?? known?.displayName;
    const email = session.email !== undefined ? session.email : known?.email;
    const profile: SessionProfile = {
      playerId: session.playerId,
      ...(displayName === undefined ? {} : { displayName }),
      ...(email === undefined ? {} : { email }),
    };
    this.#profile = profile;
    const state: AuthenticatedSession = { status: "authenticated", ...session, ...profile, generation };
    this.#setState(state);
    return state;
  }

  #setState(state: SessionState): void {
    // A signed-out, banned or disposed client forgets the profile; a later session never resurrects the email.
    if (state.status === "signedOut" || state.status === "banned" || state.status === "disposed") this.#profile = undefined;
    this.#state = state;
    for (const listener of this.#listeners) {
      try { listener(state); } catch { /* one UI listener cannot kill the session owner */ }
    }
  }

  #assertAlive(): void { if (this.#disposed || this.#state.status === "disposed") throw disposed(); }
  #assertGeneration(owner: bigint, throwOnChange = true): void {
    if (this.#disposed) throw disposed();
    if (this.#generation !== owner && throwOnChange) throw scopeChanged();
  }
  #assertAuthAttempt(attempt: bigint): void { if (this.#authAttempt !== attempt) throw scopeChanged(); }

  /** Hesap işlemleri için güncel `authenticated` state'i döndürür; yoksa yerel `Auth` reddi (istek yok). */
  #requireAuthenticated(): AuthenticatedSession {
    const state = this.#state;
    if (state.status !== "authenticated") throw new CrxError(ErrorKind.Auth);
    return state;
  }

  /** Origin lock içindeki kapsam kilidi: client canlı ve state hâlâ aynı oyuncu için `authenticated`. */
  #assertSamePlayer(playerId: PlayerId): void {
    this.#assertAlive();
    const state = this.#state;
    if (state.status !== "authenticated" || state.playerId !== playerId) throw scopeChanged();
  }

  /**
   * İsteği gönderen session hâlâ `authenticated` ise `reauthRequired` yapar; başka akışın state'ini ezmez.
   *
   * **Neden yazıldı:** `restore()` origin lock almaz; uçuştaki eski bir isteğin 401'i, yanıt gelmeden
   * kurulan yeni session'ı düşürmemelidir. Diğer session akışlarındaki generation fence'inin karşılığıdır.
   *
   * # Parametreler
   * - `owner: AuthenticatedSession` — çağrı anında yakalanan session (oyuncu ve generation).
   * - `sameSession: boolean` — `true` (varsayılan): yalnız aynı generation işaretlenir (401 yalnız o
   *   session'ı geçersiz kılar). `false`: aynı oyuncunun uçuşta kurulmuş daha yeni session'ı da işaretlenir
   *   (belirsiz parola sonucunda sunucu oyuncunun tüm session'larını düşürmüş olabilir).
   */
  #markReauthRequired(owner: AuthenticatedSession, sameSession = true): void {
    const state = this.#state;
    if (this.#disposed || state.status !== "authenticated" || state.playerId !== owner.playerId) return;
    if (sameSession && state.generation !== owner.generation) return;
    this.#setState({ status: "reauthRequired" });
  }

  /**
   * Sunucu oyuncunun tüm oturumlarını düşürdüğünde `logout` başarısıyla aynı geçişi uygular.
   *
   * **Neden yazıldı:** Parola değişimi çağıranın session'ını da iptal eder; SDK ölü session'ı
   * `authenticated` gösteremez. `#authAttempt` artışı uçuştaki eski `refresh`/`restore`
   * sonuçlarının `signedOut`'u ezmesini engeller (onlar `ScopeChanged` ile biter).
   *
   * # Dönüş
   * - `SessionState` — `{ status: "signedOut" }`.
   */
  #endAllSessions(): SessionState {
    ++this.#authAttempt;
    const previousGeneration = this.#generation;
    ++this.#generation;
    this.#browser.publish({ type: "scopeInvalidated", generation: previousGeneration });
    this.#realtimeClient.invalidate();
    this.#csrfToken = undefined;
    this.#setState({ status: "signedOut" });
    return this.#state;
  }

  #setCsrfToken(value: string): void {
    const token = safeToken(value, 512);
    const changed = token !== this.#csrfToken;
    this.#csrfToken = token;
    if (changed && this.#csrfChannel) {
      try { this.#csrfChannel.postMessage(token); } catch { /* another tab will recover through the single 403 retry */ }
    }
  }

  /** Başka sekmenin döndürdüğü token'ı yeniden yayınlamadan benimser. */
  #adoptCsrfToken(value: unknown): void {
    if (this.#disposed || typeof value !== "string" || value.length > 512 || !SAFE_TOKEN.test(value)) return;
    this.#csrfToken = value;
  }

  /**
   * CSRF korumalı tek mutation kanalı; 403'te taze grant ile tam bir kez yeniden dener.
   *
   * **Neden yazıldı:** Strict CSRF her başarılı mutation'da token'ı döndürür. Başka
   * sekme veya yanıtı kaybolan bir mutation token'ı eskitmişse sunucu 403 döner ve
   * isteği uygulamaz; auth refresh dahil her mutation tek bir taze-token denemesiyle
   * kurtulur. İkinci 403 gerçek yetki reddidir ve çağırana iletilir.
   * Yeniden denemede token temizlenir, taze grant (`GET /v1/auth/csrf`, tek kullanımlık değildir)
   * alınır ve istek **aynı** kilit bölümünde gönderilir; grant ile yeniden gönderim arasında başka sekme
   * kendi grant'ini alıp tek CSRF çerezini değiştiremez. Yanıtı kaybolan
   * bir command'ın yeniden denemesi aynı idempotency key ile yapılır; business mutation körlemesine
   * yeniden çalıştırılmaz.
   *
   * # Parametreler
   * - `path: string` — API köküne göre göreli mutation yolu.
   * - `body: JsonValue` — canonical JSON gövdesi.
   * - `options: RequestOptions` — deadline ve iptal sinyali.
   * - `extraHeaders: Record<string, string>` — plugin sözleşme/idempotency başlıkları.
   * - `method: string` — HTTP metodu; varsayılan `POST`.
   * - `policy: MutationPolicy` — çağrı başına opt-in politika (lock içi kapsam kontrolü, gönderim anının işaretlenmesi,
   *   lock bırakılmadan yapılan başarı geçişi, gövdesiz 200 kabulü ve yalnız CSRF katmanı reddini yeniden gönderme:
   *   misafir/e-posta kimlik uçları, kimlik devri kodu, parola akışları); boş nesne mevcut davranıştır.
   *   Politikadan bağımsız olarak `account_banned` 403'ü hiçbir modda yeniden gönderilmez.
   *   Jeton kipinde CSRF yoktur: grant alınmaz, `x-csrf-token` gönderilmez ve 403 hiçbir politikada yeniden gönderilmez.
   *
   * # Dönüş
   * - `HttpResult` — 2xx yanıtın durum, başlık ve gövdesi.
   *
   * # Hatalar
   * - `CrxError` — ikinci 403 dahil `#request`'in, `policy.beforeAttempt`'in ve `policy.beforeSend`'in
   *   ürettiği her hata.
   */
  async #mutation(
    path: string,
    body: JsonValue | undefined,
    options: RequestOptions,
    extraHeaders: Record<string, string> = {},
    method = "POST",
    policy: MutationPolicy = {},
  ): Promise<HttpResult> {
    const sent = (options as AttemptOptions).attempt ?? 1;
    const attempt = (freshGrant: boolean): Promise<HttpResult> => this.#locks.runExclusive(originLockName(this.#origin), async () => {
      policy.beforeAttempt?.();
      // Token mode sends no cookie, so the server asks for no CSRF double-submit and `/v1/auth/csrf` is never called.
      let token: string | undefined;
      if (this.#tokens === undefined) {
        if (freshGrant) this.#csrfToken = undefined;
        token = this.#csrfToken;
        if (token === undefined) {
          token = await this.#issueCsrf();
          // The grant fetch awaited inside the lock; a lock-free `restore()` may have moved the scope.
          policy.beforeAttempt?.();
        }
      }
      policy.beforeSend?.();
      const tuned: RequestOptions & AttemptOptions = freshGrant ? { ...options, attempt: sent + 1 } : options;
      const result = await this.#request(path, method, body, tuned, token, extraHeaders, "include", [], policy.acceptEmptyOk === true);
      policy.afterResponse?.(result);
      return result;
    });
    try {
      return await attempt(false);
    } catch (error: unknown) {
      if (!(error instanceof CrxError) || error.status !== 403) throw error;
      // A banned answer is a definitive endpoint decision, never a stale-CSRF symptom.
      if (isAccountBanned(error)) throw error;
      // No CSRF token exists in token mode: a 403 is the endpoint's own decision, there is nothing to renew and re-send.
      if (this.#tokens !== undefined) throw error;
      if (policy.retryOnlyCsrfRejected === true && !isCsrfRejection(error)) throw error;
      // Fresh grant and resend in ONE lane section: no other tab can replace the single CSRF cookie in between.
      return attempt(true);
    }
  }

  /**
   * Realtime ticket isteğini mutation şeridinde çalıştırır; `RealtimeCsrfExchange` sözleşmesinin uygulamasıdır.
   *
   * **Neden yazıldı:** Ticket isteği kilit dışında token okuyunca eşzamanlı bir mutation ile aynı tek
   * kullanımlık token'ı harcıyor, kaybettiği 403'ü oturum reddi sayıp oyuncuyu `reauthRequired`'a
   * düşürüyordu. Ticket burada `#mutation` ile aynı origin kilidini alır ve dönen token kilit
   * bırakılmadan benimsenir; böylece arkadaki istek her zaman taze token görür.
   * **Kullanım:** Yalnız realtime client'ı `csrfExchange` kancasıyla çağırır. 403'te token temizlenir,
   * taze grant alınır ve istek **aynı** kilit bölümünde tam bir kez yeniden gönderilir: grant ile yeniden
   * gönderim arasında başka sekme kendi grant'ini alıp tek CSRF çerezini değiştiremez. 401 yeniden
   * denenmez; ikinci 403 çağırana döner ve realtime onu `reauthRequired` yoluna eşler. Her kilit
   * bölümünün başında ve grant'ten sonra deadline ve scope denetlenir; dolmuş/değişmişse ağa çıkılmaz.
   * Başlamış bir grant isteği kendi istek deadline'ıyla biter; ardından ticket gönderilmez.
   *
   * # Parametreler
   * - `send: (csrfToken: string | undefined) => Promise<R>` — ticket isteğini verilen token ile gönderen tek deneme.
   * - `context: RealtimeCsrfExchangeContext` — ticket deadline sinyali ve ticket'ın ait olduğu generation.
   *
   * # Dönüş
   * - `R` — son denemenin yanıtı; 2xx değilse eşleme realtime'dadır.
   *
   * # Hatalar
   * - `CrxError(Timeout)` — ticket deadline'ı kilit beklenirken veya grant sırasında doldu (istek yok).
   * - `CrxError(ScopeChanged)` — oturum çıkış/yenileme/başka oyuncu ile değişti (istek yok).
   * - `CrxError(Disposed)` — client kapalıysa.
   * - `CrxError` — `GET /v1/auth/csrf` grant hatası veya `send`'in hatası.
   */
  async #csrfExchange<R extends RealtimeCsrfResponse>(
    send: (csrfToken: string | undefined) => Promise<R>,
    context: RealtimeCsrfExchangeContext,
  ): Promise<R> {
    const assertCurrent = (): void => {
      if (context.signal.aborted) throw new CrxError(ErrorKind.Timeout);
      this.#assertAlive();
      const state = this.#state;
      if (state.status !== "authenticated" || state.generation !== context.generation) throw scopeChanged();
    };
    if (this.#tokens !== undefined) {
      // Token mode: no CSRF lane and no lock to serialize on. The ticket request carries the bearer token (`#bearerFetch`);
      // a 401 renews the session once and re-sends, exactly like every other session call.
      assertCurrent();
      const held = this.#tokens.read();
      let response = await send(undefined);
      if (response.status === 401 && held !== undefined) {
        void response.body?.cancel().catch(() => undefined);
        if (!(await this.#tryRotateTokens({ signal: context.signal }, held.sessionToken))) throw new CrxError(ErrorKind.Auth, 401);
        assertCurrent();
        response = await send(undefined);
      }
      return response;
    }
    const attempt = (freshGrant: boolean): Promise<R> => this.#locks.runExclusive(originLockName(this.#origin), async () => {
      assertCurrent();
      if (freshGrant) this.#csrfToken = undefined;
      let token = this.#csrfToken;
      if (token === undefined) {
        token = await this.#issueCsrf();
        // The grant awaited inside the lane; the deadline or a lock-free logout/restore may have landed meanwhile.
        assertCurrent();
      }
      const response = await send(token);
      const rotated = validateHeaderToken(response.headers.get("x-csrf-token"));
      if (rotated !== undefined) this.#setCsrfToken(rotated);
      return response;
    });
    const first = await attempt(false);
    if (first.status !== 403) return first;
    void first.body?.cancel().catch(() => undefined);
    return attempt(true);
  }

  async #issueCsrf(): Promise<string> {
    const result = await this.#request("/v1/auth/csrf", "GET", undefined, {});
    const record = dataRecord(result.body);
    const token = safeToken(record.token, 512);
    this.#setCsrfToken(result.headers.get("x-csrf-token") ?? token);
    if (this.#csrfToken === undefined) throw configuration();
    return this.#csrfToken;
  }

  #publicPluginExecutor(): PluginRequestExecutor {
    const request = async (
      operation: PluginOperationDefinition,
      payload: JsonValue,
      options: PluginExecuteOptions,
    ): Promise<JsonValue> => {
      this.#assertAlive();
      if (operation.kind !== "query" || operation.access !== "public" || operation.method !== "GET") {
        throw new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { operation: operation.name });
      }
      const result = await this.#pluginRequest(operation, payload, options, "omit");
      this.#assertAlive();
      return result.body;
    };
    return { request };
  }

  #pluginExecutor<TQueries extends PluginQueryMap, TCommands extends PluginCommandMap, TModules extends PluginModuleMap>(
    binding: PluginBinding<TQueries, TCommands, TModules>, ownerGeneration: bigint,
  ): PluginRequestExecutor {
    const request = async (operation: PluginOperationDefinition, payload: JsonValue, options: PluginExecuteOptions): Promise<JsonValue> => {
      this.#assertOwner(ownerGeneration);
      const result = await this.#pluginRequest(operation, payload, options);
      this.#assertOwner(ownerGeneration);
      return result.body;
    };
    const execute: PluginLogicalCommandExecutor["execute"] = async (attempt: PluginCommandAttempt, options: RequestOptions): Promise<JsonValue> => {
      this.#assertOwner(ownerGeneration);
      if (attempt.definition.kind !== "command" || attempt.moduleId !== undefined) throw contract();
      const result = await this.#pluginRequest(attempt.definition, attempt.payload, {
        ...options,
        idempotencyKey: attempt.idempotencyKey,
        ...(attempt.expectedVersion === undefined ? {} : { expectedVersion: attempt.expectedVersion }),
        requestId: attempt.requestId,
      });
      this.#assertOwner(ownerGeneration);
      return result.body;
    };
    const lookup = async (operation: PluginOperationDefinition, key: import("./ids.js").IdempotencyKey, options: RequestOptions): Promise<PluginCommandLookup> => {
      this.#assertOwner(ownerGeneration);
      if (!operation.resultPath) throw new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { operation: operation.name });
      const params = new URLSearchParams({
        idempotency_key: key,
        output_message_type: operation.responseMessageType,
        output_schema_version: String(operation.schemaVersion),
      });
      const path = `${operation.resultPath}?${params.toString()}`;
      try {
        const result = await this.#request(path, "GET", undefined, options, undefined, {}, "include", LOOKUP_ACCEPTED_STATUSES);
        this.#assertOwner(ownerGeneration);
        if (result.status === 200) return { status: "committed", body: result.body };
        if (result.status === 202 || result.status === 409) return { status: "pending" };
        if (result.status === 404) return { status: "notFound" };
        if (result.status === 410) return { status: "expired" };
        if (result.status === 422) return { status: "rejected" };
        throw contract();
      } catch (error: unknown) {
        const safe = normalizePlayerError(error);
        throw safe;
      }
    };
    void binding;
    return { request, execute, lookup };
  }

  async #pluginRequest(
    operation: PluginOperationDefinition,
    payload: JsonValue,
    options: PluginExecuteOptions,
    credentials: "omit" | "include" = "include",
  ): Promise<HttpResult> {
    if (!validPluginPath(operation.path)) throw contract();
    if (operation.kind === "command" && options.idempotencyKey === undefined) throw contract();
    const headers: Record<string, string> = {
      "x-crx-schema-version": String(operation.schemaVersion),
      "x-crx-message-type": operation.requestMessageType,
    };
    if (options.idempotencyKey !== undefined) headers["Idempotency-Key"] = safeToken(options.idempotencyKey, 200);
    if (options.expectedVersion !== undefined) {
      if (typeof options.expectedVersion !== "bigint" || options.expectedVersion < 0n || options.expectedVersion > MAX_I64) throw contract();
      headers["If-Match"] = `"${options.expectedVersion.toString()}"`;
    }
    if (options.requestId !== undefined) headers["x-request-id"] = safeToken(options.requestId, 128);
    if (operation.method === "GET") {
      const url = new URL(this.#root + operation.path);
      appendQuery(url, payload);
      // `#request` resolves relative paths against the configured API root.
      // Keep the descriptor path relative here; passing `url.pathname` would
      // prepend a base path such as `/api/openplay` a second time.
      const result = await this.#request(operation.path + url.search, "GET", undefined, options, undefined, headers, credentials);
      return this.#checkPluginStatus(operation, result);
    }
    if (credentials === "omit") throw new CrxError(ErrorKind.CapabilityUnavailable, null, 0, { operation: operation.name });
    // `#mutation` owns the single stale-CSRF retry; the command carries an immutable
    // idempotency key, so that retry is safe even after a lost committed response.
    const result = await this.#mutation(operation.path, payload, options, headers, operation.method);
    return this.#checkPluginStatus(operation, result);
  }

  #checkPluginStatus(operation: PluginOperationDefinition, result: HttpResult): HttpResult {
    const expected = operation.success ?? 200;
    if (result.status !== expected) throw new CrxError(ErrorKind.Contract, result.status);
    return result;
  }

  /**
   * Tek HTTP isteği; jeton kipinde oturum gerektiren bir çağrının 401'inde oturumu bir kez yeniler ve isteği bir kez yeniden gönderir.
   *
   * **Neden yazıldı:** Jeton kipinde oturum jetonu çerez gibi kendiliğinden yenilenmez; süresi dolan jeton her çağıranı 401'e
   * düşürür. Yenileme tek yerde, yalnız oturum taşıyan (`credentials: "include"` = ortam yetkisi) ve yenilemenin anlamlı olduğu
   * (`NO_REFRESH_RETRY_PREFIXES` dışı) çağrılar için yapılır; yenileme başarısızsa jetonlar silinir ve orijinal 401 çağırana döner.
   * Aynı gövde ve başlıklar (idempotency anahtarı dahil) yeniden gönderilir, bu yüzden tekrar güvenlidir.
   * **Kullanım:** Çerez kipinde doğrudan `#requestOnce`'dır.
   *
   * # Parametreler
   * - Hepsi `#requestOnce` ile aynıdır.
   *
   * # Hatalar
   * - `CrxError` — `#requestOnce`'ın hatası; yenilemeden sonra yeniden denenen isteğin hatası da olduğu gibi döner (ikinci 401 dahil).
   */
  async #request(
    path: string,
    method: string,
    body: JsonValue | undefined,
    options: RequestOptions,
    csrfToken?: string,
    extraHeaders: Record<string, string> = {},
    credentials: "omit" | "include" = "include",
    acceptedStatuses: readonly number[] = [],
    acceptEmptyOk = false,
    legacy?: { readonly root: string; readonly origin: string },
  ): Promise<HttpResult> {
    // The session in use BEFORE the attempt: a refresh by another call or tab in between must not be raced.
    const held = legacy === undefined && credentials === "include" ? this.#tokens?.read() : undefined;
    try {
      return await this.#requestOnce(path, method, body, options, csrfToken, extraHeaders, credentials, acceptedStatuses, acceptEmptyOk, legacy);
    } catch (error: unknown) {
      if (held === undefined || !(error instanceof CrxError) || error.status !== 401 || !refreshRetryable(path)) throw error;
      if (!(await this.#tryRotateTokens(options, held.sessionToken))) throw error;
      const again: RequestOptions & AttemptOptions = { ...options, attempt: ((options as AttemptOptions).attempt ?? 1) + 1 };
      return this.#requestOnce(path, method, body, again, csrfToken, extraHeaders, credentials, acceptedStatuses, acceptEmptyOk, legacy);
    }
  }

  /**
   * Jeton kipinde oturumu bir kez yeniler: `POST /v1/auth/refresh` gövdede yenileme jetonuyla; başarıda yeni jetonlar saklanır.
   *
   * **Neden yazıldı:** Yenileme jetonları döner (rotasyon); aynı jetonu iki kez sunmak ailenin düşmesine yol açar. Oyun aynı anda
   * birçok çağrı yaptığı için ilk 401'de hepsi aynı yenilemeyi paylaşmalıdır. Kilit (sekmeler arası da) yenilemeyi sıraya alır ve
   * kilit alındığında jetonlar yeniden okunur: bu çağrının gördüğü oturum jetonu değişmişse başka biri yenilemiştir, ikinci
   * yenileme yapılmaz.
   * **Kullanım:** `#request` (401 yolu), `#refreshOnce` (açık `refresh()`) ve gerçek zamanlı bilet yolu çağırır. Yenileme isteği
   * oturum kilidini (`originLockName`) almaz, bu yüzden bir `#mutation`'ın içinden çağrılması kilitlenmez.
   *
   * # Parametreler
   * - `options: RequestOptions` — yenileme isteğinin deadline ve iptal sinyali.
   * - `staleSession: string | undefined` — 401 alan isteğin kullandığı oturum jetonu; verilirse ve depodaki jeton farklıysa yenileme atlanır.
   *
   * # Dönüş
   * - `boolean` — `true`: kullanılabilir yeni jetonlar var (bu çağrı ya da başkası yeniledi); `false`: yenilenecek jeton yok ya da
   *   istek gönderilmeden iptal edildi / client kapandı (jetonlara dokunulmaz).
   *
   * # Hatalar
   * - `CrxError` — yenileme isteği reddedildi, kayboldu ya da zarf jeton taşımıyor: jetonlar SİLİNİR (rotasyon tüketilmiş olabilir,
   *   eski jeton bir daha sunulmaz) ve isteğin gerçek hatası (ör. `account_banned` 403) döner.
   */
  async #rotateTokens(options: RequestOptions, staleSession?: string): Promise<boolean> {
    const vault = this.#tokens;
    if (vault === undefined) return false;
    return this.#locks.runExclusive(originLockName(`token-refresh:${this.#root}:${this.#environmentId as string}`), async () => {
      const current = vault.read();
      if (current === undefined) return false;
      if (staleSession !== undefined && current.sessionToken !== staleSession) return true;
      if (this.#disposed || options.signal?.aborted) return false;
      try {
        // Anonymous request (`credentials: "omit"`): only the refresh token in the body proves the session; `#requestOnce` stores the new tokens.
        const result = await this.#request(REFRESH_PATH, "POST", { refresh_token: current.refreshToken }, options, undefined, {}, "omit");
        if (PlayerClientImpl.#envelopeTokens(result.body) === undefined) throw contract();
        return true;
      } catch (error: unknown) {
        if (!this.#disposed) vault.clear();
        throw error;
      }
    });
  }

  /**
   * `#rotateTokens`'ın hata yutan hâli: 401 yolunda yenileme başarısızlığı yeni bir hata değil, orijinal 401'in çağırana dönmesidir.
   *
   * # Parametreler
   * - `options: RequestOptions` — yenileme isteğinin deadline ve iptal sinyali.
   * - `staleSession: string` — 401 alan isteğin kullandığı oturum jetonu.
   *
   * # Dönüş
   * - `boolean` — yalnız yeniden denemeye değer yeni jetonlar varsa `true`.
   */
  async #tryRotateTokens(options: RequestOptions, staleSession: string): Promise<boolean> {
    try { return await this.#rotateTokens(options, staleSession); } catch { return false; }
  }

  /**
   * Jeton kipinin `fetch`'i: her isteğe oturum jetonunu `Authorization: Bearer` olarak ekler ve çerezi hiç göndermez.
   *
   * **Neden yazıldı:** Gerçek zamanlı bilet isteği (`POST /v1/realtime/tickets`) `RealtimeClient` içinde, kendi `fetch`'iyle
   * yapılır ve çerezle kimlik doğrulardı; jeton kipinde aynı isteğin Bearer taşıması gerekir.
   * **Kullanım:** Yalnız jeton kipinde `RealtimeClient`'a `fetch` olarak verilir. Oturum yoksa başlık eklenmez.
   */
  readonly #bearerFetch = ((input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    const held = this.#tokens?.read();
    if (held !== undefined) headers.set("Authorization", `Bearer ${held.sessionToken}`);
    return this.#fetch(input, { ...init, headers, credentials: "omit" });
  }) as typeof globalThis.fetch;

  /**
   * Bir yanıt gövdesi oturum açma zarfıysa (`tokens.session_token` + `tokens.refresh_token`) jeton çiftini çıkarır.
   *
   * **Neden yazıldı:** Her giriş yanıtı (misafir, e-posta, yenileme, OAuth talebi ve dönüşü) aynı `{player, tokens, is_new_player}`
   * zarfını taşır; jeton kipi bu zarfın jetonlarını saklar. Zarf olmayan yanıt (ör. `GET /v1/auth/session`) sessizce atlanır.
   *
   * # Parametreler
   * - `body: JsonValue | null` — ayrıştırılmış yanıt gövdesi.
   *
   * # Dönüş
   * - `PlayerTokenSet | undefined` — iki jetonu da geçerli biçimde taşıyorsa çifti; aksi halde `undefined`.
   */
  static #envelopeTokens(body: JsonValue | null): PlayerTokenSet | undefined {
    try {
      const issued = dataRecord(dataRecord(body).tokens);
      return { sessionToken: safeToken(issued.session_token), refreshToken: safeToken(issued.refresh_token) };
    } catch { return undefined; }
  }

  async #requestOnce(
    path: string,
    method: string,
    body: JsonValue | undefined,
    options: RequestOptions,
    csrfToken?: string,
    extraHeaders: Record<string, string> = {},
    credentials: "omit" | "include" = "include",
    acceptedStatuses: readonly number[] = [],
    acceptEmptyOk = false,
    legacy?: { readonly root: string; readonly origin: string },
  ): Promise<HttpResult> {
    this.#assertAlive();
    if (!path.startsWith("/") || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) throw contract();
    // `legacy` points one request at the OLD cookie API root (`adoptCookieSession`): cookies, no bearer, no token bookkeeping.
    const url = new URL((legacy?.root ?? this.#root) + path);
    if (url.origin !== (legacy?.origin ?? this.#origin) || url.username || url.password || url.hash) throw contract();
    const timeout = bounded(options.timeoutMs, this.#timeoutMs, 1, 120_000);
    const controller = new AbortController();
    const external = options.signal;
    // Keep the caller signal coupled to the signal handed to fetch even after
    // this method has finished its own bookkeeping. Public query flights use
    // that property to make their last-consumer abort observable to the
    // underlying transport without retaining a listener in this client.
    const requestSignal = external === undefined
      ? controller.signal
      : AbortSignal.any([controller.signal, external]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const abort = (): void => { if (!controller.signal.aborted) controller.abort(); };
    if (external?.aborted) abort();
    external?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => { timedOut = true; abort(); }, timeout);
    this.#controllers.add(controller);
    const trace = this.#diagnostics.request(method, path, (options as AttemptOptions).attempt);
    let failure: unknown = null;
    try {
      if (controller.signal.aborted) throw new CrxError(timedOut ? ErrorKind.Timeout : ErrorKind.Cancelled);
      const headers = identify(new Headers({ Accept: "application/json", "x-crx-env": this.#environmentId as string }));
      // Token mode: an ambient request (`credentials: "include"`) carries the session as a bearer token; an anonymous one
      // (`"omit"`, public plugin reads and the refresh call itself) carries nothing.
      const tokenMode = this.#tokens !== undefined && legacy === undefined;
      if (tokenMode && credentials === "include") {
        const held = this.#tokens?.read();
        if (held !== undefined) headers.set("Authorization", `Bearer ${held.sessionToken}`);
      }
      if (csrfToken !== undefined) headers.set("x-csrf-token", safeToken(csrfToken, 512));
      for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, safeHeader(name, value));
      let payload: string | undefined;
      if (body !== undefined) {
        payload = canonicalJson(body);
        if (new TextEncoder().encode(payload).byteLength > MAX_REQUEST) throw contract();
        headers.set("Content-Type", "application/json");
      }
      let response: Response;
      try {
        response = await this.#fetch(url.href, {
          method,
          headers,
          ...(payload === undefined ? {} : { body: payload }),
          redirect: "error",
          credentials: tokenMode ? "omit" : credentials,
          cache: "no-store",
          referrerPolicy: "no-referrer",
          signal: requestSignal,
        });
      } catch {
        throw abortError(requestSignal, timedOut);
      }
      trace.answered(response);
      const rotated = validateHeaderToken(response.headers.get("x-csrf-token"));
      if (rotated !== undefined && legacy === undefined) this.#setCsrfToken(rotated);
      if (response.redirected || response.status === 0) {
        void response.body?.cancel().catch(() => undefined);
        throw new CrxError(ErrorKind.Contract, response.status || null);
      }
      const accepted = acceptedStatuses.includes(response.status);
      if (accepted && response.status !== 200) {
        void response.body?.cancel().catch(() => undefined);
        return { status: response.status, headers: response.headers, body: null };
      }
      if (response.status < 200 || response.status > 299) {
        const envelope = await readErrorEnvelope(response, requestSignal);
        const failure = new CrxError(isAuthStatus(response.status) ? ErrorKind.Auth : response.status === 426 ? ErrorKind.UpgradeRequired : ErrorKind.Http, response.status, 0, envelope);
        // The CSRF guard rotates the token only after it accepted the request, so a rotated token on a failure means the endpoint itself refused.
        if (rotated !== undefined) ENDPOINT_REJECTIONS.add(failure);
        throw failure;
      }
      if (response.status === 204) {
        void response.body?.cancel().catch(() => undefined);
        return { status: response.status, headers: response.headers, body: null };
      }
      if (response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        // The recovery endpoints answer a bare 200 (no body, no content type); any other body is a contract breach.
        if (acceptEmptyOk && response.status === 200) {
          const leftover = response.body ? await readResponseBody(response, 0, requestSignal) : "";
          if (leftover.length !== 0) throw contract();
          return { status: response.status, headers: response.headers, body: null };
        }
        void response.body?.cancel().catch(() => undefined);
        throw contract();
      }
      const text = await readResponseBody(response, this.#maxResponseBytes, requestSignal);
      const parsed = parseJson(text, this.#maxResponseBytes);
      // Token mode keeps the tokens of EVERY sign-in envelope (guest, e-mail, refresh, OAuth callback and claim) before anything else runs.
      if (tokenMode && path.startsWith("/v1/auth/")) {
        const issued = PlayerClientImpl.#envelopeTokens(parsed);
        if (issued !== undefined) this.#tokens?.write(issued);
      }
      return { status: response.status, headers: response.headers, body: parsed };
    } catch (error: unknown) {
      failure = error instanceof CrxError ? error : new CrxError(ErrorKind.Contract);
      throw failure;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      external?.removeEventListener("abort", abort);
      this.#controllers.delete(controller);
      trace.end(failure);
    }
  }

  #assertOwner(owner: bigint): void {
    this.#assertAlive();
    if (this.#generation !== owner || this.#state.status !== "authenticated") throw scopeChanged();
  }

  /** Başka bir tab aynı origin lane'inde scope'u devre dışı bıraktığında fence uygular. */
  #onCoordination(event: import("./browser.js").BrowserCoordinationEvent): void {
    if (this.#disposed || event.type !== "scopeInvalidated" || event.generation !== this.#generation || this.#state.status === "signedOut" || this.#state.status === "banned" || this.#state.status === "disposed") return;
    ++this.#authAttempt;
    ++this.#generation;
    this.#csrfToken = undefined;
    this.#realtimeClient.invalidate();
    this.#setState({ status: "reauthRequired" });
  }
}

/** Cookie mode için public factory; config doğrulaması constructor'dadır. */
export function createPlayerClient(options: PlayerClientOptions): PlayerClient {
  return new PlayerClientImpl(options);
}

/**
 * Yanıtı döndürülmüş CSRF token'ı taşıyan başarısız istekler (CSRF kapısı geçildi, ret uç işleyicisinden).
 *
 * **Neden yazıldı:** Sunucunun CSRF katmanı token'ı yalnız isteği kabul ettikten sonra döndürür; 403 CSRF
 * reddinde başlık yoktur. Kimlik uçlarında "emekli bootstrap/yanlış devir kodu/yanlış parola/geçersiz token" 403'ü ile CSRF 403'ünü
 * ayırmak için `CrxError` kimliği burada işaretlenir; işaret dışarı sızmaz ve hata nesnesini değiştirmez.
 */
const ENDPOINT_REJECTIONS = new WeakSet<CrxError>();

/**
 * Bir işin sonucunu çağrının süresi ve iptal sinyaliyle sınırlar; iş arka planda sürer.
 *
 * **Neden yazıldı:** Misafir sırrını edinirken depo beklemesi (`GuestBootstrapVault`) çağrının
 * `timeoutMs` ve `signal` değerini yok saymamalıdır: çözülmeyen bir özel depo `signInGuest`'i
 * kilitlememeli, iptal ve süre dolumu beklemeyi hemen bitirmelidir.
 * **Kullanım:** Yalnız henüz ağa istek gitmeden önceki yerel beklemeler için; iş reddedilirse ya da
 * sonradan biterse sonucu atılır, unhandled rejection oluşmaz.
 *
 * # Parametreler
 * - `work: Promise<T>` — sınırlanacak iş.
 * - `timeoutMs: number` — en çok bekleme süresi; `RequestOptions.timeoutMs` ile aynı 1..120000 aralığı.
 * - `signal: AbortSignal | undefined` — çağıranın iptal sinyali.
 *
 * # Dönüş
 * - `Promise<T>` — işin sonucu.
 *
 * # Hatalar
 * - `CrxError(Configuration)` — `timeoutMs` aralık dışıysa.
 * - `CrxError(Timeout)` — süre doldu; `CrxError(Cancelled)` — sinyal iptal edildi (iş reddedildiyse onun hatası).
 */
function awaitWithin<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal | undefined): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    void work.catch(() => undefined);
    return Promise.reject(configuration());
  }
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const onAbort = (): void => finish(() => reject(new CrxError(ErrorKind.Cancelled)));
    if (signal?.aborted) {
      void work.catch(() => undefined);
      reject(new CrxError(ErrorKind.Cancelled));
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => finish(() => reject(new CrxError(ErrorKind.Timeout))), timeoutMs);
    work.then((value) => finish(() => resolve(value)), (error: unknown) => finish(() => reject(error)));
  });
}

/**
 * Hatanın misafir bootstrap uç işleyicisinin saklı sırrı geçersiz sayan reddi olup olmadığını söyler.
 *
 * **Neden yazıldı:** Saklı sır yalnız sunucu onu emekli, süresi dolmuş ya da silinmiş sahipli diye
 * reddettiğinde (işleyicinin 403'ü) atılmalıdır. CSRF/origin katmanı 403'ü ya da 401 gibi sırla ilgisiz
 * bir ret sırrı kalıcı olarak kaybettirirse oyuncu kurtarılabilir misafir kimliğini yitirir.
 * **Kullanım:** Yalnız `#postGuestBootstrap` çağırır. CSRF kapısı yanıta `x-csrf-token` başlığını yalnız
 * isteği kabul ettikten sonra ekler (`ENDPOINT_REJECTIONS` işareti); reddinde eklemez.
 *
 * # Parametreler
 * - `error: unknown` — `#mutation` hatası.
 *
 * # Dönüş
 * - `boolean` — `true` ise saklı sır döndürülüp bir kez yenisiyle denenebilir.
 */
function isEndpointGuestRejection(error: unknown): boolean {
  return error instanceof CrxError && error.kind === ErrorKind.Auth && error.status === 403 &&
    ENDPOINT_REJECTIONS.has(error) && !isAccountBanned(error);
}

/** Hatanın sunucunun banlı hesap reddi olup olmadığını (`Auth` + `account_banned`) söyler. */
function isAccountBanned(error: CrxError): boolean {
  return error.kind === ErrorKind.Auth && error.code === ACCOUNT_BANNED_CODE;
}

/**
 * 403'ün CSRF katmanı reddi olup olmadığına karar verir (kimlik uçlarında yeniden gönderim kapısı).
 *
 * **Neden yazıldı:** Eskiden her 403 taze CSRF grant'iyle yeniden gönderiliyordu; yanlış parola da
 * ikinci kez deneniyor ve sunucu tarafı sınırlar yarıya iniyordu (B7). CSRF reddi düz metindir ve
 * döndürülmüş token taşımaz; makine kodlu (JSON) ya da döndürülmüş token'lı 403 uç kararıdır.
 * Başlık CORS ile gizliyse ayrım yapılamaz ve eski davranış (tek yeniden gönderim) korunur.
 *
 * # Parametreler
 * - `error: CrxError` — 403 durumlu `#request` hatası.
 *
 * # Dönüş
 * - `boolean` — `true` ise CSRF reddi sayılır ve taze grant ile bir kez yeniden gönderilebilir.
 */
function isCsrfRejection(error: CrxError): boolean {
  return error.code === null && !ENDPOINT_REJECTIONS.has(error);
}

function decodeSession(value: JsonValue | null, environmentId: EnvironmentId): SessionWire {
  const record = dataRecord(value);
  const environment = asEnvironmentId(safeUuid(record.environment_id ?? record.environmentId));
  const player = asPlayerId(safeUuid(record.player_id ?? record.playerId));
  const session = asSessionId(safeUuid(record.session_id ?? record.sessionId));
  if (environment !== environmentId) throw new CrxError(ErrorKind.Auth);
  const isGuest = record.is_guest ?? record.isGuest;
  if (isGuest !== undefined && typeof isGuest !== "boolean") throw contract();
  // SPEC-0147 D3: profile fields are optional display data; a malformed value is dropped, never fatal.
  const displayName = optionalProfileText(record.displayName, 1, 256);
  const email = record.email === null ? null : optionalProfileText(record.email, 3, 320);
  return {
    environmentId: environment,
    playerId: player,
    sessionId: session,
    ...(isGuest === undefined ? {} : { isGuest }),
    ...(displayName === undefined ? {} : { displayName }),
    ...(email === undefined ? {} : { email }),
  };
}

/**
 * `GET /v1/auth/identities` yanıtını sıkı biçimde `PlayerIdentities`'e çözer (snake_case → camelCase).
 *
 * **Neden yazıldı:** Yanıt UI'ın link kararını belirler; beklenmeyen tip sessizce kabul edilirse yanlış
 * "bağlı değil" gösterilip link denenebilir. Bilinmeyen ek alanlar yok sayılır (ileri uyum), beklenen
 * alanların tipi, uzunluğu ve biçimi sapmaz.
 *
 * # Parametreler
 * - `value: JsonValue | null` — ayrıştırılmış yanıt gövdesi.
 *
 * # Dönüş
 * - `PlayerIdentities` — doğrulanmış oyuncu kimliği ve sağlayıcı kimlikleri.
 *
 * # Hatalar
 * - `CrxError(Contract)` — kök/alan tipi, `player_id` UUID'si, sağlayıcı adı deseni, RFC 3339 `linked_at` ya da
 *   liste uzunluğu (en çok 64) uymuyorsa.
 */
function decodeIdentities(value: JsonValue | null): PlayerIdentities {
  const record = dataRecord(value);
  const playerId = safeUuid(record.player_id);
  const list = record.identities;
  if (!Array.isArray(list) || list.length > MAX_LINKED_IDENTITIES) throw contract();
  const identities: LinkedIdentity[] = [];
  for (const entry of list as unknown[]) {
    const item = dataRecord(entry);
    const provider = item.provider;
    const linkedAt = item.linked_at;
    if (typeof provider !== "string" || !SAFE_PROVIDER.test(provider)) throw contract();
    if (typeof linkedAt !== "string" || linkedAt.length > 64 || !RFC3339_INSTANT.test(linkedAt) || Number.isNaN(Date.parse(linkedAt))) throw contract();
    identities.push({ provider, linkedAt });
  }
  return { playerId, identities };
}

/**
 * Oturum okumasındaki isteğe bağlı profil metnini sınırlı-metin kuralıyla doğrular.
 *
 * **Neden yazıldı:** `displayName`/`email` yalnız gösterim verisidir; bozuk bir değer oturumu
 * düşürmemeli, yalnız yok sayılmalıdır. Sınırlar kayıt/giriş girdisinin sınırlarıyla aynıdır
 * (uzunluk aralığı ve kontrol karakteri yasağı).
 *
 * # Parametreler
 * - `value: unknown` — yanıt gövdesindeki ham alan.
 * - `minimum: number` — kabul edilen en kısa uzunluk (UTF-16 birimi).
 * - `maximum: number` — kabul edilen en uzun uzunluk (UTF-16 birimi).
 *
 * # Dönüş
 * - `string | undefined` — geçerli metin; tip, uzunluk veya kontrol karakteri uymazsa `undefined`.
 */
function optionalProfileText(value: unknown, minimum: number, maximum: number): string | undefined {
  if (typeof value !== "string" || value.length < minimum || value.length > maximum || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  return value;
}

function safeUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw contract();
  return value;
}

function safeHeader(name: string, value: string): string {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || typeof value !== "string" || !SAFE_HEADER.test(value)) throw contract();
  return value;
}

function appendQuery(url: URL, payload: JsonValue): void {
  if (payload === null) return;
  const record = dataRecord(payload);
  for (const [key, value] of Object.entries(record)) {
    if (!/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(key)) throw contract();
    if (value === null) { url.searchParams.set(key, "null"); continue; }
    if (typeof value === "string" || typeof value === "boolean" || typeof value === "number" || typeof value === "bigint") url.searchParams.set(key, value.toString());
    else url.searchParams.set(key, canonicalJson(value as JsonValue));
  }
}

function validPluginPath(path: unknown): path is string {
  if (typeof path !== "string" || !/^\/v1\/[A-Za-z0-9_./{}-]+$/.test(path) || path.includes("//")) return false;
  return path.split("/").every((segment) => segment !== "." && segment !== "..");
}

function normalizePlayerError(error: unknown): CrxError {
  if (error instanceof CrxError) return error;
  return contract();
}

/**
 * Bir `CrxError`'ı aynı güvenli alanlarla ve verilen operasyon etiketiyle yeniden kurar.
 *
 * **Neden yazıldı:** Hesap işlemleri (e-posta girişi/kaydı, `upgradeGuest`, parola akışları) her hatayı
 * kendi etiketiyle döndürür; iç katmanların ürettiği hata nesneleri etiketsizdir.
 * **Kullanım:** Yalnız public metodun en dış sarmalayıcısı (`#labelled`).
 *
 * # Parametreler
 * - `error: CrxError` — iç katmanın ürettiği güvenli hata.
 * - `operation: string` — `safeMetadata` desenine uyan sabit etiket.
 *
 * # Dönüş
 * - `CrxError` — aynı `kind/status/attempts/code/reason/deliveryState/reference` ve yeni `operation`.
 */
function withOperation(error: CrxError, operation: string): CrxError {
  return new CrxError(error.kind, error.status, error.attempts, {
    code: error.code,
    reason: error.reason,
    deliveryState: error.deliveryState ?? null,
    reference: error.reference,
    operation,
  });
}

/** Gönderim sırasında bağlantı/deadline/iptal ile biten (sunucuda uygulanmış olabilecek) hata. */
function isTransportLoss(error: CrxError): boolean {
  return error.kind === ErrorKind.Network || error.kind === ErrorKind.Timeout || error.kind === ErrorKind.Cancelled;
}

/**
 * Sunucunun (ya da önündeki geçidin) 5xx ile bitirdiği, ama işlemi commit etmiş olabileceği hata.
 *
 * **Neden yazıldı:** `upgrade_guest_to_email` commit'ten sonra olay yayını ve JWT imzalama yapar; bunlar 500 üretirse
 * eski session'lar zaten iptal edilmiştir, bir geçidin 502/504'ü de commit edilmiş yanıtı yutabilir. 5xx bu yüzden
 * kesin ret değil, yanıt kaybı gibi belirsizdir; yalnız 4xx sunucuda hiçbir şeyin değişmediğini kanıtlar.
 * **Kullanım:** Yalnız `#authenticateWithMutation` `keepSessionOnRejection` kipinde çağırır.
 *
 * # Parametreler
 * - `error: CrxError` — normalize edilmiş güvenli hata.
 *
 * # Dönüş
 * - `boolean` — `Http` türünde ve durumu 500 ya da üstü ise `true`.
 */
function isServerFault(error: CrxError): boolean {
  return error.kind === ErrorKind.Http && error.status !== null && error.status >= 500;
}

/**
 * E-posta adresinin SDK taşıma sınırını denetler: 3..320 UTF-16 birimi, C0 kontrol karakteri ve DEL yok.
 *
 * **Neden yazıldı:** Kayıt, giriş, terfi ve parola sıfırlama aynı sınırı paylaşır; adres biçimi ve
 * normalizasyonu sunucunundur ve SDK'da kopyalanmaz.
 *
 * # Parametreler
 * - `value: unknown` — doğrulanacak değer.
 *
 * # Dönüş
 * - `boolean` — değer sınır içinde bir string ise `true`.
 */
function validEmailText(value: unknown): value is string {
  return typeof value === "string" && value.length >= 3 && value.length <= 320 && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Parolanın SDK taşıma sınırını denetler: 1..1024 UTF-16 birimi, C0 kontrol karakteri ve DEL yok.
 *
 * **Neden yazıldı:** E-posta girişi/kaydı, `upgradeGuest`, `changePassword` ve `resetPassword` aynı sınırı paylaşır;
 * parola politikası (8..128) sunucunundur ve SDK'da kopyalanmaz.
 *
 * # Parametreler
 * - `value: unknown` — doğrulanacak değer.
 *
 * # Dönüş
 * - `boolean` — değer sınır içinde bir string ise `true`.
 */
function validPasswordText(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 1024 && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Görünen adın SDK taşıma sınırını denetler: 1..256 UTF-16 birimi, C0 kontrol karakteri ve DEL yok.
 *
 * **Neden yazıldı:** Kayıt ve terfi aynı sınırı paylaşır; NFC, kırpma ve uzunluk kuralı sunucunundur.
 *
 * # Parametreler
 * - `value: unknown` — doğrulanacak değer.
 *
 * # Dönüş
 * - `boolean` — değer sınır içinde bir string ise `true`.
 */
function validDisplayNameText(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}

/**
 * E-posta + parola çiftini yerelde doğrular ve gövdeye hazır döndürür.
 *
 * **Neden yazıldı:** Giriş, kayıt ve terfi aynı kimlik bilgisi sınırını paylaşır; geçersiz girdi ağa çıkmaz ve
 * hata girdiyi göstermez (sabit mesajlı `Contract`).
 *
 * # Parametreler
 * - `input: unknown` — çağıranın verdiği `{ email, password, ... }` nesnesi.
 *
 * # Dönüş
 * - `{ email: string; password: string }` — doğrulanmış çift (başka alan taşınmaz).
 *
 * # Hatalar
 * - `CrxError(Contract)` — nesne, e-posta ya da parola taşıma sınırı dışındaysa.
 */
function readEmailCredentials(input: unknown): { readonly email: string; readonly password: string } {
  const record = input as { readonly email?: unknown; readonly password?: unknown } | null | undefined;
  if (!record || !validEmailText(record.email) || !validPasswordText(record.password)) throw contract();
  return { email: record.email, password: record.password };
}

/** `BroadcastChannel`'ın SDK'nın kullandığı dar yüzeyi. */
interface CsrfChannelPort {
  postMessage(message: string): void;
  close(): void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
}

/**
 * Ayar açıksa ve ortamda `BroadcastChannel` varsa CSRF kanalını açar.
 *
 * **Neden yazıldı:** Aynı origin'in sekmeleri aynı CSRF çerezini paylaşır; strict
 * rotasyonda her sekme kendi bellek token'ını tutarsa diğerinin sonraki mutation'ı
 * 403 alır. Kanal adı origin + environment'a bağlıdır; token kalıcı
 * depolamaya yazılmaz.
 *
 * # Parametreler
 * - `options: PlayerCsrfOptions | undefined` — `channel` kapalı/yoksa kanal açılmaz.
 * - `origin: string` — client'ın API origin'i.
 * - `environmentId: EnvironmentId` — client'ın sabit environment'ı.
 * - `adopt: (token: unknown) => void` — gelen token'ı doğrulayıp benimseyen geri çağrı.
 *
 * # Dönüş
 * - `CsrfChannelPort | undefined` — açılmış kanal; kapalı ayar veya global yoksa `undefined`.
 *
 * # Hatalar
 * - `CrxError(Configuration)` — `channel` geçersiz bir string veya tip ise.
 */
function openCsrfChannel(
  options: PlayerCsrfOptions | undefined,
  origin: string,
  environmentId: EnvironmentId,
  adopt: (token: unknown) => void,
): CsrfChannelPort | undefined {
  if (options === undefined) return undefined;
  if (!options || typeof options !== "object") throw configuration();
  const setting = options.channel;
  if (setting === undefined || setting === false) return undefined;
  if (setting !== true && (typeof setting !== "string" || setting.length < 1 || setting.length > 256 || /[\u0000-\u001f\u007f]/.test(setting))) throw configuration();
  const Channel = (globalThis as { BroadcastChannel?: new (name: string) => CsrfChannelPort }).BroadcastChannel;
  if (typeof Channel !== "function") return undefined;
  const channel = new Channel(setting === true ? `crx-csrf:${origin}:${environmentId as string}` : setting);
  channel.onmessage = (event) => { adopt(event?.data); };
  return channel;
}

/** Player default'u için browser global'i okumayan process-local lock. */
class PlayerLocalLock implements LockCoordinator {
  readonly crossTab = false;
  readonly #tails = new Map<string, Promise<void>>();
  async runExclusive<T>(name: string, callback: () => Promise<T> | T): Promise<T> {
    const previous = this.#tails.get(name) ?? Promise.resolve();
    let release = (): void => undefined;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.#tails.set(name, current);
    await previous;
    try { return await callback(); }
    finally { release(); if (this.#tails.get(name) === current) this.#tails.delete(name); }
  }
  async close(): Promise<void> { this.#tails.clear(); }
}

/** Browser adapter verilmediğinde SSR-safe, credential'sız memory adapter. */
function createLocalBrowserAdapter(): BrowserAdapter {
  const listeners = new Set<(event: import("./browser.js").BrowserCoordinationEvent) => void>();
  const journal = new MemoryJournalStore();
  const locks = new PlayerLocalLock();
  return {
    journal,
    locks,
    capabilities: { indexedDb: false, crossTabLocks: false, broadcast: false },
    publish(event) {
      if (event.type !== "scopeInvalidated" || typeof event.generation !== "bigint" || event.generation < 0n) throw configuration();
      for (const listener of [...listeners]) {
        try { listener(event); } catch { /* one tab listener cannot stop local auth fencing */ }
      }
    },
    subscribe(listener) {
      if (typeof listener !== "function") throw configuration();
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async dispose() { listeners.clear(); await journal.close(); await locks.close(); },
  };
}
