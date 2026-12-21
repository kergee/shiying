(() => {
  if (globalThis.__shiyingV1 && globalThis.__shiyingV1.id === chrome.runtime.id) return;
  globalThis.__shiyingV1 = {id:chrome.runtime.id};
  const articles = location.hostname === 'mp.weixin.qq.com';
  const items = new Map();
  const memoryLimit=32*1024*1024;
  let serial = 0, running = null, lastCount = -1;
  const errors = msg => { throw new Error(msg); };
  const tag = () => (articles && document.querySelector('#activity-name')?.textContent.trim()) ||
    document.title.trim() || '网页视频';
  function add(src, video, bytes=0, hint=false) {
    if(!src) return;
    let u;
    try { u = new URL(src,document.baseURI); } catch {return;}
    if(!/^https?:$/.test(u.protocol) || u.username || u.password) return;
    u.hash='';
    const ext = hint ? "m3u8" : /\.(mp4|webm|m3u8)$/i.exec(u.pathname)?.[1].toLowerCase();
    if(!ext && !video && u.hostname !== 'mpvideo.qpic.cn') return;
    if(/\.(mpd|ts|m4s|mov|ogg|mkv)$/i.test(u.pathname)) return;
    const key = u.origin+u.pathname;
    const idKey = u.hostname==='mpvideo.qpic.cn' && ext==='mp4' ? key : u.href;
    let x = items.get(idKey);
    if(!x){
      if(items.size>=50) return;
      x = {id:++serial,hls:ext==="m3u8",url:u.href,host:u.hostname,ext:ext||'mp4',bytes:0,w:0,h:0,duration:0,state:'ready',done:0};
      items.set(idKey,x);
    }
    if(hint){x.hls=true;x.ext="m3u8";}
    if(bytes>0) x.bytes=bytes;
    if(video){
      x.current=true; x.node=video; x.url=u.href;
      if(video.videoWidth) {x.w=video.videoWidth; x.h=video.videoHeight;}
      if(Number.isFinite(video.duration)) x.duration=video.duration;
      if(video.mediaKeys) x.protected=true;
    } else if (!x.current && bytes>0) x.url=u.href;
  }
  function scan(){
    for(const x of items.values()) x.current=false;
    const videos=[...document.querySelectorAll('video')];
    for(const v of videos){
      const src=v.currentSrc||v.src||v.querySelector('source[src]')?.src;
      add(src,v);
      for(const node of v.querySelectorAll?.('source[src]')||[]){
        if(/\.m3u8(?:[?#]|$)/i.test(node.src)||/mpegurl/i.test(node.type))add(node.src,v,0,true);
      }
    }
    // Also find HLS players which attach a MediaSource blob to the video.
    for(const r of globalThis.performance?.getEntriesByType('resource')||[]){
      if(/\.m3u8(?:[?#]|$)/i.test(r.name)&&!childLists.has(r.name))add(r.name);
    }
    for(const a of document.querySelectorAll('a[href*=".m3u8" i]')){
      if(/\.m3u8(?:[?#]|$)/i.test(a.href)&&!childLists.has(a.href))add(a.href);
    }
    if(articles) {
      for(const r of performance.getEntriesByType('resource')) {
        if(r.initiatorType==='video' && r.name.startsWith('https://mpvideo.qpic.cn/')) add(r.name);
      }
    } else {
      for (const [key,x] of items) if(!x.current && !x.hls && x!==running) items.delete(key);
    }
    if(lastCount!==items.size) {
      lastCount=items.size;
      chrome.runtime.sendMessage({op:'count',count:lastCount}).catch(()=>{});
    }
    const list = [...items.values()].sort((a,b)=>Number(b.current)-Number(a.current) ||
      b.w*b.h-a.w*a.h || b.bytes-a.bytes);
    return {title:tag(),articles,stream:videos.some(v=>v.currentSrc?.startsWith('blob:')),
      list:list.map(({url,node,controller,variants,...safe})=>safe)};
  }
  function filename(name,ext) {
    let s=String(name||tag()).replace(/[\x00-\x1f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/g,' ')
      .replace(/\s+/g,' ').trim().replace(/\.(mp4|webm|ts|m3u8)$/i,'').slice(0,112).replace(/[. ]+$/g,'');
    if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s)) s='_'+s;
    return (s||'网页视频')+'.'+ext;
  }
  const childLists=new Set();
  async function resolveHls(x,m,signal){
    x.phase='正在读取播放清单…';
    let plan=await SYTransfer.playlist(x.url,signal);
    if(plan.variants){
      const prev=x.variants?.[m.quality];
      const selected=prev?(plan.variants.find(v=>v.url===prev.url)||plan.variants.find(v=>v.label===prev.label)):plan.variants[0];
      if(!selected && m.op!=='inspect')errors('清晰度已变化，请重新读取清单。');
      x.variants=plan.variants;
      x.choices=plan.variants.map(v=>v.label);
      if(m.op==='inspect'){
        x.message='已列出可用画质，默认选择最高分辨率。';return;
      }
      childLists.add(selected.url);
      plan=await SYTransfer.playlist(selected.url,signal);
      if(plan.variants)errors('暂不支持多层嵌套主清单。');
    }
    x.output=plan.ext;x.duration=plan.duration;x.count=plan.count;x.index=0;
    x.message=plan.count+' 个分片 · 将保存为 '+plan.ext.toUpperCase();
    return plan;
  }
  function createSink(x,m,signal){
    let chunks=[],writer=null,position=0;
    async function start(){
      if(writer)return;
      writer=await openSYDisk(x,filename(m.name,x.output||x.ext),signal);
      for(const chunk of chunks)await writer.write(chunk);
      chunks=[];
    }
    return {
      start,
      get disk(){return !!writer;},
      async write(bytes){
        if(!writer&&(x.bytes>=memoryLimit||position+bytes.length>=memoryLimit))await start();
        if(writer)await writer.write(bytes);
        else chunks.push(bytes.slice());
        position+=bytes.length;
      },
      async rewind(size){
        if(writer)await writer.rewind(size);
        else while(position>size)position-=chunks.pop().length;
        position=size;
      },
      async finish(){
        if(writer){
          await writer.finish();
          x.state='saved';x.message='已保存到所选位置。';return;
        }
        const file=new Blob(chunks,{type:'video/'+x.ext});
        if(file.size!==x.done)errors('文件长度不一致。');
        const link=document.createElement('a');
        link.href=URL.createObjectURL(file);link.download=filename(m.name,x.ext);
        setTimeout(()=>URL.revokeObjectURL(link.href),60000);
        link.click();x.state='sent';x.message='已交给浏览器保存，可在下载列表查看。';
      },
      abort(message){writer?.abort(message);}
    };
  }
  async function run(x,m){
    const signal=x.controller.signal;
    const q=SYTransfer.quota(m.maxMiB);
    const sink=createSink(x,m,signal);
    try{
      const plan=x.hls?await resolveHls(x,m,signal):null;
      if(m.op==='inspect'){x.state='ready';return;}
      if(plan){
        x.bytes=plan.parts.reduce((n,p)=>p.range?n+p.range[1]-p.range[0]+1:NaN,0)||0;
      }
      q.check(x.bytes);
      if(m.disk||plan||x.bytes>=memoryLimit)await sink.start();
      if(plan)await SYTransfer.hls(plan,x,sink,signal,q);
      else await SYTransfer.direct(x,sink,signal,q);
      signal.throwIfAborted();
      await sink.finish();x.bytes=x.done;
    }catch(e){
      const cancelled=signal.aborted&&signal.reason?.name==='AbortError';
      x.state=cancelled?'ready':'error';
      x.message=cancelled?'已取消下载。':signal.reason?.message||e.message;
      sink.abort(x.message);
    }finally{
      x.committing=false;x.phase='';running=null;delete x.controller;
    }
  }
  chrome.runtime.onMessage.addListener((m,s,reply)=>{
    if(s.id!==chrome.runtime.id)return;
    if(m.op==='observed'){add(m.src,null,m.bytes);scan();reply(true);return;}
    if(!['scan','save','inspect','cancel','locate'].includes(m.op))return;
    if(m.op==='scan'){reply(scan());return;}
    const x=[...items.values()].find(x=>x.id===m.id);
    if(!x){reply({error:'资源已更新，请重新扫描。'});return;}
    if(m.op==='cancel'&&!x.committing)x.controller?.abort();
    if(m.op==='locate')x.node?.scrollIntoView({block:'center',behavior:'smooth'});
    if(m.op==='save'||m.op==='inspect'){
      if(running||x.protected){reply({error:'当前无法开始下载。'});return;}
      x.controller=new AbortController();running=x;x.state='busy';x.done=0;x.message='';
      run(x,m);
    }
    reply(scan());
  });

  if(articles){
    for(const ev of ['loadedmetadata','playing','resize']) document.addEventListener(ev,e=>{
      if(e.target instanceof HTMLVideoElement) scan();
    },true);
    scan();
  }
})();
