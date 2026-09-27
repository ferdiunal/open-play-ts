/** Derleme zamanı negatifleri; @ts-expect-error boşa düşerse tsc başarısız olur. */
import { CrxClient, type Command, type CharacterResponse } from '../src/index.js';
import type { PlayerClient } from '../src/player.js';
import type { BoundCommandMap, BoundQueryMap, PluginCommandDefinition, PluginQueryDefinition, PublicBoundQueryMap } from '../src/plugin.js';
import type { CommandLookupResult, PluginCommandAttempt, PluginLogicalCommandExecutor, PluginRequestExecutor } from '../src/plugin.js';
import type { GameClient, PluginCompatibilityPin } from '../src/game.js';
import {
  RealtimeAckStatus,
  RealtimeClient,
  RealtimeErrorCode,
  REALTIME_PROTOCOL_VERSION,
  type RealtimeConnection,
  type RealtimeClientOptions,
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
