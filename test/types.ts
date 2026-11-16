/** Derleme zamanı negatifleri; @ts-expect-error boşa düşerse tsc başarısız olur. */
import {
  ACCOUNT_BANNED_CODE,
  CrxClient,
  createMemoryGuestBootstrapStore,
  createStorageGuestBootstrapStore,
  type ChangePasswordInput,
  type Command,
  type CharacterResponse,
  type GuestBootstrapScope,
  type GuestBootstrapStorageLike,
  type GuestBootstrapStore,
  type RenameInput,
  type RenameResult,
  type SessionState,
} from '../src/index.js';
import type { AuthenticatedSession, OAuthPopupOptions, OAuthStartResult, PlayerClient, PlayerClientOptions, PlayerIdentities, PlayerTokenStorage, PluginStateKeepalive, SignInEmailInput, SignUpEmailInput, UpgradeGuestInput } from '../src/player.js';
import { OAuthPopupCode } from '../src/player.js';
import type { BoundCommandMap, BoundQueryMap, PluginCommandDefinition, PluginModuleDefinition, PluginQueryDefinition, PublicBoundQueryMap } from '../src/plugin.js';
import type { CommandLookupResult, PluginCommandAttempt, PluginLogicalCommandExecutor, PluginRequestExecutor } from '../src/plugin.js';
import type { GameClient, PluginCompatibilityPin } from '../src/game.js';
import type { PlayerCatalogEntry, ServerCatalogEntry, GroupValue } from '../src/index.js';
import {
  RealtimeAckStatus,
  RealtimeClient,
  RealtimeClientErrorCode,
  RealtimeErrorCode,
  REALTIME_PROTOCOL_VERSION,
  type RealtimeConnection,
  type RealtimeClientOptions,
  type RealtimeCsrfExchange,
  type RealtimeSubscription,
} from '../src/index.js';
declare const client: CrxClient;
declare const playerClient: PlayerClient;
declare const playerSession: string;
declare const replacementCredential: string;
const command: Command = { type:'set_attribute', key:'strength', value:9007199254740993n };
void client.executeCommand({path:{id:'00000000-0000-0000-0000-000000000001'},body:command,headers:{'Idempotency-Key':'typed-example'}});
// @ts-expect-error i64 number değil bigint
const wrong: Command = { type:'set_attribute', key:'strength', value:1 };
void wrong;
// @ts-expect-error bilinmeyen command discriminant
const unknownCommand: Command = {type:'delete_world'};
void unknownCommand;
// @ts-expect-error zorunlu definition yok
void client.createCharacter({body:{}});
// @ts-expect-error API key yerine session parametresi yok
new CrxClient({baseUrl:'https://example.invalid',sessionToken:playerSession});
// @ts-expect-error list limit u32 number olmalı
void client.listCharacters({query:{limit:1n}});
// @ts-expect-error core SDK auth endpoint üretmez
void client.signIn({email:'x'});
// @ts-expect-error generic header ile credential override yok
void client.executeCommand({path:{id:'id'},body:command,headers:{Authorization:replacementCredential}});
declare const response: CharacterResponse;
const version: bigint = response.version; void version;
// @ts-expect-error version number değil
const badVersion: number = response.version; void badVersion;
void client.createDefinition({body:{key:'hero',creation:null,progression:{curve:'xp'}}});
void client.upsertLevelCurve({body:{key:'xp',curve:{type:'table',thresholds:[0n,10n]}}});
void client.dryRunRule({body:{condition:'true',actions:[{type:'set_flag',key:'rewarded',value:true}],character_id:'id'}});
void playerClient.session.startGoogleOAuth('https://game.example.test/auth/callback');
void playerClient.session.completeGoogleOAuth('code', 'state');
const renameInput: RenameInput = { displayName: 'Nova' };
const renamed: Promise<RenameResult> = playerClient.session.rename(renameInput, { timeoutMs: 5000 });
void renamed.then((result) => { const name: string = result.displayName; void name; });
const passwordInput: ChangePasswordInput = { currentPassword: 'current', newPassword: 'next' };
const passwordChanged: Promise<SessionState> = playerClient.session.changePassword(passwordInput);
void passwordChanged;
// @ts-expect-error yeni parola zorunlu
void playerClient.session.changePassword({ currentPassword: 'current' });
// @ts-expect-error wire alan adları public girdi değildir
void playerClient.session.changePassword({ old_password: 'current', new_password: 'next' });
// @ts-expect-error görünen ad string olmalı
void playerClient.session.rename({ displayName: 1 });
// @ts-expect-error girdi nesnesi zorunlu; düz string kabul edilmez
void playerClient.session.rename('Nova');
// @ts-expect-error rename session state döndürmez
const renameState: Promise<SessionState> = playerClient.session.rename(renameInput);
void renameState;
// SPEC-0196: link, identity transfer and identity listing are typed; the e-mail/password surface is gone.
const linkStart: Promise<OAuthStartResult> = playerClient.session.linkOAuth('google', 'https://game.example.test/auth/callback');
const transferStart: Promise<OAuthStartResult> = playerClient.session.startIdentityTransfer('google', 'https://game.example.test/auth/callback', 'transfer-code');
const identityList: Promise<PlayerIdentities> = playerClient.session.listIdentities();
void linkStart;
void transferStart;
void identityList;
// @ts-expect-error identity transfer needs the operator code
void playerClient.session.startIdentityTransfer('google', 'https://game.example.test/auth/callback');
// @ts-expect-error linkOAuth takes provider and callback URL
void playerClient.session.linkOAuth('google');
// CHG-0774: SPEC-0196 S3/S4 were cancelled; the e-mail/password surface is typed again next to guest and OAuth.
const signedUp: Promise<AuthenticatedSession> = playerClient.session.signUpEmail({ email: 'x@example.test', password: 'p', displayName: 'x' });
const signedIn: Promise<AuthenticatedSession> = playerClient.session.signInEmail({ email: 'x@example.test', password: 'p' });
const upgraded: Promise<AuthenticatedSession> = playerClient.session.upgradeGuest({ email: 'x@example.test', password: 'p', displayName: 'x' });
const changed: Promise<SessionState> = playerClient.session.changePassword({ currentPassword: 'a', newPassword: 'b' });
const deleted: Promise<SessionState> = playerClient.session.deleteAccount({ confirm: 'delete_my_account' });
const resetRequested: Promise<void> = playerClient.session.requestPasswordReset({ email: 'x@example.test' });
const resetDone: Promise<void> = playerClient.session.resetPassword({ token: 'a'.repeat(64), newPassword: 'b' });
void [signedUp, signedIn, upgraded, changed, deleted, resetRequested, resetDone];
const signUpInput: SignUpEmailInput = { email: 'x@example.test', password: 'p', displayName: 'x' };
const signInInput: SignInEmailInput = { email: 'x@example.test', password: 'p' };
const upgradeInput: UpgradeGuestInput = { email: 'x@example.test', password: 'p', displayName: 'x' };
void [signUpInput, signInInput, upgradeInput];
// @ts-expect-error sign-up needs a display name
void playerClient.session.signUpEmail({ email: 'x@example.test', password: 'p' });
// @ts-expect-error sign-in takes email and password
void playerClient.session.signInEmail({ email: 'x@example.test' });
// @ts-expect-error upgradeGuest takes the credentials, not options only
void playerClient.session.upgradeGuest();
// @ts-expect-error changePassword takes currentPassword and newPassword
void playerClient.session.changePassword({ old_password: 'a', new_password: 'b' });
// @ts-expect-error deleteAccount takes only the explicit confirm value
void playerClient.session.deleteAccount({ confirm: 'yes' });
// @ts-expect-error resetPassword needs the e-mailed token
void playerClient.session.resetPassword({ newPassword: 'b' });
// @ts-expect-error requestPasswordReset takes an object, not a bare address
void playerClient.session.requestPasswordReset('x@example.test');
// @ts-expect-error magic link is outside the user decision of 2026-10-30 and has no SDK method
void playerClient.session.requestMagicLink({ email: 'x@example.test' });
// @ts-expect-error magic link is outside the user decision of 2026-10-30 and has no SDK method
void playerClient.session.verifyMagicLink({ token: 'a'.repeat(64) });
// @ts-expect-error unlinkOAuth does not exist
void playerClient.session.unlinkOAuth('google');
// SPEC-0240: token mode, popup sign-in/linking and the one-time cookie adoption.
const tokenOptions: PlayerClientOptions = { baseUrl: 'https://studio.example.test/api', environmentId: '00000000-0000-0000-0000-000000000001', auth: { mode: 'token' } };
const cookieOptions: PlayerClientOptions = { baseUrl: 'https://studio.example.test/api', environmentId: '00000000-0000-0000-0000-000000000001', auth: { mode: 'cookie' } };
declare const tokenStorageLike: PlayerTokenStorage;
const customTokenStorage: PlayerClientOptions = { ...tokenOptions, auth: { mode: 'token', storage: sessionStorage } };
const customTokenStorage2: PlayerClientOptions = { ...tokenOptions, auth: { mode: 'token', storage: tokenStorageLike } };
void [tokenOptions, cookieOptions, customTokenStorage, customTokenStorage2];
// @ts-expect-error only cookie and token modes exist
const bearerMode: PlayerClientOptions = { ...tokenOptions, auth: { mode: 'bearer' } };
void bearerMode;
// @ts-expect-error cookie mode has no storage
const cookieStorage: PlayerClientOptions = { ...tokenOptions, auth: { mode: 'cookie', storage: tokenStorageLike } };
void cookieStorage;
const popupSignIn: Promise<AuthenticatedSession> = playerClient.session.signInWithPopup('google');
const popupLink: Promise<AuthenticatedSession> = playerClient.session.linkWithPopup('google', { signal: new AbortController().signal, timeoutMs: 1_000, pollIntervalMs: 250 });
const adopted: Promise<boolean> = playerClient.session.adoptCookieSession('https://legacy.example.test/api');
const popupOptions: OAuthPopupOptions = { timeoutMs: 1 };
const popupBlocked: string = OAuthPopupCode.Blocked;
void [popupSignIn, popupLink, adopted, popupOptions, popupBlocked];
// @ts-expect-error the popup sign-in takes a provider name
void playerClient.session.signInWithPopup();
// @ts-expect-error unknown popup option
void playerClient.session.signInWithPopup('google', { windowFeatures: 'popup' });
// @ts-expect-error the legacy root is required
void playerClient.session.adoptCookieSession();
// @ts-expect-error adoption resolves a boolean, not a session
const adoptedSession: Promise<AuthenticatedSession> = playerClient.session.adoptCookieSession('https://legacy.example.test/api');
void adoptedSession;
declare const identities: PlayerIdentities;
const linkedAt: string | undefined = identities.identities[0]?.linkedAt;
const identityPlayer: string = identities.playerId;
void linkedAt;
void identityPlayer;
// @ts-expect-error linkedAt is the RFC 3339 text, not a number
const badLinkedAt: number | undefined = identities.identities[0]?.linkedAt;
void badLinkedAt;

