import {describe} from './adapters.js';
import {compareVersions} from './games.js';
import {groupKey,indexGroups,keepOpenReason,protectionPolicy} from './keep-open.js';
import {exactReturnLinks,f95Visit,gameDetails} from './private-links.js';

export function interestPlan(tabs,{groups=[],keepOpen,pages,observations={},current=false,local=[],imported}={}) {
  const stacks=indexGroups(groups), policy=protectionPolicy(keepOpen);
  const byId=new Map((pages?.rows??[]).map(row=>[row.externalId,row]));
  const localIssues=new Set(local.filter(row=>row.conflict||row.entry.gameReview==='dismissed')
    .flatMap(row=>row.entry.identities));
  const threads=new Map(), visits=new Map();
  const rows=tabs.map(tab=>{
    const source=describe(tab.url,tab.title),visit=f95Visit(tab.url);
    const id=source?.externalId,account=byId.get(id), evidence=observations[source?.key];
    const stack=stacks.get(groupKey(tab.windowId,tab.groupId));
    const protectedBy=keepOpenReason(tab,stacks,policy);
    const hold=tab.pendingUrl?'This tab is navigating. Refresh the selection.':
      tab.pinned!==false?'Pinned status prevents cleanup.':protectedBy||
      (!visit&&'Special link or ambiguous thread ID. Keep it open for individual review.')||
      (localIssues.has(source?.key)&&'Local conflict or dismissal. Check the discovery before saving.')||
      (account?.state==='ignored'&&'This interest was previously ignored. Restore it on the Website first.')||
      (account&&(account.conflict!==false||account.trackingId&&!account.verified)&&'Unverified or contradictory account source claims.');
    const row={tab,id,account,visit,hold,evidence,stack:stack?.title||tab.groupId>=0&&String(tab.groupId)};
    if (id) {
      if (!threads.has(id)) threads.set(id,[]);
      threads.get(id).push(row);
    }
    if (visit&&!hold) {
      if (!visits.has(visit.group)) visits.set(visit.group,[]);
      visits.get(visit.group).push(row);
    }
    return row;
  });
  const duplicates=new Map();
  for (const group of visits.values()) {
    const keep=group.find(row=>row.tab.active)??group[0];
    for (const row of group) if (row!==keep) duplicates.set(row.tab.id,keep.tab.tabId??keep.tab.id);
  }
  let installed=0,copies=0;
  for (const [externalId,group] of threads) {
    const {evidence,account}=group[0];
    if (evidence?.desktop?.installed||account?.installation==='installed'||account?.installedVersion||
        evidence?.desktop?.copies?.some(copy=>copy.available)) installed++;
    copies+=evidence?.desktop?.copies?.filter(copy=>copy.available).length??0;
    const links=group.filter(row=>!row.hold).map(row=>row.tab);
    if (new Set(links.map(tab=>tab.url)).size>50) {
      for (const row of group) row.hold='Select at most 50 distinct links for one thread.';
      continue;
    }
    if (!links.length) continue;
    const info=gameDetails({sources:[{externalId}],title:describe(links[0].url)?.title},links,links[0].capturedAt);
    const installedVersion=evidence?.desktop?.version||account?.installedVersion?.value||account?.installedVersion||
      account?.tracking?.installedVersion?.value;
    for (const row of group) {
      row.version=info.version;
      row.update=account?.hasUpdate===true||compareVersions(installedVersion,info.version)===1;
    }
  }
  for (const row of rows) {
    const {tab,account,visit,hold,evidence}=row;
    const extra=duplicates.get(tab.id),saved=exactReturnLinks(account).includes(tab.url);
    if (hold||!current) {
      row.action='Review or keep open';
      row.reason=hold||'Refresh the linked account to check existing work.';
    } else if (extra&&!imported) {
      row.action='Close extra copies';
      row.reason='Same page as tab '+extra+'. Save links first, then choose a survivor in the duplicate preview.';
    } else if (account?.trackingId&&account.verified===true) {
      row.action='Already tracked';
      row.reason=(account.tracking?.status||'Verified account work')+' · '+(saved?'Return link saved.':'Save the exact return link.')+
        (row.update?' Possible update. Check in Desktop.':'')+' Keeps rating and play history.';
    } else if (evidence?.desktop?.installed||evidence?.desktop?.copies?.some(copy=>copy.available)||
        account?.installation==='installed'||account?.installedVersion) {
      row.action='Installed but missing account link';
      row.reason='Save the private record and link this exact ID in Desktop. Keep the installation open for review.';
    } else if (saved&&account?.state==='watchlist') {
      row.action='Review or keep open';
      row.reason=imported?'Private interest already saved. This file cannot close tabs.':
        'Private interest already saved. Verify the archive for the separate saved-interest preview.';
    } else {
      row.action='Save new interest';
      row.reason=(extra&&imported?'Retain both occurrences on one private page. Files cannot close tabs.':
        account?'Add a return link to the existing private page.':'Save a private return link. No install or play is inferred.')+
        (visit.deep?' Keep this distinct page or post.':'');
    }
  }
  return {rows,threads:threads.size,occurrences:rows.length,installed,copies};
}
