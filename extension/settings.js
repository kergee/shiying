'use strict';
const $=q=>document.querySelector(q);
let dir;
const folderChanges=new BroadcastChannel('shiying-folder');
async function refresh(){
  dir=await SYCache.destination();
  $('#current').textContent=dir?'当前文件夹 · '+dir.name:'尚未指定文件夹';
  $('#forget').hidden=!dir;
  $('#choose').textContent=dir?'更换文件夹':'选择默认文件夹';
  $('#choose').disabled=!window.showDirectoryPicker;
  $('#authorize').hidden=!dir||await dir.queryPermission({mode:'readwrite'})==='granted';
  if(!window.showDirectoryPicker)throw new Error('此浏览器不支持选择文件夹。');
}
function failure(e){
  $('#status').classList.add('error');
  $('#status').textContent=e.name==='AbortError'?'已取消，设置未变。':
    /^[\u4e00-\u9fff]/.test(e.message)?e.message:'无法保存文件夹设置，请检查权限并重试。';
}
function bind(id,action,message){
  $(id).onclick=async()=>{
    try{
      await action();await refresh();
      folderChanges.postMessage('changed');
      $('#status').classList.remove('error');
      $('#status').textContent=message;
    }catch(e){failure(e);}
  };
}
bind('#choose',SYFolder.choose,'已保存。请回到原网页，重新打开拾影。');
bind('#authorize',()=>SYFolder.allow(dir),'已允许读写。');
bind('#forget',()=>SYCache.setDirectory(null),'已取消默认目录。已有文件和断点均保留。');
refresh().catch(failure);
