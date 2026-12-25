// Extension origin only. Completed checkpoints commit their data and cursor
// together. A crash may leave a staged tail, which replay always ignores.
(() => {
  let opening;
  function open(){
    if(!opening)opening=new Promise((resolve,reject)=>{
      const req=indexedDB.open('shiying-resume',1);
      req.onupgradeneeded=()=>{
        req.result.createObjectStore('jobs',{keyPath:'id'});
        req.result.createObjectStore('blocks');
      };
      req.onsuccess=()=>resolve(req.result);
      req.onerror=()=>reject(req.error);
    });
    return opening;
  }
  async function transaction(write,action){
    const db=await open();
    return new Promise((resolve,reject)=>{
      const t=db.transaction(['jobs','blocks'],write?'readwrite':'readonly',write?{durability:'strict'}:{});
      let result;
      t.oncomplete=()=>resolve(result?.result);
      t.onabort=()=>reject(t.error||new Error('进度缓存写入失败。'));
      try{result=action(t.objectStore('jobs'),t.objectStore('blocks'));}
      catch(e){t.abort();reject(e);}
    });
  }
  const list=()=>transaction(false,j=>j.getAll());
  const get=id=>transaction(false,j=>j.get(id));
  // String keys hold directory handles only on the extension origin. Media
  // records use [jobId, index]. Never send handles to a content script.
  const directory=id=>transaction(false,(_,b)=>b.get(id?'dir:'+id:'default'));
  const setDirectory=dir=>transaction(true,(_,b)=>dir?b.put(dir,'default'):b.delete('default'));
  async function destination(id){
    const job=id&&await get(id);
    if(!job?.folder)return directory();
    const dir=await directory(id);
    if(!dir)throw new Error('原任务的文件夹授权记录丢失，未改用其他磁盘。');
    return dir;
  }
  const tail=(id,from=0)=>IDBKeyRange.bound([id,from],[id,Number.MAX_SAFE_INTEGER]);
  const remove=id=>transaction(true,(j,b)=>{j.delete(id);b.delete(tail(id));b.delete('dir:'+id);});
  function records(job,dir){
    const id=job.id;
    return {
      async put(record,point){
        const next={...job,updated:Date.now()};
        if(point){next.point=point;next.blocks++;}
        await transaction(true,(j,b)=>{
          b.put(record,[id,job.blocks]);
          if(!job.blocks)b.put(dir,'dir:'+id);
          j.put(next);
        });
        Object.assign(job,next);
      },
      all:()=>transaction(false,(_,b)=>b.getAll(tail(id))),
      trim:()=>transaction(true,(_,b)=>b.delete(tail(id,job.blocks))),
      remove:()=>remove(id)
    };
  }
  async function lock(id){
    return new Promise((resolve,reject)=>{
      const request=navigator.locks.request('shiying-'+id,{ifAvailable:true},held=>{
        if(!held)throw new Error('任务正在后台运行，请先停止下载。');
        return new Promise(release=>resolve(()=>{release();return request;}));
      }).catch(reject);
    });
  }
  async function discard(id){
    const release=await lock(id);
    try{
      const job=await get(id);
      if(job?.folder){
        const dir=await destination(id);
        await SYFolder.allow(dir);
        await SYFolder.parts(job,dir,records(job,dir)).complete();
      }else await remove(id);
    }finally{await release();}
  }
  async function session(info,dir){
    const id=info.resumeId||crypto.randomUUID();
    const release=await lock(id);
    try{
      const old=info.resumeId?await get(id):null;
      if(info.resumeId&&(!old||old.page!==info.page||old.profile.signature!==info.profile.signature||
          !old.point||old.point.position!==info.offset))throw new Error('断点已更新，请回原网页重新打开拾影。');
      const job=old||{id,page:info.page,filename:info.filename,profile:info.profile,
        count:info.count,total:info.total,blocks:0,point:null};
      if(old?.folder&&!dir)throw new Error('请重新授权原任务的文件夹。');
      if(dir&&(!old||old.folder)){
        job.folder=dir.name||'默认目录';
        const parts=SYFolder.parts(job,dir,records(job,dir));
        if(old)await parts.trim();
        return {...parts,job,release,external:true};
      }
      let staged=[],bytes=0,n=job.blocks;
      async function flush(point){
        const pieces=staged;
        const hashes=await Promise.all(pieces.map(part=>SYResume.digest(part)));
        const end=n+pieces.length;
        const updated={...job,blocks:end,point,updated:Date.now()};
        await transaction(true,(jobs,blocks)=>{
          pieces.forEach((data,i)=>blocks.put({data,hash:hashes[i]},[id,n+i]));
          if(point){
            blocks.delete(tail(id,end));
            jobs.put(updated);
          }else if(!job.point)jobs.put({...job,updated:Date.now()});
        });
        if(point)Object.assign(job,updated);
        n=end;staged=[];bytes=0;
      }
      return {
        job,release,
        async replay(write){
          let size=0;
          for(let i=0;i<job.blocks;i++){
            const block=await transaction(false,(_,b)=>b.get([id,i]));
            if(!block||await SYResume.digest(block.data)!==block.hash)throw new Error('本地续传数据缺失或损坏，未覆盖目标。');
            await write(block.data);size+=block.data.length;
          }
          if(size!==(job.point?.position||0))throw new Error('本地续传长度异常，未覆盖目标。');
        },
        async stage(data){
          staged.push(data);bytes+=data.length;
          if(bytes>=4*1024*1024||staged.length>=128)await flush(null);
        },
        async checkpoint(point){await flush(point);},
        rewind(){n=job.blocks;staged=[];bytes=0;},
        async trim(){
          if(!job.point)return remove(id);
          await transaction(true,(_,b)=>b.delete(tail(id,job.blocks)));
        },
        async complete(){await remove(id);}
      };
    }catch(e){await release();throw e;}
  }
  globalThis.SYCache={list,get,session,discard,destination,setDirectory};
})();
