// Nothing stored here contains a playlist, a media URL or a session ticket.
(() => {
  const digest=async data=>{
    const bytes=typeof data==='string'?new TextEncoder().encode(data):data;
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),
      n=>n.toString(16).padStart(2,'0')).join('');
  };
  const page=url=>{
    const u=new URL(url);
    return digest(u.origin+u.pathname);
  };
  // Fixed windows make the fingerprint independent of fetch's chunk boundaries.
  function marker(){
    const buf=new Uint8Array(512*1024),hashes=[];
    let n=0;
    return {
      async push(bytes){
        for(let pos=0;pos<bytes.length;){
          const len=Math.min(buf.length-n,bytes.length-pos);
          buf.set(bytes.subarray(pos,pos+len),n);n+=len;pos+=len;
          if(n===buf.length){hashes.push(await digest(buf));n=0;}
        }
      },
      async finish(){
        if(n)hashes.push(await digest(buf.subarray(0,n)));
        return digest(hashes.join(''));
      }
    };
  }
  async function signature(plan){
    return digest(JSON.stringify([plan.ext,plan.sequence,plan.count,plan.duration,
      plan.parts.map(p=>[!!p.init,p.seconds,p.range])]));
  }
  async function verify(plan,profile,point,signal,check){
    if(await signature(plan)!==profile.signature)throw new Error('清单的分片、时间轴或格式已变化，未接续旧任务。');
    if(!point)return;
    if(!Number.isSafeInteger(point.next)||point.next<1||point.next>plan.parts.length||
      point.index!==point.next-(plan.parts[0].init?1:0)||!point.anchors?.length||
      point.anchors[0].i!==0||point.anchors.at(-1).i!==point.next-1)
      throw new Error('断点记录异常，未接续旧任务。');
    for(const {i,hash} of point.anchors){
      if(await check(plan.parts[i],signal)!==hash)throw new Error('已下载片段与新来源不一致，请核对视频和画质。');
    }
  }
  const expired=e=>[401,403,410].includes(e?.status);
  // The player, not the extension, obtains new authorizations. Only use
  // playlist addresses already seen on this page and verify before appending.
  async function resolve(url,profile,point,signal,io){
    let plan=await io.playlist(url,signal);
    if(plan.variants){
      const choices=plan.variants.filter(v=>v.label===profile.quality);
      if(choices.length!==1)throw new Error('原来的画质已变化，无法自动匹配。');
      plan=await io.playlist(choices[0].url,signal);
    }
    if(!plan.parts)throw new Error('无法匹配原来的播放列表。');
    await verify(plan,profile,point,signal,io.fingerprint);
    return plan;
  }
  async function recover(urls,profile,point,signal,io){
    let error;
    for(const url of [...new Set(urls)].slice(0,8)){
      signal.throwIfAborted();
      try{return await resolve(url,profile,point,signal,io);}
      catch(e){
        signal.throwIfAborted();
        if(e.status===429)throw e;
        if(!error||expired(error))error=e;
      }
    }
    if(error&&!expired(error))throw error;
    throw new Error('链接已失效。请在原网页重新播放，打开拾影后继续任务。');
  }
  globalThis.SYResume={digest,page,marker,signature,verify,expired,recover};
})();
