import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, stat, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { decodeModel, CrxError, ErrorKind } from '../dist/index.js';
import { generatePluginBinding, generateTypes, schemaSha256 } from '../dist/codegen.js';
import { createPluginBinding } from '../dist/plugin.js';
import { canonicalJson } from '../dist/json.js';

const definition={key:'hero',current_version:1,resolved:{attributes:{strength:{type:'int',default:10,min:null,max:null},name:{type:'string',default:null,min:null,max:null},'__proto__x':{type:'list',default:null,min:null,max:null}},resources:{hp:{type:'int',default:100,max_expr:null,regen_per_minute:null,on_zero:null}},derived:{power:{expr:'attributes.strength'}}}};
const opts=(data=definition)=>{
  const definitionJson=JSON.stringify(data);
  return {definitionJson,expectedVersion:1n,expectedSchemaSha256:schemaSha256(decodeModel('DefinitionResponse',definitionJson))};
};
const fail=(fn)=>assert.throws(fn,(error)=>error instanceof CrxError && error.kind===ErrorKind.Codegen);
test('pinli deterministik tip üretimi ve int command anahtarları',()=>{
  const a=generateTypes(opts()); const b=generateTypes(opts()); assert.deepEqual(a,b);
  assert.ok(a.source.includes('readonly "strength": bigint;')); assert.ok(a.source.includes('readonly "hp": bigint;'));
  assert.ok(a.source.includes('readonly "__proto__x": JsonValue;')); assert.ok(a.source.includes('export type AttributeKey = "strength";'));
  fail(()=>generateTypes({...opts(),expectedVersion:2n}));
  fail(()=>generateTypes({...opts(),expectedSchemaSha256:'0'.repeat(64)}));
  fail(()=>generateTypes({...opts(),expectedVersion:1}));
});
test('key order pin stability including numeric-looking keys',()=>{
  assert.equal(canonicalJson({'2':2n,'10':10n,'1':1n}),'{'+'"1":1,"10":10,"2":2}');
  const b=structuredClone(definition);
  b.resolved.attributes=Object.fromEntries(Object.entries(b.resolved.attributes).reverse());
  assert.equal(generateTypes(opts()).source,generateTypes(opts(b)).source);
});
test('hostile keys escaped, unknown field type red',()=>{
  const data=structuredClone(definition);const hostile='x"; globalThis.pwned=true; //\n\u2028';
  data.resolved.attributes[hostile]={type:'bool',default:false,min:null,max:null};
  data.resolved.attributes['__proto__']=undefined;
  // __proto__ is an own JSON property, not a JS object-literal setter.
  const raw=JSON.stringify(data).replace('"attributes":{','"attributes":{"__proto__":{"type":"map","default":null,"min":null,"max":null},');
  const config={definitionJson:raw,expectedVersion:1n,expectedSchemaSha256:schemaSha256(decodeModel('DefinitionResponse',raw))};
  const out=generateTypes(config).source;
  assert.ok(!out.includes(hostile)); assert.ok(out.includes('readonly "__proto__": JsonValue;'));
  data.resolved.attributes.strength.type='float';fail(()=>generateTypes({...opts(),definitionJson:JSON.stringify(data)}));
});
test('CLI create-only/check/no overwrite/symlink/fifo/bad-args safety',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'crx-types-'));
  try {
    const input=join(dir,'definition.json'); const output=join(dir,'hero.ts');
    const config=opts();await writeFile(input,config.definitionJson);
    const base=[new URL('../dist/cli.js',import.meta.url).pathname,'types','generate','--input',input,'--version','1','--schema-sha256',config.expectedSchemaSha256,'--output',output];
    const run=(args=base)=>spawnSync(process.execPath,args,{encoding:'utf8',timeout:10000});
    assert.equal(run().status,0);assert.equal(await readFile(output,'utf8'),generateTypes(config).source);
    const before=await stat(output);assert.equal(run([...base,'--check']).status,0);
    assert.equal((await stat(output)).mtimeMs,before.mtimeMs);
    assert.notEqual(run().status,0);assert.equal(await readFile(output,'utf8'),generateTypes(config).source);
    await writeFile(output,'// altered');assert.notEqual(run([...base,'--check']).status,0);assert.equal(await readFile(output,'utf8'),'// altered');
    const target=join(dir,'target.ts');await writeFile(target,'do not touch');
    const link=join(dir,'link.ts');await symlink(target,link);const linked=[...base];linked[linked.length-1]=link;
    assert.notEqual(run(linked).status,0);assert.notEqual(run([...linked,'--check']).status,0);assert.equal(await readFile(target,'utf8'),'do not touch');
    for(const extra of [['--latest'],['--version','1'],['--url','https://example.com']]) assert.notEqual(run([...base,...extra]).status,0);
    const missing=[...base];missing[missing.indexOf('--input')+1]=join(dir,'SECRET_MARKER');
    const error=run(missing);assert.notEqual(error.status,0);assert.ok(!error.stderr.includes('SECRET_MARKER'));
    const fifo=join(dir,'input-fifo');assert.equal(spawnSync('mkfifo',[fifo]).status,0);
    const fifoArgs=[...base];fifoArgs[fifoArgs.indexOf('--input')+1]=fifo;
    const fifoResult=run(fifoArgs);assert.equal(fifoResult.status,1);assert.equal(fifoResult.signal,null);
    const badUtf8=join(dir,'invalid-utf8.json');await writeFile(badUtf8,Buffer.from([0xff,0xfe]));
    const badArgs=[...base];badArgs[badArgs.indexOf('--input')+1]=badUtf8;assert.equal(run(badArgs).status,1);
    const parent=join(dir,'real');await mkdir(parent);await symlink(parent,join(dir,'parent-link'));
    const parentArgs=[...base];parentArgs[parentArgs.length-1]=join(dir,'parent-link','x.ts');assert.notEqual(run(parentArgs).status,0);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('üretilen hostile-key TS gerçekten derlenir; yanlış alan/sayı tipleri kırmızıdır',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'crx-generated-compile-'));
  try {
    const data=structuredClone(definition);
    for(const key of ['default','class','a-b','a_b','x"; globalThis.pwned=true; //\n\u2028']) data.resolved.attributes[key]={type:'bool',default:false,min:null,max:null};
    const raw=JSON.stringify(data).replace('"attributes":{','"attributes":{"__proto__":{"type":"map","default":null,"min":null,"max":null},');
    const config={definitionJson:raw,expectedVersion:1n,expectedSchemaSha256:schemaSha256(decodeModel('DefinitionResponse',raw))};
    await writeFile(join(dir,'hero.ts'),generateTypes(config).source);
    await writeFile(join(dir,'package.json'),JSON.stringify({type:'module'}));
    await writeFile(join(dir,'use.ts'),[
      'import type { AttributeKey, ResourceKey, DefinitionCommand } from "./hero.js";',
      'const key: AttributeKey = "strength"; void key;',
      'const resource: ResourceKey = "hp"; void resource;',
      'const command: DefinitionCommand = {type:"set_attribute",key:"strength",value:1n}; void command;',
      '// @ts-expect-error string alan set_attribute int anahtarı değildir',
      'const wrongKey: AttributeKey = "name"; void wrongKey;',
      '// @ts-expect-error bigint yerine number reddedilir',
      'const wrongNumber: DefinitionCommand = {type:"set_attribute",key:"strength",value:1}; void wrongNumber;',
    ].join('\n'));
    await writeFile(join(dir,'tsconfig.json'),JSON.stringify({compilerOptions:{strict:true,noEmit:true,noUnusedLocals:true,target:'ES2022',module:'NodeNext',moduleResolution:'NodeNext',types:[],paths:{'@ferdiunal/open-play-ts':[new URL('../dist/index.d.ts',import.meta.url).pathname]}},files:['hero.ts','use.ts']}));
    const build=spawnSync(process.execPath,[new URL('../node_modules/typescript/bin/tsc',import.meta.url).pathname,'-p',join(dir,'tsconfig.json')],{encoding:'utf8',timeout:30000});
    assert.equal(build.status,0,build.stdout+build.stderr);
    assert.equal(globalThis.pwned,undefined);
  } finally {await rm(dir,{recursive:true,force:true});}
});

