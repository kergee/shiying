// Only pass metadata for public article media to its originating document.
// No request headers, persistent history, cookie access or network changes.
chrome.webRequest.onResponseStarted.addListener(d => {
  if (d.tabId < 0 || d.frameId !== 0 || !d.documentId ||
      d.initiator !== 'https://mp.weixin.qq.com' || ![200,206].includes(d.statusCode)) return;
  const header = key => d.responseHeaders?.find(h=>h.name.toLowerCase()===key)?.value || '';
  if (!/\.mp4$/i.test(new URL(d.url).pathname) && !/^video\/mp4/i.test(header('content-type'))) return;
  const bytes = Number(d.statusCode === 206 ? header('content-range').split('/')[1] : header('content-length')) || 0;
  chrome.tabs.sendMessage(d.tabId,{op:'observed',src:d.url,bytes},{documentId:d.documentId}).catch(()=>{});
}, {urls:['https://mpvideo.qpic.cn/*'], types:['media']}, ['responseHeaders']);
chrome.runtime.onMessage.addListener((m,sender)=>{
  if (m.op !== 'count' || !sender.tab || sender.frameId !== 0) return;
  const tabId = sender.tab.id;
  chrome.action.setBadgeBackgroundColor({tabId,color:'#007967'}).catch(()=>{});
  chrome.action.setBadgeText({tabId,text:m.count ? String(m.count) : ''}).catch(()=>{});
});

// Use the real sender tab ID, never one supplied by a page.
chrome.runtime.onMessage.addListener((m,sender,reply)=>{
  if(m.op!=='openWriter'||!sender.tab||sender.frameId!==0||sender.id!==chrome.runtime.id||
     !/^sy-[0-9a-f-]{36}$/.test(m.key))return;
  chrome.tabs.create({
    windowId:sender.tab.windowId,openerTabId:sender.tab.id,
    url:chrome.runtime.getURL('save.html')+'#'+sender.tab.id+'/'+m.key
  }).then(()=>reply({ok:true}),()=>reply({ok:false}));
  return true;
});
