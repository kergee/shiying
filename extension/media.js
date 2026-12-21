(() => {
  if (globalThis.__shiyingV1 && globalThis.__shiyingV1.id === chrome.runtime.id) return;
  globalThis.__shiyingV1 = {id:chrome.runtime.id};
  const articles = location.hostname === 'mp.weixin.qq.com';
  const items = new Map();
  const MiB = 1024 * 1024, STEP = 4 * MiB;
  let serial = 0, running = null, lastCount = -1;
  const errors = msg => { throw new Error(msg); };
  const tag = () => (articles && document.querySelector('#activity-name')?.textContent.trim()) ||
    document.title.trim() || '网页视频';
  function add(src, video, bytes=0) {
    if(!src) return;
    let u;
    try { u = new URL(src,document.baseURI); } catch {return;}
    if(!/^https?:$/.test(u.protocol) || u.username || u.password) return;
    u.hash='';
    const ext = /\.(mp4|webm)$/i.exec(u.pathname)?.[1].toLowerCase();
    if(!ext && !video && u.hostname !== 'mpvideo.qpic.cn') return;
    if(/\.(m3u8|mpd|ts|m4s|mov|ogg|mkv)$/i.test(u.pathname)) return;
    const key = u.origin+u.pathname;
    const idKey = u.hostname==='mpvideo.qpic.cn' && ext==='mp4' ? key : u.href;
    let x = items.get(idKey);
    if(!x){
      if(items.size>=50) return;
      x = {id:++serial,url:u.href,host:u.hostname,ext:ext||'mp4',bytes:0,w:0,h:0,duration:0,state:'ready',done:0};
      items.set(idKey,x);
    }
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
    for(const v of videos) add(v.currentSrc||v.src||v.querySelector('source[src]')?.src,v);
    if(articles) {
      for(const r of performance.getEntriesByType('resource')) {
        if(r.initiatorType==='video' && r.name.startsWith('https://mpvideo.qpic.cn/')) add(r.name);
      }
    } else {
      for (const [key,x] of items) if(!x.current && x!==running) items.delete(key);
    }
    if(lastCount!==items.size) {
      lastCount=items.size;
      chrome.runtime.sendMessage({op:'count',count:lastCount}).catch(()=>{});
    }
    const list = [...items.values()].sort((a,b)=>Number(b.current)-Number(a.current) ||
      b.w*b.h-a.w*a.h || b.bytes-a.bytes);
    return {title:tag(),articles,stream:videos.some(v=>v.currentSrc.startsWith('blob:')),
      list:list.map(({url,node,controller,...safe})=>safe)};
  }
  function filename(name,ext) {
    let s=String(name||tag()).replace(/[\x00-\x1f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/g,' ')
      .replace(/\s+/g,' ').trim().replace(/\.(mp4|webm)$/i,'').slice(0,112).replace(/[. ]+$/g,'');
    if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s)) s='_'+s;
    return (s||'网页视频')+'.'+ext;
  }
  const delay = ms=>new Promise(r=>setTimeout(r,ms));
  async function request(url,start,end,signal,limit,limitMessage) {
    for(let attempt=0; ; attempt++){
      signal.throwIfAborted();
      const stop = new AbortController();
      const cancel = ()=>stop.abort();
      signal.addEventListener('abort',cancel,{once:true});
      const timer=setTimeout(cancel,45000);
      try {
        const r=await fetch(url,{signal:stop.signal,headers:{Range:'bytes='+start+'-'+end},
          credentials:'same-origin',cache:'no-store'});
        if(r.status>=500 && attempt<2) {await r.body?.cancel(); throw new TypeError('暂时不可用');}
        if(![200,206].includes(r.status)) return {status:r.status};
        const cap=r.status===206?end-start+1:limit;
        let size=0;
        if(Number(r.headers.get('Content-Length'))>cap){
          await r.body?.cancel(); errors(r.status===200 ? limitMessage : '响应超过请求的分段大小。');
        }
        const chunks=[],reader=r.body.getReader();
        while(true){
          const result=await reader.read();
          if(result.done)break;
          size+=result.value.length;
          if(size>cap){await reader.cancel();errors(r.status===200 ? limitMessage : '服务器返回的数据超过预期大小。');}
          chunks.push(result.value);
        }
        return {status:r.status,blob:new Blob(chunks),range:r.headers.get('Content-Range'),
          version:r.headers.get('ETag')||r.headers.get('Last-Modified')};
      } catch(e) {
        signal.throwIfAborted();
        if(!(e instanceof TypeError) && e.name!=='AbortError')throw e;
        if(attempt>=2) errors('网页无法读取视频。请检查网络或网站的跨域限制。');
        await delay(380*(attempt+1));
      } finally {
        clearTimeout(timer); signal.removeEventListener('abort',cancel);
      }
    }
  }
  // Check top-level MP4 box boundaries, including the 64-bit size form.
  // This catches a short final HTTP response even if CORS hides the total.
  async function checkMP4(file) {
    let pos=0,meta=false,media=false;
    for(let i=0;pos<file.size && i<8192;i++){
      const h=new DataView(await file.slice(pos,pos+16).arrayBuffer());
      if(h.byteLength<8) errors('MP4 尾部不完整。');
      const kind=h.getUint32(4);
      let n=h.getUint32(0);
      if(n===0)n=file.size-pos;
      else if(n===1){
        if(h.byteLength<16) errors('MP4 数据头不完整。');
        n=Number(h.getBigUint64(8));
        if(n<16) errors('MP4 数据长度异常。');
      }
      if(n<8 || n>file.size-pos) errors('MP4 数据不完整，请重新播放后再试。');
      if(kind===0x6d6f6f76) meta=true;
      if(kind===0x6d646174 && n>8) media=true;
      pos+=n;
    }
    if(!meta || !media || pos!==file.size) errors('未取得完整的 MP4 视频，请切换到普通视频源。');
  }
  async function save(x,name,controller,maxMiB) {
    const setting=Number.isSafeInteger(maxMiB)&&maxMiB>=0&&maxMiB<=8589934591?maxMiB:512;
    const limit=setting===0?Infinity:setting*MiB;
    const limitMessage='视频超过 '+setting+' MiB。可在下方调整单文件上限后重试。';
    const signal=controller.signal, url=x.url;
    const chunks=[];
    let total=x.bytes, offset=0, version='', lastHeader='';
    try{
      while(true) {
        if(total>limit || offset>limit) errors(limitMessage);
        const end=Math.min(offset+STEP,total||Infinity,limit+1)-1;
        const {status,blob,range,version:v}=await request(url,offset,end,signal,limit,limitMessage);
        if(status===416 && offset && !total && offset%STEP===0) break;
        if(status===401||status===403||status===410) errors('链接失效或被拒绝（'+status+'）。请刷新原文，重新播放后再试。');
        if(![206,200].includes(status)) errors('服务器返回 HTTP '+status+'，请重新播放视频。');
        if(!blob.size) errors('服务器返回空文件。');
        if(version && v && version!==v) errors('下载期间视频发生变化，请重新播放。');
        version=v||version;
        const m=range?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i);
        if(m) {
          if(+m[1]!==offset || +m[2]!==offset+blob.size-1) errors('分段位置不一致，已停止保存。');
          if(m[3]!=='*') {
            if(total && total!==Number(m[3])) errors('文件大小发生变化，请重试。');
            total=Number(m[3]); x.bytes=total;
            if(total>limit) errors(limitMessage);
          }
        }
        if(status===200 && offset) errors('服务器没有按指定范围返回视频。');
        const prefix=Array.from(new Uint8Array(await blob.slice(0,24).arrayBuffer()));
        if(!offset) {
          if(prefix.slice(0,4).join(',')==='26,69,223,163') x.ext='webm';
          else if(['ftyp','styp','moov','mdat','free','wide'].includes(String.fromCharCode(...prefix.slice(4,8)))) x.ext='mp4';
          else errors('返回内容无法识别为普通 MP4 或 WebM，已停止保存。');
          lastHeader=prefix.join(',');
        } else if(prefix.length===24 && prefix.join(',')===lastHeader) errors('服务器重复返回了首段。');
        offset+=blob.size;
        if(offset>limit) errors(limitMessage);
        if(total && offset>total) errors('视频大小超出预期。');
        chunks.push(blob); x.done=offset;
        if(status===200 || total===offset || (!total && blob.size<STEP)) break;
      }
      if(total && offset!==total) errors('文件长度不匹配，请重试。');
      const file=new Blob(chunks,{type:'video/'+x.ext});
      if(file.size!==offset || file.size<32) errors('文件不完整。');
      if(x.ext==='mp4') await checkMP4(file);
      signal.throwIfAborted();
      const link=document.createElement('a');
      link.href=URL.createObjectURL(file); link.download=filename(name,x.ext);
      setTimeout(()=>URL.revokeObjectURL(link.href),60000);
      link.click();
      x.bytes=offset; x.state='sent'; x.message='已交给浏览器保存，可在下载列表查看。';
    } catch(e){
      x.state=signal.aborted?'ready':'error';
      x.message=signal.aborted?'已取消下载。':e.message;
    } finally {running=null; delete x.controller;}
  }
  chrome.runtime.onMessage.addListener((m,s,reply)=>{
    if(s.id!==chrome.runtime.id)return;
    if(m.op==='observed') {add(m.src,null,m.bytes);scan();reply(true);return;}
    if(!['scan','save','cancel','locate'].includes(m.op))return;
    if(m.op==='scan'){reply(scan());return;}
    const x=[...items.values()].find(x=>x.id===m.id);
    if(!x){reply({error:'资源已更新，请重新扫描。'});return;}
    if(m.op==='cancel') x.controller?.abort();
    if(m.op==='locate') x.node?.scrollIntoView({block:'center',behavior:'smooth'});
    if(m.op==='save'){
      if(running||x.protected){reply({error:'当前无法开始下载。'});return;}
      x.controller=new AbortController();running=x;x.state='busy';x.done=0;x.message='';
      save(x,m.name,x.controller,m.maxMiB);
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