const pluginHash='c'.repeat(64);
const pluginArtifact=()=>({
  pluginId:'generic-fixture',version:1,schemaSha256:pluginHash,protocolVersion:1,codecProfile:'plugin-v1-decimal-int64',
  schemas:{
    Input:{type:'object',properties:{x:{type:'integer',format:'uint32',minimum:0,maximum:4294967295}},required:['x'],additionalProperties:false},
    State:{type:'object',properties:{value:{type:'integer',format:'int64',minimum:'0',maximum:'9223372036854775807'}},required:['value'],additionalProperties:false},
    Event:{type:'object',properties:{name:{type:'string',minLength:1}},required:['name'],additionalProperties:false},
  },
  queries:{
    getState:{name:'getState',kind:'query',path:'/v1/generic-fixture/state',method:'GET',requestSchema:'Input',responseSchema:'State',schemaVersion:1,retry:'read',journal:'none',access:'public',requestMessageType:'generic-fixture.query.get-state.request',responseMessageType:'generic-fixture.query.get-state.response',idempotencyRequired:false},
    getPrivateState:{name:'getPrivateState',kind:'query',path:'/v1/generic-fixture/private-state',method:'GET',requestSchema:'Input',responseSchema:'State',schemaVersion:1,retry:'read',journal:'none',access:'player',requestMessageType:'generic-fixture.query.get-private-state.request',responseMessageType:'generic-fixture.query.get-private-state.response',idempotencyRequired:false},
  },
  commands:{
    setState:{name:'setState',kind:'command',path:'/v1/generic-fixture/state',method:'POST',requestSchema:'Input',responseSchema:'State',schemaVersion:1,retry:'same-key-command',journal:'full',requestMessageType:'generic-fixture.command.set-state.request',responseMessageType:'generic-fixture.command.set-state.response',idempotencyRequired:true,receiptRetentionSeconds:86400},
    provisionState:{name:'provisionState',kind:'command',path:'/v1/generic-fixture/provision',method:'POST',requestSchema:'Input',responseSchema:'State',schemaVersion:1,retry:'same-key-command',journal:'full',access:'server',requestMessageType:'generic-fixture.command.provision-state.request',responseMessageType:'generic-fixture.command.provision-state.response',idempotencyRequired:true,receiptRetentionSeconds:86400},
  },
  modules:{drive:{moduleId:'generic-fixture.drive',input:{messageType:'generic-fixture.drive.input',schema:'Input',schemaVersion:1,delivery:'strict_input',maxBytes:4096},state:{messageType:'generic-fixture.drive.state',schema:'State',schemaVersion:1,delivery:'latest_state',maxBytes:65536},events:{changed:{messageType:'generic-fixture.drive.changed',schema:'Event',schemaVersion:1,delivery:'best_effort_signal'}},signals:{horn:{messageType:'generic-fixture.drive.horn',schema:'Event',schemaVersion:1,delivery:'best_effort_signal'}},authorityMode:'server_authoritative',deliveryClass:'ephemeral_snapshot',interestPolicy:'authorized_scene',stateTtlMs:30000,sequencePolicy:'strict'}},
});