type PublicQueryFixture = {
  readonly city: PluginQueryDefinition<{ readonly slug: string }, { readonly id: string }> & { readonly access: 'public' };
  readonly privateProfile: PluginQueryDefinition<{ readonly id: string }, { readonly name: string }> & { readonly access: 'player' };
};
declare const publicQueries: PublicBoundQueryMap<PublicQueryFixture>;
void publicQueries.city({ slug: 'fixture' });
// @ts-expect-error player-only query must not enter the public façade
void publicQueries.privateProfile({ id: 'player' });

type PlayerQueryFixture = PublicQueryFixture & {
  readonly serverAudit: PluginQueryDefinition<Readonly<Record<string, never>>, { readonly ok: boolean }> & { readonly access: 'server' };
};
declare const playerQueries: BoundQueryMap<PlayerQueryFixture>;
void playerQueries.city({ slug: 'fixture' });
void playerQueries.privateProfile({ id: 'player' });
// @ts-expect-error server-only query must not enter the browser/player façade
void playerQueries.serverAudit({});

type PlayerCommandFixture = {
  readonly claim: PluginCommandDefinition<{ readonly id: string }, { readonly ok: boolean }> & { readonly access: 'player' };
  readonly provision: PluginCommandDefinition<{ readonly id: string }, { readonly ok: boolean }> & { readonly access: 'server' };
};
declare const playerCommands: BoundCommandMap<PlayerCommandFixture>;
void playerCommands.claim.prepare({ id: 'claim' });
// @ts-expect-error server-only command must not enter the browser/player façade
void playerCommands.provision.prepare({ id: 'server' });

