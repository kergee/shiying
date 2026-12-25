// Plain HLS VOD only. A playlist is fully checked before any media is written.
(() => {
  const fail = message => {throw new Error(message);};
  function attrs(line) {
    const result = {};
    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    for (const [,key,value] of line.matchAll(re)) result[key]=value.replace(/^"|"$/g,'');
    return result;
  }
  function resolve(path,base) {
    let u;
    try {u=new URL(path,base);} catch {fail('播放列表中有无效地址。');}
    if(!path || !/^https?:$/.test(u.protocol) || u.username || u.password || path.includes('{$'))
      fail('播放列表包含不支持的地址。');
    return u.href;
  }
  function part(path,base,spec,previous) {
    const url=resolve(path,base);
    if(!spec)return {url};
    const m=/^(\d+)(?:@(\d+))?$/.exec(spec);
    if(!m)fail('字节范围格式错误。');
    const start=m[2]!==undefined ? Number(m[2]) :
      previous?.url===url && previous.range ? previous.range[1]+1 : NaN;
    const end=start+Number(m[1])-1;
    if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||end<start)fail('分片偏移量不完整。');
    return {url,range:[start,end]};
  }
  function parse(text,base) {
    const lines=text.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
    if(lines[0]!=='#EXTM3U')fail('返回内容不是有效的 M3U8 清单。');
    const external=new Set();
    for(const line of lines){
      if(/^#EXT-X-(?:SESSION-)?KEY\b/.test(line) && attrs(line).METHOD!=='NONE')
        fail('该清单包含加密内容，无法下载。');
      if(/^#EXT-X-(?:GAP|SKIP|I-FRAMES-ONLY|DISCONTINUITY)(?:$|:)/.test(line))
        fail('清单有缺片、跳段或不连续内容，无法直接合并。');
      if(line.startsWith('#EXT-X-MEDIA:')){
        const a=attrs(line);
        if(a.URI && ['AUDIO','VIDEO'].includes(a.TYPE))external.add(a['GROUP-ID']);
      }
    }
    const variants=[], parts=[];
    const sequence=lines.find(line=>line.startsWith('#EXT-X-MEDIA-SEQUENCE:'))?.split(':')[1].trim()||'0';
    let map=null, range='', duration=0, count=0, ended=false, pending=false, separate=false;
    for(let i=1;i<lines.length;i++){
      const line=lines[i];
      if(line.startsWith('#EXT-X-STREAM-INF:')){
        const a=attrs(line), path=lines[++i];
        if(!path||path.startsWith('#'))fail('清晰度清单缺少地址。');
        if(external.has(a.AUDIO)||external.has(a.VIDEO)){separate=true;continue;}
        const resolution=/^(\d+)x(\d+)$/i.exec(a.RESOLUTION||'');
        const rate=Number(a['AVERAGE-BANDWIDTH']||a.BANDWIDTH)||0;
        const label=[resolution?resolution[1]+' × '+resolution[2]:'',rate?Math.round(rate/1000)+' kbps':''].filter(Boolean).join(' · ');
        variants.push({url:resolve(path,base),rate,pixels:resolution?+resolution[1]*+resolution[2]:0,label:label||'线路 '+(variants.length+1)});
      }else if(line.startsWith('#EXT-X-MAP:')){
        const a=attrs(line), next=part(a.URI,base,a.BYTERANGE);
        if((!map&&count)||(map&&JSON.stringify(map)!==JSON.stringify(next)))fail('中途更换初始化片段，无法直接合并。');
        if(!map){ map=next;parts.push({...map,init:true}); }
      }else if(line.startsWith('#EXT-X-BYTERANGE:')){
        range=line.slice(line.indexOf(':')+1).trim();
        if(!range)fail('字节范围不能为空。');
      }else if(line.startsWith('#EXTINF:')){
        const seconds=Number(line.slice(8).split(',')[0]);
        if(pending||!(seconds>0)||!Number.isFinite(seconds))fail('分片时长或顺序错误。');
        duration+=seconds;pending=seconds;
      }else if(line==='#EXT-X-ENDLIST')ended=true;
      else if(!line.startsWith('#')){
        if(ended||!pending)fail('清单中出现未标记的分片。');
        parts.push({...part(line,base,range,parts.at(-1)),seconds:pending});
        range='';pending=false;count++;
      }
    }
    if(variants.length||separate){
      if(!variants.length)fail('此清单需要单独合并音视频轨道，暂不支持。');
      if(parts.length)fail('主清单与分片清单混合。');
      variants.sort((a,b)=>b.pixels-a.pixels||b.rate-a.rate);
      return {variants};
    }
    if(!ended)fail('该清单尚未结束，暂不支持直播。');
    if(!count||pending||range)fail('清单没有完整的媒体分片。');
    return {parts,duration,count,sequence,ext:map?'mp4':'ts'};
  }
  globalThis.SYHls={parse};
})();
