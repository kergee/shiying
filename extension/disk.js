// The worker attempts to take ownership. Only page-dependent transfers
// send video blocks through this port, one bounded block at a time.
(() => {
  function encode(bytes){
    if(bytes.toBase64)return bytes.toBase64();
    let s='';
    for(let i=0;i<bytes.length;i+=16384)s+=String.fromCharCode(...bytes.subarray(i,i+16384));
    return btoa(s);
  }
  globalThis.openSYDisk=async function(x,filename,signal,info={}){
    x.phase='正在连接后台下载任务…';
    signal.throwIfAborted();
    const port=chrome.runtime.connect({name:'shiying-writer'});
    let pending,closed=false,error=null,paused=false;
    const waiters=new Set();
    async function ready(active=signal){
      active.throwIfAborted();
      if(!paused)return;
      await new Promise((resolve,reject)=>{
        function clean(){active.removeEventListener('abort',cancel);waiters.delete(resume);}
        function cancel(){clean();reject(active.reason);}
        function resume(){clean();resolve();}
        active.addEventListener('abort',cancel,{once:true});waiters.add(resume);
      });
    }
    const controller=x.controller;
    function stop(message){
      error=new Error(message);pending?.reject(error);pending=null;
      if(!closed)controller.abort(error);
    }
    port.onDisconnect.addListener(()=>{
      void chrome.runtime.lastError;
      if(!closed&&!error)stop('后台连接中断，请从下载任务中继续。');
    });
    port.onMessage.addListener(m=>{
      if(m.pulse){try{port.postMessage({op:'pong'});}catch{}return;}
      if(m.progress){
        x.done=m.progress.position;x.index=m.progress.index;
        x.bytes=m.progress.total||x.bytes;x.phase=m.progress.label;
        x.committing=!!m.progress.committing;return;
      }
      if(typeof m.paused==='boolean'){
        paused=m.paused;
        x.phase=paused?'已暂停':'';
        if(!paused)for(const resume of [...waiters])resume();
        return;
      }
      if(m.error){stop(m.error);return;}
      if(m.cancel){closed=true;controller.abort();return;}
      if(m.ok&&pending){pending.resolve(m);pending=null;}
    });
    function abort(){
      if(closed)return;
      pending?.reject(error||new DOMException('取消','AbortError'));pending=null;
      try{port.postMessage({op:'abort',message:error?.message||'已取消，未提交文件。'});}catch{}
    }
    signal.addEventListener('abort',abort,{once:true});
    function send(message){
      signal.throwIfAborted();
      if(error)throw error;
      return new Promise((resolve,reject)=>{
        pending={resolve,reject};port.postMessage(message);
      });
    }
    const init=await send({op:'init',filename,total:x.bytes,count:x.count||0,threads:x.threads,...info});
    if(init.completed){
      closed=true;signal.removeEventListener('abort',abort);port.disconnect();
      return {completed:init};
    }
    x.phase='请保留原网页';
    return {
      disk:true,continueFrom:init.continueFrom,
      ready,
      async write(bytes){
        await ready();
        await send({op:'write',data:encode(bytes),total:x.bytes,index:x.index,range:x.range});
      },
      checkpoint:point=>send({op:'checkpoint',point}),
      notice:text=>send({op:'notice',text}),
      rewind:position=>send({op:'rewind',position}),
      async finish(){
        x.phase='正在提交文件';x.committing=true;
        const result=await send({op:'finish',size:x.done});
        closed=true;signal.removeEventListener('abort',abort);port.disconnect();
        return result;
      },
      abort(message){
        if(!closed)try{port.postMessage({op:'abort',message});}catch{}
      }
    };
  };
})();
