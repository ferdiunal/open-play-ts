/** Gerçek API/PG/Redis: stub yanıt yok; fixture credential stdin'den, log'a yazılmaz. */
import assert from 'node:assert/strict';
import { CrxClient, CrxError, ErrorKind } from '../dist/index.js';
import { createPlayerClient } from '../dist/player.js';
import { generateTypes, schemaSha256 } from '../dist/codegen.js';
import { stringifyJson } from '../dist/json.js';
import { readFile } from 'node:fs/promises';
const support=JSON.parse(await readFile(new URL('../contract/support.json',import.meta.url),'utf8'));
let checks=0;
let stage="setup";
const ok=(value)=>{assert.ok(value);checks++;};
const status=async(promise,expected)=>{
  await assert.rejects(promise,(error)=>error instanceof CrxError&&error.kind===ErrorKind.Http&&error.status===expected);checks++;
};
/** Node'da cookie jar yok: SDK'nın `credentials: include` beklediği tarayıcı davranışını (ad=değer) taklit eder. */
function jarFetch() {
  const jar=new Map();
  return async(input,init={})=>{
    const headers=new Headers(init.headers);
    if(jar.size)headers.set('cookie',[...jar].map(([k,v])=>k+'='+v).join('; '));
    const response=await fetch(input,{...init,headers});
    for(const line of response.headers.getSetCookie()){
      const [pair,...attributes]=line.split(';');const at=pair.indexOf('=');const name=pair.slice(0,at).trim(),value=pair.slice(at+1).trim();
      if(value===''||attributes.some((a)=>/^\s*max-age=0\s*$/i.test(a)))jar.delete(name);else jar.set(name,value);
    }
    return response;
  };
}
/** Hata türü + durum + (varsa) operasyon/neden; parola/token bu çıktıya girmez. */
let seen=null;
const rejects=async(promise,kind,status,operation,reason)=>{
  await assert.rejects(promise,(error)=>{
    seen=error instanceof CrxError?{kind:error.kind,status:error.status,operation:error.operation,reason:error.reason}:'not_crx_error';
    return error instanceof CrxError&&error.kind===kind&&error.status===status&&error.operation===operation&&(reason===undefined||error.reason===reason);
  });checks++;
};
async function emailScenario(config) {
  const {email:c,baseUrl,environmentId}=config;
  const make=()=>createPlayerClient({baseUrl,environmentId,fetch:jarFetch()}).session;
  if(config.phase==='email-a') {
    stage='guest-upgrade';
    const guest=make();
    const g=await guest.signInGuest();ok(g.status==='authenticated'&&g.isGuest===true);
    const up=await guest.upgradeGuest({email:c.email,password:c.p1,displayName:'SDK Email'});
    ok(up.playerId===g.playerId&&up.sessionId!==g.sessionId&&up.isGuest===false);
    const kept=await guest.restore();ok(kept.status==='authenticated'&&kept.playerId===g.playerId&&kept.isGuest===false&&kept.email===c.email);
    stage='sign-up';
    const fresh=make();
    const su=await fresh.signUpEmail({email:c.second,password:c.p2,displayName:'SDK Two'});
    ok(su.status==='authenticated'&&su.isGuest!==true&&su.playerId!==g.playerId);
    stage='sign-up-errors';
    await rejects(make().signUpEmail({email:c.email,password:c.p3,displayName:'Dup'}),ErrorKind.Http,409,'sign_up_email');
    await rejects(make().signUpEmail({email:c.weak_target,password:'kisa',displayName:'Weak'}),ErrorKind.Http,400,'sign_up_email');
    const dupGuest=make();const dg=await dupGuest.signInGuest();
    await rejects(dupGuest.upgradeGuest({email:c.email,password:c.p3,displayName:'Dup'}),ErrorKind.Http,409,'upgrade_guest');
    seen={state:dupGuest.state.status,sameUser:dupGuest.state.playerId===dg.playerId,guest:dupGuest.state.isGuest};
    ok(dupGuest.state.status==='authenticated'&&dupGuest.state.playerId===dg.playerId&&dupGuest.state.isGuest===true);
    stage='sign-in';
    const player=make();
    const si=await player.signInEmail({email:c.email,password:c.p1});
    ok(si.status==='authenticated'&&si.playerId===g.playerId&&si.isGuest!==true);
    await rejects(make().signInEmail({email:c.email,password:c.wrong}),ErrorKind.Auth,403,'sign_in_email');
    await rejects(make().signInEmail({email:c.unknown,password:c.wrong}),ErrorKind.Auth,403,'sign_in_email');
    stage='change-password';
    await rejects(player.changePassword({currentPassword:c.wrong,newPassword:c.p3}),ErrorKind.Http,403,'change_password','current_password_rejected');
    ok(player.state.status==='authenticated');
    await rejects(player.changePassword({currentPassword:c.p1,newPassword:'kisa'}),ErrorKind.Http,400,'change_password');
    ok(player.state.status==='authenticated');
    const out=await player.changePassword({currentPassword:c.p1,newPassword:c.p3});
    assert.equal(out.status,'signedOut');checks++;ok(player.state.status==='signedOut');
    await rejects(make().signInEmail({email:c.email,password:c.p1}),ErrorKind.Auth,403,'sign_in_email');
    const again=await make().signInEmail({email:c.email,password:c.p3});ok(again.playerId===g.playerId);
    stage='request-reset';
    const anon=make();
    assert.equal(await anon.requestPasswordReset({email:c.email}),undefined);checks++;
    assert.equal(await anon.requestPasswordReset({email:c.unknown}),undefined);checks++;
    ok(anon.state.status==='signedOut');
    return {status:'PASS',checks};
  }
  stage='reset-password';
  const anon=make();
  await rejects(anon.resetPassword({token:c.token,newPassword:'kisa'}),ErrorKind.Http,400,'reset_password');
  await rejects(anon.resetPassword({token:'0'.repeat(64),newPassword:c.p4}),ErrorKind.Http,403,'reset_password','reset_token_rejected');
  assert.equal(await anon.resetPassword({token:c.token,newPassword:c.p4}),undefined);checks++;
  await rejects(make().signInEmail({email:c.email,password:c.p3}),ErrorKind.Auth,403,'sign_in_email');
  const back=await make().signInEmail({email:c.email,password:c.p4});ok(back.status==='authenticated');
  await rejects(anon.resetPassword({token:c.token,newPassword:c.p3}),ErrorKind.Http,403,'reset_password','reset_token_rejected');
  return {status:'PASS',checks};
}
async function scenario(config) {
  if(config.phase==='email-a'||config.phase==='email-b')return emailScenario(config);
  stage=config.phase==='restart'?'restart':'main';
  const baseUrl=config.baseUrl;
  const address=new URL(baseUrl);
  assert.equal(address.protocol,'http:');assert.equal(address.hostname,'127.0.0.1');
  const server=new CrxClient({baseUrl,apiKey:config.server});
  const client=new CrxClient({baseUrl,apiKey:config.client});
  if(config.phase==='restart') {
    const state=config.state;
    const read=await server.getCharacter({path:{id:state.id}});
    ok(read.version===BigInt(state.version));ok(read.state.attributes.strength===9007199254740993n);
    const replay=await server.executeCommand({path:{id:state.id},body:{type:'set_attribute',key:'strength',value:9007199254740993n},headers:{'Idempotency-Key':state.restartKey}});
    ok(replay.replayed);ok(replay.version===BigInt(state.version));
    await server.deleteCharacter({path:{id:state.id}});await status(server.getCharacter({path:{id:state.id}}),404);
    return {status:'PASS',checks};
  }
  const covered=new Set();
  const call=async(name,input)=>{stage=name;const result=await server[name](input);covered.add(name);return result;};
  const suffix=crypto.randomUUID().replaceAll('-','');
  const trait='sdk_trait_'+suffix, definition='sdk_hero_'+suffix, curve='sdk_xp_'+suffix;
  await call('createTrait',{body:{key:trait,attributes:{strength:{type:'int',default:10n,min:0n,max:(1n<<63n)-1n}},resources:{hp:{type:'int',default:100n}}}});
  await call('upsertLevelCurve',{body:{key:curve,curve:{type:'table',thresholds:[0n,10n,100n,1000n]}}});
  const xp=await call('getLevelCurve',{path:{key:curve}});ok(xp.curve.type==='table');ok(xp.curve.thresholds[1]===10n);
  await call('createDefinition',{body:{key:definition,traits:[trait],progression:{curve,never_delevel:true},creation:{mode:'defaults'}}});
  const resolved=await call('getDefinition',{path:{key:definition}});
  const definitionJson=stringifyJson(resolved);
  const generated=generateTypes({definitionJson,expectedVersion:resolved.current_version,expectedSchemaSha256:schemaSha256(resolved)});
  ok(generated.source.includes('readonly "strength": bigint;'));
  const character=await call('createCharacter',{body:{definition,custom:{large:9007199254740993n}}});
  const id=character.id;
  const second=await call('createCharacter',{body:{definition}});
  const read=await call('getCharacter',{path:{id}});ok(read.state.custom.large===9007199254740993n);
  const listed=await call('listCharacters',{query:{definition,limit:1}});ok(listed.items.length===1);ok(listed.next_cursor!==null);
  const all=[];for await(const item of server.iterateListCharacters({query:{definition,limit:1}}))all.push(item.id);
  ok(all.length===2&&new Set(all).size===2);
  await status(new CrxClient({baseUrl,apiKey:crypto.randomUUID()}).getCharacter({path:{id}}),401);
  await status(new CrxClient({baseUrl,apiKey:config.session}).getCharacter({path:{id}}),401);
  await status(new CrxClient({baseUrl,apiKey:config.other}).getCharacter({path:{id}}),404);
  await status(client.executeCommand({path:{id},body:{type:'set_attribute',key:'strength',value:20n}}),403);
  const flagKey='sdk_flag_'+suffix;
  const flag=await client.executeCommand({path:{id},body:{type:'set_flag',key:'tutorial',value:true},headers:{'Idempotency-Key':flagKey}});
  ok(flag.state.flags.tutorial===true);
  const replay=await client.executeCommand({path:{id},body:{type:'set_flag',key:'tutorial',value:true},headers:{'Idempotency-Key':flagKey}});
  ok(replay.replayed&&replay.version===flag.version);
  await status(client.executeCommand({path:{id},body:{type:'set_flag',key:'tutorial',value:false},headers:{'Idempotency-Key':flagKey}}),422);
  const command=async(body,headers={})=>call('executeCommand',{path:{id},body,headers:{'Idempotency-Key':crypto.randomUUID(),...headers}});
  const set=await command({type:'set_attribute',key:'strength',value:9007199254740993n});ok(set.state.attributes.strength===9007199254740993n);
  await status(server.executeCommand({path:{id},body:{type:'set_flag',key:'conflict',value:true},headers:{'If-Match':'0'}}),409);
  const resource=await command({type:'add_resource',key:'hp',delta:5n});ok(resource.state.resources.hp===105n);
  await command({type:'add_modifier',stat:'strength',operation:'flat_add',value:10n,source_kind:'buff',source_id:'sdk'});
  const stats=await call('getCharacterStats',{path:{id}});ok(stats.effective.strength===9007199254741003n);
  await command({type:'remove_modifier',source_kind:'buff',source_id:'sdk'});
  const level=await command({type:'add_xp',amount:15n});ok(level.state.progression.level===2);
  let lost=0;const beforeLoss=await server.getCharacter({path:{id}});
  const losing=new CrxClient({baseUrl,apiKey:config.server,fetch:async(...args)=>{
    const response=await fetch(...args);lost++;if(lost===1){await response.arrayBuffer();throw new Error('intentional lost response');}return response;
  }});
  const loss=await losing.executeCommand({path:{id},body:{type:'set_flag',key:'lost_response',value:true},headers:{'Idempotency-Key':'lost-'+suffix}});
  ok(lost===2&&loss.replayed&&loss.version===beforeLoss.version+1n);
  // Create version=0 geçerli rollback hedefi değildir; ilk committed command'a dön.
  await status(command({type:'rollback',to_version:0n}),400);
  ok(flag.version>0n&&flag.version<loss.version);
  const rolled=await command({type:'rollback',to_version:flag.version});
  ok(rolled.version===loss.version+1n&&rolled.state.attributes.strength===flag.state.attributes.strength);
  ok(rolled.state.resources.hp===flag.state.resources.hp);
  const events=await call('listCharacterEvents',{path:{id},query:{limit:1}});ok(events.items.length===1&&typeof events.items[0].seq==='bigint');
  const history=[];for await(const event of server.iterateListCharacterEvents({path:{id},query:{limit:2}}))history.push(event.seq);
  ok(history.length>5&&new Set(history).size===history.length);
  const timeline=await call('getCharacterTimeline',{path:{id},query:{limit:2}});ok(timeline.items.length>0);
  const past=await call('getCharacterStateAt',{path:{id},query:{at:String(Date.now())}});ok(past.id===id&&typeof past.base_seq==='bigint');
  const rule='sdk_rule_'+suffix;
  await call('createRule',{body:{key:rule,trigger_type:'attribute_set',condition:'true',actions:[{type:'set_flag',key:'rule_hit',value:true}]}});
  const ruleVersion=await call('getRule',{path:{key:rule}});ok(ruleVersion.actions[0].type==='set_flag');
  const rules=await call('listRules',{query:{limit:200}});ok(rules.items.some((item)=>item.key===rule));
  await call('disableRule',{path:{key:rule}});await call('enableRule',{path:{key:rule}});
  const dry=await call('dryRunRule',{body:{character_id:id,condition:'true',actions:[{type:'set_flag',key:'dry_flag',value:true}]}});
  ok(dry.condition_result===true&&typeof dry.node_cost==='bigint');
  const ruled=await command({type:'set_attribute',key:'strength',value:20n});ok(ruled.state.flags.rule_hit===true);
  await call('deleteRule',{path:{key:rule}});await status(server.getRule({path:{key:rule}}),404);
  // Salt registration: worker başlatılmaz, dış webhook'a gönderim yapılmaz.
  const webhook=await call('createWebhook',{body:{url:'https://8.8.8.8/sdk/'+suffix,event_types:['flag_set']}});
  ok(typeof webhook.secret==='string'&&webhook.secret.length>0);
  const hook=await call('getWebhook',{path:{id:webhook.id}});ok(!Object.hasOwn(hook,'secret'));
  const hooks=await call('listWebhooks',{query:{limit:1}});ok(hooks.items.length===1&&!Object.hasOwn(hooks.items[0],'secret'));
  await status(client.listWebhooks(),403);
  await call('deleteWebhook',{path:{id:webhook.id}});await status(server.getWebhook({path:{id:webhook.id}}),404);

  const clanFixture=config.clan;
  ok(clanFixture&&typeof clanFixture.leader==='string'&&typeof clanFixture.invited==='string'&&typeof clanFixture.applicant==='string'&&typeof clanFixture.currency==='string');
  const clanHeaders=()=>({'Idempotency-Key':crypto.randomUUID()});
  const defaultClanSettings=await call('getClanSettings',{});
  ok(defaultClanSettings.settings.level_curve_key==='clan'&&defaultClanSettings.settings.request_ttl_seconds===604800n);
  const clanSettings=await call('updateClanSettings',{body:{max_members:8,request_ttl_seconds:3600n,officer_can_withdraw:true,level_curve_key:curve},headers:clanHeaders()});
  ok(clanSettings.type==='settings'&&clanSettings.settings.level_curve_key===curve&&clanSettings.settings.max_members===8);
  const createdClan=await call('createClan',{body:{leader_player_id:clanFixture.leader,name:'  SDK   Runtime Guild  ',tag:'sdk1'},headers:clanHeaders()});
  ok(createdClan.type==='clan'&&!createdClan.replayed&&createdClan.clan.name==='SDK Runtime Guild'&&createdClan.clan.tag==='SDK1');
  const clanId=createdClan.clan.id;
  const clans=await call('listClans',{});ok(clans.clans.some((item)=>item.id===clanId));
  const clanRead=await call('getClan',{path:{clan_id:clanId}});ok(clanRead.clan.id===clanId&&clanRead.clan.members.length===1);
  const renamedClan=await call('updateClan',{path:{clan_id:clanId},body:{actor_player_id:clanFixture.leader,name:'SDK Runtime Guard',tag:'sdkr'},headers:clanHeaders()});
  ok(renamedClan.type==='clan'&&renamedClan.clan.name==='SDK Runtime Guard'&&renamedClan.clan.tag==='SDKR');
  const invite=await call('createClanInvite',{path:{clan_id:clanId},body:{inviter_player_id:clanFixture.leader,invitee_player_id:clanFixture.invited},headers:clanHeaders()});
  ok(invite.type==='invite'&&invite.invite.state==='pending');
  const inviteRead=await call('getClanInvite',{path:{invite_id:invite.invite.id}});ok(inviteRead.invite.id===invite.invite.id&&inviteRead.invite.state==='pending');
  const inviteAccepted=await call('respondClanInvite',{path:{invite_id:invite.invite.id},body:{actor_player_id:clanFixture.invited,decision:'accept'},headers:clanHeaders()});
  ok(inviteAccepted.type==='clan'&&inviteAccepted.clan.members.some((member)=>member.player_id===clanFixture.invited&&member.left_at_ms===null));
  const application=await call('createClanApplication',{path:{clan_id:clanId},body:{applicant_player_id:clanFixture.applicant},headers:clanHeaders()});
  ok(application.type==='application'&&application.application.state==='pending');
  const applicationRead=await call('getClanApplication',{path:{application_id:application.application.id}});ok(applicationRead.application.id===application.application.id&&applicationRead.application.state==='pending');
  const applicationAccepted=await call('resolveClanApplication',{path:{application_id:application.application.id},body:{actor_player_id:clanFixture.leader,decision:'accept'},headers:clanHeaders()});
  ok(applicationAccepted.type==='clan'&&applicationAccepted.clan.members.some((member)=>member.player_id===clanFixture.applicant&&member.left_at_ms===null));
  const promoted=await call('setClanMemberRole',{path:{clan_id:clanId},body:{actor_player_id:clanFixture.leader,target_player_id:clanFixture.invited,role:'officer'},headers:clanHeaders()});
  ok(promoted.type==='clan'&&promoted.clan.members.some((member)=>member.player_id===clanFixture.invited&&member.role==='officer'));
  const deposited=await call('depositClanTreasury',{path:{clan_id:clanId},body:{actor_player_id:clanFixture.leader,currency_id:clanFixture.currency,amount:40n},headers:clanHeaders()});
  ok(deposited.type==='treasury'&&deposited.treasury.kind==='deposit'&&deposited.treasury.player_balance===960n&&deposited.treasury.clan_balance===40n);
  const withdrawn=await call('withdrawClanTreasury',{path:{clan_id:clanId},body:{actor_player_id:clanFixture.leader,currency_id:clanFixture.currency,amount:40n},headers:clanHeaders()});
  ok(withdrawn.type==='treasury'&&withdrawn.treasury.kind==='withdraw'&&withdrawn.treasury.player_balance===1000n&&withdrawn.treasury.clan_balance===0n);
  const clanXp=await call('addClanXp',{path:{clan_id:clanId},body:{amount:15n},headers:clanHeaders()});
  ok(clanXp.type==='xp'&&clanXp.xp.curve_key===curve&&clanXp.xp.new_xp===15n&&clanXp.xp.new_effective_level===2);
  const transferred=await call('transferClanLeadership',{path:{clan_id:clanId},body:{actor_player_id:clanFixture.leader,target_player_id:clanFixture.invited},headers:clanHeaders()});
  ok(transferred.type==='clan'&&transferred.clan.leader_player_id===clanFixture.invited);
  const kicked=await call('kickClanMember',{path:{clan_id:clanId},body:{actor_player_id:clanFixture.leader,target_player_id:clanFixture.applicant},headers:clanHeaders()});
  ok(kicked.type==='clan'&&kicked.clan.members.some((member)=>member.player_id===clanFixture.applicant&&member.left_at_ms!==null));
  const left=await call('leaveClan',{path:{clan_id:clanId},body:{actor_player_id:clanFixture.leader},headers:clanHeaders()});
  ok(left.type==='clan'&&left.clan.members.some((member)=>member.player_id===clanFixture.leader&&member.left_at_ms!==null));
  const disbanded=await call('disbandClan',{path:{clan_id:clanId},body:{actor_player_id:clanFixture.invited},headers:clanHeaders()});
  ok(disbanded.type==='clan'&&disbanded.clan.state==='disbanded');

  await call('deleteCharacter',{path:{id:second.id}});await status(server.getCharacter({path:{id:second.id}}),404);
  const restartKey='sdk_restart_'+suffix;
  const final=await command({type:'set_attribute',key:'strength',value:9007199254740993n},{'Idempotency-Key':restartKey});
  stage='coverage';assert.deepEqual([...covered].sort(),support.operations.map((op)=>op.operationId).sort());checks++;
  return {status:'PASS',checks,covered:[...covered].sort(),state:{id,restartKey,version:final.version.toString()}};
}
try {
  let raw='';for await(const chunk of process.stdin){raw+=chunk;if(raw.length>65536)throw Error('input size');}
  const result=await scenario(JSON.parse(raw));process.stdout.write(JSON.stringify(result)+'\n');
} catch(error) {
  process.stderr.write(JSON.stringify({status:'FAIL',checks,stage,kind:error instanceof CrxError?error.kind:'assertion',httpStatus:error instanceof CrxError?error.status:null,lastRejection:seen,assertion:error instanceof assert.AssertionError?String(error.message).slice(0,200):null,errorName:error?.name??null,errorMessage:error instanceof CrxError?null:String(error?.message).slice(0,200)})+'\n');process.exitCode=1;
}
