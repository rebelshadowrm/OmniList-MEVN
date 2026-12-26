import {accountKey} from './core/account-scope.js';

export const $ = id => document.getElementById(id);

export function node(tag, options = {}, ...children) {
  const item = document.createElement(tag);
  for (const [name, value] of Object.entries(options)) {
    if (name === 'class') item.className = value;
    else if (name === 'text') item.textContent = value;
    else if (name === 'click') item.addEventListener('click', action(value, item));
    else if (value != null) item.setAttribute(name, value);
  }
  item.append(...children);
  return item;
}

export function status(message, error = false) {
  const dialog = document.querySelector('dialog[open]');
  let target = dialog?.querySelector('.local-status') ?? $('status');
  if (dialog && target === $('status')) {
    target = node('p', {class:'local-status', role:'status'});
    dialog.prepend(target);
  }
  target.textContent = message;
  target.hidden = !message;
  target.toggleAttribute('data-error', error);
}

export function action(work, button) {
  return async event => {
    if (button?.disabled) return;
    if (button) button.disabled = true;
    try { await work(event); } catch (error) { status(error.message, true); }
    finally { if (button) button.disabled = false; }
  };
}

export const onClick = (id, work) => $(id).addEventListener('click', action(work, $(id)));

// The selection includes later pages even before their checkboxes exist.
// Restoring all picks never invokes the separate save or close action.
export function reviewSelection(id, values, selected, update) {
  const boxes=new Map();
  const toggle=node('button',{id,type:'button',click:()=>{
    const enable=!selected.size;
    selected.clear();
    if (enable) for (const value of values) selected.add(value);
    for (const box of boxes.values()) box.checked=enable;
    sync();
  }});
  function sync() {
    toggle.textContent=selected.size?'Clear selection':'Select all · '+values.length;
    update();
  }
  sync();
  return {toggle,bind(box,value) {
    boxes.set(value,box);
    box.checked=selected.has(value);
    box.addEventListener('change',()=>{
      if (box.checked) selected.add(value);
      else selected.delete(value);
      sync();
    });
  }};
}

// Store only bounded error categories in memory. Never copy exception text,
// page data or request arguments into the downloadable support report.
const events=[];
export function recentFailures() {return events.slice();}
export async function message(type, data = {}) {
  try {
    const result = await chrome.runtime.sendMessage({type, ...data});
    if (!result?.ok) throw new Error(result?.error ?? 'The extension worker did not respond.');
    return result.value;
  } catch (error) {
    const category=/permission|denied/i.test(error.message)?'permission':
      /sign in|expired|unauthorized/i.test(error.message)?'sign-in':
      /network|fetch|timeout|offline/i.test(error.message)?'connection':
      /rate.limit|429/i.test(error.message)?'rate-limit':'operation';
    const area=/^(reading|automatic|linked|inbox|device|account|reader|manifest|website|game|release)-/.exec(type)?.[1]??'panel';
    events.push({at:new Date().toISOString(),area,category});
    if (events.length>20) events.shift();
    throw error;
  }
}

export async function currentOwnerKey() {
  const {account} = await message('linked-status');
  return account ? accountKey(account) : null;
}

export async function download(data, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'}));
  try {
    return await chrome.downloads.download({url, filename:name, saveAs:false, conflictAction:'uniquify'});
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}

export const dateLabel = value => value ? new Date(value).toLocaleString() : '';
export const option = (value, label) => node('option', {value, text: label});

export function onFile(id, use) {
  $(id).addEventListener('change', action(async event => {
    const file = event.target.files[0];
    if (!file) return;
    try { await use(JSON.parse(await file.text())); }
    finally { event.target.value = ''; }
  }));
}