test('plugin codegen pin/ref/keyword ve identifier reddini fail-closed yapar',()=>{
  const raw=()=>JSON.stringify(pluginArtifact());
  const failPlugin=(artifact=pluginArtifact(),hash=pluginHash)=>assert.throws(()=>generatePluginBinding({artifactJson:JSON.stringify(artifact),expectedSchemaSha256:hash}),error=>error instanceof CrxError&&error.kind===ErrorKind.Codegen);
  failPlugin(pluginArtifact(),'d'.repeat(64));
  const dangling=pluginArtifact();dangling.schemas.MissingRef={$ref:'#/components/schemas/NotPresent'};failPlugin(dangling);
  const unsupported=pluginArtifact();unsupported.schemas.Input['unevaluatedProperties']=false;failPlugin(unsupported);
  const hostile=pluginArtifact();hostile.schemas['a-b']={type:'boolean'};hostile.schemas.a_b={type:'boolean'};failPlugin(hostile);
  const queryResult=pluginArtifact();queryResult.queries.getState.resultPath='/v1/generic-fixture/state/result';failPlugin(queryResult);
  const output=generatePluginBinding({artifactJson:raw(),expectedSchemaSha256:pluginHash});
  assert.equal(output.pluginId,'generic-fixture');assert.equal(output.schemaSha256,pluginHash);
  assert.match(output.source,/readonly "getState": PluginQueryDefinition<[^;]+> & \{ readonly access: "public" \}/);
  assert.match(output.source,/readonly "getPrivateState": PluginQueryDefinition<[^;]+> & \{ readonly access: "player" \}/);
  assert.match(output.source,/readonly "provisionState": PluginCommandDefinition<[^;]+> & \{ readonly access: "server" \}/);
  assert.match(output.source,/PluginMessageDescriptor<SchemaInput, "generic-fixture", "generic-fixture\.drive", "generic-fixture\.drive\.input">/);
  assert.match(output.source,/readonly "changed": PluginMessageDescriptor<SchemaEvent, "generic-fixture", "generic-fixture\.drive", "generic-fixture\.drive\.changed">/);
  assert.match(output.source,/readonly "horn": PluginMessageDescriptor<SchemaEvent, "generic-fixture", "generic-fixture\.drive", "generic-fixture\.drive\.horn">/);
  assert.doesNotMatch(output.source,/TypedPluginModule<SchemaInput, SchemaState, JsonValue, JsonValue>/);
});

