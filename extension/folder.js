// Only extension pages hold directory handles. The original page never gets
// permission to enumerate a directory, choose a path or delete a file.
(() => {
  const access={mode:'readwrite'};
  async function allow(dir){
    if(await dir.queryPermission(access)!=='granted'&&await dir.requestPermission(access)!=='granted')
      throw new Error('请允许读写原文件夹，未改用其他磁盘。');
  }
  async function choose(){
    const dir=await window.showDirectoryPicker({id:'shiying-video',startIn:'downloads',...access});
    await allow(dir);
    await SYCache.setDirectory(dir);
    return dir;
  }
  async function absent(fn){
    try{await fn();return false;}
    catch(e){
      if(e.name==='NotFoundError')return true;
      if(e.name==='TypeMismatchError')return false;
      throw e;
    }
  }
  // Serialize reservations from concurrent save pages, including empty files.
  function reserve(dir,name){
    if(!/^[^\\/:*?"<>|\x00-\x1f]+\.(mp4|webm|ts|srt|vtt)$/i.test(name))
      throw new Error('保存文件名无效，请重新命名。');
    return navigator.locks.request('shiying-output',async()=>{
      for(let i=0;i<10000;i++){
        const candidate=i?name.replace(/\.[^.]+$/,ext=>' ('+i+')'+ext):name;
        if(await absent(()=>dir.getFileHandle(candidate)))
          return dir.getFileHandle(candidate,{create:true});
      }
      throw new Error('重名文件过多，请修改文件名。');
    });
  }
  // Each closed part is a checkpoint. Never append to an existing user file,
  // and never recursively delete the task directory.
  function parts(job,dir,records){
    const name='拾影续传-'+job.id;
    let folder,stream,record;
    async function open(create=false){
      return folder||=await dir.getDirectoryHandle(name,{create});
    }
    async function erase(entries,removeFolder){
      let target;
      try{target=await open();}
      catch(e){if(e.name==='NotFoundError')return;throw e;}
      for(const item of entries){
        if(!/^[0-9a-f-]{36}\.part$/.test(item.file))throw new Error('续传文件记录异常。');
        try{
          await target.getFileHandle(item.file);
          await target.removeEntry(item.file);
        }catch(e){if(e.name!=='NotFoundError')throw e;}
      }
      if(removeFolder){
        // A foreign file may be present. Leave it and its parent intact.
        if(!(await target.keys().next()).done)return;
        await dir.removeEntry(name);
      }
    }
    async function rewind(){
      if(stream)await stream.abort().catch(()=>{});
      stream=null;
      if(record){
        await erase([record],false);
        await records.trim();record=null;
      }
    }
    async function complete(){
      await erase(await records.all(),true);
      await records.remove();
    }
    return {
      async stage(data){
        if(!stream){
          const file=crypto.randomUUID()+'.part';
          const target=await open(!job.blocks);
          if(!await absent(()=>target.getFileHandle(file)))throw new Error('临时文件名冲突。');
          record={file,size:0};
          await records.put(record);
          stream=await (await target.getFileHandle(file,{create:true})).createWritable();
        }
        await stream.write(data);record.size+=data.length;
      },
      async checkpoint(point){
        if(!stream||!point.anchors?.length||record.size+(job.point?.position||0)!==point.position)
          throw new Error('续传文件长度异常。');
        await stream.close();stream=null;
        record.hash=point.anchors.at(-1).hash;
        await records.put(record,point);record=null;
      },
      async replay(write){
        const target=await open(),entries=await records.all();
        if(entries.length!==job.blocks)throw new Error('本地续传记录不完整。');
        let size=0;
        for(const entry of entries){
          const file=await (await target.getFileHandle(entry.file)).getFile();
          if(file.size!==entry.size)throw new Error('本地续传分片长度异常。');
          const mark=SYResume.marker();
          for(let offset=0;offset<file.size;offset+=524288){
            const data=new Uint8Array(await file.slice(offset,offset+524288).arrayBuffer());
            await mark.push(data);await write(data);size+=data.length;
          }
          if(await mark.finish()!==entry.hash)throw new Error('续传分片校验失败，未提交成品。');
        }
        if(size!==job.point?.position)throw new Error('续传文件长度异常，未提交成品。');
      },
      rewind,complete,
      async trim(){
        await rewind();
        if(!job.point)return complete();
        const tail=(await records.all()).slice(job.blocks);
        if(tail.length){await erase(tail,false);await records.trim();}
      }
    };
  }
  globalThis.SYFolder={choose,allow,reserve,parts};
})();
