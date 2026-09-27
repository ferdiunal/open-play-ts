import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { encodeModel, decodeModel, parseJson, stringifyJson, LosslessNumber, CrxError, ErrorKind } from '../dist/index.js';
import { canonicalJson } from '../dist/json.js';
const golden = JSON.parse(await readFile(new URL('../contract/golden.json', import.meta.url),'utf8'));
const rejected = (fn) => assert.throws(fn,(error)=>error instanceof CrxError && error.kind === ErrorKind.Contract);
for (const item of golden.cases) {
  test('Rust golden: ' + item.label, () => {
    const value = decodeModel(item.model,item.wire);
    assert.equal(canonicalJson(parseJson(encodeModel(item.model,value))), canonicalJson(parseJson(item.wire)));
  });
}
test('i64 exact boundary, JSON number not numeric string',()=>{
  for (const value of [-(1n<<63n),-9007199254740993n,0n,9007199254740993n,(1n<<63n)-1n]) {
    const wire = encodeModel('Command',{type:'set_attribute',key:'strength',value});
    assert.ok(wire.includes('"value":'+value));
    assert.equal(decodeModel('Command',wire).value,value);
  }
  for (const value of [(1n<<63n),-(1n<<63n)-1n,9007199254740992,1.25,'1',new LosslessNumber('1')]) rejected(()=>encodeModel('Command',{type:'set_attribute',key:'x',value}));
});
test('u64 bound and wrong numeric kinds rejected',()=>{
  assert.equal(decodeModel('CreateCharacterRequest','{"definition":"hero","seed":18446744073709551615}').seed,(1n<<64n)-1n);
  for (const seed of [-1n,1n<<64n,1,'1']) rejected(()=>encodeModel('CreateCharacterRequest',{definition:'hero',seed}));
  for (const raw of ['18446744073709551616','-1','1.0','1e0','"1"']) rejected(()=>decodeModel('CreateCharacterRequest','{"definition":"hero","seed":'+raw+'}'));
});
test('32-bit number is checked and decoded without bigint',()=>{
  assert.equal(decodeModel('Trait','{"key":"a","version":4294967295}').version,4294967295);
  for (const version of [-1,4294967296,1.1,1n]) rejected(()=>encodeModel('Trait',{key:'a',version}));
});
test('required/nullable/absent and unknown union discrimination',()=>{
  assert.equal(encodeModel('CreateCharacterRequest',{definition:'a',external_id:null}),'{'+'"definition":"a","external_id":null}');
  rejected(()=>decodeModel('CreateCharacterRequest','{}'));
  rejected(()=>decodeModel('Command','{"type":"future","key":"x"}'));
  rejected(()=>decodeModel('Command','{"type":"set_flag","key":"x","value":null}'));
  assert.equal(decodeModel('DefinitionDto','{"key":"hero","creation":null}').creation,null);
});
test('JSON hostile data remains data; no prototype pollution or forged number marker',()=>{
  const raw = '{"__proto__":{"polluted":true},"constructor":"data","number":{"isLosslessNumber":true,"value":"7"}}';
  const data = parseJson(raw);
  assert.equal(data.__proto__.polluted,true); assert.equal({}.polluted,undefined);
  assert.equal(typeof data.number,'object'); assert.equal(data.number.value,'7');
  assert.equal(stringifyJson(data),raw);
});
test('JSON decimal tokens lossless, duplicate/trailing/nonfinite/depth rejected',()=>{
  const decimal='0.12345678901234567890123456789';
  assert.equal(stringifyJson(parseJson(decimal)),decimal);
  assert.ok(parseJson(decimal) instanceof LosslessNumber);
  for (const raw of ['{"a":1,"a":2}','[1,]','{"a":undefined}','NaN','Infinity','['.repeat(100)+'0'+']'.repeat(100)]) rejected(()=>parseJson(raw));
  rejected(()=>stringifyJson(9007199254740992)); rejected(()=>stringifyJson(NaN));
  const cycle={}; cycle.self=cycle; rejected(()=>stringifyJson(cycle));
  let read=false; const getter={get secret(){read=true; throw Error('secret');}};
  rejected(()=>stringifyJson(getter)); assert.equal(read,false);
});

test('özel ve kaçışlı JSON anahtarları kayıpsız own-data kalır',()=>{
  for (const literal of ['null','true','7','"string"','[1]','{"polluted":true}']) {
    const raw='{"\\u005f_proto__":'+literal+',"constructor":{"prototype":{"polluted":true}},"toString":1}';
    const data=parseJson(raw);
    assert.equal(Object.getPrototypeOf(data),null);
    assert.ok(Object.hasOwn(data,'__proto__'));
    assert.equal(stringifyJson(data.__proto__),literal);
    assert.equal({}.polluted,undefined);
    assert.equal(canonicalJson(parseJson(stringifyJson(data))),canonicalJson(data));
  }
});
test('aynı değerli veya kaçışla eşdeğer yinelenen anahtarlar da reddedilir',()=>{
  for (const raw of ['{"a":1,"a":1}','{"a":{},"a":{}}','{"a":1,"\\u0061":1}','{"__proto__":null,"\\u005f_proto__":null}','{"x":{"a":true,"a":true}}']) rejected(()=>parseJson(raw));
});
test('JSON grameri, tam tüketim, token ve kaynak sınırları fail-closed',()=>{
  for (const raw of ['', ' ', '+1','01','-01','1.','1e','1e+','--1','.1','truex','null null','{} []','{a:1}','{"a":1,}','[1,,2]','"\\x01"','"\\uGGGG"','"\n"','[\u00a01]','9'.repeat(1025)]) rejected(()=>parseJson(raw));
  rejected(()=>parseJson('["é"]',5));
  rejected(()=>parseJson('['+'0,'.repeat(200000)+'0]'));
  assert.equal(stringifyJson(parseJson(' \t\r\n [true,false,null,"\\u0061",-0,1e+20] \n')),'[true,false,null,"a",-0,1e+20]');
});
test('JSON grammar roundtrip corpus preserves keys and safe native values',()=>{
  const atoms=[null,true,false,0,-23,9007199254740991,'','quote" slash\\ line\n','é😀\u2028','__proto__'];
  for(let i=0;i<240;i++) {
    const native=Object.fromEntries([['__proto__',atoms[i%atoms.length]],['constructor',[atoms[(i+3)%atoms.length],{nested:atoms[(i+5)%atoms.length]}]],['a/b~x',i],['01',-i]]);
    const text=JSON.stringify(native);
    assert.deepEqual(JSON.parse(stringifyJson(parseJson(text))),JSON.parse(text));
  }
});
