import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {createContext,runInContext} from 'node:vm';

const reader=await readFile(new URL('../extension/reader.js',import.meta.url),'utf8');

test('an open reader retires on reload and a new instance can track the same document once',async()=>{
  const events=new EventTarget(),listeners=new Set(),timers=new Set();
  const onMessage={addListener:fn=>listeners.add(fn),removeListener:fn=>listeners.delete(fn)};
  const chrome={runtime:{id:'fixture',onMessage,sendMessage:()=>assert.fail('stale send')}};
  const document=Object.assign(new EventTarget(),{visibilityState:'visible',hasFocus:()=>true,
    scrollingElement:{scrollHeight:500,clientHeight:200,scrollTop:10},querySelectorAll:()=>[]});
  const context=createContext({chrome,document,AbortController,location:{href:'https://reader.test/chapter-20'},
    addEventListener:events.addEventListener.bind(events),clearTimeout:id=>timers.delete(id),
    setTimeout:fn=>{timers.add(fn);return fn;}});
  async function tick(){
    assert.equal(timers.size,1);
    const [fn]=timers;
    timers.delete(fn);
    fn();
    await new Promise(resolve=>setImmediate(resolve));
  }
  runInContext(reader,context);
  delete chrome.runtime;
  await tick();
  events.dispatchEvent(new Event('focus'));
  assert.equal(timers.size,0);
  assert.equal(listeners.size,0);
  chrome.runtime={id:'fixture',onMessage,sendMessage(){throw Error('Extension context invalidated.');}};
  runInContext(reader,context);
  await tick();
  assert.equal(listeners.size,0);
  const messages=[];
  chrome.runtime.sendMessage=async payload=>{
    messages.push(payload.type);
    if (messages.length===1) throw Error('Temporary disconnect');
    return {ok:true,value:{chapter:'20'}};
  };
  runInContext(reader,context);
  runInContext(reader,context);
  assert.equal(listeners.size,1);
  await tick();
  events.dispatchEvent(new Event('focus'));
  await tick();
  await tick();
  assert.deepEqual(messages,['reader-config','reader-config','reading']);
});
