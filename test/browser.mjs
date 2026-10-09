/** Gerçek headless Chromium/ESM/Fetch/BigInt testi; kurulum/ağdan paket çekme/skip yok. */
import { createServer } from 'node:http';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { resolve, dirname, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root=resolve(new URL('..',import.meta.url).pathname);

function findChromiumBinary() {
  const configured=process.env.CHROMIUM_BIN;
  const candidates=configured ? [configured] : ['chromium','chromium-browser','google-chrome','google-chrome-stable'];
  for (const candidate of candidates) {
    const probe=spawnSync(candidate,['--version'],{stdio:'ignore'});
    if (probe.status===0) return candidate;
  }
  throw new Error(`Chromium binary bulunamadı; CHROMIUM_BIN veya şu adaylardan biri gerekli: ${candidates.join(', ')}`);
}
const dependency=join(root,'node_modules/lossless-json');
const metadata=JSON.parse(await readFile(join(dependency,'package.json'),'utf8'));
assert.equal(metadata.version,'4.3.1');
assert.equal(typeof metadata.module,'string');
const modulePath=resolve(dependency,metadata.module);
assert.ok(modulePath.startsWith(dependency+sep));
const entry='/deps/'+modulePath.slice(dependency.length+1).split(sep).join('/');
const golden=await readFile(join(root,'contract/golden.json'),'utf8');
let outcome;
const script=`
import {CrxClient,encodeModel,decodeModel,parseJson,stringifyJson,CrxError,ErrorKind} from '/sdk/index.js';
import {canonicalJson} from '/sdk/json.js';
let count=0;
const ok=(value)=>{if(!value)throw Error('browser assertion');count++;};
try {
  const golden=await (await fetch('/golden.json')).json();
  for(const item of golden.cases)ok(canonicalJson(parseJson(encodeModel(item.model,decodeModel(item.model,item.wire))))===canonicalJson(parseJson(item.wire)));
  const value=decodeModel('CreateCharacterRequest','{"definition":"hero","seed":18446744073709551615}');ok(value.seed===18446744073709551615n);
  ok(stringifyJson(parseJson('9007199254740993'))==='9007199254740993');
  const key=crypto.randomUUID();
  let called=0;
  const sdk=new CrxClient({baseUrl:location.origin,apiKey:key,fetch:async(url,init)=>{
    called++;ok(init.redirect==='error'&&init.credentials==='omit'&&init.cache==='no-store');
    ok(init.headers.get('Authorization')==='Bearer '+key);
    return new Response('{"items":[],"next_cursor":null}',{headers:{'content-type':'application/json'}});
  }});
  ok(!JSON.stringify(sdk).includes(key));
  const page=await sdk.listCharacters();ok(page.next_cursor===null&&called===1);
  try {await sdk.executeCommand({path:{id:'00000000-0000-0000-0000-000000000001'},body:{type:'set_attribute',key:'strength',value:9007199254740992}});throw Error('accepted unsafe integer');}
  catch(error){ok(error instanceof CrxError&&error.kind===ErrorKind.Contract);}
  ok(called===1);
  await fetch('/result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({status:'PASS',assertions:count})});
  document.body.textContent='SDK BROWSER PASS';
} catch {await fetch('/result',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({status:'FAIL',assertions:count})});document.body.textContent='SDK BROWSER FAIL';}
/* Chrome 154 (GitHub runner, 2026-10-09): http sayfasında --dump-dom sonuç POST'undan sonra kendiliğinden
   çıkmıyor (exit null, 20 sn SIGKILL); sayfanın kendini kapatması süreci 0 ile bitiriyor. Çıkış kodu ve
   PASS iddiaları aşağıda aynen durur. */
setTimeout(()=>window.close(),50);
`;
const html='<!doctype html><meta charset="utf-8"><script type="importmap">'+JSON.stringify({imports:{'lossless-json':entry}})+'</script><script type="module" src="/test.js"></script>';
const server=createServer(async(req,res)=>{
  try {
    const url=new URL(req.url,'http://127.0.0.1');
    if(req.method==='POST'&&url.pathname==='/result'){
      const chunks=[];let bytes=0;for await(const chunk of req){bytes+=chunk.length;if(bytes>4096)throw Error();chunks.push(chunk);}
      if(outcome)throw Error();outcome=JSON.parse(Buffer.concat(chunks).toString());res.end('ok');return;
    }
    if(req.method!=='GET'){res.writeHead(405).end();return;}
    if(url.pathname==='/'){res.setHeader('content-type','text/html');res.end(html);return;}
    if(url.pathname==='/test.js'){res.setHeader('content-type','text/javascript');res.end(script);return;}
    if(url.pathname==='/golden.json'){res.setHeader('content-type','application/json');res.end(golden);return;}
    let directory,relative;
    if(url.pathname.startsWith('/sdk/')){directory=join(root,'dist');relative=decodeURIComponent(url.pathname.slice(5));}
    else if(url.pathname.startsWith('/deps/')){directory=dependency;relative=decodeURIComponent(url.pathname.slice(6));}
    else {res.writeHead(404).end();return;}
    const path=resolve(directory,relative);if(!path.startsWith(directory+sep)||!path.endsWith('.js'))throw Error();
    res.setHeader('content-type','text/javascript');res.end(await readFile(path));
  } catch {res.writeHead(400).end('refused');}
});
await new Promise((accept)=>server.listen(0,'127.0.0.1',accept));
const profile=await mkdtemp(join(tmpdir(),'crx-browser-'));
let child;
try {
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const binary=findChromiumBinary();
  child=spawn(binary,['--headless','--no-sandbox','--disable-dev-shm-usage','--disable-background-networking','--disable-default-apps','--no-first-run','--user-data-dir='+profile,'--dump-dom','--virtual-time-budget=8000',`http://127.0.0.1:${address.port}/`],{stdio:['ignore','pipe','pipe']});
  child.stdout.resume();child.stderr.resume();
  const deadline=setTimeout(()=>child.kill('SIGKILL'),20000);
  const code=await new Promise((accept,reject)=>{child.once('error',reject);child.once('exit',accept);});
  clearTimeout(deadline);
  assert.equal(code,0);assert.equal(outcome?.status,'PASS');assert.ok(outcome.assertions>=JSON.parse(golden).cases.length+8);
  console.log('SDK BROWSER PASS: '+outcome.assertions+' gerçek Chromium assertion');
} finally {
  if(child&&child.exitCode===null)child.kill('SIGKILL');
  await new Promise((accept)=>server.close(accept));
  await rm(profile,{recursive:true,force:true});
}