declare const game: GameClient;
declare const pin: PluginCompatibilityPin;
void game.session;
void game.session.rename({ displayName: 'Nova' });
void game.realtime;
void pin;
void RealtimeClient;
void RealtimeAckStatus.Applied;
void RealtimeErrorCode.Unavailable;
void RealtimeClientErrorCode.ConnectionNotReady;
void REALTIME_PROTOCOL_VERSION;
declare const realtimeOptions: RealtimeClientOptions;
declare const realtimeConnection: RealtimeConnection;
declare const realtimeSubscription: RealtimeSubscription;
void realtimeOptions;
const pipelinedInputs: number | undefined = realtimeOptions.maxPendingInputs;
void pipelinedInputs;
void realtimeConnection;
void realtimeSubscription;

declare const commandLookup: CommandLookupResult<{ readonly ok: boolean }>;
if (commandLookup.status === 'committed') {
  const recovered: boolean = commandLookup.result.ok;
  void recovered;
}
declare const commandAttempt: PluginCommandAttempt;
declare const logicalExecutor: PluginLogicalCommandExecutor;
declare const requestExecutor: PluginRequestExecutor;
void commandAttempt;
void logicalExecutor;
void requestExecutor;

// SPEC-0370 (Open Play SPEC-0147 D1/D3): ticket CSRF lane hook and session profile fields.
const exchange: RealtimeCsrfExchange | undefined = realtimeOptions.csrfExchange;
void exchange;
declare const authenticated: AuthenticatedSession;
const shownName: string | undefined = authenticated.displayName;
const shownEmail: string | null | undefined = authenticated.email;
void shownName;
void shownEmail;
declare const playerOptions: PlayerClientOptions;
// @ts-expect-error PlayerClient owns the ticket CSRF lane; callers cannot replace it
void playerOptions.realtime?.csrfExchange;

