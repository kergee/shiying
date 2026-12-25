// Optional integration test. Set TABBIT_EXE and expose playwright-core to Node.
// Every HTTP request in the test profile is intercepted and fulfilled locally.
const {chromium}=require('playwright-core');
const fs=require('node:fs'),path=require('node:path');
const {temporaryProfile,mp4Fixture}=require('./browser-fixtures.cjs');
const assert=require('node:assert/strict'),crypto=require('node:crypto');
const profile=temporaryProfile('sy-resume-');
const vtt='WEBVTT\r\n\r\n00:00:00.000 --> 00:00:01.000\r\n字幕\r\n';
const ext=path.resolve(__dirname,'../extension'),site='https://mpvideo.qpic.cn';
const delay=n=>new Promise(r=>setTimeout(r,n));
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
async function folderChecks(writer){
  const checks=await writer.evaluate(async()=>{
    const root=await navigator.storage.getDirectory();
    const original=await SYCache.destination();
    const dir=await root.getDirectoryHandle('临时验证',{create:true});
    const names=async d=>{const a=[];for await(const key of d.keys())a.push(key);return a.sort();};
    const rejected=async fn=>{try{await fn();return false;}catch{return true;}};
    const info={filename:'x.ts',profile:{signature:'test'},page:'only-for-test',count:2};
    const c=await SYCache.session(info,dir),id=c.job.id;
    const sample=new Uint8Array([1,2,3,4]);
    const marker=SYResume.marker();await marker.push(sample);
    await c.stage(sample);await c.rewind();
    await c.stage(sample);await c.checkpoint({position:4,anchors:[{hash:await marker.finish()}]});
    const task=await dir.getDirectoryHandle('拾影续传-'+id);
    const [part]=await names(task);
    const same=await (await SYCache.destination(id)).isSameEntry(dir);
    const different=!await (await SYCache.destination(id)).isSameEntry(original);
    const lock=await rejected(()=>SYCache.discard(id));
    const file=await task.getFileHandle(part),w=await file.createWritable();
    await w.write(new Uint8Array(4));await w.close();
    const corrupt=await rejected(()=>c.replay(async()=>{}));
    await task.getFileHandle('keep.txt',{create:true});
    await c.release();
    await SYCache.discard(id);
    const remaining=await names(task);
    const traversal=await rejected(()=>SYFolder.reserve(dir,'../x.ts'));
    const denied=await rejected(()=>SYFolder.allow({queryPermission:async()=>'prompt',requestPermission:async()=>'denied'}));
    const files=await Promise.all([SYFolder.reserve(dir,'x.ts'),SYFolder.reserve(dir,'x.ts')]);
    return {same,different,lock,corrupt,remaining,traversal,denied,files:files.map(f=>f.name).sort()};
  });
  assert.deepEqual(checks,{same:true,different:true,lock:true,corrupt:true,remaining:['keep.txt'],
    traversal:true,denied:true,files:['x (1).ts','x.ts']});
  console.log('retained original directory, lock, corruption, cleanup, permissions and naming checks passed');
}
const ts=Array.from({length:5},(_,i)=>{
  if(process.env.SY_FIXTURES)return fs.readFileSync(path.join(process.env.SY_FIXTURES,'mpegts'+i+'.ts'));
  const b=Buffer.alloc(188*80,i+1);
  for(let j=0;j<b.length;j+=188)b[j]=0x47;
  return b;
});
const movie=Buffer.concat(ts);
const mp4=mp4Fixture();
async function run(mode){
  const direct=mode.startsWith('direct');
  const ctx=await chromium.launchPersistentContext(profile,{executablePath:process.env.TABBIT_EXE,
    headless:true,acceptDownloads:true,ignoreDefaultArgs:['--disable-extensions'],
    args:['--headless=new','--disable-extensions-except='+ext,'--load-extension='+ext,
      '--no-default-browser-check','--no-first-run','--disable-sync','--disable-background-networking']});
  ctx.setDefaultTimeout(10000);
  const log=[],errors=[];
  let ui,epoch=mode.endsWith('resume')||mode==='wrong'?2:1;
  let nextPart;
  const hold=new Promise(resolve=>{nextPart=resolve;});
  const created=new Set();
  try{
    const sw=ctx.serviceWorkers().find(w=>w.url().endsWith('/worker.js'))||
      await ctx.waitForEvent('serviceworker',{predicate:w=>w.url().endsWith('/worker.js')});
    // Only page requests are fulfilled by the fixtures below. Make this
    // suite exercise the denied-worker path, never real network access.
    await sw.evaluate(()=>{self.fetch=async()=>new Response(null,{status:403});});
    ctx.on('weberror',e=>errors.push(e.error().message));
    await ctx.route('**/*',async r=>{
      const u=new URL(r.request().url());
      if(u.protocol==='chrome-extension:')return r.continue();
      if(u.origin!==site)return r.abort();
      const reply=(type,body)=>r.fulfill({contentType:type,body});
      const tag=u.searchParams.get('generation');
      if(u.pathname==='/demo')return reply('text/html; charset=UTF-8','<title>拾影 · 续传测试</title><a href="/demo.zh-CN.vtt">字幕</a>'+
        (direct?'<video src="/file.mp4?generation='+epoch+'" preload="none"></video>':
          '<a href="/master.m3u8?generation='+epoch+'">清单</a>'));
      if(u.pathname==='/demo.zh-CN.vtt')return reply('text/vtt',vtt);
      if(u.pathname==='/file.mp4'){
        if(mode==='direct-full')return reply('video/mp4',mp4);
        const [a,b]=r.request().headers().range.match(/\d+/g).map(Number);
        const end=Math.min(b,mp4.length-1);
        log.push([a,end]);
        if(mode==='direct-stop'&&a)await hold;
        return r.fulfill({status:206,body:mp4.subarray(a,end+1),headers:{ETag:'"sample"',
          'Content-Range':'bytes '+a+'-'+end+'/'+mp4.length}});
      }
      if(u.pathname==='/master.m3u8')return reply('application/vnd.apple.mpegurl',
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\n/list.m3u8?generation='+epoch);
      if(u.pathname==='/list.m3u8')return reply('application/vnd.apple.mpegurl',
        '#EXTM3U\n'+ts.map((_,i)=>'#EXTINF:2,\n/'+i+'.ts?generation='+tag).join('\n')+'\n#EXT-X-ENDLIST');
      if(u.pathname.endsWith('.ts')){
        const i=Number(u.pathname.match(/\d+/)[0]);
        log.push([i,tag]);
        if(mode==='expired'&&i===2&&tag==='1'){
          epoch=2;return r.fulfill({status:403,body:''});
        }
        if(mode==='stop'&&i===1)await hold;
        if(mode==='stop'&&i===2)await delay(9000);
        return reply('video/mp2t',mode==='wrong'&&i===0?ts[1]:ts[i]);
      }
      return r.fulfill({status:204,body:''});
    });
    const p=await ctx.newPage();await p.goto(site+'/demo');await p.bringToFront();
    if(mode==='stop'){
      const settings=await ctx.newPage();
      await settings.goto(new URL('folder.html',sw.url()).href);
      await settings.evaluate(async()=>{
        const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle('拾影',{create:true});
        window.showDirectoryPicker=async opts=>{
          if(opts.mode!=='readwrite'||opts.startIn!=='downloads')throw Error('picker options');
          return dir;
        };
      });
      await settings.click('#choose');await settings.waitForFunction(()=>document.querySelector('#status').textContent.includes('已保存'));
      await settings.close();await p.bringToFront();
    }
    // Tabbit may restore a previous tab while a new extension page still
    // has an empty URL. Only select newly opened pages after navigation.
    async function opened(route,action){
      const prior=new Set(ctx.pages()),url=new URL(route,sw.url()).href;
      await action();
      for(let n=0;n<200;n++){
        const tab=ctx.pages().find(t=>!prior.has(t)&&t.url().startsWith(url));
        if(tab)return tab;
        await delay(50);
      }
      throw Error('Missing '+route);
    }
    async function popup(){
      ui=await opened('popup.html',()=>sw.evaluate(()=>chrome.tabs.create({url:chrome.runtime.getURL('popup.html'),active:false})));
      created.delete(ui);
      await ui.setViewportSize({width:388,height:720});
    }
    await popup();
    await ui.locator('.primary').first().waitFor();
    if(!direct)await ui.selectOption('#threads',mode==='expired'?'4':'1');
    ctx.on('page',page=>created.add(page));
    assert.match(await ui.innerText('#folderName'),/拾影/);
    if(mode==='stop'){
      await ui.click('#original');
      await ui.waitForFunction(()=>document.querySelector('#captionResult').textContent.includes('已保存到'));
      const text=await ui.evaluate(async()=>{
        const dir=await SYCache.destination();
        for await(const [name,file] of dir)if(name.endsWith('.vtt'))return (await file.getFile()).text();
      });
      assert.equal(text,vtt);
      console.log('folder setting and saved subtitle verified');
    }
    const resume=mode.endsWith('resume')||mode==='wrong';
    if(resume){
      await ui.locator('.resume').waitFor();
      const saved=await ui.evaluate(async()=>JSON.stringify(await SYCache.list()));
      assert(!saved.includes('generation=')&&!saved.includes('https://'));
      if(process.env.SY_SCREEN&&mode==='resume')await ui.screenshot({path:path.join(process.env.SY_SCREEN,'tasks.png')});
    }
    if(mode==='wrong'){
      await ui.click('.resume');
      await ui.locator('article[data-state="error"]').waitFor();
      assert.match(await ui.locator('article p').first().innerText(),/不一致/);
      assert.equal(await ui.evaluate(async()=>(await SYCache.list()).length),1);
      console.log('mismatch rejected, checkpoint retained');return;
    }
    async function waitParts(count){
      for(let i=0;i<160;i++){
        const record=await ui.evaluate(async()=> (await SYCache.list())[0]);
        if(record?.point&&record.blocks===count)return;
        await delay(60);
      }
      throw Error('expected '+count+' checkpoints');
    }
    async function checkParts(count){
      await waitParts(count);
      const evidence=await ui.evaluate(async()=>{
        const [job]=await SYCache.list(), dir=await SYCache.destination(job.id);
        const parts=await dir.getDirectoryHandle('拾影续传-'+job.id);
        const records=await new Promise((resolve,reject)=>{
          const req=indexedDB.open('shiying-resume');
          req.onsuccess=()=>{
            const r=req.result.transaction('blocks').objectStore('blocks').getAll();
            r.onsuccess=()=>{resolve(r.result);req.result.close();};
            r.onerror=()=>reject(r.error);
          };
        });
        let bytes=0;
        for(const entry of records){
          if(entry.data||entry instanceof Blob||ArrayBuffer.isView(entry))throw Error('bytes in IndexedDB');
          if(entry.hash)bytes+=(await (await parts.getFileHandle(entry.file)).getFile()).size;
        }
        return [job.blocks,job.point.position,bytes];
      });
      assert.deepEqual(evidence,[count,evidence[1],evidence[1]]);
      console.log('directory parts, no media in IndexedDB',evidence);
    }
    if(mode==='stop')await folderChecks(ui);
    await ui.locator(resume?'.resume':'.primary').first().click();
    if(mode==='stop'){
      await ui.locator('.job .pause').waitFor();
      await ui.locator('.sourceHint[data-mode="page"]').waitFor();
      await waitParts(1);
      await ui.click('.job .pause');
      await ui.locator('.job[data-state="paused"] .resume').waitFor();
      if(process.env.SY_SCREEN)await ui.screenshot({path:path.join(process.env.SY_SCREEN,'paused.png')});
      await ui.close();nextPart();
      await delay(Number(process.env.SY_PAUSE_MS)||900);
      await popup();
      await ui.locator('.job[data-state="paused"] .resume').waitFor();
      await checkParts(1);
      assert.equal(await ui.locator('.job').count(),1);
      await ui.click('.job .resume');
      await checkParts(2);
      console.log('pause, popup closed and reopened, continue, restart browser after 2 parts',log);
      return;
    }
    if(mode==='direct-stop'){
      await waitParts(1);
      await checkParts(1);
      await ui.locator('.job .stop').click();
      await ui.locator('.job[data-state="stored"] .resume').waitFor();
      console.log('stopped with checkpoint; close browser after 4 MiB');return;
    }
    // The popup may be closed immediately. No UI is allowed to own the write.
    await ui.close();
    const result=await sw.evaluate(async ext=>{
      const deadline=Date.now()+30000;
      while(Date.now()<deadline){
        const dir=await SYCache.destination();
        for await(const name of dir.keys()){
          if(!name.endsWith(ext))continue;
          const f=await (await dir.getFileHandle(name)).getFile();
          if(!f.size||(await SYCache.list()).length)continue;
          return {name,size:f.size,hash:await SYResume.digest(await f.arrayBuffer())};
        }
        await new Promise(r=>setTimeout(r,150));
      }
      throw new Error('file timeout');
    },(mode==='expired'||mode==='direct-full'?' (1)':'')+(direct?'.mp4':'.ts'));
    await popup();
    await ui.locator('.job[data-state="finished"]').first().waitFor();
    await ui.evaluate(async()=>{
      for await(const key of (await SYCache.destination()).keys())if(key.startsWith('拾影续传-'))throw Error('orphan folder '+key);
    });
    assert.equal(result.hash,hash(direct?mp4:movie));
    if(['expired','direct-full'].includes(mode))assert.match(result.name,/\(1\)\./);
    if(mode==='expired')assert(log.some(([i,t])=>i===2&&t==='2'));
    if(mode==='resume')assert.deepEqual(log.map(a=>a[0]),[0,1,2,3,4]);
    if(mode==='direct-resume')assert.deepEqual(log.map(a=>a[0]),Array.from({length:Math.ceil(mp4.length/4194304)},(_,i)=>4194304*i));
    assert.deepEqual(errors,[]);
    console.log(mode,'popup closed, verified',result.size,'bytes, cache cleared',log);
  }catch(e){
    console.error(mode,log,errors);
    if(ui&&!ui.isClosed())console.error((await ui.locator('body').innerText({timeout:500}).catch(()=>'' )).slice(0,650));
    throw e;
  }finally{
    nextPart();
    const extra=[...created].map(p=>p.url().split(/[?#]/)[0]);
    await ctx.close();
    assert.deepEqual(extra,[],'unexpected new tabs');
  }
}
(async()=>{
  for(const mode of ['stop','wrong','resume','expired','direct-stop','direct-resume','direct-full'])await run(mode);
  console.log('PASS — zero extra tabs');
})().catch(e=>{console.error(e.stack?.slice(0,650));process.exitCode=1;});
