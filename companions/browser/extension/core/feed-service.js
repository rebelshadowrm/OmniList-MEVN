import {parseOffscreen} from './parser-service.js';
import {accountKey} from './account-scope.js';
import {linkedStatus} from './linked-account.js';
import {acknowledgeFeed,cancelFeed,checkFeed,configureFeed,fetchRelease,nextFeed,stopFeeds} from './feed-monitor.js';

export const feedAlarm='omnilist-release-check';
const currentOwner=async()=>{
  const {account}=await linkedStatus();
  return account?accountKey(account):null;
};
const grant=url=>chrome.permissions.contains({origins:[url.protocol+'//'+url.hostname+'/*']});
let work=Promise.resolve();

async function parse(xml) {
  return parseOffscreen({type:'parse-release-feed',xml});
}
async function feedRequest(url,signal) {
  return fetchRelease(url,signal,parse);
}

export async function rescheduleFeeds() {
  const owner=await currentOwner();
  const next=await nextFeed(owner);
  if (await currentOwner()!==owner) return;
  const previous=await chrome.alarms.get(feedAlarm);
  if (!next) {
    if (previous) await chrome.alarms.clear(feedAlarm);
    return;
  }
  const when=Math.max(Date.now()+30000,next.due);
  if (!previous||previous.scheduledTime>when+1000||previous.scheduledTime<next.due-1000) {
    await chrome.alarms.create(feedAlarm,{when});
  }
}

function check(owner,id,manual=false) {
  const operation=work.then(()=>checkFeed(owner,id,{manual,grant,currentOwner,request:feedRequest}));
  work=operation.catch(()=>{});
  return operation;
}

export async function runScheduledFeed() {
  const owner=await currentOwner();
  const next=await nextFeed(owner);
  if (!next||next.due>Date.now()) return rescheduleFeeds();
  // One-shot fallback for worker suspension during a fetch. Only a still
  // followed, explicitly approved title can be acquired after a restart.
  await chrome.alarms.create(feedAlarm,{when:Date.now()+120000});
  try {
    const result=await check(owner,next.id);
    if (result?.changed) void chrome.runtime.sendMessage({type:'release-feed-changed'}).catch(()=>{});
  }
  finally { await rescheduleFeeds(); }
}

export async function manageFeed({owner,id,action,url,identity,enabled}) {
  if (owner!==await currentOwner()) throw Error('The current library changed. Refresh first.');
  if (action==='cancel') return cancelFeed(owner,id);
  try {
    if (action==='approve') await configureFeed(owner,id,{enabled,url});
    else if (action==='game-url') await configureFeed(owner,id,{url,saveGameUrl:true});
    else if (action==='stop') await stopFeeds(owner);
    else if (action==='acknowledge') await acknowledgeFeed(owner,id,identity);
    else if (action==='check') {
      const result=await check(owner,id,true);
      if (!result) throw Error('Check unavailable. Review the feed permission or wait for the cooldown.');
      if (result.error) throw Error(result.error+' Retry after '+new Date(result.nextAt).toLocaleString()+'.');
    } else if (action!=='refresh') throw Error('Unknown release check.');
  } finally { await rescheduleFeeds(); }
}
