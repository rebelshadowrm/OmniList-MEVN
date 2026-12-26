// The fragment identifies a short-lived request. Only the background worker
// can claim it with this extension's verified OmniList device grant.
if (self===top && location.pathname==='/f95-connect' && !location.search && /^#[a-f0-9]{32}$/.test(location.hash)) {
  void chrome.runtime.sendMessage({type:'f95-handoff',id:location.hash.slice(1)}).catch(()=>{});
}
