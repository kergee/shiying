(() => {
  // Separate transport for each background job. Keep the page fetch and
  // the worker's host/credential policy isolated, even with concurrent jobs.
  function withFetch(request,timeout=45000){
  const MiB=1024*1024, step=4*MiB, block=512*1024;
  const fail=message=>{throw new Error(message);};
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const httpError=status=>[403,401,410].includes(status)?
    '链接失效或被拒绝（'+status+'）。请刷新原文，重新播放后再试。':'服务器返回 HTTP '+status+'。';

  // The consumer is awaited before the next read. Retry only after restoring
  // the file cursor and parser to the state before this response.
  async function receive(url,range,signal,begin,consume,rewind){
    for(let attempt=0;attempt<3;attempt++){
      signal.throwIfAborted();
      const stop=new AbortController(), cancel=()=>stop.abort();
      signal.addEventListener('abort',cancel,{once:true});
      let timer,reading=false,reader;
      const network=async fn=>{
        reading=true;timer=setTimeout(cancel,timeout);
        const r=await fn();
        clearTimeout(timer);reading=false;return r;
      };
      try{
        const headers=range?{Range:'bytes='+range.join('-')}:{};
        const r=await network(()=>request(url,{headers,signal:stop.signal,credentials:'same-origin',cache:'no-store'}));
        if(r.status>=500 && attempt<2){reading=true;throw new Error('HTTP '+r.status);}
        if(r.status===416 && begin(r,null)===false)return {status:416,size:0};
        if(![200,206].includes(r.status))throw Object.assign(new Error(httpError(r.status)),{status:r.status});
        const raw=r.headers.get('Content-Range');
        const cr=raw?.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/i);
        if(raw&&!cr)fail('分段响应格式不正确。');
        if(cr&&(+cr[1]!== (range?.[0]??0) || +cr[2]<+cr[1] ||
          (cr[3]!=='*'&& +cr[2]>=+cr[3])))fail('服务器返回的分片位置不匹配。');
        begin(r,cr);
        if(!r.body)fail('服务器返回空文件。');
        reader=r.body.getReader();
        let size=0;
        while(true){
          signal.throwIfAborted();
          const {value,done}=await network(()=>reader.read());
          if(done)break;
          size+=value.byteLength;
          if(range&&r.status===206&&size>range[1]-range[0]+1)fail('服务器返回的数据超过请求范围。');
          for(let pos=0;pos<value.byteLength;pos+=block){
            signal.throwIfAborted();
            await consume(value.subarray(pos,pos+block));
          }
        }
        const known=r.headers.get('Content-Length');
        if(!size || (cr&&+cr[2]-+cr[1]+1!==size) ||
          (known && !r.headers.get('Content-Encoding') && Number(known)!==size)){
          reading=true;throw new Error('响应被截断。');
        }
        return {status:r.status,size,base:r.url||url};
      }catch(e){
        stop.abort(); signal.throwIfAborted();
        if(!reading||e?.noRetry)throw e;
        if(attempt===2)fail('读取中断或响应不完整，请检查网络及网站的跨域限制。');
        await rewind();await wait(350*(attempt+1));
      }finally{
        clearTimeout(timer);signal.removeEventListener('abort',cancel);
        stop.abort();
        if(reader)await reader.cancel().catch(()=>{});
      }
    }
  }

  async function readSmallFile(url,signal,kind){
    let size=0;const chunks=[];
    const info=await receive(url,null,signal,r=>{
      if(r.status!==200)fail('未取得完整的'+kind+'。');
      if(!r.headers.get('Content-Encoding')&&Number(r.headers.get('Content-Length'))>4*MiB)
        fail(kind+'超过 4 MiB。');
    },bytes=>{
      if((size+=bytes.length)>4*MiB)fail(kind+'超过 4 MiB。');
      chunks.push(bytes);
    },()=>{chunks.length=0;size=0;});
    return {file:new Blob(chunks),base:info.base};
  }
  async function playlist(url,signal){
    const {file,base}=await readSmallFile(url,signal,'播放清单');
    return SYHls.parse(await file.text(),base);
  }
  async function subtitle(url,signal){
    return (await readSmallFile(url,signal,'字幕文件')).file;
  }

  // Top-level ISO BMFF box scanner. Only the next header (at most 16 bytes)
  // and the payload length still to skip survive across writes.
  function boxes(){return {header:[],skip:0,meta:false,media:false,fragment:false};}
  function inspect(s,data){
    for(let i=0;i<data.length;){
      if(s.skip){const n=Math.min(s.skip,data.length-i);i+=n;s.skip-=n;continue;}
      s.header.push(data[i++]);
      if(s.header.length<8)continue;
      const view=new DataView(Uint8Array.from(s.header).buffer);
      let n=view.getUint32(0);
      if(n===1&&s.header.length<16)continue;
      if(n===1)n=Number(view.getBigUint64(8));
      else if(!n)n=Infinity;
      if(n<s.header.length || (n!==Infinity&&!Number.isSafeInteger(n)))fail('MP4 数据长度异常。');
      const type=String.fromCharCode(...s.header.slice(4,8));
      if(type==='moov')s.meta=true;
      if(type==='moof')s.fragment=true;
      if(type==='mdat'&&n>s.header.length)s.media=true;
      s.skip=n-s.header.length;s.header=[];
    }
  }
  function verify(s,kind){
    if(s.header.length || (s.skip!==0&&s.skip!==Infinity) ||
      (kind!=='segment'&&!s.meta) || (kind!=='init'&&!s.media) ||
      (kind==='segment'&&!s.fragment))fail('MP4 数据不完整，已停止保存。');
  }
  const snapshot=s=>({...s,header:[...s.header]});
  function quota(maxMiB){
    const value=Number.isSafeInteger(maxMiB)&&maxMiB>=0&&maxMiB<=8589934591?maxMiB:512;
    const limit=value===0?Infinity:value*MiB;
    return {limit,check(n){if(n>limit)fail('视频超过 '+value+' MiB。请调整单文件上限后重试。');}};
  }
  async function fingerprint(part,signal){
    let mark=SYResume.marker(),size=0;
    await receive(part.url,part.range,signal,(r,cr)=>{
      if(part.range ? r.status!==206||cr&&+cr[2]!==part.range[1] : r.status!==200)
        fail('来源不再支持相同的分片范围。');
    },async bytes=>{size+=bytes.length;await mark.push(bytes);},
    ()=>{size=0;mark=SYResume.marker();});
    if(part.range&&size!==part.range[1]-part.range[0]+1)fail('核对片段的长度已变化。');
    return mark.finish();
  }
  function anchors(point,current){
    const prior=point?.anchors||[];
    // Always compare init (when present), first media and the last complete part.
    return [...prior.filter(a=>a.i===0||a.firstMedia),current];
  }
  async function direct(x,sink,signal,q,point=null){
    let total=point?.total||x.bytes,version=point?.version||'',start=point?.position||0,
      format=point?.format||'',head=[],signature=point?.signature||'',s=point?snapshot(point.parser):boxes();
    const url=x.url;
    if(point){
      if(x.bytes&&total&&total!==x.bytes)fail('视频大小发生变化。');
      if(!point.anchors?.length||point.anchors.at(-1).range[1]!==start-1)fail('无法核对文件断点。');
      for(const a of point.anchors){
        if(await fingerprint({url,range:a.range},signal)!==a.hash)fail('视频内容已变化，停止续传。');
      }
      x.done=start;x.bytes=total;
    }
    q.check(total);
    while(!total||start<total){
      await sink.ready?.();
      const end=Math.min(start+step,total||Infinity,q.limit+1)-1;
      const saved=snapshot(s);
      let prefix=[],mark=sink.resumable?SYResume.marker():null;
      const r=await receive(url,[start,end],signal,(res,cr)=>{
        if(res.status===416){
          if(start&&!total&&start%step===0)return false;
          fail(httpError(416));
        }
        if(start&&res.status!==206)fail('服务器没有按指定范围返回视频。');
        x.range=res.status===206;
        const v=res.headers.get('ETag')||res.headers.get('Last-Modified');
        if(version&&v&&version!==v)fail('下载期间视频已变化，请重新播放。');
        version=v||version;
        const length=Number(res.headers.get('Content-Length'));
        const actual=res.status===200?length:(cr&&cr[3]!=='*'?Number(cr[3]):0);
        if(actual){
          if(total&&actual!==total)fail('文件大小发生变化。');
          total=x.bytes=actual;q.check(total);
        }
      },async bytes=>{
        const next=x.done+bytes.length;q.check(next);
        if(total&&next>total)fail('视频大小超出预期。');
        if(prefix.length<24){
          prefix.push(...bytes.subarray(0,24-prefix.length));
          if(start&&prefix.length===24&&prefix.join(',')===signature)fail('服务器重复返回了首段。');
        }
        if(!format){
          const n=Math.min(8-head.length,bytes.length);
          head.push(...bytes.subarray(0,n));
          if(head.length===8){
            if(head.slice(0,4).join(',')==='26,69,223,163')format='webm';
            else if(['ftyp','moov','mdat','free','wide'].includes(String.fromCharCode(...head.slice(4))))format='mp4';
            else fail('返回内容无法识别为 MP4 或 WebM。');
            if(sink.disk&&format!==x.ext)fail('实际格式与所选扩展名不同，已停止写入。');
            x.ext=format;
            if(format==='mp4'){inspect(s,Uint8Array.from(head));inspect(s,bytes.subarray(n));}
          }
        }else if(format==='mp4')inspect(s,bytes);
        if(mark)await mark.push(bytes);
        await sink.write(bytes);x.done=next;
      },async()=>{
        await sink.rewind(start);x.done=start;s=snapshot(saved);prefix=[];
        if(mark)mark=SYResume.marker();
        if(!start){head=[];format='';}
      });
      if(!start)signature=prefix.join(',');
      if(mark&&r.status===206&&sink.disk){
        if(total===x.done&&format==='mp4')verify(s,'file');
        const a={i:start,range:[start,start+r.size-1],hash:await mark.finish()};
        point={position:x.done,version:version.slice(0,256),total,format,signature,
          parser:snapshot(s),anchors:anchors(point,a)};
        await sink.checkpoint(point);
      }
      start+=r.size;
      if(r.status!==206||start===total||(!total&&r.size<step))break;
    }
    if(!format||start<32||(total&&total!==start))fail('文件不完整。');
    if(format==='mp4')verify(s,'file');
  }
  function concurrency(value){
    return Number.isInteger(value)&&value>=1&&value<=8?value:4;
  }
  async function hls(plan,x,sink,signal,q,threads,point=null){
    x.count=plan.count;x.index=point?.index||0;x.duration=plan.duration;
    x.done=point?.position||0;q.check(x.done);
    const total=plan.parts.reduce((n,p)=>p.range?n+p.range[1]-p.range[0]+1:NaN,0);
    x.bytes=total||0;q.check(x.bytes);
    const pool=new AbortController(), stop=()=>pool.abort(signal.reason);
    signal.throwIfAborted();
    signal.addEventListener('abort',stop,{once:true});
    const width=Math.min(concurrency(threads),plan.parts.length);
    let next=point?.next||0,head=next,received=x.done,tail=Promise.resolve();
    // One ordered write turn per part. Only the head may touch the file cursor.
    // A later request pauses its reader after 2 MiB or 128 pending blocks.
    async function download(i,turn){
      const part=plan.parts[i], pending=[];
      let start=null,s=boxes(),size=0,mark=sink.resumable?SYResume.marker():null;
      async function write(bytes){
        pool.signal.throwIfAborted();
        await sink.write(bytes);
        x.done+=bytes.length;
      }
      async function takeTurn(){
        if(start!==null)return;
        await turn;
        pool.signal.throwIfAborted();
        start=x.done;
        for(const bytes of pending)await write(bytes);
        pending.length=0;
      }
      await receive(part.url,part.range,pool.signal,(r,cr)=>{
        if(part.range){
          if(r.status!==206)fail('服务器未返回指定的字节范围。');
          if(cr&&+cr[2]!==part.range[1])fail('分片结束位置不一致。');
        }else if(r.status!==200)fail('服务器没有返回完整的媒体分片。');
        if(!r.headers.get('Content-Encoding'))q.check(received+Number(r.headers.get('Content-Length')));
      },async bytes=>{
        q.check(received+bytes.length);
        if(plan.ext==='mp4')inspect(s,bytes);
        else for(let i=(188-size%188)%188;i<bytes.length;i+=188){
          if(bytes[i]!==0x47)fail('此分片不是标准 MPEG-TS，已停止合并。');
        }
        received+=bytes.length;size+=bytes.length;
        if(mark)await mark.push(bytes);
        if(i!==head && size<=2*MiB && pending.length<128)pending.push(bytes.slice());
        else {await takeTurn();await write(bytes);}
      },async()=>{
        // Retrying a prefetched part must never truncate a preceding part.
        if(start!==null && x.done!==start){await sink.rewind(start);x.done=start;}
        received-=size;pending.length=0;size=0;s=boxes();
        if(mark)mark=SYResume.marker();
      });
      if(part.range&&size!==part.range[1]-part.range[0]+1)fail('分片长度不一致。');
      if(plan.ext==='ts'&&size%188)fail('TS 分片被截断。');
      if(plan.ext==='mp4')verify(s,part.init?'init':'segment');
      await takeTurn();
      if(x.done!==start+size)fail('分片写入长度不一致。');
      if(mark){
        const a={i,hash:await mark.finish(),firstMedia:!part.init&&x.index===0};
        point={next:i+1,index:x.index+Number(!part.init),position:x.done,anchors:anchors(point,a)};
        await sink.checkpoint(point);
      }
      if(!part.init)x.index++;
      head++;
    }
    async function worker(){
      while(next<plan.parts.length && !pool.signal.aborted){
        if(sink.ready){
          try{await sink.ready(pool.signal);}catch(e){pool.abort(e);return;}
          if(next>=plan.parts.length||pool.signal.aborted)return;
        }
        const i=next++,turn=tail;
        let release;
        tail=new Promise(resolve=>{release=resolve;});
        try{await download(i,turn);}
        catch(e){pool.abort(e);}
        finally{release();}
      }
    }
    try{
      await Promise.all(Array.from({length:width},worker));
      pool.signal.throwIfAborted();
      if(x.done!==received || (total&&total!==x.done))fail('合并后的文件大小不一致。');
    }finally{signal.removeEventListener('abort',stop);}
  }
  return {playlist,subtitle,quota,direct,hls,concurrency,fingerprint,withFetch};
  }
  globalThis.SYTransfer=withFetch((url,opts)=>fetch(url,opts));
})();
