import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {cp,mkdir,mkdtemp,readFile,readdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {connectTarget} from './devtools.mjs';
import {prepareDownloadDirectory,setDownloadPolicy} from './vivaldi-downloads.mjs';

const fixture = await mkdtemp(path.join(tmpdir(),'omnilist-settings-layout-'));
const profile = path.join(fixture,'profile');
const downloads = await prepareDownloadDirectory(profile);
const extension = path.join(fixture,'extension');
await cp('extension',extension,{recursive:true});
await writeFile(path.join(extension,'layout-fixture.html'),
  '<!doctype html><meta charset="utf-8"><title>Settings layout fixture</title>' +
  '<iframe id="panel" title="OmniList side panel" src="panel.html" style="display:block;border:0;width:320px;height:620px"></iframe>');
const executable = process.env.VIVALDI_EXE || path.join(process.env.LOCALAPPDATA,'Vivaldi/Application/vivaldi.exe');
const child = spawn(executable,[
  '--headless=new','--user-data-dir='+profile,'--remote-debugging-port=0','--load-extension='+extension,
  '--proxy-server=http://127.0.0.1:9','--host-resolver-rules=MAP * ~NOTFOUND','--no-first-run',
  '--disable-background-networking','--disable-component-update','--disable-sync','about:blank',
],{windowsHide:true,stdio:'ignore'});
const exited = once(child,'exit');
const receipt = {headless:true,disposableProfile:true,surface:'panel.html in a constrained iframe',cases:[]};
let root, page;

async function until(work,label) {
  const end = Date.now()+12000;
  let last;
  while (Date.now() < end) {
    try { const result = await work(); if (result) return result; } catch (error) { last = error.message; }
    await sleep(120);
  }
  throw new Error(label + (last ? ': ' + last : ''));
}
const evaluate = (fn,arg) => page.evaluate('('+fn.toString()+')('+JSON.stringify(arg ?? null)+')');

try {
  const debug = await until(async () => 'http://127.0.0.1:'+
    (await readFile(path.join(profile,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0],'Disposable debugger');
  root = await connectTarget((await (await fetch(debug+'/json/version')).json()).webSocketDebuggerUrl);
  await setDownloadPolicy(root);
  const targets = () => fetch(debug+'/json/list').then(response => response.json());
  const worker = await until(async () => (await targets()).find(item => item.type === 'service_worker' && item.url.endsWith('/worker.js')),
    'Unpacked worker');
  page = await connectTarget((await until(async () => (await targets()).find(item => item.url === 'about:blank'),
    'Extension fixture tab')).webSocketDebuggerUrl);
  await page.send('Page.navigate',{url:new URL('layout-fixture.html',worker.url).href});
  await until(() => evaluate(() => document.querySelector('#panel')?.contentDocument?.querySelector('#recordCount')?.textContent),
    'Extension panel rendered in the constrained viewport');
  await evaluate(() => {
    const doc = document.querySelector('#panel').contentDocument;
    doc.querySelector('nav [data-view=settings]').click();
    const sample = doc.querySelector('#readingSample');
    sample.value = 'https://reader.example/read/paper-moon/chapter-12.5';
    doc.querySelector('#previewReadingSource').click();
    for (const disclosure of doc.querySelectorAll('#settings details')) disclosure.open = true;
  });
  await until(() => evaluate(() => document.querySelector('#panel').contentDocument.querySelector('#readingSampleResult')
    .textContent.includes('Paper Moon')),'Editable sample fields visible');
  const zoom = async factor => {
    await evaluate(factor => chrome.tabs.setZoom(factor),factor);
    const readback = await until(() => evaluate(async factor => (await chrome.tabs.getZoom()) === factor,factor),
      'Browser zoom readback');
    assert.equal(readback,true);
  };
  const initialZoom = await evaluate(() => chrome.tabs.getZoom());
  assert.equal(initialZoom,1);
  const initialDpr = await evaluate(() => window.devicePixelRatio);
  receipt.initialFontPx = await evaluate(() => {
    const frame = document.querySelector('#panel');
    const doc = frame.contentDocument;
    return [doc.documentElement,doc.body].map(node => frame.contentWindow.getComputedStyle(node).fontSize);
  });
  for (const mode of ['default','browser 200%','text 200%']) {
    const browserFactor = mode === 'browser 200%' ? 2 : 1;
    await zoom(browserFactor);
    await until(async () => Math.abs(await evaluate(() => window.devicePixelRatio) / initialDpr - browserFactor) < .05,
      'Vivaldi applied the zoom level to rendered device pixels at ' + mode);
    for (const panelWidth of [320,390,500]) {
      const cssWidth = panelWidth/browserFactor;
      await evaluate(({cssWidth,mode}) => {
        const frame = document.querySelector('#panel');
        frame.style.width = cssWidth + 'px';
        frame.contentDocument.documentElement.style.fontSize = mode === 'text 200%' ? '30px' : '';
      },{cssWidth,mode});
      const result = await evaluate(() => {
        const frame = document.querySelector('#panel');
        const view = frame.contentWindow;
        const doc = frame.contentDocument;
        const settings = doc.querySelector('#settings');
        const rect = settings.getBoundingClientRect();
        const controls = [...settings.querySelectorAll('button, input, select, textarea, summary')].filter(node => node.getClientRects().length);
        const overflows = controls.filter(node => {
          const item = node.getBoundingClientRect();
          return item.width < 1 || item.left < rect.left - 1 || item.right > rect.left + settings.clientWidth + 1 ||
            (node.matches('button, summary') && (node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1));
        }).map(node => node.id || node.textContent.trim());
        const measure = selector => parseFloat(view.getComputedStyle(doc.querySelector(selector)).fontSize);
        return {viewport:view.innerWidth,documentWidth:doc.documentElement.scrollWidth,settingsWidth:settings.clientWidth,
          settingsScrollWidth:settings.scrollWidth,text:measure('body'),label:measure('label:has(#readingSample)'),
          button:measure('#saveReadingSource'),select:measure('#readingSeries'),
          targetHeight:doc.querySelector('#saveReadingSource').getBoundingClientRect().height,
          series:doc.querySelector('#readingSeries').selectedOptions[0].textContent,
          chapter:doc.querySelector('#readingChapter').selectedOptions[0].textContent,
          overflows,settingsHeight:settings.clientHeight, rootFont:measure(':root'),
          iframeDpr:view.devicePixelRatio, parentDpr:window.devicePixelRatio, rootZoom:view.getComputedStyle(doc.documentElement).zoom,
          bodyZoom:view.getComputedStyle(doc.body).zoom};
      });
      const label = mode + ' at ' + panelWidth;
      assert.equal(result.viewport,cssWidth,label);
      assert.ok(result.documentWidth <= cssWidth && result.settingsScrollWidth <= result.settingsWidth,label + ' has horizontal overflow: ' + JSON.stringify(result));
      assert.deepEqual(result.overflows,[],label);
      assert.ok(result.targetHeight >= (mode === 'text 200%' ? 72 : 36),label);
      assert.ok(result.settingsHeight > 0,label);
      assert.deepEqual([result.series,result.chapter],['paper-moon','chapter-12.5'],label);
      assert.deepEqual([result.text,result.label,result.button,result.select],Array(4).fill(mode === 'text 200%' ? 30 : 15),
        label + ': ' + JSON.stringify(result));
      receipt.cases.push({mode,panelWidth,cssWidth,browserZoom:browserFactor,textPx:result.text,
        targetHeight:result.targetHeight,horizontalOverflow:false,controlsFit:true});
    }
  }
  assert.deepEqual(await readdir(downloads),[]);
  receipt.noBrowserDownloads = true;
  console.log(JSON.stringify(receipt,null,2));
} finally {
  page?.close();
  if (root) {
    await Promise.race([root.send('Browser.close').catch(() => {}),sleep(1500)]);
    root.close();
  }
  if (child.exitCode === null && !await Promise.race([exited.then(() => true),sleep(4500).then(() => false)])) child.kill();
  await mkdir('artifacts',{recursive:true});
  await writeFile('artifacts/settings-layout-results.json',JSON.stringify(receipt,null,2)+'\n');
}
