export function largeArchive() {
  const capturedAt = '2026-01-01T00:00:00.000Z';
  const tabs = [];
  function add(url,title,groupId,pendingUrl=null) {
    const index = tabs.length;
    tabs.push({id:String(index),windowId:88,groupId,index,url,title,pendingUrl,pinned:false,capturedAt});
  }
  for (let i=0;i<600;i++) add('https://f95zone.to/threads/fixture.' + (7000 + i%300) + '/page-' + (i>299 ? 2 : 1),'F95 observation '+i,1);
  for (let i=0;i<500;i++) add('https://creator-' + i%250 + '.itch.io/project-' + i%250 + '?x=' + i,'itch observation '+i,2);
  for (let i=0;i<50;i++) add('https://f95zone.to/threads/parked.' + (9300+i) + '/','Protected witness',3);
  for (let i=0;i<30;i++) add('https://f95zone.to/sam/latest_alpha/','F95 listing',-1);
  for (let i=0;i<40;i++) add('https://creator.itch.io/project/devlog/'+i,'Non-project',-1);
  for (let i=0;i<40;i++) add('https://example.invalid/reading/'+i,'Other witness',-1);
  for (let i=0;i<20;i++) add('https://f95zone.to/threads/fixture.7000/','Pending witness',-1,'https://example.invalid/pending');
  for (let i=0;i<20;i++) add(null,'Unavailable witness',-1);
  tabs.push({id:'out-of-scope',windowId:89,groupId:-1,index:0,url:'https://example.invalid/out-of-scope',title:'Unrelated sentinel'});
  return {format:'omnilist.browser-session',version:1,id:'synthetic-backlog',capturedAt,source:{kind:'browser',session:'fixture'},
    windows:[{id:88},{id:89}],groups:[{id:1,windowId:88,title:'F95 backlog'},
      {id:2,windowId:88,title:'itch backlog'},{id:3,windowId:88,title:'Latest Games'}],tabs};
}
