// Standalone UTF-8 subtitle files only. Keep all URLs in the content script.
(() => {
  function language(u,declared){
    const hint=declared || u.searchParams.get('lang') || u.searchParams.get('language') ||
      /(?:^|[./_-])([a-z]{2,3}(?:-(?:[a-z]{4}-)?(?:[a-z]{2,4}|\d{3}))?)\.(?:vtt|srt)$/i.exec(u.pathname)?.[1];
    if(!hint || !/^[a-z]{2,3}(?:[-_](?:[a-z]{2,4}|\d{3})){0,2}$/i.test(hint))return '';
    try{return Intl.getCanonicalLocales(hint.replaceAll('_','-'))[0];}catch{return '';}
  }
  function create(){
    const tracks=new Map();
    let serial=0;
    function add(src,type='',node){
      if(!src)return;
      const mime=(type||'').split(';')[0].trim().toLowerCase();
      const byType=mime==='text/vtt'?'vtt':['application/x-subrip','text/srt'].includes(mime)?'srt':'';
      if(!node&&!byType&&!/\.(vtt|srt)(?:[?#]|$)/i.test(src))return;
      let u;
      try{u=new URL(src,document.baseURI);}catch{return;}
      if(!/^https?:$/.test(u.protocol)||u.username||u.password||/\.m3u8$/i.test(u.pathname))return;
      u.hash='';
      const ext=byType || /\.(vtt|srt)$/i.exec(u.pathname)?.[1].toLowerCase() || (node?'vtt':'');
      if(!ext)return;
      let item=tracks.get(u.href);
      if(!item){
        if(tracks.size>=32)return;
        item={id:++serial,url:u.href,ext,lang:language(u),label:''};
        tracks.set(u.href,item);
      }
      if(byType)item.ext=byType;
      if(node){
        item.lang=language(u,node.srclang)||item.lang;
        item.label=(node.label||'').trim().slice(0,48);
      }
    }
    return {
      scan(root){
        for(const node of root.querySelectorAll('track[src]')){
          if(!node.kind||['subtitles','captions'].includes(node.kind))add(node.src,'',node);
        }
        for(const a of root.querySelectorAll('a[href*=".vtt" i],a[href*=".srt" i],a[href][type]')){
          add(a.href,a.type);
        }
      },
      record(r){if(!(r.responseStatus>=400))add(r.name,r.contentType);},
      list(){return [...tracks.values()].map(({url,...item})=>item);},
      get(id){return [...tracks.values()].find(t=>t.id===id);}
    };
  }

  function timestamp(raw){
    const pieces=raw.replace(',','.').split(':');
    if(pieces.length===2)pieces.unshift('00');
    return pieces.map(p=>p.padStart(2,'0')).join(':').replace('.',',');
  }
  function plain(text){
    // Discard VTT positioning, voice tags and inline timing in the SRT copy.
    return text.replace(/<[^<>\n]+>/g,'').replace(/&(amp|lt|gt|nbsp|lrm|rlm);/g,
      (_,key)=>({amp:'&',lt:'<',gt:'>',nbsp:'\u00a0',lrm:'\u200e',rlm:'\u200f'})[key]);
  }
  async function prepare(file,ext,output){
    if(!['vtt','srt'].includes(ext)||!(output===ext || output==='srt'))throw new Error('不支持该字幕格式。');
    let text;
    try{text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());}
    catch{throw new Error('无法读取 UTF-8 字幕。');}
    const blocks=text.replace(/\r\n?/g,'\n').trim().split(/\n(?:[ \t]*\n)+/);
    if(ext==='vtt'&&!/^WEBVTT(?:[ \t][^\n]*)?(?:\n|$)/.test(blocks.shift()||''))
      throw new Error('返回内容不是有效的 WebVTT 字幕。');
    let count=0;
    const convert=ext!==output, lines=[];
    for(const block of blocks){
      if(ext==='vtt'&&/^(?:NOTE|STYLE|REGION)(?:[ \t\n]|$)/.test(block))continue;
      const rows=block.split('\n');
      if(!rows[0].includes('-->'))rows.shift(); // optional cue identifier
      const m=/^((?:\d{2,}:)?[0-5]\d:[0-5]\d[.,]\d{3})[ \t]+-->[ \t]+((?:\d{2,}:)?[0-5]\d:[0-5]\d[.,]\d{3})(?:[ \t].*)?$/.exec(rows.shift()||'');
      if(!m||!rows.length)throw new Error('字幕时间轴或内容不完整。');
      count++;
      if(convert)lines.push(String(count),timestamp(m[1])+' --> '+timestamp(m[2]),plain(rows.join('\r\n')),'');
    }
    if(!count)throw new Error('字幕文件中没有可用的时间轴。');
    const blob=convert?new Blob([lines.join('\r\n')+'\r\n'],{type:'text/plain;charset=utf-8'}):file;
    return {blob,count};
  }
  globalThis.SYSubtitles={create,prepare};
})();
