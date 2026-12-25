// URLs only live for the lifetime of a running transfer. Do not depend on
// activeTab: that grant disappears when the source document goes away.
(() => {
  function host(raw){
    const u=new URL(raw);
    if(!/^https?:$/.test(u.protocol)||u.username||u.password)throw new Error('无效的媒体来源。');
    return u.protocol+'//'+u.hostname+'/*';
  }
  async function create(info,pageURL){
    if(!info.source||!info.profile||info.page!==await SYResume.page(pageURL))return null;
    const {url,plan,maxMiB}=info.source;
    const profile=info.profile;
    const pageOrigin=new URL(pageURL).origin;
    const allowed=new Set((await chrome.permissions.getAll()).origins);
    // Check every host before starting. A playlist can span several CDNs.
    const hasAccess=addr=>allowed.has(host(addr));
    if(plan){
      if(!plan.parts?.length||profile.kind!=='hls'||plan.count!==info.count||
         profile.signature!==await SYResume.signature(plan))return null;
      if(!plan.parts.every(part=>hasAccess(part.url)))return null;
    }else if(!hasAccess(url)||profile.kind!=='direct'||profile.signature!==await SYResume.page(url))return null;
    const io=SYTransfer.withFetch(async(addr,options)=>{
      if(!hasAccess(addr))throw Object.assign(new Error('新的媒体来源未获授权。'),{noRetry:true,requiresPage:true});
      // Never copy browser headers or forward a site's cookies to another host.
      // Redirects fall back to the original page's own request context.
      try{
        const response=await fetch(addr,{...options,redirect:'error',
          credentials:new URL(addr).origin===pageOrigin?'include':'omit'});
        // A sign-in or verification screen can still be an HTTP 200.
        if(response.ok&&/^(text\/html|application\/json)\b/i.test(response.headers.get('content-type')||'')){
          await response.body?.cancel().catch(()=>{});
          throw new Error('非媒体响应');
        }
        return response;
      }catch(e){
        if(options.signal.aborted)throw e;
        throw Object.assign(new Error('后台无法直接读取视频。'),{noRetry:true,requiresPage:true});
      }
    },24000);
    const q=io.quota(maxMiB);
    return async function run(x,sink,signal){
      q.check(x.done);q.check(x.bytes);
      if(!plan)return io.direct(x,sink,signal,q,sink.point);
      let current=plan,previous=-1;
      for(;;){
        try{return await io.hls(current,x,sink,signal,q,info.threads,sink.point);}
        catch(e){
          signal.throwIfAborted();
          const cursor=sink.point?.next||0;
          if(!SYResume.expired(e)||!cursor||cursor===previous)throw e;
          previous=cursor;
          await sink.rewind(sink.point.position);
          sink.notice('正在核对新清单');
          try{
            current=await SYResume.recover([url],profile,sink.point,signal,io);
          }catch(refresh){
            if(refresh.status===429)throw refresh;
            throw Object.assign(new Error('链接失效，请回原网页重新播放后继续。'),{requiresPage:true});
          }
          sink.notice('下载中');
        }
      }
    };
  }
  globalThis.SYIndependent={create,host};
})();
