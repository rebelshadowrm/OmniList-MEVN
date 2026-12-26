const el=id=>document.getElementById(id);
const allow=el('allow'), decline=el('decline'), actions=el('actions'), notice=el('notice'), login=el('login');
const request=action=>chrome.runtime.sendMessage({type:'f95-approval',action});
let finished=false;
function finish(title,message) {
  finished=true;
  actions.hidden=el('details').hidden=true;
  el('heading').textContent=title;
  notice.textContent=message;
}
function show(reply) {
  if (reply?.state==='confirm') {
    el('owner').textContent='Signed in to OmniList as '+reply.name;
    notice.textContent=reply.expected?'Use F95 member #'+reply.expected+'.':'You’ll confirm your F95 member number in Desktop.';
    actions.hidden=false;
  } else if (reply?.state==='ready') {
    finish('Return to Desktop','F95 member #'+reply.memberId+' was found. Confirm the member in Desktop if asked. You can close this tab.');
  } else if (reply?.state==='rate_limited') {
    finish('F95 asked us to wait','Desktop has paused searches. You can close this tab.');
  } else if (reply?.state==='declined') {
    finish('Continue in Desktop','Desktop will check its own F95 sign-in. You can close this tab.');
  } else if (['login_required','site_challenge','member_mismatch','member_unavailable','access_denied','request_interrupted'].includes(reply?.state)) {
    login.hidden=false;
    login.href=reply.state==='login_required'?'https://f95zone.to/login/':'https://f95zone.to/account/';
    allow.textContent='Check sign-in again';
    notice.textContent=reply.state==='member_mismatch'?'A different F95 member is signed in. Switch to member #'+reply.expected+' on F95, then check again.':
      reply.state==='login_required'?'Sign in on F95, then return to this tab and check again.':
      'Open F95 to check your sign-in. If this browser blocks access, choose Use Desktop instead.';
  } else finish('Return to Desktop','This connection request ended. You can try again from the F95 settings in Desktop.');
}
async function decide(useBrowser) {
  if (finished||allow.disabled) return;
  allow.disabled=decline.disabled=true;
  try {
    const ok=useBrowser&&await chrome.permissions.request({origins:['https://f95zone.to/*']}).catch(()=>false);
    notice.textContent=ok?'Checking F95 in this browser…':'Returning to Desktop…';
    show(await request(ok?'allow':'decline'));
  } catch { show(null); }
  finally { allow.disabled=decline.disabled=false; }
}
allow.onclick=()=>decide(true);
decline.onclick=()=>decide(false);
request('show').then(show,()=>show(null));
window.setTimeout(()=>{if(!finished) show(null);},175000);
