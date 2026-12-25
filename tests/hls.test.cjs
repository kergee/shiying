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
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const sequence=n=>parse(vod(Array.from({length:n},(_,i)=>'#EXTINF:1,\n'+i+'.ts').join('\n')));
const indexOf=url=>Number(url.split('/').pop().split('.')[0]);
test('long VOD uses the complete sequence with exactly one write per mock response',async()=>{
  const {io}=engine(async url=>new Response(packet(indexOf(url)%251)));
  let next=0;
  const sink={write:b=>{assert.equal(b.length,188);assert.equal(b[1],next++%251);}};
  const x={done:0};
  await io.hls(sequence(2500),x,sink,new AbortController().signal,io.quota(1),8);
  assert.equal(next,2500);assert.equal(x.index,2500);assert.equal(x.done,470000);
});
test('parallel limit, sequential mode and ordered output despite reverse arrival',async()=>{
  for(const width of [1,2,4,8,0,9,2.5,undefined]){
    const limit=[1,2,4,8].includes(width)?width:4;
    let outstanding=0,peak=0,writing=false;
    const {io}=engine(async url=>{
      const i=indexOf(url);
      peak=Math.max(peak,++outstanding);
      await sleep(i===0?15:1);outstanding--;
      return new Response(packet(i));
    });
    const sink=target(),state={done:0};
    sink.write=async b=>{assert(!writing);writing=true;await sleep(1);sink.blocks.push(Buffer.from(b));writing=false;};
    await io.hls(sequence(12),state,sink,new AbortController().signal,io.quota(0),width);
    assert.equal(peak,limit);assert.equal(state.index,12);
    assert.deepEqual(sink.blocks,Array.from({length:12},(_,i)=>packet(i)));
  }
});
test('a slow head bounds the window and pauses a large prefetched response',async()=>{
  let pulls=0,requests=0,release;
  const gate=new Promise(r=>release=r);
  const block=Buffer.concat(Array(1024).fill(packet(9)));
  const {io}=engine(async url=>{
    requests++;
    const i=indexOf(url);
    if(!i)await gate;
    if(i===1)return new Response(new ReadableStream({pull(c){
      c.enqueue(block);if(++pulls===40)c.close();
    }},{highWaterMark:0}));
    return new Response(packet(i));
  });
  const state={done:0},sink=target();
  const job=io.hls(sequence(6),state,sink,new AbortController().signal,io.quota(0),2);
  await sleep(25);
  try{assert.equal(requests,2);assert(pulls>1&&pulls<=12);assert.equal(state.done,0);}
  finally{release();}
  await job;
  assert.equal(state.done,40*block.length+5*188);
  assert.deepEqual(Buffer.concat(sink.blocks),Buffer.concat([packet(0),...Array(40).fill(block),...Array.from({length:4},(_,i)=>packet(i+2))]));
});
test('a failed buffered response retries without rewinding another writer',async()=>{
  let tries=0;
  const {io}=engine(async url=>{
    const i=indexOf(url);
    if(i===0)await sleep(60);
    if(i===1 && !tries++)return new Response(packet(9),{headers:{'Content-Length':'376'}});
    return new Response(packet(i));
  });
  const sink=target();sink.rewind=()=>assert.fail('wrong cursor');
  await io.hls(sequence(3),{done:0},sink,new AbortController().signal,io.quota(1),3);
  assert.equal(tries,2);assert.deepEqual(sink.blocks,[packet(0),packet(1),packet(2)]);
});
test('a rejected segment aborts all remaining requests and preserves original error',async()=>{
  let started=0,cancelled=0;
  const {io}=engine(async(url,{signal})=>{
    started++;
    if(indexOf(url)===1)return new Response(null,{status:403});
    return new Promise((resolve,reject)=>signal.addEventListener('abort',()=>{
      cancelled++;reject(signal.reason);
    }));
  });
  const sink=target();
  await assert.rejects(io.hls(sequence(12),{done:0},sink,new AbortController().signal,io.quota(0),4),/403/);
  assert.equal(started,4);assert.equal(cancelled,3);assert.equal(sink.blocks.length,0);
});
test('cancel stops the whole pool, including completed parts waiting to write',async()=>{
  const c=new AbortController(),sink=target();
  let started=0;
  const {io}=engine(async(url,{signal})=>{
    started++;
    if(indexOf(url)===0)return new Promise((resolve,reject)=>signal.onabort=()=>reject(signal.reason));
    return new Response(packet(indexOf(url)));
  });
  const p=io.hls(sequence(12),{done:0},sink,c.signal,io.quota(0),4);
  await sleep(20);c.abort();
  await assert.rejects(p,{name:'AbortError'});
  assert.equal(started,4);assert.equal(sink.blocks.length,0);
});
test('fMP4 init and byte-range requests are written in playlist order',async()=>{
  const box=type=>{const b=Buffer.alloc(10);b.writeUInt32BE(10);b.write(type,4);return b;};
  const data=Buffer.concat([box('moov'),box('moof'),box('mdat'),box('moof'),box('mdat')]);
  const plan=parse(vod('#EXT-X-MAP:URI="one",BYTERANGE="10@0"\n#EXTINF:1,\n#EXT-X-BYTERANGE:20@10\none\n#EXTINF:1,\n#EXT-X-BYTERANGE:20\none'));
  const {io}=engine(async(_,o)=>{
    const [a,b]=o.headers.Range.match(/\d+/g).map(Number);
    if(!a)await sleep(20);
    return new Response(data.subarray(a,b+1),{status:206,headers:{'Content-Range':'bytes '+a+'-'+b+'/50'}});
  });
  const x={done:0},sink=target();
  await io.hls(plan,x,sink,new AbortController().signal,io.quota(1),4);
  assert.equal(x.index,2);assert.equal(x.done,50);assert.deepEqual(Buffer.concat(sink.blocks),data);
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
