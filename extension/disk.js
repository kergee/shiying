// The original tab does network I/O. Only one bounded block travels at a
// time to the extension's save page, which owns the writable file handle.
(() => {
  function encode(bytes){
    if(bytes.toBase64)return bytes.toBase64();
    let s='';
    for(let i=0;i<bytes.length;i+=16384)s+=String.fromCharCode(...bytes.subarray(i,i+16384));
    return btoa(s);
  }
  globalThis.openSYDisk=async function(x,filename,signal){
    const key='sy-'+crypto.randomUUID();
    x.phase='请在保存页选择文件位置';
    const port=await new Promise((resolve,reject)=>{
      function clean(){
        chrome.runtime.onConnect.removeListener(connect);
        clearTimeout(timer);
        signal.removeEventListener('abort',abort);
      }
      function abort(){clean();reject(new Error('已取消保存。'));}
      function connect(p){
        if(p.name!==key||p.sender.id!==chrome.runtime.id ||
           !p.sender.url?.startsWith(chrome.runtime.getURL('save.html')+'#'))return;
        clean();resolve(p);
      }
      const timer=setTimeout(()=>{clean();reject(new Error('保存页打开超时。'));},20000);
      signal.addEventListener('abort',abort,{once:true});
      chrome.runtime.onConnect.addListener(connect);
      chrome.runtime.sendMessage({op:'openWriter',key}).then(result=>{
        if(!result?.ok){clean();reject(new Error('无法打开独立保存页。'));}
      }).catch(abort);
    });
    let pending,closed=false,error=null;
    const controller=x.controller;
    function stop(message){
      error=new Error(message);pending?.reject(error);pending=null;
      if(!closed)controller.abort(error);
    }
    port.onDisconnect.addListener(()=>stop('保存页已关闭。'));
    port.onMessage.addListener(m=>{
      if(m.error){stop(m.error);return;}
      if(m.cancel){controller.abort();return;}
      if(m.ok&&pending){pending.resolve();pending=null;}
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
    await send({op:'init',filename,total:x.bytes,count:x.count||0});
    x.phase='';
    return {
      disk:true,
      write:bytes=>send({op:'write',data:encode(bytes),total:x.bytes,index:x.index}),
      rewind:position=>send({op:'rewind',position}),
      async finish(){
        x.phase='正在提交文件';x.committing=true;
        await send({op:'finish',size:x.done});
        closed=true;signal.removeEventListener('abort',abort);port.disconnect();
      },
      abort(message){
        if(!closed)try{port.postMessage({op:'abort',message});}catch{}
      }
    };
  };
})();
