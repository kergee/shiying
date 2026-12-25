const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const source=['hls','resume','transfer','independent'].map(n=>
  fs.readFileSync(require.resolve('../extension/'+n+'.js'),'utf8')).join('\n');
const page='https://example.org/watch/42',url='https://example.org/list.m3u8';
const cdn='https://media.example.org';
const list=tag=>'#EXTM3U\n#EXTINF:2,\n'+cdn+'/1.ts?'+tag+'\n#EXTINF:2,\n'+cdn+'/2.ts?'+tag+'\n#EXT-X-ENDLIST';
const origins=['https://example.org/*',cdn+'/*'];
async function fixture(fetch,grants=origins){
  const env={crypto,URL,TextEncoder,fetch,AbortController,Blob,setTimeout,clearTimeout,
    chrome:{permissions:{getAll:async()=>({origins:grants})}}};
  vm.runInNewContext(source,env);
  const plan=env.SYHls.parse(list('a'),url);
  const info={page:await env.SYResume.page(page),profile:{kind:'hls',signature:await env.SYResume.signature(plan)},
    source:{url,plan,maxMiB:1},threads:1,count:2};
  const sink={resumable:true,disk:true,point:null,bytes:0,write(data){this.bytes+=data.length;},
    checkpoint(p){this.point=p;},rewind(n){this.bytes=n;},notice(){}};
  return {info,sink,create:env.SYIndependent.create};
}
test('missing segment host and a different page stay page-dependent without a worker request',async()=>{
  const {create,info}=await fixture(()=>assert.fail(),origins.slice(0,1));
  assert.equal(await create(info,page),null);
  assert.equal(await create(info,page+'1'),null);
});
test('a signed VOD can renew and revalidate in the worker without a page port',async()=>{
  const calls=[];
  const {info,sink,create}=await fixture(async (path,opts)=>{
    calls.push(path);
    assert.equal(opts.redirect,'error');
    if(path===url){
      assert.equal(opts.credentials,'include');
      return new Response(list('b'));
    }
    assert.equal(opts.credentials,'omit');
    if(path.endsWith('2.ts?a'))return new Response(null,{status:410});
    return new Response(Buffer.alloc(188*10,71));
  });
  const run=await create(info,page);
  await run({done:0,bytes:0},sink,new AbortController().signal);
  assert.equal(sink.point.index,2);
  assert.equal(sink.bytes,3760);
  assert.deepEqual(calls,[cdn+'/1.ts?a',cdn+'/2.ts?a',url,cdn+'/1.ts?b',cdn+'/2.ts?b']);
  assert(!JSON.stringify(sink.point).includes('https:'));
});
test('HTML instead of media requests page fallback before any data is written',async()=>{
  const {info,sink,create}=await fixture(async()=>new Response('login',{headers:{'content-type':'text/html'}}));
  await assert.rejects((await create(info,page))({done:0,bytes:0},sink,new AbortController().signal),
    e=>e.requiresPage===true);
  assert.equal(sink.bytes,0);
});
test('a rate limit is propagated without a second request from the worker',async()=>{
  let count=0;
  const {info,sink,create}=await fixture(async()=>{count++;return new Response(null,{status:429});});
  await assert.rejects((await create(info,page))({done:0,bytes:0},sink,new AbortController().signal),
    e=>e.status===429);
  assert.equal(count,1);
});
