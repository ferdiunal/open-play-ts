import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { CrxClient, CrxError, ErrorKind } from '../dist/index.js';
const id='00000000-0000-0000-0000-000000000001';
const key='test-only-NOT-A-REAL-KEY';
const page=(next=null)=>new Response(JSON.stringify({items:[],next_cursor:next}),{headers:{'Content-Type':'application/json'}});
const client=(fetch,extra={})=>new CrxClient({baseUrl:'https://api.example.test/prefix',apiKey:key,fetch,timeoutMs:1000,...extra});
const red=async(promise,kind,status=null)=>assert.rejects(promise,(error)=>{
  assert.ok(error instanceof CrxError); assert.equal(error.kind,kind); assert.equal(error.status,status);
  for(const output of [String(error),JSON.stringify(error),inspect(error),error.stack]) assert.ok(!output.includes(key));
  assert.equal(error.cause,undefined); return true;
});
test('private credentials, bounded config, browser Fetch policy',async()=>{
  const c=client(async(url,options)=>{
    assert.equal(url,'https://api.example.test/prefix/v1/characters?cursor=a%2Fb%3F%26%23&limit=1');
    assert.equal(options.headers.get('Authorization'),'Bearer '+key);
    assert.equal(options.redirect,'error'); assert.equal(options.credentials,'omit');
    assert.equal(options.cache,'no-store'); assert.equal(options.referrerPolicy,'no-referrer'); return page();
  });
  assert.ok(!JSON.stringify(c).includes(key)); assert.ok(!inspect(c,{showHidden:true}).includes(key));
  await c.listCharacters({query:{cursor:'a/b?&#',limit:1}});
  for(const baseUrl of ['http://example.test','https://u:p@example.test','https://example.test/?key='+key,'file:///tmp/a','https://example.test/#x']) assert.throws(()=>client(()=>page(),{baseUrl}),CrxError);
  for(const extra of [{maxRetries:6},{timeoutMs:0},{maxResponseBytes:-1},{apiKey:key+'\n'}]) assert.throws(()=>client(()=>page(),extra),CrxError);
});
test('GET transient retry bounded and HTTP body never surfaced',async()=>{
  let calls=0;
  const c=client(async()=>++calls<3 ? new Response(key,{status:503,headers:{'Retry-After':'0'}}):page());
  await c.listCharacters(); assert.equal(calls,3);
  calls=0; await red(client(async()=>{calls++;return new Response(key,{status:429,headers:{'Retry-After':'0'}});}).listCharacters(),ErrorKind.Http,429); assert.equal(calls,3);
  for(const status of [400,401,403,404,409,422,302]) {
    calls=0; await red(client(async()=>{calls++;return new Response(key,{status});}).listCharacters(),ErrorKind.Http,status); assert.equal(calls,1);
  }
});
test('command retry freezes key/payload/If-Match, no-key and create/delete never retry',async()=>{
  const input={path:{id},headers:{'Idempotency-Key':'stable','If-Match':'"9223372036854775807"'},body:{type:'set_attribute',key:'strength',value:9007199254740993n}};
  const seen=[];
  const c=client(async(url,options)=>{
    seen.push({url,body:options.body,headers:[...options.headers]});
    input.body.value=1n; input.headers['Idempotency-Key']='mutated';
    if(seen.length===1) throw Error(key);
    return new Response(key,{status:409});
  });
  await red(c.executeCommand(input),ErrorKind.Http,409);
  assert.equal(seen.length,2); assert.deepEqual(seen[0],seen[1]); assert.ok(seen[0].body.includes('9007199254740993'));
  for(const run of [(c)=>c.executeCommand({path:{id},body:{type:'set_flag',key:'x',value:true}}),(c)=>c.createCharacter({body:{definition:'hero'}}),(c)=>c.deleteCharacter({path:{id}}),(c)=>c.enableRule({path:{key:'r'}})]) {
    let calls=0; await red(run(client(async()=>{calls++;throw Error(key);})),ErrorKind.Network); assert.equal(calls,1);
  }
});
test('bad input and path/header injection rejected before network',async()=>{
  let calls=0;const c=client(async()=>{calls++;return page();});
  await red(c.getDefinition({path:{key:'..'}}),ErrorKind.Contract);
  await red(c.getCharacter({path:{id:'../x'}}),ErrorKind.Contract);
  await red(c.executeCommand({path:{id},headers:{Authorization:key},body:{type:'set_flag',key:'x',value:true}}),ErrorKind.Contract);
  for(const headers of [{'Idempotency-Key':'a\nb'},{'Idempotency-Key':'x'.repeat(201)},{'If-Match':'-1'},{'If-Match':'9223372036854775808'}]) await red(c.executeCommand({path:{id},headers,body:{type:'set_flag',key:'x',value:true}}),ErrorKind.Contract);
  assert.equal(calls,0);
});
test('deadline/cancel covers ignored-signal fetch and Retry-After',async()=>{
  await red(client(()=>new Promise(()=>{}),{timeoutMs:15}).listCharacters(),ErrorKind.Timeout);
  const ac=new AbortController();ac.abort(key);let calls=0;
  await red(client(async()=>{calls++;return page();}).listCharacters({}, {signal:ac.signal}),ErrorKind.Cancelled);assert.equal(calls,0);
  await red(client(async()=>new Response(key,{status:429,headers:{'Retry-After':'100000'}}),{timeoutMs:15}).listCharacters(),ErrorKind.Timeout);
  const ac2=new AbortController();const pending=client(()=>new Promise(()=>{})).listCharacters({}, {signal:ac2.signal});ac2.abort(key);await red(pending,ErrorKind.Cancelled);
});
test('body type/UTF-8/size/truncation failures and 204',async()=>{
  for(const response of [new Response(key),new Response('{bad',{headers:{'content-type':'application/json'}}),new Response('null',{headers:{'content-type':'application/json'}}),new Response(new Uint8Array([0xff]),{headers:{'content-type':'application/json'}})]) await red(client(async()=>response).listCharacters(),ErrorKind.Contract,200);
  await red(client(async()=>page(),{maxResponseBytes:2}).listCharacters(),ErrorKind.Contract,200);
  const slow=new Response(new ReadableStream({start(){}}),{headers:{'content-type':'application/json'}});
  await red(client(async()=>slow,{timeoutMs:15}).listCharacters(),ErrorKind.Timeout);
  assert.equal(await client(async()=>new Response(null,{status:204})).deleteCharacter({path:{id}}),undefined);
});
test('pagination empty pages, cycle, explicit maxPages and early break',async()=>{
  let calls=0;const c=client(async()=>page(++calls===1?'opaque':null));
  for await(const unused of c.iterateListCharacters()) {void unused;assert.fail('empty page');} assert.equal(calls,2);
  await red((async()=>{for await(const unused of client(async()=>page('same')).iterateListCharacters()){void unused;}})(),ErrorKind.Pagination);
  await red((async()=>{for await(const unused of client(async()=>page('next')).iterateListCharacters({}, {maxPages:1})){void unused;}})(),ErrorKind.Pagination);
});
test('HTTP error envelope exposes only safe code/reason metadata',async()=>{
  const envelope={code:'unprocessable',message:'plugin command rejected',retryable:false,requestId:'req-1',reason:'insufficient_balance'};
  await assert.rejects(client(async()=>new Response(JSON.stringify(envelope),{status:422,headers:{'content-type':'application/json'}})).listCharacters(),(error)=>{
    assert.ok(error instanceof CrxError); assert.equal(error.kind,ErrorKind.Http); assert.equal(error.status,422);
    assert.equal(error.code,'unprocessable'); assert.equal(error.reason,'insufficient_balance');
    assert.ok(!JSON.stringify(error).includes('plugin command rejected')); return true;
  });
  for(const response of [
    new Response(JSON.stringify({...envelope,padding:'x'.repeat(5000)}),{status:422,headers:{'content-type':'application/json'}}),
    new Response(JSON.stringify(envelope),{status:422}),
    new Response(JSON.stringify({code:key+' with space'}),{status:422,headers:{'content-type':'application/json'}}),
  ]) await assert.rejects(client(async()=>response).listCharacters(),(error)=>error instanceof CrxError&&error.kind===ErrorKind.Http&&error.code===null&&error.reason===null);
  const stalled=new Response(new ReadableStream({start(){}}),{status:422,headers:{'content-type':'application/json'}});
  await red(client(async()=>stalled,{timeoutMs:15}).listCharacters(),ErrorKind.Timeout);
});
