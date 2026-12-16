import {browserArchive} from './archive.js';
import {scopeBacklog} from './backlog.js';

async function windowAndGroups(windowId) {
  if (!Number.isSafeInteger(windowId) || windowId < 0) throw new Error('Select an open backlog window.');
  const window = await chrome.windows.get(windowId, {populate:false});
  if (window.incognito !== false || !['normal','popup'].includes(window.type)) throw new Error('Choose an ordinary browser window.');
  try {
    const groups = await chrome.tabGroups.query({windowId});
    return {window, groups};
  } catch {
    return {window, groups:[], groupError:true};
  }
}

export async function backlogGroups(windowId) {
  const {groups} = await windowAndGroups(windowId);
  return groups.map(({id,title}) => ({id,title}));
}

export async function captureBacklog({windowId,groupId}) {
  const {window, groups, groupError} = await windowAndGroups(windowId);
  if (groupId !== undefined && (!Number.isSafeInteger(groupId) || !groups.some(group => group.id === groupId))) {
    throw new Error('The selected stack no longer exists in the window.');
  }
  const tabs = await chrome.tabs.query({windowId, ...(groupId !== undefined && {groupId})});
  if (tabs.some(tab => tab.windowId !== windowId || (groupId !== undefined && tab.groupId !== groupId))) {
    throw new Error('Browser returned inconsistent scope metadata. Choose the scope again.');
  }
  const latest = groupError ? [] : await chrome.tabGroups.query({windowId}).catch(() => []);
  const previous = new Map(groups.map(group => [group.id,group.title]));
  const confirmed = latest.filter(group => previous.has(group.id) && previous.get(group.id) === group.title);
  if (groupId !== undefined && !confirmed.some(group => group.id === groupId)) {
    throw new Error('The selected stack changed during capture. Choose the scope again.');
  }
  return scopeBacklog(browserArchive(tabs, confirmed, [window], {groupsApi:!groupError}, undefined,{includeExtensionTabs:true}),windowId,groupId);
}
