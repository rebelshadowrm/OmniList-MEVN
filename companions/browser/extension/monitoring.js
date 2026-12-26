import {webUrl} from './core/archive.js';
import {followsFeed,publicFeed} from './core/feed-monitor.js';
import {dateLabel,message,node} from './ui.js';

export function releaseControls(entry,owner,record,refresh) {
  const game=entry.kind==='game', current=record?.url===entry.feedUrl?record:null;
  const state=current?.state;
  const label=state?.changed?'New feed item':current?.enabled?'Automatic release checks on':'Release checks';
  const controls=node('details',{},node('summary',{text:label}));
  const send=async(action,fields={})=>{
    await message('release-feed',{owner,id:entry.id,action,...fields});
    await refresh();
  };
  if (game) {
    const field=node('input',{type:'url',value:entry.feedUrl??'',placeholder:'https://…'});
    controls.append(node('label',{},'Game-specific RSS or Atom feed ',field),
      node('button',{text:'Save feed on this device',click:()=>send('game-url',{url:field.value.trim()})}));
  }
  if (!entry.feedUrl) return controls;
  if (state?.checkedAt) controls.append(node('p',{text:[state.title,dateLabel(state.checkedAt)].filter(Boolean).join(' · ')}));
  if (state?.error) controls.append(node('p',{role:'status',text:[state.error,
    state.nextAt>Date.now()?'Retry after '+dateLabel(state.nextAt):null].filter(Boolean).join(' ')}));
  if (state?.changed) controls.append(node('p',{text:'Automatic checks pause until you catch up or acknowledge this release.'}),
    node('button',{text:'Acknowledge release',click:()=>send('acknowledge',{identity:state.identity})}));
  const approve=async automatic=>{
    const url=automatic?publicFeed(entry.feedUrl):webUrl(entry.feedUrl);
    if (!url) throw Error('Use a dedicated HTTPS feed without a login or access token.');
    if (!await chrome.permissions.request({origins:[url.protocol+'//'+url.hostname+'/*']})) {
      throw Error('Feed access was declined.');
    }
    await send(automatic?'approve':'check',{url:entry.feedUrl,enabled:automatic});
  };
  controls.append(node('div',{class:'buttons'},
    node('button',{text:'Check release feed',click:()=>approve(false)}),
    node('button',{text:'Cancel check',click:()=>send('cancel')})));
  if (current?.enabled) controls.append(node('button',{text:'Stop automatic checks',click:()=>send('approve',{enabled:false})}));
  else if (followsFeed(entry)) controls.append(node('button',{text:'Check automatically every six hours',click:()=>approve(true)}));
  else controls.append(node('p',{text:game?'Choose Followed to enable automatic checks.':
    'Follow this title and select Priority follow or Waiting for a season to enable automatic checks.'}));
  return controls;
}