// SPEC-0371 (Open Play SPEC-0148 S1b, K20): realtime module state keep-alive and retention fields.
declare const moduleDefinition: PluginModuleDefinition;
const stateKeepalive: PluginStateKeepalive | undefined = moduleDefinition.stateKeepalive;
const stateRetentionMs: number | undefined = moduleDefinition.stateRetentionMs;
void stateKeepalive;
void stateRetentionMs;
// @ts-expect-error keep-alive uses the serde wire name, not the Rust variant name
const variantKeepalive: PluginStateKeepalive = 'LeaseHeartbeat';
void variantKeepalive;

// SPEC-0372 (Open Play SPEC-0159 K8g/K9): guest bootstrap storage option, `banned` session state and the banned wire code.
const bannedCode: 'account_banned' = ACCOUNT_BANNED_CODE;
const bannedState: SessionState = { status: 'banned' };
const bannedIsASessionStatus: 'banned' extends SessionState['status'] ? true : never = true;
// @ts-expect-error `banned` carries no payload; the stored secret never reaches the public state
const leakyBanned: SessionState = { status: 'banned', bootstrapToken: 'x' };
void bannedCode;
void bannedState;
void bannedIsASessionStatus;
void leakyBanned;
const bootstrapScope: GuestBootstrapScope = { origin: 'https://api.example.test', environmentId: '00000000-0000-0000-0000-000000000001' };
const syncStore: GuestBootstrapStore = { get: () => undefined, set: () => undefined, clear: () => undefined };
const asyncStore: GuestBootstrapStore = { get: async () => null, set: async () => undefined, clear: async () => undefined };
const memoryStore: GuestBootstrapStore = createMemoryGuestBootstrapStore();
declare const ambientStorage: GuestBootstrapStorageLike;
const storageStore: GuestBootstrapStore = createStorageGuestBootstrapStore(ambientStorage);
const noGuestBootstrap: PlayerClientOptions['guestBootstrap'] = false;
const customGuestBootstrap: PlayerClientOptions['guestBootstrap'] = asyncStore;
// @ts-expect-error guestBootstrap is `false` or a store; `true` has no meaning
const invalidGuestBootstrap: PlayerClientOptions['guestBootstrap'] = true;
// @ts-expect-error a store needs all three methods
const incompleteStore: GuestBootstrapStore = { get: () => null, set: () => undefined };
void bootstrapScope;
void syncStore;
void memoryStore;
void storageStore;
void noGuestBootstrap;
void customGuestBootstrap;
void invalidGuestBootstrap;
void incompleteStore;

// SPEC-0197 S3b: oyuncu katalog türünde sunucuya özel alanlar yoktur; sunucu türünde vardır.
declare const playerCatalogEntry: PlayerCatalogEntry;
declare const serverCatalogEntry: ServerCatalogEntry;
// @ts-expect-error oyuncu satırında içerik revizyonu yok
void playerCatalogEntry.contentRevision;
// @ts-expect-error oyuncu veri satırında görünürlük alanı yok
void playerCatalogEntry.data[0]?.visibility;
const serverRevision: number = serverCatalogEntry.contentRevision; void serverRevision;
const serverVisibility: 'player' | 'server' | undefined = serverCatalogEntry.data[0]?.visibility; void serverVisibility;
// @ts-expect-error catalog.items.get oyuncu istemcisinde PlayerCatalogEntry döndürür, sunucu türü değil
void playerClient.catalog.items.get('k').then((result) => { if (result.status === 200) { const wrong: ServerCatalogEntry = result.value; void wrong; } });

// SPEC-0230 T12: tablo değeri satır dizisidir; hücre yalnız altı skaler türden biri olur ve `GroupValue` daraltması tabloyu ayırır.
declare const groupValue: GroupValue;
if (groupValue.kind === 'table') {
  const level = groupValue.value[0]?.['level'];
  if (level !== undefined) {
    if (level.kind === 'integer') { const asBigint: bigint = level.value; void asBigint; }
    // @ts-expect-error tablo hücresi renk olamaz (v1 sütun türleri altıdır)
    const colorCell: 'color' = level.kind; void colorCell;
    // @ts-expect-error tablo hücresi iç içe tablo olamaz
    const nested: 'table' = level.kind; void nested;
  }
}
