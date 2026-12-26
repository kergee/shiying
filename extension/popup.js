const $=q=>document.querySelector(q);
const cards=new Map();
let defaultDir,needPermission,folderRevision=0;
let grants=new Set();
function missingOrigins(x,quality){
  const hosts=new Set();
  for(const raw of [x.origin,x.variantOrigins?.[quality],...(x.partOrigins||[])]){
    if(!raw)continue;
    const u=new URL(raw);
    if(u.protocol!=='https:'||!u.hostname||u.hostname.includes('*'))continue;
    const origin='https://'+u.hostname+'/*';
    if(!grants.has(origin))hosts.add(origin);
  }
  return [...hosts];
}
$('#settingsFolder').onclick=()=>chrome.tabs.create({url:chrome.runtime.getURL('folder.html')});
async function readFolder(){
  const revision=++folderRevision;
  const dir=await SYCache.destination();
  const required=dir&&await dir.queryPermission({mode:'readwrite'})!=='granted';
  if(revision!==folderRevision)return;
  defaultDir=dir;
  needPermission=required;
  $('#folderName').textContent=defaultDir?defaultDir.name+' · 后台下载与续传分片':'后台下载前请先选择文件夹';
  $('#settingsFolder').textContent=needPermission?'重新授权':defaultDir?'更改':'设置文件夹';
}
async function authorizeFolder(dir){
  // A resumed task can still use the previous destination. Always recheck
  // the default handle instead of assuming permission applies to both.
  try{await SYFolder.allow(dir);}
  finally{await readFolder();}
}
const folderChanges=new BroadcastChannel('shiying-folder');
folderChanges.onmessage=async()=>{
  try{
    await readFolder();
    refreshJobs();
    if(tabId)await update();
  }catch{$('#folderName').textContent='无法读取保存设置，请重新打开拾影';}
};
const key='shiying.maxMiB';
const threadsKey='shiying.hlsThreads';
function readThreads(){
  const n=Number(localStorage.getItem(threadsKey));
  return Number.isInteger(n)&&n>=1&&n<=8?n:4;
}
function showThreads(){$('#threads').value=String(readThreads());}
$('#threads').onchange=()=>localStorage.setItem(threadsKey,$('#threads').value);
window.addEventListener('storage',showThreads);
showThreads();
function readLimit(){
  const value=Number(localStorage.getItem(key)??512);
  return Number.isSafeInteger(value)&&value>=0&&value<=8589934591?value:512;
}
function showLimit(){
  const value=readLimit();
  $('#limitText').textContent=value?value+' MiB':'不限';
  $('#limit').value=value;
}
function setLimit(value){
  localStorage.setItem(key,String(value));
  showLimit();
  $('#feedback').textContent='已保存，下次下载生效。';
}
$('#config').onsubmit=e=>{e.preventDefault();setLimit($('#limit').valueAsNumber);};
$('#reset').onclick=()=>setLimit(512);
$('#limit').oninput=()=>{$('#feedback').textContent='';};
window.addEventListener('storage',showLimit);
showLimit();
let tabId,timer,revision=0;
let currentPage='';
// Poll independently of scanning. Even a restricted active tab can manage
// live downloads from the user's other tabs. Keep buttons stable while polling.
let polling,taskRevision=0;
const rows=new Map();
function rowFor(key){
  if(rows.has(key))return rows.get(key);
  const div=document.createElement('div');div.className='job';
  const name=document.createElement('span');name.className='jobName';
  const meta=document.createElement('small');meta.className='jobInfo';
  const bar=document.createElement('progress');bar.max=1;
  const actions=document.createElement('div');actions.className='jobActions';
  const note=document.createElement('small');actions.append(note);
  div.append(name,meta,bar,actions);
  const row={div,name,meta,bar,actions,note};
  rows.set(key,row);
  return row;
}
function buttons(row,choices){
  const type=choices.map(c=>c[0]).join(',');
  if(type===row.choice)return;
  row.choice=type;
  row.actions.replaceChildren(row.note);
  for(const [cls,label,handler] of choices){
    const b=document.createElement('button');b.className=cls;b.textContent=label;
    b.onclick=async()=>{
      if(cls==='remove'&&b.textContent===label){
        b.textContent='确认清除';setTimeout(()=>{b.textContent=label;},4000);return;
      }
      b.disabled=true;
      try{
        $('#jobResult').textContent='';
        await handler();
      }catch(e){
        $('#jobResult').textContent=/^[\u4e00-\u9fff]/.test(e.message)?e.message:'操作未完成，请检查文件夹权限或返回原网页重试。';
      }finally{b.disabled=false;refreshJobs();}
    };
    row.actions.append(b);
  }
}
async function resumeJob(job){
  if(job.page!==currentPage)throw new Error('请先回到下载时的原网页。');
  // Hand off on click, before the popup can disappear. The source document
  // performs matching and validation even if the popup closes immediately.
  const result=await chrome.tabs.sendMessage(tabId,{op:'resume',resume:job,disk:true,
    maxMiB:readLimit(),threads:readThreads()},{frameId:0});
  if(result.error)throw new Error(result.error);
  render(result);
}
async function refreshJobs(){
  clearTimeout(polling);
  const n=++taskRevision;
  try{
    const [status,stored]=await Promise.all([chrome.runtime.sendMessage({op:'tasks'}),SYCache.list()]);
    if(n!==taskRevision)return;
    if(!status){
      $('#folderName').textContent='请在扩展管理页重新加载拾影';
      return;
    }
    const {active,recent}=status;
    const liveIds=new Set(active.map(t=>t.jobId));
    const idle=stored.filter(j=>!liveIds.has(j.id)).sort((a,b)=>b.updated-a.updated);
    const root=$('#jobList'),used=new Set();
    function show(key,title,state,meta,note,progress,actions){
      const row=rowFor(key);
      if(root.children[used.size]!==row.div)root.insertBefore(row.div,root.children[used.size]||null);
      used.add(key);
      row.name.textContent=row.name.title=title;
      row.div.dataset.state=state;row.meta.textContent=meta;
      row.note.textContent=row.note.title=note;
      row.bar.hidden=progress===null;
      if(Number.isFinite(progress))row.bar.value=progress;
      else row.bar.removeAttribute('value');
      buttons(row,actions);
    }
    const control=(task,action)=>async()=>{
      const result=await chrome.runtime.sendMessage({op:'taskControl',key:task.key,action});
      if(!result?.ok)throw new Error('任务状态已变化，请查看最新进度。');
      if(tabId===task.tabId)await update();
    };
    for(const t of active){
      const merging=t.merged!==undefined;
      const state=t.paused?'已暂停':t.phase;
      const progress=merging?t.merged/t.position:t.total?t.position/t.total:t.count?t.index/t.count:NaN;
      const meta=[state,Number.isFinite(progress)?(progress>0&&progress<.01?'<1%':Math.floor(progress*100)+'%'):'',
        (size(merging?t.merged:t.position)||'0 KB')+(merging?' / '+size(t.position):t.total?' / '+size(t.total):''),
        !merging&&t.count?t.index+'/'+t.count+' 片':'',t.speed>0?size(t.speed)+'/s':''].filter(Boolean).join(' · ');
      const actions=t.locked?[]:[t.paused?['resume','继续',control(t,'resume')]:['pause','暂停',control(t,'pause')],
        ['stop',t.saved?'停止并保留':'停止',control(t,'stop')]];
      const note=t.noResume?'整文件响应，停止后需重下':t.saved?'断点 '+size(t.saved):'请保留原网页';
      show(t.key,t.filename,t.paused?'paused':t.locked?'working':'running',meta,note,progress,actions);
      const row=rows.get(t.key);
      let hint=row.div.querySelector('.sourceHint');
      if(!hint){
        hint=document.createElement('small');hint.className='sourceHint';
        row.div.insertBefore(hint,row.bar);
      }
      hint.dataset.mode=t.mode;
      hint.textContent=t.mode==='independent'?'可关闭原网页 · 后台独立下载':
        t.mode==='page'?'请保留原网页 · 当前来源依赖页面':'正在检测后台读取能力，请暂时保留原网页';
      if(!t.saved&&!t.noResume)row.note.textContent='等待首个断点';
      const extra=t.total&&!t.noResume?' · 合并前预计还需 '+size(2*t.total-t.position):'';
      rows.get(t.key).note.title=note+(t.threads?' · 并发 '+t.threads+' 路':'')+extra;
    }
    for(const job of idle){
      const match=job.page===currentPage;
      const actions=[];
      if(match&&job.point&&!active.some(t=>t.tabId===tabId)){
        const dir=await SYCache.destination(job.id);
        const grant=dir&&await dir.queryPermission({mode:'readwrite'})!=='granted';
        if(n!==taskRevision)return;
        if(grant)actions.push(['authorize','重新授权',()=>authorizeFolder(dir)]);
        else if(dir)actions.push(['resume','继续',()=>resumeJob(job)]);
      }
      actions.push(['remove','清除',async()=>{try{await SYCache.discard(job.id);}finally{await readFolder();}}]);
      const meta=[job.profile.quality,job.count?(job.point?.index||0)+' / '+job.count+' 片':'',
        size(job.point?.position)||'未完成首片',job.folder].filter(Boolean).join(' · ');
      show(job.id,job.filename,'stored',meta,!job.point?'未保留完整断点':match?'已保留断点':'请回原网页继续',null,actions);
    }
    for(const t of recent){
      show(t.key,t.filename,t.failed?'error':'finished',t.failed?t.message:'已保存',
        t.failed?'任务已停止':'下载完成',null,[['dismiss','移除记录',control(t,'dismiss')]]);
    }
    for(const [key,row] of rows)if(!used.has(key)){row.div.remove();rows.delete(key);}
    $('#jobs').hidden=!used.size;
    const paused=active.filter(t=>t.paused).length;
    $('#jobSummary').textContent=[active.length>paused?(active.length-paused)+' 运行中':'',
      paused?paused+' 已暂停':'',idle.length?idle.length+' 待恢复':''].filter(Boolean).join(' · ')||'最近记录';
  }catch{
    if(n===taskRevision)$('#jobResult').textContent='无法读取下载任务，请重新打开拾影。';
  }finally{
    if(n===taskRevision)polling=setTimeout(refreshJobs,600);
  }
}
let captionTracks=[],savingCaption=false;
const languageNames=new Intl.DisplayNames(['zh-CN'],{type:'language'});
function languageName(track){
  if(track.label)return track.label;
  if(/^zh-(CN|SG|Hans)/i.test(track.lang))return '简体中文';
  if(/^zh-(TW|HK|MO|Hant)/i.test(track.lang))return '繁体中文';
  return track.lang?languageNames.of(track.lang):'字幕 '+track.id;
}
function selectedTrack(){
  return captionTracks.find(t=>t.id===Number($('#language').value));
}
function captionControls(){
  const track=selectedTrack();
  if(!track)return;
  $('#original').textContent='下载 '+track.ext.toUpperCase();
  $('#convert').hidden=track.ext!=='vtt';
  $('#original').disabled=$('#convert').disabled=$('#language').disabled=savingCaption;
}
function renderCaptions(tracks){
  $('#captions').hidden=!tracks.length;
  if(JSON.stringify(tracks)===JSON.stringify(captionTracks))return;
  const select=$('#language'),previous=select.value;
  captionTracks=tracks;
  const labels=tracks.map(languageName);
  select.replaceChildren(...tracks.map((t,i)=>new Option(labels[i]+
    (labels.indexOf(labels[i])!==labels.lastIndexOf(labels[i])?' · '+(i+1):''),String(t.id))));
  if(tracks.some(t=>String(t.id)===previous))select.value=previous;
  else if(tracks.length)select.value=String((tracks.find(t=>/^zh(-|$)/i.test(t.lang))||tracks[0]).id);
  $('#captionResult').textContent='';
  captionControls();
}
$('#language').onchange=()=>{$('#captionResult').textContent='';captionControls();};
async function downloadCaption(convert){
  const track=selectedTrack();
  if(!track||savingCaption)return;
  const target=tabId,feedback=$('#captionResult');
  savingCaption=true;captionControls();
  feedback.classList.remove('error');feedback.textContent='正在读取字幕…';
  try{
    const format=convert?'srt':track.ext;
    const name=$('#cards .field input')?.value || $('#title').textContent;
    const dir=await SYCache.destination();
    if(dir&&await dir.queryPermission({mode:'readwrite'})!=='granted'){
      feedback.textContent='请先在默认保存位置中重新授权文件夹。';return;
    }
    const result=await chrome.tabs.sendMessage(target,{op:'subtitle',id:track.id,format,name,toFolder:!!dir},{frameId:0});
    if(tabId!==target)return;
    if(result.error){feedback.textContent=result.error;feedback.classList.add('error');}
    else if(dir){
      const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(result.data):
        Uint8Array.from(atob(result.data),c=>c.charCodeAt(0));
      const file=await SYFolder.reserve(dir,result.name);
      const writer=await file.createWritable();
      try{await writer.write(bytes);await writer.close();}
      catch(e){await writer.abort().catch(()=>{});throw e;}
      feedback.textContent=result.count+' 条字幕已保存到 '+dir.name+' / '+file.name;
    }else feedback.textContent=result.count+' 条字幕已交给浏览器保存，可在下载列表查看。';
  }catch{
    feedback.textContent='字幕保存失败，请检查目录权限和磁盘空间后重试。';feedback.classList.add('error');
  }finally{savingCaption=false;captionControls();}
}
$('#original').onclick=()=>downloadCaption(false);
$('#convert').onclick=()=>downloadCaption(true);
const size=n=>n ? n>=1000000 ? (n/1e6).toFixed(2)+' MB' : Math.ceil(n/1000)+' KB' : '';
const time=n=>[Math.floor(n/60),Math.floor(n%60)].map(v=>String(v).padStart(2,'0')).join(':');
async function send(op='scan',id,name,refresh=false) {
  const card=cards.get(id);
  const disk=!!defaultDir;
  const quality=Number(card?.querySelector('select').value)||0;
  return chrome.tabs.sendMessage(tabId,{op,id,name,disk,quality,refresh,threads:op==='save'?readThreads():undefined,
    maxMiB:op==='save'?readLimit():undefined},{frameId:0});
}
function unavailable(){
  clearTimeout(timer);
  renderCaptions([]);
  resetCards();
  $('#title').textContent='请打开视频所在的网页';
  $('#notice').textContent='在普通网页播放视频，再点击拾影。浏览器内部页面、扩展商店或受限制页面无法扫描。';
}
async function update(op='scan',id,name,refresh=false){
  clearTimeout(timer);
  const n=++revision;
  try{
    if(op==='save'){
      $('#jobResult').textContent='';
      if(needPermission){
        try{await authorizeFolder(defaultDir);}
        catch{
          $('#notice').textContent='请在默认保存位置中重新授权文件夹。';
          cards.get(id).querySelector('.primary').disabled=false;return;
        }
      }
    }
    const data=await send(op,id,name,refresh);
    if(n!==revision)return;
    if(data.error){$('#notice').textContent=data.error;return;}
    render(data);
    if(op==='save')refreshJobs();
   }catch{if(n===revision)unavailable();}
}
function resetCards(){
  cards.clear();
  $('#cards').replaceChildren();$('#otherCards').replaceChildren();
  $('#otherMedia').open=false;$('#otherMedia').hidden=true;
  $('#threadSetting').hidden=true;
}
function showThreadSetting(){
  $('#threadSetting').hidden=![...cards.values()].some(card=>
    card.source.hls&&(!card.source.secondary||$('#otherMedia').open));
}
$('#otherMedia').ontoggle=showThreadSetting;
function render({title,articles,stream,list,blocked,capped,subtitles=[]}){
  renderCaptions(subtitles);
  const other=list.filter(x=>x.secondary).length;
  $('#otherMedia').hidden=!other;
  $('#otherCount').textContent=String(other);
  if(!other)$('#otherMedia').open=false;
  else if(list.some(x=>x.secondary&&x.state==='busy'))$('#otherMedia').open=true;
  $('#source').textContent=articles?'微信公众号':other?'当前帖子':'当前页面';
  $('#title').textContent=title;
  const empty=stream?'已发现播放器，但未找到 M3U8 清单。请播放或切换画质后重新扫描。':'暂未发现视频。请播放几秒，选择所需画质，再点「重新扫描」。';
  $('#notice').textContent=list.length || subtitles.length ? (capped?'最多显示 50 条，优先保留当前视频和新清单。':'') :
    empty+(blocked?' 部分嵌入页面无法访问。若播放器位于其中，请在原网站打开视频。':'');
  const busy=list.some(x=>x.state==='busy');
  for(const [id,card] of cards)if(!list.some(x=>x.id===id)){card.remove();cards.delete(id);}
  for(const x of list){
    let card=cards.get(x.id);
    const el=q=>card.querySelector(q);
    if(!card){
      card=$('#card').content.firstElementChild.cloneNode(true);
      cards.set(x.id,card);
      const numbered=x.secondary||list.length-other>1;
      el('.field input').value=title.replace(/[\\/:*?"<>|]/g,' ').trim()+(numbered?' - '+(list.indexOf(x)+1):'');
      el('.primary').onclick=async()=>{
        el('.primary').disabled=true;
        const origins=missingOrigins(card.source,Number(el('select').value)||0);
        if(defaultDir&&!needPermission&&origins.length){
          try{
            if(await chrome.permissions.request({origins}))for(const host of origins)grants.add(host);
          }catch{/* A denied grant leaves page-based downloading available. */}
        }
        update('save',x.id,el('.field input').value);
      };
      el('.tracks button').onclick=()=>update('inspect',x.id);
      el('.locate').onclick=async()=>{await send('locate',x.id);window.close();};
    }
    const pending=x.state==='busy';
    const parent=x.secondary?$('#otherCards'):$('#cards');
    if(card.parentElement!==parent)parent.append(card);
    card.source=x;
    card.dataset.state=x.state;
    el('.film em').textContent=x.ext.toUpperCase();
    el('b').textContent=[x.w?x.w+' × '+x.h:x.current?'当前视频':x.hls?'M3U8 播放列表':'页面已加载',x.duration?time(x.duration):'',size(x.bytes)].filter(Boolean).join('  ·  ');
    el('small').textContent=x.host+(x.hls && x.playlistBytes?' · 清单 '+size(x.playlistBytes):'');
    el('.locate').hidden=!x.current;
    el('.tracks').hidden=!x.hls;
    el('.tracks button').disabled=busy;
    el('.tracks button').textContent=x.choices?'刷新清晰度':'读取清晰度';
    const select=el('select');
    if(x.choices&&select.dataset.list!==JSON.stringify(x.choices)){
      select.dataset.list=JSON.stringify(x.choices);
      select.replaceChildren(...x.choices.map((label,i)=>new Option(label,i)));
    }
    select.hidden=!x.choices?.length;select.disabled=pending;
    el('.field span').textContent=x.hls?(x.output?'.'+x.output:'自动') : '.'+x.ext;
    const needsFolder=!defaultDir&&(x.hls||x.bytes>=32*1024*1024);
    el('.field input').disabled=pending;
    el('p').textContent=x.protected?'暂不支持受保护的视频。':pending?(x.phase||'后台正在准备，请暂时保留原网页。'):
      needsFolder?'请先设置默认保存文件夹。':x.message||'';
    el('.primary').disabled=!!x.protected||busy||needsFolder;
    el('.primary svg').toggleAttribute('hidden',pending);
    el('strong').textContent=({busy:x.committing?'合并保存中':'后台处理中',saved:'再次下载',sent:'再次下载',error:'重试下载'})[x.state]||'下载视频';
  }
  showThreadSetting();
  if(busy||list.length===0||list.some(x=>x.current&&!x.hls&&!x.w)) timer=setTimeout(()=>update(),busy?350:1300);
}
let opening=0;
async function init(){
  const run=++opening;
  clearTimeout(timer);
  try{await readFolder();grants=new Set((await chrome.permissions.getAll()).origins);}
  catch{unavailable();$('#folderName').textContent='无法读取保存设置，请重新打开拾影';return;}
  refreshJobs();
  for(const wait of [0,100,300,600]){
    if(wait)await new Promise(done=>setTimeout(done,wait));
    if(run!==opening)return;
    try{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      if(!tab || !/^https?:/.test(tab.url||'')) continue;
      if(tabId!==tab.id){resetCards();renderCaptions([]);}
      tabId=tab.id;
      currentPage=await SYResume.page(tab.url);
      refreshJobs();
      await chrome.scripting.executeScript({target:{tabId},files:['hls.js', 'resume.js','transfer.js', 'subtitles.js', 'disk.js', 'media.js']});
      if(run===opening)await update('scan',undefined,undefined,true);
      return;
    }catch{}
  }
  if(run===opening)unavailable();
}
$('#scan').onclick=init;
document.addEventListener('visibilitychange',()=>{if(!document.hidden)init();});
window.addEventListener('focus',()=>{if(!document.hidden)init();});
init();