test('generated plugin binding gerçek tsc ile typed input/event ve command/query map derler',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'crx-plugin-generated-'));
  try {
    const generated=generatePluginBinding({artifactJson:JSON.stringify(pluginArtifact()),expectedSchemaSha256:pluginHash});
    await writeFile(join(dir,'fixture.ts'),generated.source);
    await writeFile(join(dir,'use.ts'),[
      'import { binding, type Modules } from "./fixture.js";',
      'import type { PublicBoundQueryMap } from "@ferdiunal/open-play-ts/player";',
      'declare const publicQueries: PublicBoundQueryMap<import("./fixture.js").Queries>;',
      'void publicQueries.getState({x: 1});',
      '// @ts-expect-error private query is not part of the public query map',
      'void publicQueries.getPrivateState({x: 1});',
      'import type { RealtimeSubscription } from "@ferdiunal/open-play-ts/realtime";',
      'declare const scene: RealtimeSubscription<Modules["drive"]>;',
      'scene.input.send({x: 1});',
      'scene.input.send(binding.modules.drive.input, {x: 1});',
      'scene.on(binding.modules.drive.events.changed, (payload) => { const name: string = payload.name; void name; });',
      'scene.signal.send(binding.modules.drive.signals.horn, {name: "horn"});',
      '// @ts-expect-error uint32 input is not a string',
      'scene.input.send({x: "wrong"});',
      '// @ts-expect-error event payload is not bigint',
      'scene.on(binding.modules.drive.events.changed, (payload) => { const value: bigint = payload.name; void value; });',
      '// @ts-expect-error signal payload is schema-checked',
      'scene.signal.send(binding.modules.drive.signals.horn, {name: 1});',
    ].join('\n'));
    const sdkRoot=new URL('../dist/',import.meta.url).pathname;
    await writeFile(join(dir,'tsconfig.json'),JSON.stringify({compilerOptions:{strict:true,noEmit:true,noUnusedLocals:true,target:'ES2022',module:'NodeNext',moduleResolution:'NodeNext',types:[],baseUrl:dir,paths:{'@ferdiunal/open-play-ts':[sdkRoot+'index.d.ts'],'@ferdiunal/open-play-ts/player':[sdkRoot+'player.d.ts'],'@ferdiunal/open-play-ts/realtime':[sdkRoot+'realtime.d.ts']}},files:['fixture.ts','use.ts']}));
    const build=spawnSync(process.execPath,[new URL('../node_modules/typescript/bin/tsc',import.meta.url).pathname,'-p',join(dir,'tsconfig.json')],{encoding:'utf8',timeout:30000});
    assert.equal(build.status,0,build.stdout+build.stderr);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('plugin CLI create-only/check mevcut dosyayı ezmeden pin uygular',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'crx-plugin-cli-'));
  try {
    const input=join(dir,'artifact.json');const output=join(dir,'fixture.ts');
    const artifact=pluginArtifact();await writeFile(input,JSON.stringify(artifact));
    const base=[new URL('../dist/cli.js',import.meta.url).pathname,'plugins','generate','--input',input,'--schema-sha256',pluginHash,'--output',output];
    const run=(args=base)=>spawnSync(process.execPath,args,{encoding:'utf8',timeout:10000});
    assert.equal(run().status,0);assert.equal(await readFile(output,'utf8'),generatePluginBinding({artifactJson:JSON.stringify(artifact),expectedSchemaSha256:pluginHash}).source);
    assert.equal(run([...base,'--check']).status,0);
    assert.notEqual(run().status,0);
    await writeFile(output,'altered');assert.notEqual(run([...base,'--check']).status,0);assert.equal(await readFile(output,'utf8'),'altered');
    assert.notEqual(run([...base,'--schema-sha256','e'.repeat(64)]).status,0);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('plugin codegen JSON-schema pattern: TS tipi string kalır, çalışma zamanı doğrulaması fail-closed',()=>{
  const sha=/^[0-9a-f]{64}$/.source;
  const art=()=>{const a=pluginArtifact();a.schemas.Digest={type:'string',pattern:sha,minLength:64,maxLength:64};a.schemas.Tagged={type:'object',properties:{digest:{$ref:'#/components/schemas/Digest'},color:{type:'string',pattern:'^#[0-9a-f]{6}$'}},required:['digest'],additionalProperties:false};return a;};
  const output=generatePluginBinding({artifactJson:JSON.stringify(art()),expectedSchemaSha256:pluginHash});
  assert.match(output.source,/export type SchemaDigest = string;/);
  assert.match(output.source,/"pattern":"\^\[0-9a-f\]\{64\}\$"/);
  const binding=createPluginBinding(art());
  const good='ab'.repeat(32);
  assert.deepEqual(binding.codec.decodeValue('Digest',good),good);
  assert.equal(JSON.stringify(binding.codec.decodeValue('Tagged',{digest:good,color:'#0a1b2c'})),JSON.stringify({digest:good,color:'#0a1b2c'}));
  const contract=(fn)=>assert.throws(fn,error=>error instanceof CrxError&&error.kind===ErrorKind.Contract);
  contract(()=>binding.codec.decodeValue('Digest','AB'.repeat(32)));
  contract(()=>binding.codec.decodeValue('Digest','ab'.repeat(32)+'\n'));
  contract(()=>binding.codec.decodeValue('Tagged',{digest:good,color:'#0A1B2C'}));
  contract(()=>binding.codec.encode('Digest','g'.repeat(64)));
  assert.equal(binding.codec.encode('Digest',good),good);
  for(let i=0;i<3;i++)assert.equal(binding.codec.decodeValue('Digest',good),good);
});

test('plugin codegen geçersiz veya string olmayan pattern üretimde Codegen hatasıdır',()=>{
  for(const pattern of ['(unclosed','[z-a]','\\p{NoSuchProperty}','',7,null,'a'.repeat(1025)]){
    const artifact=pluginArtifact();artifact.schemas.Bad={type:'string',pattern};
    assert.throws(()=>generatePluginBinding({artifactJson:JSON.stringify(artifact),expectedSchemaSha256:pluginHash}),error=>error instanceof CrxError&&error.kind===ErrorKind.Codegen,String(pattern));
    assert.throws(()=>createPluginBinding(artifact),error=>error instanceof CrxError&&error.kind===ErrorKind.Codegen,String(pattern));
  }
  const nonString=pluginArtifact();nonString.schemas.Bad={type:'integer',format:'uint32',minimum:0,maximum:1,pattern:'^1$'};
  assert.throws(()=>generatePluginBinding({artifactJson:JSON.stringify(nonString),expectedSchemaSha256:pluginHash}),error=>error instanceof CrxError&&error.kind===ErrorKind.Codegen);
});

test('SPEC-0225 T12: validateOperation deprecated içeren artifact\'ı kabul eder, bozuk işareti Codegen hatası sayar',()=>{
  const mark=(extra={})=>({since:'1.44.0',sinceUnixS:1793577600,replacement:'core Leaderboard — Günlük kazanç',...extra});
  const withMark=(deprecated)=>{const a=pluginArtifact();a.queries.getState.deprecated=deprecated;return a;};
  const binding=createPluginBinding(withMark(mark()));
  assert.deepEqual(binding.queries.getState.deprecated,mark());
  assert.equal(binding.queries.getPrivateState.deprecated,undefined);
  assert.doesNotThrow(()=>generatePluginBinding({artifactJson:JSON.stringify(withMark(mark())),expectedSchemaSha256:pluginHash}));
  for(const bad of [mark({replacement:''}),mark({replacement:'x'.repeat(201)}),mark({replacement:'satır\nsonu'}),mark({since:'v1'}),mark({sinceUnixS:1.5}),mark({sinceUnixS:'1793577600'}),mark({extra:true}),'metin',null]){
    assert.throws(()=>createPluginBinding(withMark(bad)),error=>error instanceof CrxError&&error.kind===ErrorKind.Codegen,JSON.stringify(bad));
  }
});

test('SPEC-0225 T14: deprecated işlem üyesine @deprecated JSDoc yazılır; işaretsizde çıktı bayt-aynıdır, */ kaçırılır',()=>{
  const gen=(artifact)=>generatePluginBinding({artifactJson:JSON.stringify(artifact),expectedSchemaSha256:pluginHash}).source;
  const baseline=gen(pluginArtifact());
  assert.ok(!baseline.includes('@deprecated'));
  const mark={since:'1.44.0',sinceUnixS:1793577600,replacement:'core Leaderboard — Günlük kazanç'};
  // `deprecated` anahtarı olmayan artifact ile açıkça `undefined` olan artifact aynı kaynağı üretir (bayt-aynı).
  const explicitUndefined=pluginArtifact();explicitUndefined.queries.getState.deprecated=undefined;
  assert.equal(gen(explicitUndefined),baseline);
  const marked=pluginArtifact();marked.queries.getState.deprecated=mark;marked.commands.setState.deprecated={...mark,replacement:'yeni komut'};
  const source=gen(marked);
  assert.match(source,/  \/\*\* @deprecated core Leaderboard — Günlük kazanç \*\/\n  readonly "getState": PluginQueryDefinition</);
  assert.match(source,/  \/\*\* @deprecated yeni komut \*\/\n  readonly "setState": PluginCommandDefinition</);
  assert.equal(source.split('@deprecated').length-1,2,'yalnız işaretli iki işlem');
  // Üretilen kaynak, JSDoc satırları ve artifact JSON'u HARİÇ, işaretsiz kaynakla aynıdır.
  const stripped=source.split('\n').filter((line)=>!line.includes('@deprecated')).join('\n');
  const baselineStripped=baseline.split('\n').join('\n');
  const pinLine=(text)=>text.split('\n').filter((line)=>!line.startsWith('export const pluginArtifact =')).join('\n');
  assert.equal(pinLine(stripped),pinLine(baselineStripped));
  // `*/` JSDoc'u erken kapatamaz: kaçırılır ve kaynak hâlâ tek yorum satırıdır.
  const hostile=pluginArtifact();hostile.queries.getState.deprecated=mark;hostile.queries.getState.deprecated={...mark,replacement:'x */ globalThis.pwned=true; /* y'};
  const hostileSource=gen(hostile);
  assert.ok(hostileSource.includes('  /** @deprecated x *\\/ globalThis.pwned=true; /* y */\n'));
  const docLine=hostileSource.split('\n').find((line)=>line.includes('@deprecated'));
  assert.equal(docLine.indexOf('*/'),docLine.length-2,'yorum satırın sonunda kapanır, ortada değil');
});

test('generated imports use the published package name by default and honour --package-name',async()=>{
  const { PUBLISHED_PACKAGE_NAME } = await import('../dist/package-name.js');
  assert.equal(PUBLISHED_PACKAGE_NAME,'@ferdiunal/open-play-ts');
  const plugin=generatePluginBinding({artifactJson:JSON.stringify(pluginArtifact()),expectedSchemaSha256:pluginHash}).source;
  assert.match(plugin,/from "@ferdiunal\/open-play-ts\/player";/);
  assert.ok(!plugin.includes('@open-play/sdk'));
  const types=generateTypes(opts()).source;
  assert.match(types,/from "@ferdiunal\/open-play-ts";/);
  assert.ok(!types.includes('@open-play/sdk'));
  const custom=generatePluginBinding({artifactJson:JSON.stringify(pluginArtifact()),expectedSchemaSha256:pluginHash,packageName:'@acme/sdk'}).source;
  assert.match(custom,/from "@acme\/sdk\/player";/);
  assert.ok(!custom.includes('@ferdiunal'));
  assert.match(generateTypes({...opts(),packageName:'my-sdk'}).source,/from "my-sdk";/);
  for(const bad of ['','@x','a b','"; evil','../x','@A/B','x'.repeat(215)]){
    assert.throws(()=>generatePluginBinding({artifactJson:JSON.stringify(pluginArtifact()),expectedSchemaSha256:pluginHash,packageName:bad}),error=>error instanceof CrxError&&error.kind===ErrorKind.Codegen);
    assert.throws(()=>generateTypes({...opts(),packageName:bad}),error=>error instanceof CrxError&&error.kind===ErrorKind.Codegen);
  }
  const dir=await mkdtemp(join(tmpdir(),'crx-pkgname-'));
  try {
    const input=join(dir,'artifact.json');const output=join(dir,'arena.ts');
    await writeFile(input,JSON.stringify(pluginArtifact()));
    const cli=new URL('../dist/cli.js',import.meta.url).pathname;
    const run=(args)=>spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:10000});
    const base=['plugins','generate','--input',input,'--schema-sha256',pluginHash,'--output',output];
    assert.equal(run([...base,'--package-name','@acme/sdk']).status,0);
    assert.match(await readFile(output,'utf8'),/from "@acme\/sdk\/player";/);
    assert.equal(run([...base,'--package-name','@acme/sdk','--check']).status,0);
    assert.notEqual(run([...base,'--check']).status,0);
    assert.notEqual(run(['plugins','generate','--input',input,'--package-name','@acme/sdk','--output',join(dir,'x.ts'),'--check']).status,0);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
