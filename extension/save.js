'use strict';
const $=s=>document.querySelector(s);
const [tab,key]=location.hash.slice(1).split('/');
const port=chrome.tabs.connect(Number(tab),{name:key,frameId:0});
let info,writer,position=0,done=false,committing=false;
const pretty=n=>(n/1048576).toFixed(2)+' MiB';
function show(text,bad=false){
  $('#status').textContent=text;
  $('#status').classList.toggle('error',bad);
}
function update(msg){
  const total=msg.total||info.total;
  const count=info.count;
  const i=msg.index||0;
  $('#amount').textContent=pretty(position)+(total?' / '+pretty(total):'')+
    (count?' · '+Math.min(i+1,count)+' / '+count+' 个分片':'');
  if(total||count)$('progress').value=total?position/total:i/count;
  else $('progress').removeAttribute('value');
}
function post(message){try{port.postMessage(message);}catch{}}
async function stop(reason,notify=false){
  if(done||committing)return;
  done=true;
  $('#cancel').hidden=$('#save').hidden=true;
  if(notify)post({error:reason});
  if(writer)await writer.abort().catch(()=>{});
  show(reason+(writer?' 若创建了新的空文件，可以将其删除。':''),true);
  $('footer').textContent='任务已停止，可以关闭此页。';
}
$('#cancel').onclick=()=>{post({cancel:true});stop('下载已取消。');};
port.onDisconnect.addListener(()=>stop('原页面已离开或任务已失效。'));
$('#save').onclick=async()=>{
  if(!info||done)return;
  $('#save').disabled=true;
  try{
    const handle=await window.showSaveFilePicker({suggestedName:info.filename});
    if(done)return;
    writer=await handle.createWritable({keepExistingData:false});
    if(done){await writer.abort();return;}
    $('#name').textContent=handle.name;
    $('#save').hidden=true;
    show('正在边下载边写入，请保留两个页面。');
    post({ok:true});
  }catch(e){
    if(e.name==='AbortError'){
      post({cancel:true});await stop('已取消选择。');
    }else await stop('无法打开目标文件，请检查写入权限或更换目录。',true);
  }
};
port.onMessage.addListener(async msg=>{
  if(done)return;
  try{
    if(msg.op==='init'){
      info=msg;$('#name').textContent=info.filename;update(msg);
      if(!window.showSaveFilePicker){await stop('此浏览器不支持本地文件写入。',true);return;}
      $('#save').disabled=false;return;
    }
    if(msg.op==='abort'){await stop(msg.message);return;}
    if(msg.op==='write'){
      const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(msg.data):
        Uint8Array.from(atob(msg.data),c=>c.charCodeAt(0));
      await writer.write(bytes);
      position+=bytes.length;update(msg);
    }else if(msg.op==='rewind'){
      await writer.truncate(msg.position);await writer.seek(msg.position);
      position=msg.position;update(msg);
    }else if(msg.op==='finish'){
      if(position!==msg.size)throw new Error('length');
      committing=true;$('#cancel').disabled=true;
      show('正在完成保存，请稍候。');
      await writer.close();done=true;$('#cancel').hidden=true;
      $('progress').value=1;$('#amount').textContent=pretty(position);
      show('保存完成，可以关闭此页。');document.title='拾影 · 保存完成';
      $('footer').textContent='文件已保存到你选择的位置。';
    }else return;
    post({ok:true});
  }catch{
    committing=false;await stop('写入失败，请检查磁盘空间、文件权限或重试。',true);
  }
});
