(() => {
  if (globalThis.__shiyingV1 && globalThis.__shiyingV1.id === chrome.runtime.id) return;
  globalThis.__shiyingV1 = {id:chrome.runtime.id};
  const articles = location.hostname === 'mp.weixin.qq.com';
  const items = new Map();
  const subtitles=SYSubtitles.create();
  let savingSubtitle=false;
  const childLists = new Set();
  const playlistType = /^\s*(?:application|audio|video)\/(?:vnd\.apple\.|x-)?(?:mpegurl|m3u8)\s*(?:;|$)/i;
  const playlistPath = /\.m3u8(?:\/|;[^/]*)?$/i;
  const seen = new WeakSet(), observed = new WeakSet();
  let capped=false;
  function playlistAddress(src){
    if(!src || !/m3u8|mpegurl/i.test(src))return false;
    let u;
    try{u=new URL(src,document.baseURI);}catch{return false;}
    if(playlistPath.test(u.pathname.replace(/%2e/ig,'.')))return true;
    // Keep the original request intact. Never open nested URLs or inspect tokens.
    for(const [key,value] of u.searchParams){
      if(/^(format|type|mime|content_type|output)$/i.test(key) &&
          (/^m3u8$/i.test(value)||playlistType.test(value)))return true;
      if(/^(url|src|file|filename|path|playlist|manifest)$/i.test(key) &&
          playlistPath.test(value.split(/[?#]/,1)[0]))return true;
    }
    return false;
  }
  const memoryLimit=32*1024*1024;
  let serial = 0, running = null, lastCount = -1;
  const errors = msg => { throw new Error(msg); };
  const tag = () => (articles && document.querySelector('#activity-name')?.textContent.trim()) ||
    document.title.trim() || '网页视频';
  // A status page includes players from replies, sometimes re-uploads of the
  // same clip. Use the containing post, never dimensions or rounded duration.
  function statusId(path){
    return /^\/(?:[^/]+|i\/web)\/status\/(\d+)(?:\/|$)/.exec(path)?.[1];
  }
  function belongsToPost(video,id){
    const post=video.closest?.('article');
    if(!post)return false;
    const links=post.querySelectorAll('a[href*="/status/"]');
    let matches=false;
    for(const link of links){
      if(link.origin!==location.origin)continue;
      const owner=statusId(link.pathname);
      if(!owner)continue;
      // A quoted post can have its own permalink in the same article.
      if(link.pathname.endsWith('/analytics'))return owner===id;
      if(owner===id)matches=true;
    }
    return matches;
  }
  function add(src, video, bytes=0, hint=false, recent=false) {
    if(!src) return;
    let u;
    try { u = new URL(src,document.baseURI); } catch {return;}
    if(!/^https?:$/.test(u.protocol) || u.username || u.password) return;
    u.hash='';
    const ext = hint ? "m3u8" : /\.(mp4|webm|m3u8)$/i.exec(u.pathname)?.[1].toLowerCase();
    if(!ext && !video && u.hostname !== 'mpvideo.qpic.cn') return;
    if(/\.(mpd|ts|m4s|mov|ogg|mkv)$/i.test(u.pathname)) return;
    const key = u.origin+u.pathname;
    const taggedClip=u.hostname==='video.twimg.com' && /^\/tweet_video\/[\w-]+\.mp4$/i.test(u.pathname)
      && [...u.searchParams.keys()].every(k=>k==='tag');
    const idKey = (u.hostname==='mpvideo.qpic.cn' && ext==='mp4') || taggedClip ? key : u.href;
    let x = items.get(idKey);
    if(!x){
      if(items.size>=50){
        capped=true;
        if(!video&&!recent)return;
        const stale=[...items].find(([,item])=>!item.current && item!==running);
        if(!stale)return;
        items.delete(stale[0]);
      }
      x = {id:++serial,current:false,hls:ext==="m3u8",url:u.href,host:u.hostname,ext:ext||'mp4',bytes:0,w:0,h:0,duration:0,state:'ready',done:0};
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
    return x;
  }
  function recordResource(r){
    // Use metadata already exposed to the page. Never probe arbitrary API URLs.
    if(seen.has(r))return;
    seen.add(r);
    subtitles.record(r);
    const byType=playlistType.test(r.contentType || '');
    if(!byType && !playlistAddress(r.name))return;
    if(r.responseStatus>=400 || childLists.has(r.name))return;
    const x=add(r.name,null,0,true,true);
    // Manifest size is not the size of the assembled video.
    if(x?.hls && r.decodedBodySize>0)x.playlistBytes=r.decodedBodySize;
  }
  function readResources(view){
    const perf=view?.performance;
    if(!perf)return;
    if(!observed.has(perf) && view.PerformanceObserver?.supportedEntryTypes?.includes('resource')){
      const observer=new view.PerformanceObserver(batch=>{
        for(const r of batch.getEntries())recordResource(r);
      });
      observer.observe({entryTypes:['resource']});
      observed.add(perf);
    }
    for(const r of perf.getEntriesByType('resource'))recordResource(r);
  }
  // Traverse open shadow trees and accessible frames only. Avoid walking every
  // DOM node on each progress poll; an explicit rescan always refreshes roots.
  let roots=[],lastWalk=0,blocked=false;
  function walk(){
    roots=[document];blocked=false;lastWalk=Date.now();
    for(const root of roots){
      for(const el of root.querySelectorAll('*')){
        if(el.shadowRoot)roots.push(el.shadowRoot);
        if(el.localName==='iframe'||el.localName==='frame'){
          const doc=el.contentDocument;
          if(doc)roots.push(doc);
          else blocked=true;
        }
      }
    }
  }
  function scan(refresh=false){
    if(refresh||!roots.length||(!running && Date.now()-lastWalk>2000))walk();
    for(const x of items.values()) x.current=false;
    const videos=[],primary=new Map();
    const postId=/^(?:www\.|mobile\.)?(?:x|twitter)\.com$/.test(location.hostname)&&statusId(location.pathname);
    for(const root of roots){
      subtitles.scan(root);
      for(const v of root.querySelectorAll('video')){
        videos.push(v);
        const src=v.currentSrc||v.src||v.querySelector?.('source[src]')?.src;
        const main=postId&&belongsToPost(v,postId);
        const item=add(src,v,0,playlistAddress(src)||playlistType.test(v.getAttribute?.('type')||''));
        if(main&&item)primary.set(item,{node:v,url:item.url});
        for(const node of v.querySelectorAll?.('source[src]')||[]){
          if(playlistAddress(node.src)||playlistType.test(node.type)){
            const track=add(node.src,v,0,true);
            if(main&&track)primary.set(track,{node:v,url:track.url});
          }
        }
      }
      for(const a of root.querySelectorAll('a[href*="m3u8" i],a[href][type],link[rel~="preload"][href],link[rel~="prefetch"][href]')){
        if(!childLists.has(a.href)&&(playlistAddress(a.href)||playlistType.test(a.type)))add(a.href,null,0,true);
      }
    }
    for(const root of roots){
      if(root===document)readResources(globalThis);
      else if(root.defaultView){
        try{readResources(root.defaultView);}catch{blocked=true;}
      }
    }
    if(articles) {
      for(const r of performance.getEntriesByType('resource')) {
        if(r.initiatorType==='video' && r.name.startsWith('https://mpvideo.qpic.cn/')) add(r.name);
      }
    } else {
      for (const [key,x] of items) if(!x.current && !x.hls && x!==running) items.delete(key);
    }
    // If a reply shares the URL, keep “定位” and the request on the original.
    for(const [item,source] of primary)Object.assign(item,source);
    const count=primary.size||items.size;
    if(lastCount!==count) {
      lastCount=count;
      chrome.runtime.sendMessage({op:'count',count:lastCount}).catch(()=>{});
    }
    const list = [...items.values()].sort((a,b)=>Number(primary.has(b))-Number(primary.has(a)) ||
      Number(b.current)-Number(a.current) ||
      b.w*b.h-a.w*a.h || b.bytes-a.bytes);
    return {title:tag(),articles,blocked,capped,subtitles:subtitles.list(),stream:videos.some(v=>v.currentSrc?.startsWith('blob:')),
      list:list.map(item=>{
        const {url,node,controller,variants,...safe}=item;
        if(primary.size&&!primary.has(item))safe.secondary=true;
        return {...safe,origin:new URL(url).origin};
      })};
  }
  function filename(name,ext) {
    let s=String(name||tag()).replace(/[\x00-\x1f\\/:*?"<>|\u202a-\u202e\u2066-\u2069]/g,' ')
      .replace(/\s+/g,' ').trim().replace(/\.(mp4|webm|ts|m3u8)$/i,'').slice(0,112).replace(/[. ]+$/g,'');
    if(/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s)) s='_'+s;
    return (s||'网页视频')+'.'+ext;
  }
  function handOff(file,name){
    const link=document.createElement('a');
    link.href=URL.createObjectURL(file);link.download=name;
    setTimeout(()=>URL.revokeObjectURL(link.href),60000);
    link.click();
  }
  async function saveSubtitle(m){
    const track=subtitles.get(m.id);
    if(!track)return {error:'字幕已更新，请重新扫描。'};
    if(savingSubtitle)return {error:'正在下载其他字幕，请稍候。'};
    if(!['vtt','srt'].includes(m.format))return {error:'未知字幕格式。'};
    savingSubtitle=true;
    try{
      const file=await SYTransfer.subtitle(track.url,new AbortController().signal);
      const {blob,count}=await SYSubtitles.prepare(file,track.ext,m.format);
      const suffix=track.lang||'sub'+track.id;
      const name=filename(m.name,suffix+'.'+m.format);
      if(m.toFolder){
        const data=await new Promise((resolve,reject)=>{
          const reader=new FileReader();
          reader.onload=()=>resolve(reader.result.split(',')[1]);
          reader.onerror=()=>reject(reader.error);
          reader.readAsDataURL(blob);
        });
        return {count,name,data};
      }
      handOff(blob,name);
      return {count,name};
    }catch(e){
      return {error:e instanceof Error && !/https?:/i.test(e.message)?e.message:'字幕读取失败，请重新播放后再试。'};
    }finally{savingSubtitle=false;}
  }
  async function resolveHls(x,m,signal){
    x.phase='正在读取播放清单…';
    let plan=await SYTransfer.playlist(x.url,signal);
    if(plan.variants){
      const prev=x.variants?.[m.quality];
      const selected=prev?(plan.variants.find(v=>v.url===prev.url)||plan.variants.find(v=>v.label===prev.label)):plan.variants[0];
      if(!selected && m.op!=='inspect')errors('清晰度已变化，请重新读取清单。');
      x.qualityLabel=selected?.label;
      x.variants=plan.variants;
      x.variantOrigins=plan.variants.map(v=>new URL(v.url).origin);
      x.choices=plan.variants.map(v=>v.label);
      if(m.op==='inspect'){
        x.message='已列出可用画质，默认选择最高分辨率。';return;
      }
      childLists.add(selected.url);
      plan=await SYTransfer.playlist(selected.url,signal);
      if(plan.variants)errors('暂不支持多层嵌套主清单。');
    }
    x.partOrigins=[...new Set(plan.parts.map(p=>new URL(p.url).origin))].slice(0,6);
    x.output=plan.ext;x.duration=plan.duration;x.count=plan.count;x.index=0;
    x.message=plan.count+' 个分片 · 将保存为 '+plan.ext.toUpperCase();
    return plan;
  }
  function createSink(x,m,signal,info){
    let chunks=[],writer=null,position=info.offset||0,point=m.resume?.point||null;
    async function start(){
      if(writer)return;
      writer=await openSYDisk(x,filename(m.name,x.output||x.ext),signal,info);
      if(writer.completed)return writer.completed;
      if(writer.continueFrom){
        point=writer.continueFrom;
        position=x.done=point.position;
        x.index=point.index||0;
      }
      for(const chunk of chunks)await writer.write(chunk);
      chunks=[];
    }
    return {
      start,
      get disk(){return !!writer;},
      get point(){return point;},
      get resumable(){return !!info.profile;},
      ready:active=>writer?.ready(active),
      notice:text=>writer?.notice(text),
      async checkpoint(next){
        if(!writer||position!==next.position)errors('断点写入位置异常。');
        await writer.checkpoint(next);point=next;
      },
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
          const result=await writer.finish();
          x.state='saved';x.message=result?.message||'已保存到所选位置。';return;
        }
        const file=new Blob(chunks,{type:'video/'+x.ext});
        if(file.size!==x.done)errors('文件长度不一致。');
        handOff(file,filename(m.name,x.ext));
        x.state='sent';x.message='已交给浏览器保存，可在下载列表查看。';
      },
      abort(message){writer?.abort(message);}
    };
  }
  function currentLists(x){
    scan(true);
    return [x.url,...[...items.values()].reverse().filter(v=>v.hls&&!v.protected).map(v=>v.url)];
  }
  async function transferHls(plan,x,sink,signal,q,profile){
    let failures=0,last=sink.point?.next||0;
    for(;;){
      try{return await SYTransfer.hls(plan,x,sink,signal,q,x.threads,sink.point);}
      catch(e){
        signal.throwIfAborted();
        if(!profile||!SYResume.expired(e))throw e;
        if((sink.point?.next||0)>last){last=sink.point.next;failures=0;}
        if(++failures>1)errors('新清单仍被拒绝。请在原网页重新播放，再从拾影继续。');
        x.phase='链接失效，正在重新读取清单并核对断点…';
        await sink.notice(x.phase);
        await sink.rewind(sink.point?.position||0);
        // Without a completed anchor only the selected playlist is safe to reload.
        plan=await SYResume.recover(sink.point?currentLists(x):[x.url],profile,sink.point,signal,SYTransfer);
        await sink.notice('清单已更新，继续下载。');x.phase='';
      }
    }
  }
  async function run(x,m){
    const signal=x.controller.signal;
    const q=SYTransfer.quota(m.maxMiB);
    const job=m.resume;
    const info={offset:job?.point?.position||0,resumeId:job?.id};
    const sink=createSink(x,m,signal,info);
    try{
      let plan=null;
      if(job){
        q.check(info.offset);
        if(job.page!==await SYResume.page(location.href)||x.hls!==(job.profile.kind==='hls'))
          errors('请返回原视频页面后再继续。');
        if(x.hls){
          x.phase='核对新清单和已完成的分片…';
          plan=await SYResume.recover(currentLists(x),job.profile,job.point,signal,SYTransfer);
          x.output=plan.ext;x.count=plan.count;x.index=job.point.index;x.duration=plan.duration;
        }
        x.done=info.offset;m.name=job.filename;
      }else if(x.hls)plan=await resolveHls(x,m,signal);
      if(m.op==='inspect'){x.state='ready';return;}
      if(globalThis.crypto?.subtle){
        info.page=await SYResume.page(location.href);
        info.profile=job?.profile||(plan?
          {kind:'hls',signature:await SYResume.signature(plan),quality:x.qualityLabel||'',ext:plan.ext}:
          {kind:'direct',signature:await SYResume.page(x.url),ext:x.ext});
      }
      if(job&&!info.profile)errors('当前环境无法验证续传来源。');
      if(plan){
        x.threads=Math.min(plan.parts.length,SYTransfer.concurrency(m.threads));
        x.bytes=plan.parts.reduce((n,p)=>p.range?n+p.range[1]-p.range[0]+1:NaN,0)||0;
      }
      q.check(x.bytes);
      if(job||m.disk||plan||x.bytes>=memoryLimit){
        // This plan is only sent to the worker. Never include it in a
        // checkpoint, a popup status message or a persisted job.
        if(info.profile)info.source={url:x.url,plan,maxMiB:m.maxMiB};
        const completed=await sink.start();
        if(completed){
          x.state='saved';x.done=x.bytes=completed.size;x.message=completed.message;return;
        }
      }
      if(plan)await transferHls(plan,x,sink,signal,q,info.profile);
      else await SYTransfer.direct(x,sink,signal,q,sink.point);
      signal.throwIfAborted();
      await sink.finish();x.bytes=x.done;
    }catch(e){
      const cancelled=signal.aborted&&signal.reason?.name==='AbortError';
      x.state=cancelled?'ready':'error';
      x.message=cancelled?(sink.point?'已停止，断点已保留。':'已取消下载。'):signal.reason?.message||e.message;
      sink.abort(x.message);
    }finally{
      x.committing=false;x.phase='';running=null;delete x.controller;
    }
  }
  function startDownload(x,m,reply){
    if(running||x.protected){reply({error:'当前无法开始下载。'});return;}
    x.controller=new AbortController();running=x;x.state='busy';x.done=0;x.message='';
    run(x,m);
    reply(scan());
  }
  async function resumeDownload(m,reply){
    scan(true);
    const profile=m.resume.profile;
    const sources=[...items.values()].filter(v=>!v.protected);
    let source;
    if(profile.kind==='hls')source=sources.find(v=>v.hls);
    else{
      const direct=sources.filter(v=>!v.hls&&v.ext===profile.ext);
      const keys=await Promise.all(direct.map(v=>SYResume.page(v.url)));
      source=direct[keys.indexOf(profile.signature)]||(direct.length===1?direct[0]:null);
    }
    if(!source){reply({error:'请先在原网页播放此视频，再点继续。'});return;}
    startDownload(source,m,reply);
  }
  chrome.runtime.onMessage.addListener((m,s,reply)=>{
    if(s.id!==chrome.runtime.id)return;
    if(m.op==='subtitle'){saveSubtitle(m).then(reply);return true;}
    if(m.op==='resume'){
      resumeDownload(m,reply).catch(()=>reply({error:'无法匹配原任务，请重新扫描。'}));
      return true;
    }
    if(m.op==='observed'){add(m.src,null,m.bytes);scan();reply(true);return;}
    if(!['scan','save','inspect','cancel','locate'].includes(m.op))return;
    if(m.op==='scan'){reply(scan(m.refresh));return;}
    const x=[...items.values()].find(x=>x.id===m.id);
    if(!x){reply({error:'资源已更新，请重新扫描。'});return;}
    if(m.op==='cancel'&&!x.committing)x.controller?.abort();
    if(m.op==='locate')x.node?.scrollIntoView({block:'center',behavior:'smooth'});
    if(m.op==='save'||m.op==='inspect')return startDownload(x,m,reply);
    reply(scan());
  });

  if(articles){
    for(const ev of ['loadedmetadata','playing','resize']) document.addEventListener(ev,e=>{
      if(e.target instanceof HTMLVideoElement) scan();
    },true);
    scan();
  }
})();
