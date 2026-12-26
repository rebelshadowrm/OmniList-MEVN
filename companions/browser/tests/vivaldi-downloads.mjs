import assert from 'node:assert/strict';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';

export async function prepareDownloadDirectory(profile) {
  const downloads = profile + '-downloads';
  const preferences = path.join(profile,'Default');
  await mkdir(downloads);
  await mkdir(preferences,{recursive:true});
  await writeFile(path.join(preferences,'Preferences'),JSON.stringify({
    download:{default_directory:downloads,prompt_for_download:false},
    savefile:{default_directory:downloads},
  }),{flag:'wx'});
  return downloads;
}

export async function setDownloadPolicy(browser, {downloads, graphical = false, realDownloads = false} = {}) {
  assert.ok(!graphical || !realDownloads,'Real fixture downloads require headless Vivaldi.');
  assert.ok(!realDownloads || (downloads && path.isAbsolute(downloads)),'Real fixture downloads require an absolute download directory.');
  await browser.send('Browser.setDownloadBehavior', realDownloads
    ? {behavior:'allowAndName',downloadPath:downloads,eventsEnabled:true}
    : {behavior:'deny'});
}

export async function interceptExport(page) {
  await page.evaluate(`(() => {
    window.fixtureExport = null;
    chrome.downloads.download = async ({url, filename}) => {
      if (!url.startsWith('blob:')) throw new Error('Expected a local export blob');
      const response = await fetch(url);
      window.fixtureExport = {filename, text: await response.text()};
      return 1;
    };
  })()`);
}
