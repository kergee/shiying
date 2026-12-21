const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const src=['hls','transfer'].map(n=>fs.readFileSync(require.resolve('../extension/'+n+'.js'),'utf8')).join('\n');
const base='https://example.org/vod/list.m3u8';
function engine(fetch){
  const context={URL,Blob,fetch,AbortController,setTimeout,clearTimeout};
  vm.runInNewContext(src,context);
  return {parse:text=>context.SYHls.parse(text,base),io:context.SYTransfer};
}
const {parse}=engine();
function vod(body){return '#EXTM3U\n'+body+'\n#EXT-X-ENDLIST';}
test('master resolves relative variants and sorts by resolution',()=>{
  const p=parse('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=320x180\n../small.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=640x360\nfull.m3u8');
  assert.equal(p.variants[0].url,'https://example.org/vod/full.m3u8');
  assert.equal(p.variants[1].url,'https://example.org/small.m3u8');
});
test('init segment, explicit and implicit ranges preserve order',()=>{
  const p=parse(vod('#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\n#EXT-X-BYTERANGE:20@10\none.mp4\n#EXTINF:2.5,\n#EXT-X-BYTERANGE:15\none.mp4'));
  assert.equal(p.ext,'mp4');assert.equal(p.parts[0].init,true);
  assert.equal(p.count,2);assert.equal(p.duration,4.5);
  assert.deepEqual([...p.parts[2].range],[30,44]);
});
test('reject incomplete, protected, live or separate tracks before transfer',()=>{
  for(const sample of [
    '#EXTM3U\n#EXTINF:3,\nlive.ts',
    vod('#EXT-X-KEY:METHOD=AES-128\n#EXTINF:2,\n1.ts'),
    vod('#EXTINF:1,\n#EXT-X-GAP\nno.ts'),
    vod('#EXTINF:2,\nfile:///tmp/foo.ts'),
    vod('#EXTINF:2,\n#EXT-X-BYTERANGE:188\nmedia.ts'),
    '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="a.m3u8"\n#EXT-X-STREAM-INF:AUDIO="audio"\nv.m3u8'
  ])assert.throws(()=>parse(sample));
});
function target(){
  const blocks=[];
  return {blocks,write:b=>blocks.push(Buffer.from(b)),rewind:n=>{
    while(blocks.reduce((s,b)=>s+b.length,0)>n)blocks.pop();
  }};
}
function packet(mark){const b=Buffer.alloc(188,mark);b[0]=0x47;return b;}
test('TS packet boundaries across reads and retry after mid-stream failure',async()=>{
  const plan=parse(vod('#EXTINF:2,\n1.ts\n#EXTINF:2,\n2.ts'));
  let tries=0;
  const {io}=engine(async url=>{
    if(url.endsWith('1.ts'))return new Response(packet(1));
    const retry=tries++>0;
    let count=0;
    return new Response(new ReadableStream({pull(c){
      if(!count++)c.enqueue(packet(2).subarray(0,50));
      else if(!retry)c.error(new Error('read failed'));
      else {c.enqueue(packet(2).subarray(50));c.close();}
    }}));
  });
  const sink=target();
  await io.hls(plan,{done:0},sink,new AbortController().signal,io.quota(1));
  assert.equal(tries,2);
  assert.deepEqual(Buffer.concat(sink.blocks),Buffer.concat([packet(1),packet(2)]));
});
test('servers ignoring byte-range requests cannot silently duplicate media',async()=>{
  const {io}=engine(async()=>new Response(packet(1)));
  const plan=parse(vod('#EXTINF:1,\n#EXT-X-BYTERANGE:188@0\nall.ts'));
  await assert.rejects(io.hls(plan,{done:0},target(),new AbortController().signal,io.quota(1)),/字节范围/);
});
test('reject TS truncation and HTML error pages',async()=>{
  for(const body of [packet(1).subarray(0,170),'<html>error</html>']){
    const {io}=engine(async()=>new Response(body));
    const plan=parse(vod('#EXTINF:1,\nbad.ts'));
    await assert.rejects(io.hls(plan,{done:0},target(),new AbortController().signal,io.quota(1)),/TS/);
  }
});
test('the file limit applies to the sum of segments',async()=>{
  const {io}=engine(async()=>new Response(Buffer.concat(Array(3000).fill(packet(1)))));
  const plan=parse(vod('#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts'));
  await assert.rejects(io.hls(plan,{done:0},target(),new AbortController().signal,io.quota(1)),/1 MiB/);
});
test('a single long response is drained in bounded writes before fetch completes',async()=>{
  const body=Buffer.alloc(2*1024*1024);
  for(const [pos,kind,size] of [[0,'ftyp',16],[16,'moov',16],[32,'mdat',body.length-32]]){
    body.writeUInt32BE(size,pos);body.write(kind,pos+4);
  }
  let writes=0,atEnd=false;
  const {io}=engine(async()=>new Response(new ReadableStream({
    start(c){c.enqueue(body.subarray(0,3));c.enqueue(body.subarray(3,1024*1024));},
    pull(c){assert(writes>0);atEnd=true;c.enqueue(body.subarray(1024*1024));c.close();}
  },{highWaterMark:0})));
  const x={url:'https://example.org/movie.mp4',ext:'mp4',bytes:0,done:0};
  const sink={disk:true,async write(b){assert(b.length<=524288);writes++;},rewind(){assert.fail('unexpected retry');}};
  await io.direct(x,sink,new AbortController().signal,io.quota(0));
  assert(atEnd);assert(writes>=5);assert.equal(x.done,body.length);
});
