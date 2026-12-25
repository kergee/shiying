const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const scripts=['hls','resume','transfer'].map(n=>fs.readFileSync(require.resolve('../extension/'+n+'.js'),'utf8')).join('\n');
const sample=(token,seconds=2)=>'#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:4\n'+
  Array.from({length:7},(_,i)=>'#EXTINF:'+(i===2?seconds:2)+',\n'+i+'.ts?session='+token).join('\n')+'\n#EXT-X-ENDLIST';
const url='https://example.org/vod/list.m3u8';
function part(i){const b=Buffer.alloc(188*20,i);for(let n=0;n<b.length;n+=188)b[n]=71;return b;}
function engine(){
  const log=[];
  const env={URL,TextEncoder,crypto,AbortController,Blob,setTimeout,clearTimeout,
    fetch:async address=>{
      log.push(address);const u=new URL(address);
      if(u.pathname.endsWith('/gone'))return new Response(null,{status:410});
      if(u.pathname.endsWith('/limited'))return new Response(null,{status:429});
      if(u.pathname.endsWith('.m3u8'))return new Response(sample('new'));
      const i=Number(u.pathname.split('/').pop()[0]);
      return new Response(part(i));
    }};
  vm.runInNewContext(scripts,env);
  return {log,resume:env.SYResume,io:env.SYTransfer,parse:s=>env.SYHls.parse(s,url)};
}
test('changing signed URLs does not change the timeline, changed sequence or duration does',async()=>{
  const {resume,parse}=engine();
  const signature=async s=>resume.signature(parse(s));
  const id=await signature(sample('a'));
  assert.equal(id,await signature(sample('b')));
  assert.notEqual(id,await signature(sample('b',3)));
  assert.notEqual(id,await signature(sample('b').replace('SEQUENCE:4','SEQUENCE:5')));
  assert.equal(await resume.page(url+'?a=1'),await resume.page(url+'?a=2'));
  assert.notEqual(await resume.page(url),await resume.page(url+'/other'));
});
test('fingerprint is independent of network chunking and covers the whole segment',async()=>{
  const {resume}=engine();
  const source=Buffer.alloc(1300000,17);
  const a=resume.marker(),b=resume.marker(),c=resume.marker();
  await a.push(source);
  for(let n=0;n<source.length;n+=9999)await b.push(source.subarray(n,n+9999));
  source[777777]^=1;await c.push(source);
  const first=await a.finish();assert.equal(first,await b.finish());assert.notEqual(first,await c.finish());
});
test('recover after four verified segments with new URLs and skip the middle of the cached prefix',async()=>{
  const {resume,io,parse,log}=engine();
  const plan=parse(sample('old'));
  const profile={signature:await resume.signature(plan)};
  const chunks=[],stop=new AbortController();
  let point;
  const sink={resumable:true,write:data=>chunks.push(Buffer.from(data)),checkpoint:p=>{
    point=JSON.parse(JSON.stringify(p));if(point.next===4)stop.abort();
  }};
  await assert.rejects(io.hls(plan,{done:0},sink,stop.signal,io.quota(1),2),{name:'AbortError'});
  assert.equal(point.index,4);assert.deepEqual(point.anchors.map(a=>a.i),[0,3]);
  assert.doesNotMatch(JSON.stringify(point),/https|session|old/);
  const signal=new AbortController().signal;
  log.length=0;
  const updated=await resume.recover([url+'/gone',url],profile,point,signal,io);
  const x={done:0};
  await io.hls(updated,x,sink,signal,io.quota(1),3,point);
  assert.equal(x.index,7);
  assert.deepEqual(Buffer.concat(chunks),Buffer.concat(Array.from({length:7},(_,i)=>part(i))));
  assert.deepEqual(log.slice(2).map(path=>new URL(path).pathname),[0,3,4,5,6].map(i=>'/vod/'+i+'.ts'));
  assert.ok(log.slice(2).every(path=>path.endsWith('session=new')));
});
test('mismatched content and malformed checkpoints fail closed, 429 stops attempts',async()=>{
  const {resume,io,parse,log}=engine();
  const plan=parse(sample('old')),profile={signature:await resume.signature(plan)};
  const signal=new AbortController().signal;
  await assert.rejects(resume.verify(plan,profile,{next:9,index:9},signal,io.fingerprint),/断点/);
  await assert.rejects(resume.verify(plan,profile,{next:1,index:1,anchors:[{i:0,hash:'bad'}]},signal,io.fingerprint),/不一致/);
  log.length=0;
  await assert.rejects(resume.recover([url+'/limited',url],profile,null,signal,io),/429/);
  assert.equal(log.length,1);
});
