// Each job starts on a page. Independent jobs continue after port disconnect.
(() => {
  const jobs=new Map(),recent=new Map();
  function problem(e){
    if(e.name==='QuotaExceededError')return '可用空间不足，请检查保存盘和浏览器的剩余空间。';
    if(e.name==='NotAllowedError')return '没有写入权限，请在默认保存位置中重新授权。';
    if(e.name==='NotFoundError')return '原文件夹或续传分片不存在，请检查保存盘。';
    return /^[\u4e00-\u9fff]/.test(e.message)?e.message:'写入失败，请检查文件夹权限和磁盘空间。';
  }
  // Controls and names are private to the extension popup. Completed entries
  // are short-lived, never written to the history of the browser profile.
  chrome.runtime.onMessage.addListener((m,sender,reply)=>{
    if(sender.id!==chrome.runtime.id||sender.url!==chrome.runtime.getURL('popup.html'))return;
    if(m.op==='tasks'){
      reply({active:Array.from(jobs.values(),j=>j.snapshot()),recent:[...recent.values()].reverse()});
    }else if(m.op==='taskControl'){
      if(m.action==='dismiss'){recent.delete(m.key);reply({ok:true});return;}
      reply({ok:jobs.get(m.key)?.control(m.action)===true});
    }
  });
  chrome.runtime.onConnect.addListener(port=>{
    const sender=port.sender;
    if(port.name!=='shiying-writer'||sender?.id!==chrome.runtime.id||!sender.tab||
        sender.frameId!==0||!/^https?:\/\//.test(sender.url||''))return;
    const key=crypto.randomUUID(),tabId=sender.tab.id;
    const state={key,tabId,mode:'checking',phase:'准备中',position:0,paused:false};
    let dir,writer,cache,info,heartbeat,stopping=false,done=false,committing=false;
    let queue=Promise.resolve(),started,pausedAt=0;
    let attached=true,controller,lastReport=0;
    const waiters=new Set();
    const post=m=>{if(attached)try{port.postMessage(m);}catch{}};
    function progress(force=false){
      if(!attached||(!force&&Date.now()-lastReport<450))return;
      lastReport=Date.now();
      const label=state.mode==='independent'?'可关闭原网页':state.mode==='page'?'请保留原网页':'正在检测，暂勿关页';
      post({progress:{position:state.position,total:state.total,index:cache?.job.point?.index||0,label,committing}});
    }
    function snapshot(){
      const seconds=((pausedAt||Date.now())-started)/1000;
      const speed=seconds>=1&&!state.paused&&!committing?(state.position-info.offset)/seconds:0;
      return {...state,speed,locked:stopping||committing||!started,
        saved:cache?.job.point?.position||0,index:cache?.job.point?.index||0};
    }
    function finish(message,failed=false){
      done=true;
      clearInterval(heartbeat);
      jobs.delete(key);
      if(!failed||!cache?.job.point||!attached){
        recent.set(key,{key,tabId,filename:state.filename,message,failed});
        if(recent.size>8)recent.delete(recent.keys().next().value);
      }
    }
    async function stop(error,cancelled=false){
      if(done)return;
      stopping=true;
      if(writer)await writer.abort().catch(()=>{});
      if(cache){
        try{await cache.trim();}catch{error='清理未完成，请检查原目录和续传任务。';}
        finally{await cache.release();}
      }
      finish(error,true);
      if(cancelled)post({cancel:true});
      else post({error});
      if(attached)port.disconnect();
    }
    function control(action){
      if(stopping||committing||done||!started)return false;
      if(action==='stop'){
        stopping=true;state.phase='正在停止';controller?.abort();
        queue=queue.then(()=>stop('下载已停止。',true));
      }else if(action==='pause'||action==='resume'){
        const paused=action==='pause';
        if(paused!==state.paused){
          if(paused)pausedAt=Date.now();
          else{started+=Date.now()-pausedAt;pausedAt=0;}
          state.paused=paused;post({paused});
          if(!paused)for(const resume of [...waiters])resume();
        }
      }else return false;
      return true;
    }
    async function openOutput(){
      const handle=await SYFolder.reserve(dir,info.filename);
      state.filename=handle.name;
      writer=await handle.createWritable({keepExistingData:false});
    }
    async function init(msg){
      if(info||!Number.isSafeInteger(msg.offset)||msg.offset<0||
          !/^[^\\/:*?"<>|\x00-\x1f]{1,140}\.(mp4|webm|ts)$/i.test(msg.filename)||
          (msg.resumeId&&!/^[0-9a-f-]{36}$/.test(msg.resumeId)))throw new Error('无效的下载任务。');
      if([...jobs.values()].some(t=>t.tabId===tabId))throw new Error('此网页已有后台任务。');
      info=msg;
      Object.assign(state,{filename:msg.filename,total:msg.total,count:msg.count,threads:msg.threads,
        jobId:msg.resumeId,position:msg.offset});
      jobs.set(key,{snapshot,control,tabId});
      // An open port alone does not keep an MV3 worker alive. Exchange a
      // heartbeat only while a real job is open, including pauses and merges.
      heartbeat=setInterval(()=>{
        if(attached)post({pulse:true});
        if(controller)chrome.runtime.getPlatformInfo().catch(()=>{});
      },15000);
      dir=await SYCache.destination(msg.resumeId);
      if(!dir)throw new Error('请先在拾影中设置默认保存文件夹。');
      if(await dir.queryPermission({mode:'readwrite'})!=='granted')
        throw new Error('请在默认保存位置中重新授权文件夹，然后重试。');
      state.folder=dir.name;
      if(info.profile){
        cache=await SYCache.session(info,dir);
        state.jobId=cache.job.id;
      }
      if(!cache?.external){
        await openOutput();
        if(info.resumeId){
          state.phase='校验旧版断点';state.position=0;
          await cache.replay(async data=>{await writer.write(data);state.position+=data.length;});
        }
      }
      state.phase='下载中';started=Date.now();
    }
    async function commit(size){
      if(size!==state.position)throw new Error('下载长度不一致。');
      committing=true;state.phase='保存中';progress(true);
      if(cache?.external&&!writer){
        if(cache.job.point?.position!==size)throw new Error('分片尚未全部写入，已停止合并。');
        await openOutput();
        state.merged=0;state.phase='校验并合并';
        await cache.replay(async data=>{await writer.write(data);state.merged+=data.length;});
      }
      await writer.close();writer=null;
      let message='已保存到 '+state.folder+' / '+state.filename;
      if(cache){
        state.phase='清理分片';
        try{await cache.complete();}
        catch{message+='。请手动清除残余断点。';}
        finally{await cache.release();}
      }
      finish(message);
      post({ok:true,message,completed:!!controller,size});
    }
    async function writeBlock(bytes,range,total){
      if(!bytes.length||bytes.length>524288)throw new Error('下载数据块大小异常。');
      if(!info.count&&range===false){
        state.noResume=true;
        if(!writer)await openOutput();
      }
      if(writer)await writer.write(bytes);
      if(cache&&(info.count||range))await cache.stage(bytes);
      state.position+=bytes.length;state.total=total||info.total;
    }
    async function savePoint(point){
      if(!cache||point.position!==state.position)throw new Error('断点写入位置异常。');
      await cache.checkpoint(point);
    }
    async function rewind(position){
      if(cache&&position!==(cache.job.point?.position||0))throw new Error('断点无法安全回退。');
      await cache?.rewind();
      if(writer){await writer.truncate(position);await writer.seek(position);}
      state.position=position;
    }
    async function ownTransfer(run){
      controller=new AbortController();
      const {signal}=controller;
      const x={url:info.source.url,bytes:info.total,done:info.offset,ext:info.profile.ext};
      async function ready(active=signal){
        active.throwIfAborted();
        if(!state.paused)return;
        await new Promise((resolve,reject)=>{
          function clear(){active.removeEventListener('abort',abort);waiters.delete(resume);}
          function abort(){clear();reject(active.reason);}
          function resume(){clear();resolve();}
          active.addEventListener('abort',abort,{once:true});waiters.add(resume);
        });
      }
      function confirm(){
        if(state.mode==='independent')return;
        state.mode='independent';progress(true);
      }
      const sink={
        disk:true,resumable:true,ready,rewind,
        get point(){return cache.job.point;},
        notice(text){state.phase=text;},
        async write(bytes){
          await ready();
          await writeBlock(bytes,x.range,x.bytes);
          // 200 has no checkpoints. Require a validated header and payload.
          if(state.noResume&&state.position>=65536)confirm();
          progress();
        },
        async checkpoint(point){
          await savePoint(point);
          // An fMP4 initialization segment alone is insufficient evidence.
          if(!info.count||point.index>0)confirm();
          progress();
        }
      };
      try{
        await run(x,sink,signal);
        await ready();signal.throwIfAborted();
        await commit(x.done);
      }catch(e){
        if(stopping)return true;
        if(!attached||committing||state.noResume||
           (!e.requiresPage&&!SYResume.expired(e)))throw e;
        // Resume page I/O only after rolling back uncommitted bytes.
        await rewind(cache.job.point?.position||0);
        controller=null;
        return false;
      }
      return true;
    }
    async function receive(msg){
      if(done||stopping)return;
      try{
        if(msg.op==='init'){
          await init(msg);
          const run=cache&&await SYIndependent.create(info,sender.url);
          if(run&&await ownTransfer(run))return;
          if(!attached){await stop('原网页已关闭或刷新。');return;}
          if(stopping)return;
          state.mode='page';state.phase='下载中';
          delete info.source;
          post({ok:true,continueFrom:cache?.job.point});return;
        }
        if(!info)throw new Error('后台任务未初始化。');
        if(msg.op==='abort')return await stop(msg.message||'下载中断。');
        if(msg.op==='write'){
          const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(msg.data):
            Uint8Array.from(atob(msg.data),c=>c.charCodeAt(0));
          await writeBlock(bytes,msg.range,msg.total);
        }else if(msg.op==='checkpoint')await savePoint(msg.point);
        else if(msg.op==='notice')state.phase=msg.text;
        else if(msg.op==='rewind')await rewind(msg.position);
        else if(msg.op==='finish')return await commit(msg.size);
        else throw new Error('未知的写入操作。');
        post({ok:true});
      }catch(e){await stop(problem(e));}
    }
    port.onMessage.addListener(msg=>{
      if(msg.op==='pong')return;
      if(msg.op==='abort'&&controller&&!committing)controller.abort();
      queue=queue.then(()=>receive(msg));
    });
    port.onDisconnect.addListener(()=>{
      void chrome.runtime.lastError;
      attached=false;
      if(!controller)queue=queue.then(()=>stop('原网页已关闭或刷新。'));
    });
  });
})();
