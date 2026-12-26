const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const scripts = ['hls','transfer','subtitles','disk','media'].map(name =>
  fs.readFileSync(require.resolve('../extension/'+name+'.js'),'utf8')).join('\n');
const origin = 'https://example.org';
const type = 'application/vnd.apple.mpegurl';
const resource = (id, contentType=type, decodedBodySize=1800) => ({
  name:origin+'/stream?ref='+id, contentType, decodedBodySize,
  initiatorType:'xmlhttprequest', responseStatus:200
});

function page(entries, body, nodes=[], location=new URL(origin), videos) {
  let listener, observe;
  const requests = [],badges=[];
  const video = {currentSrc:'blob:'+origin+'/example',videoWidth:1280,videoHeight:720};
  const context = {
    document:{baseURI:location.href,title:'示例',querySelectorAll:q=>q==='video'?(videos||[video]):q==='*'?nodes:[]},
    chrome:{runtime:{id:'test',sendMessage:async m=>badges.push(m.count),onMessage:{addListener:f=>listener=f}}},
    performance:{getEntriesByType:()=>entries},
    PerformanceObserver:class {
      static supportedEntryTypes=['resource'];
      constructor(fn){ this.fn=fn; }
      observe(){ observe=rows=>this.fn({getEntries:()=>rows}); }
    },
    fetch:async url=>{requests.push(url);return new Response(body);},
    location, URL, Blob, AbortController, clearTimeout, setTimeout
  };
  vm.runInNewContext(scripts,context);
  function call(op='scan',id=1){
    let result;
    listener({op,id},{id:'test'},v=>result=v);
    return result;
  }
  return {requests,call,badges,emit:rows=>observe(rows)};
}

function postClip(post,clip,duration=13.41){
  const links=[new URL('https://x.com/demo/status/'+post)];
  const article={querySelectorAll:()=>links};
  return {videoWidth:480,videoHeight:844,duration,links,
    currentSrc:'https://video.twimg.com/tweet_video/'+clip+'.mp4',
    closest:()=>article,scrollIntoView(){this.located=true;}};
}

test('X status prioritizes its own player and keeps re-uploads and playlists accessible',()=>{
  const loc=new URL('https://x.com/demo/status/100?ref=sample');
  const original=postClip('100','original'),reply=postClip('200','copy',13.39);
  original.links.unshift(new URL('https://x.com/author/status/300'));
  reply.links.push(new URL('https://x.com/demo/status/100'),new URL('https://x.com/demo/status/200/analytics'));
  const p=page([resource('playlist')],null,[],loc,[reply,original]);
  const first=p.call().list;
  assert.deepEqual(Array.from(first,x=>!!x.secondary),[false,true,true]);
  assert.equal(first[0].duration,13.41);
  assert.equal(p.badges.at(-1),1);
  assert.deepEqual(p.call().list,first);
  loc.pathname='/demo/status/200';
  assert.equal(p.call().list[0].duration,13.39);
  loc.pathname='/home';
  assert.equal(p.call().list.some(x=>x.secondary),false);
  assert.equal(p.badges.at(-1),3);
  assert.deepEqual(p.requests,[]);
});

test('equal dimensions and duration do not merge different videos or quality options',()=>{
  const a=postClip('100','one'),b=postClip('100','two'),c=postClip('100','one');
  c.currentSrc+='?quality=hd';
  for(const url of ['https://x.com/demo/status/100','https://x.com/i/web/status/999',origin]){
    const list=page([],null,[],new URL(url),[a,b,c]).call().list;
    assert.equal(list.length,3);
    assert.ok(list.every(x=>!x.secondary));
  }
});

test('a repeated X clip with an optional tag keeps the original location',()=>{
  const a=postClip('100','one'),copy=postClip('200','one');
  copy.currentSrc+='?tag=12';
  const p=page([],null,[],new URL('https://x.com/demo/status/100/video/1'),[a,copy]);
  const list=p.call().list;
  assert.equal(list.length,1);
  p.call('locate',list[0].id);
  assert.ok(a.located);assert.ok(!copy.located);
  assert.equal(p.badges.at(-1),1);
});

test('blob video: find four distinct extensionless playlists in a full resource buffer',()=>{
  const entries = Array.from({length:250},(_,i)=>resource(i,''));
  [128,129,142,147].forEach((i,k)=>entries[i]=resource(i,type,k?1198807:1800));
  entries[148]=entries[128];
  const p=page(entries);
  for (let i=0;i<2;i++){
    const data=p.call();
    assert.equal(data.stream,true);
    assert.equal(data.list.length,4);
    assert.ok(data.list.every(x=>x.hls && x.ext==='m3u8' && !x.bytes));
    assert.equal(data.list[0].playlistBytes,1800);
    assert.equal(data.list[1].playlistBytes,1198807);
    assert.doesNotMatch(JSON.stringify(data),/stream\?|ref=|blob:/);
  }
  assert.equal(p.requests.length,0);
});

