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
import type { AuthenticatedSession, PlayerClient, PlayerClientOptions, PluginStateKeepalive } from '../src/player.js';
import type { BoundCommandMap, BoundQueryMap, PluginCommandDefinition, PluginModuleDefinition, PluginQueryDefinition, PublicBoundQueryMap } from '../src/plugin.js';
import type { CommandLookupResult, PluginCommandAttempt, PluginLogicalCommandExecutor, PluginRequestExecutor } from '../src/plugin.js';
import type { GameClient, PluginCompatibilityPin } from '../src/game.js';
import {
  RealtimeAckStatus,
  RealtimeClient,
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
