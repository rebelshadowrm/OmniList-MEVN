// Chrome allows one offscreen document. Serialize RSS and F95 work so a
// concurrent feed refresh never closes the document during a game lookup.
let queue=Promise.resolve();
export function parseOffscreen(message) {
  const run=queue.then(async()=>{
    if (!chrome.offscreen?.createDocument) throw Error('Background parser unavailable.');
    if (!await chrome.offscreen.hasDocument()) {
      await chrome.offscreen.createDocument({url:'feed-parser.html',reasons:['DOM_PARSER'],
        justification:'Read approved release feeds and game results without opening or changing personal tabs.'});
    }
    try { return await chrome.runtime.sendMessage(message); }
    finally { await chrome.offscreen.closeDocument().catch(()=>{}); }
  });
  queue=run.catch(()=>{});
  return run;
}