test('recognize playlist MIME variants and preserve ordinary .m3u8 detection',()=>{
  const p=page([
    resource('a','Application/X-MpegURL; charset=utf-8'),
    resource('b','audio/mpegurl'),resource('c','audio/x-mpegurl'),
    {name:origin+'/normal.m3u8?quality=720'},
    {name:origin+'/normal.m3u8?quality=720',contentType:type},
    resource('d','application/mpegurl')
  ]);
  assert.equal(p.call().list.length,5);
  assert.equal(p.requests.length,0);
});

test('ignore segments, opaque API calls, error responses and invalid URLs',()=>{
  const p=page([
    ...['video/mp2t','image/jpeg','application/octet-stream','application/json',
        'text/plain','application/x-mpegurl-fake',''].map((t,i)=>resource(i,t)),
    {...resource(7),responseStatus:403},
    ...['data:,x','blob:example','https://u:p@example.org/a','/part.ts','/part.m4s']
      .map(name=>({name,contentType:type}))
  ]);
  assert.equal(p.call().list.length,0);
  assert.equal(p.requests.length,0);
});

test('late playlist is retained after resource timing buffer fills, without probing',()=>{
  const p=page(Array.from({length:250},(_,i)=>resource(i,'video/mp2t')));
  assert.equal(p.call().list.length,0);
  p.emit([resource('new'),resource('new'),resource('part','video/mp2t')]);
  assert.equal(p.call().list.length,1);
  assert.equal(p.requests.length,0);
});

test('only manual inspection reads the original URL and still rejects protected playlists',async()=>{
  const entry=resource('one%2Ftwo&mode=demo');
  const p=page([entry],'#EXTM3U\n#EXT-X-KEY:METHOD=AES-128\n#EXTINF:1,\n1.ts\n#EXT-X-ENDLIST');
  assert.equal(p.call().list.length,1);
  assert.equal(p.requests.length,0);
  p.call('inspect');
  await new Promise(r=>setImmediate(r));
  const item=p.call().list[0];
  assert.equal(item.state,'error');
  assert.match(item.message,/加密/);
  assert.deepEqual(p.requests,[entry.name]);
});
test('recognize explicit playlist hints without following nested query URLs',async()=>{
  const rows=['/get?file=dir%2Findex.m3u8%3Fk%3D1','/get?format=m3u8','/get?mime=application%2Fx-mpegURL',
    '/list%2Em3u8','/list.m3u8/','/list.m3u8;v=1','/log?referrer=test.m3u8','/play?format=hls',
    '/get?token=playlist.m3u8','/get?url=movie.m3u8.jpg'].map(path=>({name:origin+path}));
  const p=page(rows,'#EXTM3U\n#EXTINF:3,\n1.ts\n#EXT-X-ENDLIST');
  assert.equal(p.call().list.length,6);
  assert.equal(p.requests.length,0);
  p.call('inspect');
  await new Promise(r=>setImmediate(r));
  assert.deepEqual(p.requests,[rows[0].name]);
  assert.equal(p.call().list[0].count,1);
});
test('nested open shadow video, typed preload, and same-origin frame resources',()=>{
  const v={currentSrc:origin+'/shadow?format=m3u8'};
  const shadowRoot={querySelectorAll:q=>q==='video'?[v]:q.startsWith('a[')?[{href:origin+'/preload',type:'application/x-m3u8'}]:[]};
  const frame={defaultView:{performance:{getEntriesByType:()=>[resource('frame')]}},
    querySelectorAll:q=>q==='*'?[{shadowRoot}]:[]};
  const p=page([],null,[{localName:'iframe',contentDocument:frame},{localName:'iframe',contentDocument:null}]);
  const result=p.call();
  assert.equal(result.list.length,3);
  assert(result.list.every(x=>x.hls));
  assert(result.list[0].current);
  assert.equal(result.blocked,true);
  assert.equal(p.requests.length,0);
});
test('new playlists can replace old entries at the listing limit without churn',()=>{
  const p=page(Array.from({length:55},(_,i)=>resource(i)));
  const first=p.call();
  assert.equal(first.list.length,50);assert(first.capped);
  assert.equal(first.list.at(-1).id,55);
  assert.deepEqual(p.call().list,first.list);
  p.emit([resource('fresh')]);
  assert.equal(p.call().list.at(-1).id,56);
  assert.equal(p.requests.length,0);
});
