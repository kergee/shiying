// Run the actual content script against local synthetic HTTP responses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const code = ['hls','transfer','subtitles','disk','media'].map(n=>fs.readFileSync(require.resolve('../extension/'+n+'.js'),'utf8')).join('\n');
const MiB = 1024 * 1024;
function box(type, size) {
  const b = Buffer.alloc(size);
  b.writeUInt32BE(size);
  b.write(type, 4);
  return b;
}
function sample(size) {
  return Buffer.concat([box('ftyp', 16), box('moov', 16), box('mdat', size-32)]);
}
function simulate(fetch) {
  let listener, saved, output;
  const downloads = [];
  const video = {currentSrc:'https://example.org/demo.mp4', videoWidth:720, videoHeight:1280};
  const chrome = {runtime:{id:'demo', sendMessage:async()=>{}, onMessage:{addListener:f=>listener=f}}};
  const document = {
    title:'示例 / 视频', querySelectorAll:q=>q==='video'?[video,video]:[],
    createElement:()=>({click(){downloads.push(this.download);output=saved;}})
  };
  class TestURL extends URL {
    static createObjectURL(blob){saved=blob;return 'blob:test';}
    static revokeObjectURL(){}
  }
  vm.runInNewContext(code, {chrome, document, location:{hostname:'example.org'}, fetch,
    AbortController, Blob, URL:TestURL, clearTimeout,
    setTimeout:(fn,ms)=>ms===60000 ? 0 : setTimeout(fn,ms)});
  function call(op, maxMiB) {
    let result;
    listener({op, maxMiB, id:1}, {id:'demo'}, response=>result=response);
    assert.equal(result.list.length,1);
    return result.list[0];
  }
  async function settle(){
    for(let i=0;i<200;i++) {
      const item=call('scan');
      if(item.state!=='busy')return item;
      await new Promise(r=>setTimeout(r,10));
    }
    assert.fail('download did not finish');
  }
  call('scan');
  return {call, settle, downloads, file:()=>output};
}
function ranged(data, expose=true) {
  return async (_, {headers})=>{
    const [a,b]=headers.Range.match(/\d+/g).map(Number);
    if(a>=data.length)return new Response(null,{status:416});
    const end=Math.min(data.length-1,b);
    const h=expose ? {'Content-Range':'bytes '+a+'-'+end+'/'+data.length} : {};
    return new Response(data.subarray(a,end+1),{status:206,headers:h});
  };
}
test('exact limit, duplicate video tags and safe filenames',async()=>{
  const t=simulate(ranged(sample(MiB)));
  t.call('save',1);
  assert.equal((await t.settle()).state,'sent');
  assert.equal(t.file().size,MiB);
  assert.deepEqual(t.downloads,['示例 视频.mp4']);
});
for(const exposed of [true,false]){
  test('one byte over the limit, exposed range = '+exposed,async()=>{
    const t=simulate(ranged(sample(MiB+1),exposed));
    t.call('save',1);
    assert.match((await t.settle()).message,/1 MiB/);
    assert.equal(t.downloads.length,0);
    t.call('save',2);
    assert.equal((await t.settle()).state,'sent');
  });
}
test('HTTP 200 with no Content-Length still respects the configured limit',async()=>{
  const t=simulate(async()=>new Response(sample(MiB+1)));
  t.call('save',1);
  assert.match((await t.settle()).message,/1 MiB/);
  assert.equal(t.downloads.length,0);
});
test('unlimited setting, transient failure and multi-part reassembly',async()=>{
  const data=sample(4*MiB+128);
  let calls=0;
  const t=simulate(async(...args)=>++calls===1 ? new Response(null,{status:502}) : ranged(data)(...args));
  t.call('save',0);
  assert.equal((await t.settle()).state,'sent');
  assert.equal(calls,3);
  assert.deepEqual(Buffer.from(await t.file().arrayBuffer()),data);
});
test('403 and incomplete MP4 never create a download',async()=>{
  for(const response of [new Response(null,{status:403}),new Response(sample(100).subarray(0,90))]){
    const t=simulate(async()=>response);
    t.call('save');
    assert.equal((await t.settle()).state,'error');
    assert.equal(t.downloads.length,0);
  }
});
test('cancelling an active request leaves no output',async()=>{
  const t=simulate((_,{signal})=>new Promise((resolve,reject)=>signal.onabort=()=>reject(signal.reason)));
  t.call('save');
  t.call('cancel');
  assert.equal((await t.settle()).state,'ready');
  assert.equal(t.downloads.length,0);
});
