// Real loopback HTTP, a separate Tabbit profile and two simultaneous MP4s.
// Only the test copy has loopback host access. No changes to the user's profile.
const http=require('node:http'),fs=require('node:fs');
const {temporaryProfile,mp4Fixture}=require('./browser-fixtures.cjs');
const path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {chromium}=require('playwright-core');
const tmp=temporaryProfile('sy-bg-');
const ext=path.join(tmp,'extension');
fs.cpSync(path.resolve(__dirname,'../extension'),ext,{recursive:true});
const file=path.join(ext,'manifest.json'),manifest=JSON.parse(fs.readFileSync(file));
manifest.host_permissions.push('http://127.0.0.1/*');
fs.writeFileSync(file,JSON.stringify(manifest));
const data=mp4Fixture(process.env.SY_MP4);
assert(data.length>8388608,'Use a valid MP4 larger than 8 MiB.');
const hash=crypto.createHash('sha256').update(data).digest('hex');
let go;
const gate=new Promise(resolve=>{go=resolve;});
const log={A:[],B:[]};
let rejected=0;
const server=http.createServer(async(req,res)=>{
  const route=req.url.match(/^\/([AB])(\.mp4)?$/);
  if(!route){res.writeHead(404);return res.end();}
  const id=route[1];
  if(!route[2]){
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
    return res.end('<title>测试视频 '+id+'</title><video preload="none" src="/'+id+'.mp4"></video>');
  }
  const range=/^bytes=(\d+)-(\d+)$/.exec(req.headers.range||'');
  // B intentionally depends on the real page request context. A allows the
  // extension worker to download independently, even when the tab disappears.
  if(id==='B'&&!req.headers.referer?.endsWith('/B')){
    rejected++;res.writeHead(403);return res.end();
  }
  if(!range){res.writeHead(416);return res.end();}
  const a=+range[1],b=Math.min(+range[2],data.length-1);
  log[id].push(a);
  if(a>0)await gate;
  res.writeHead(206,{'Content-Type':'video/mp4','Content-Length':b-a+1,
    'Content-Range':'bytes '+a+'-'+b+'/'+data.length,'ETag':'"mp4-sample"'});
  res.end(data.subarray(a,b+1));
});
const delay=n=>new Promise(r=>setTimeout(r,n));
async function until(fn,reason){
  for(let i=0;i<300;i++){
    const value=await fn();
    if(value)return value;
    await delay(100);
  }
  throw Error(reason);
}
(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin='http://127.0.0.1:'+server.address().port;
  const ctx=await chromium.launchPersistentContext(path.join(tmp,'profile'),{
    executablePath:process.env.TABBIT_EXE,headless:true,ignoreDefaultArgs:['--disable-extensions'],
    args:['--headless=new','--disable-extensions-except='+ext,'--load-extension='+ext,
      '--no-default-browser-check','--no-first-run','--disable-sync','--disable-background-networking']});
  let ui;
  const extra=new Set(),errors=[];
  try{
    ctx.setDefaultTimeout(12000);
    const sw=ctx.serviceWorkers().find(w=>w.url().endsWith('/worker.js'))||
      await ctx.waitForEvent('serviceworker',{predicate:w=>w.url().endsWith('/worker.js')});
    await sw.evaluate(async()=>{
      const root=await navigator.storage.getDirectory();
      await SYCache.setDirectory(await root.getDirectoryHandle('拾影',{create:true}));
    });
    const a=await ctx.newPage(),b=await ctx.newPage();
    await a.goto(origin+'/A');await b.goto(origin+'/B');
    ctx.on('page',p=>extra.add(p));
    ctx.on('weberror',e=>errors.push(e.error().message));
    async function popup(source){
      await source.bringToFront();
      const prior=new Set(ctx.pages());
      await sw.evaluate(()=>chrome.tabs.create({url:chrome.runtime.getURL('popup.html'),active:false}));
      ui=await until(()=>ctx.pages().find(p=>p.url().endsWith('/popup.html')&&!prior.has(p)),'popup failed');
      extra.delete(ui);
      await ui.setViewportSize({width:388,height:710});
      await ui.locator('article .primary').waitFor();
    }
    for(const [page,id] of [[a,'A'],[b,'B']]){
      await popup(page);
      assert.equal(await ui.innerText('#title'),'测试视频 '+id);
      if(id==='A'){
        // Model denial, then approval in this popup only. The actual test
        // download still uses the isolated profile's private file system.
        await ui.evaluate(async()=>{
          let grant='prompt',requests=0;
          const folder={name:'拾影',queryPermission:async()=>grant,
            requestPermission:async()=>grant=++requests===1?'denied':'granted'};
          SYCache.destination=async()=>folder;
          await readFolder();
        });
        assert.equal(await ui.innerText('#settingsFolder'),'重新授权');
        await ui.click('article .primary');
        await ui.waitForFunction(()=>document.querySelector('#notice').textContent.includes('重新授权'));
        assert.equal(await ui.innerText('#settingsFolder'),'重新授权');
        assert.deepEqual(log.A,[]);
      }
      await ui.click('article .primary');
      if(id==='A'){
        await ui.waitForFunction(()=>document.querySelector('#settingsFolder').textContent==='更改');
        assert.equal(await ui.innerText('#notice'),'');
        console.log('Folder permission denial and immediate refresh after approval verified');
      }
      await ui.close();
      await until(()=>log[id].includes(4194304),'no range after popup was closed for '+id);
    }
    await popup(b);
    const task=id=>ui.locator('.job').filter({hasText:'测试视频 '+id});
    await task('A').locator('[data-mode="independent"]').waitFor();
    await task('B').locator('[data-mode="page"]').waitFor();
    assert.equal(rejected,1);
    await task('A').locator('.pause').click();
    await task('A').locator('.resume').waitFor();
    assert.equal(await ui.locator('.job').count(),2);
    if(process.env.SY_SCREEN)await ui.screenshot({path:path.join(process.env.SY_SCREEN,'two-tasks.png')});
    await a.close();
    assert(a.isClosed());
    await ui.close();go();
    const saved=async id=>sw.evaluate(async name=>{
      const dir=await SYCache.destination();
      try{
        const f=await (await dir.getFileHandle(name)).getFile();
        return f.size&&{hash:await SYResume.digest(await f.arrayBuffer()),size:f.size};
      }catch(e){if(e.name!=='NotFoundError')throw e;}
    },'测试视频 '+id+'.mp4');
    const resultB=await until(()=>saved('B'),'B did not finish');
    assert.equal(resultB.hash,hash);
    assert.deepEqual(log.A,[0,4194304]);
    assert(!await saved('A'));
    if(process.env.SY_PAUSE_MS)await delay(Number(process.env.SY_PAUSE_MS));
    await popup(b);
    await task('A').locator('.resume').click();await ui.close();
    const resultA=await until(()=>saved('A'),'A did not finish');
    assert.equal(resultA.hash,hash);
    await until(()=>sw.evaluate(async()=>!(await SYCache.list()).length),'pending checkpoints');
    const names=await sw.evaluate(async()=>{
      const names=[];for await(const key of (await SYCache.destination()).keys())names.push(key);return names.sort();
    });
    assert.deepEqual(names,['测试视频 A.mp4','测试视频 B.mp4']);
    assert.equal(extra.size,0);
    assert.deepEqual(errors,[]);
    console.log('PASS independent A with tab closed, automatic page fallback for B, popup closed, no extra tabs',resultA,log);
  }catch(e){
    if(ui&&!ui.isClosed())console.error((await ui.innerText('body')).slice(0,600));
    console.error(log,errors);
    throw e;
  }finally{go();await ctx.close();}
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>server.close());
