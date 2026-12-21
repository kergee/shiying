const $=q=>document.querySelector(q);
const cards=new Map();
// Only the numeric preference lives in the extension origin.
const key='shiying.maxMiB';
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
const size=n=>n ? n>=1000000 ? (n/1e6).toFixed(2)+' MB' : Math.ceil(n/1000)+' KB' : '';
const time=n=>[Math.floor(n/60),Math.floor(n%60)].map(v=>String(v).padStart(2,'0')).join(':');
async function send(op='scan',id,name) {
  const card=cards.get(id);
  const disk=!!card?.querySelector('.disk input').checked;
  const quality=Number(card?.querySelector('select').value)||0;
  return chrome.tabs.sendMessage(tabId,{op,id,name,disk,quality,maxMiB:op==='save'?readLimit():undefined},{frameId:0});
}
function unavailable(){
  clearTimeout(timer);
  $('#cards').replaceChildren(); cards.clear();
  $('#title').textContent='请打开视频所在的网页';
  $('#notice').textContent='在普通网页播放视频，再点击拾影。浏览器内部页面、扩展商店或受限制页面无法扫描。';
}
async function update(op='scan',id,name){
  clearTimeout(timer);
  const n=++revision;
  try{
    const data=await send(op,id,name);
    if(n!==revision)return;
    if(data.error){$('#notice').textContent=data.error;return;}
    render(data);
   }catch{if(n===revision)unavailable();}
}
function render({title,articles,stream,list}){
  $('#source').textContent=articles?'微信公众号':'当前页面';
  $('#title').textContent=title;
  $('#notice').textContent=list.length?'':stream?'请先播放视频，再扫描可读取的 M3U8 清单。':'暂未发现视频。请播放几秒，选择所需画质，再点「重新扫描」。';
  const busy=list.some(x=>x.state==='busy');
  for(const [id,card] of cards)if(!list.some(x=>x.id===id)){card.remove();cards.delete(id);}
  for(const x of list){
    let card=cards.get(x.id);
    const el=q=>card.querySelector(q);
    if(!card){
      card=$('#card').content.firstElementChild.cloneNode(true);
      cards.set(x.id,card);$('#cards').append(card);
      el('.field input').value=title.replace(/[\\/:*?"<>|]/g,' ').trim()+(list.length>1?' - '+(list.indexOf(x)+1):'');
      el('.primary').onclick=()=>{el('.primary').disabled=true;update(card.dataset.state==='busy'?'cancel':'save',x.id,el('.field input').value);};
      el('.tracks button').onclick=()=>update('inspect',x.id);
      el('.locate').onclick=async()=>{await send('locate',x.id);window.close();};
    }
    const pending=x.state==='busy';
    card.dataset.state=x.state;
    el('.film em').textContent=x.ext.toUpperCase();
    el('b').textContent=[x.w?x.w+' × '+x.h:x.current?'当前视频':x.hls?'M3U8 播放列表':'页面已加载',x.duration?time(x.duration):'',size(x.bytes)].filter(Boolean).join('  ·  ');
    el('small').textContent=x.host;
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
    const force=x.hls||x.bytes>=32*1024*1024;
    el('.disk input').disabled=force||pending;
    if(force)el('.disk input').checked=true;
    el('.disk span').textContent=force?'需要选择位置':'另选保存位置';
    el('.field input').disabled=pending;
    el('progress').hidden=!pending;
    if(x.bytes) el('progress').value=x.done/x.bytes; else el('progress').removeAttribute('value');
    el('p').textContent=x.protected?'暂不支持受保护的视频。':pending?(x.phase||(x.count?'分片 '+x.index+' / '+x.count+' · ':'')+(x.done?'已读取 '+size(x.done)+(x.bytes?' / '+size(x.bytes):''):'正在读取视频…')):x.message||'';
    el('.primary').disabled=!!x.protected||!!x.committing||busy&&!pending;
    el('.primary svg').toggleAttribute('hidden',pending);
    el('strong').textContent=({busy:x.committing?'保存中':'取消下载',saved:'再次下载',sent:'再次下载',error:'重试下载'})[x.state]||'下载视频';
  }
  if(busy||list.length===0||list.some(x=>x.current&&!x.hls&&!x.w)) timer=setTimeout(()=>update(),busy?350:1300);
}
let opening=0;
async function init(){
  const run=++opening;
  clearTimeout(timer);
  for(const wait of [0,100,300,600]){
    if(wait)await new Promise(done=>setTimeout(done,wait));
    if(run!==opening)return;
    try{
      const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
      if(!tab || !/^https?:/.test(tab.url||'')) continue;
      if(tabId!==tab.id){cards.clear();$('#cards').replaceChildren();}
      tabId=tab.id;
      await chrome.scripting.executeScript({target:{tabId},files:['hls.js', 'transfer.js', 'disk.js', 'media.js']});
      if(run===opening)await update();
      return;
    }catch{}
  }
  if(run===opening)unavailable();
}
$('#scan').onclick=init;
document.addEventListener('visibilitychange',()=>{if(!document.hidden)init();});
window.addEventListener('focus',()=>{if(!document.hidden)init();});
init();
