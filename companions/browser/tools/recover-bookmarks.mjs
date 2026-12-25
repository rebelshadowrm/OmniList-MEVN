import {readFile, writeFile} from 'node:fs/promises';
import {capturedUrl, validateArchive, webUrl} from '../extension/core/archive.js';

const [, , input, output] = process.argv;
if (!input || !output) {
  console.error('Usage: node tools/recover-bookmarks.mjs session.omnilist.json recovered-bookmarks.html');
  process.exit(1);
}

function escape(value) {
  return String(value).replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));
}

const archive = validateArchive(JSON.parse(await readFile(input, 'utf8')));
const lines = ['<!DOCTYPE NETSCAPE-Bookmark-file-1>', '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
  '<TITLE>OmniList session recovery</TITLE>', '<H1>OmniList session recovery</H1>', '<DL><p>'];
let exported = 0;
for (const windowId of new Set(archive.tabs.map(tab => tab.windowId))) {
  lines.push('<DT><H3>Window ' + windowId + '</H3>', '<DL><p>');
  const tabs = archive.tabs.filter(tab => tab.windowId === windowId).sort((a,b) => a.index - b.index);
  for (const groupId of new Set(tabs.map(tab => tab.groupId))) {
    const group = archive.groups.find(group => group.id === groupId && group.windowId === windowId);
    lines.push('<DT><H3>' + escape(group?.title || (groupId >= 0 ? 'Stack ' + groupId : 'Unsorted')) + '</H3>', '<DL><p>');
    for (const tab of tabs.filter(tab => tab.groupId === groupId)) {
      const url = capturedUrl(tab);
      if (!webUrl(url)) continue;
      lines.push('<DT><A HREF="' + escape(url) + '">' + escape(tab.title || url) + '</A>');
      exported++;
    }
    lines.push('</DL><p>');
  }
  lines.push('</DL><p>');
}
lines.push('</DL><p>');
await writeFile(output, lines.join('\n') + '\n', {flag:'wx'});
console.log(exported + ' bookmark rows exported, including duplicates. ' + (archive.tabs.length - exported) + ' non-web rows remain in the JSON.');
