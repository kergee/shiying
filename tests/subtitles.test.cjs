const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const dir='../extension/';
const manifest=require(dir+'manifest.json');
const scripts=manifest.content_scripts[0].js.map(n=>fs.readFileSync(require.resolve(dir+n),'utf8')).join('\n');
require(dir+'subtitles.js');
const original='\uFEFFWEBVTT example\r\nLanguage: zh-CN\r\n\r\nNOTE metadata\r\nignore me\r\n\r\n'+
  'STYLE\r\n::cue { color: green }\r\n\r\ncue-1\r\n00:01.200 --> 00:03.500 line:10%\r\n<v Test>早上好 &amp; 你好\r\n第二行\r\n\r\n'+
  '01:02:03.456 --> 01:02:05.000\r\n<i>再见</i>\r\n';
const srt='1\r\n00:00:01,200 --> 00:00:03,500\r\n早上好 & 你好\r\n第二行\r\n\r\n2\r\n01:02:03,456 --> 01:02:05,000\r\n再见\r\n\r\n';
const zh='https://example.org/sample.zh-CN.vtt?token=private';
const en='https://example.org/api/caption?lang=en';
function simulate(response){
  let listener,blob,observe;
  const requests=[],downloads=[];
  class FileURL extends URL{
    static createObjectURL(b){blob=b;return 'blob:local';}
    static revokeObjectURL(){}
  }
  const document={baseURI:'https://example.org/',title:'示例 / 片名',querySelectorAll(selector){
    if(selector==='track[src]')return [
      {kind:'subtitles',src:zh+'#track',srclang:'zh-CN',label:'简体中文'},
      {kind:'metadata',src:'https://example.org/chapter.vtt'},
      {kind:'captions',src:'javascript:alert(1)'}];
    if(selector.startsWith('a[href*=".vtt"'))return [{href:'https://example.org/es.srt'}];
    return [];
  },createElement:()=>({click(){downloads.push({name:this.download,blob});}})};
  const entries=[{name:zh,contentType:'text/vtt'},{name:en,contentType:'text/vtt; charset=utf-8'},
    {name:'https://u:p@example.org/private.vtt'},{name:'https://example.org/error.vtt',responseStatus:404},
    {name:'https://example.org/log?url=captions.vtt'}];
  const chrome={runtime:{id:'demo',sendMessage:async()=>{},onMessage:{addListener:f=>listener=f}}};
  const env={URL:FileURL,document,chrome,location:new URL(document.baseURI),AbortController,Blob,TextDecoder,
    performance:{getEntriesByType:()=>entries},PerformanceObserver:class{
      static supportedEntryTypes=['resource'];
      constructor(fn){observe=e=>fn({getEntries:()=>[e]});}observe(){}
    },
    fetch:async url=>{requests.push(url);return response?response():new Response(original);},
    clearTimeout,setTimeout:(fn,ms)=>ms===60000?0:setTimeout(fn,ms)};
  vm.runInNewContext(scripts,env);
  const call=message=>new Promise(resolve=>listener(message,{id:'demo'},resolve));
  return {call,requests,downloads,add:r=>observe(r)};
}
test('detect and deduplicate DOM, links and response types without returning URLs or fetching',async()=>{
  const p=simulate();
  const data=await p.call({op:'scan'});
  assert.equal(data.list.length,0);
  assert.equal(data.subtitles.length,3);
  assert.deepEqual(Array.from(data.subtitles,t=>t.lang),['zh-CN','es','en']);
  assert.equal(data.subtitles[0].label,'简体中文');
  assert.doesNotMatch(JSON.stringify(data),/private|example\.org|token=/);
  p.add({name:'https://example.org/new.ja.vtt'});
  assert.equal((await p.call({op:'scan'})).subtitles.at(-1).lang,'ja');
  assert.equal(p.requests.length,0);
});
test('raw download is byte-identical, safe filename and opaque track ID only',async()=>{
  const p=simulate();await p.call({op:'scan'});
  assert.ok((await p.call({op:'subtitle',id:123,format:'vtt',url:'https://invalid/'})).error);
  const result=await p.call({op:'subtitle',id:1,format:'vtt',name:'例子 / 测试.mp4'});
  assert.deepEqual(p.requests,[zh]);
  assert.equal(result.count,2);
  assert.equal(p.downloads[0].name,'例子 测试.zh-CN.vtt');
  assert.deepEqual(Buffer.from(await p.downloads[0].blob.arrayBuffer()),Buffer.from(original));
});
test('SRT export preserves millisecond times and multiline cues, skipping VTT notes and style',async()=>{
  const p=simulate();await p.call({op:'scan'});
  const result=await p.call({op:'subtitle',id:1,format:'srt'});
  assert.equal(result.count,2);
  assert.equal(p.downloads[0].name,'示例 片名.zh-CN.srt');
  assert.equal(await p.downloads[0].blob.text(),srt);
  const native=await SYSubtitles.prepare(new Blob([srt]),'srt','srt');
  assert.equal(native.count,2);assert.equal(await native.blob.text(),srt);
});
test('reject HTML, partial responses, expired links and oversize subtitle data',async()=>{
  for(const response of [()=>new Response('<html>login</html>'),()=>new Response('WEBVTT\n\n'),
    ()=>new Response(original,{status:206}),()=>new Response(null,{status:403}),
    ()=>new Response('x'.repeat(4*1024*1024+1))]){
    const p=simulate(response);
    await p.call({op:'scan'});
    assert.ok((await p.call({op:'subtitle',id:1,format:'vtt'})).error);
    assert.equal(p.downloads.length,0);
  }
});
