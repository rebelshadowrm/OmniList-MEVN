import {WEBSITE_ORIGIN} from './website.js';

export const defaultReaderPacing = Object.freeze({minimumIntervalMs:1800,burstRequests:6,burstPauseMs:60000});
export const readerNetworkRetryMs = 15000;
const readerBlockFloorMs = 60000;
export const isLoopbackWebsite = origin => /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(origin);

export function parseReaderPacing(value) {
  if (value===null) return defaultReaderPacing;
  const {source,approvalRef,minimumIntervalMs,burstRequests,burstPauseMs,adaptive} = value ?? {};
  const integerIn = (x,min,max) => Number.isSafeInteger(x) && x>=min && x<=max;
  if (source!=='https://mangak.io' || typeof approvalRef!=='string' || !/^[a-z0-9][a-z0-9_.-]{0,79}$/iu.test(approvalRef) ||
      !integerIn(minimumIntervalMs,1,3600000) || !integerIn(burstPauseMs,0,3600000) ||
      (burstRequests===null ? burstPauseMs!==0 : !integerIn(burstRequests,1,1000)) ||
      Object.keys(value).length!==(adaptive===undefined?5:6) || adaptive!==undefined &&
      (!integerIn(adaptive?.initialIntervalMs,minimumIntervalMs,3600000) ||
       Object.keys(adaptive).some(key=>!['initialIntervalMs','maxRequests','titleRedirectLimit'].includes(key)) ||
       adaptive.maxRequests!==undefined && !integerIn(adaptive.maxRequests,1,1000) ||
       adaptive.titleRedirectLimit!==undefined && !integerIn(adaptive.titleRedirectLimit,1,adaptive.maxRequests))) {
    throw new Error('Invalid approved MangaK pacing configuration.');
  }
  return {source,approvalRef,minimumIntervalMs,burstRequests,burstPauseMs,...(adaptive&&{adaptive})};
}

// A staged loopback build may carry an operator-approved config. Production
// builds always apply the defaults, even if the file was copied by mistake.
export async function readReaderPacing(accountOrigin) {
  if (accountOrigin!==WEBSITE_ORIGIN || !isLoopbackWebsite(WEBSITE_ORIGIN)) return defaultReaderPacing;
  const response = await fetch(chrome.runtime.getURL('reader-pacing.json'));
  if (!response.ok) throw new Error('Could not load reader pacing configuration.');
  return parseReaderPacing(await response.json());
}

export function readerPacingDue(policy,attempts,started,completed,intervalMs=policy.minimumIntervalMs) {
  const burstDue = policy.burstRequests!==null && attempts%policy.burstRequests===0 ?
    completed+policy.burstPauseMs : 0;
  return Math.max(started+Math.max(policy.minimumIntervalMs,intervalMs),burstDue);
}

export function adaptReaderInterval(policy,previous,sample) {
  const interval=previous??policy.adaptive.initialIntervalMs;
  const transfer=sample.headersMs+sample.bodyMs;
  const networkPressure=Boolean(sample.transient)||transfer>=Math.max(50,interval/2);
  const localPressure=sample.lagMs>=50||sample.parseMs+sample.persistMs>=50;
  const max=Math.max(30000,policy.adaptive.initialIntervalMs,policy.minimumIntervalMs);
  // Local work already delays completion. Yield further on a laggy worker
  // without compounding a storage or event-loop spike into future host limits.
  const localYieldMs=sample.lagMs>=50?Math.min(250,Math.ceil(sample.lagMs)):0;
  const next=networkPressure?Math.max(interval*1.5,transfer*2):interval*0.9;
  return {intervalMs:Math.min(max,Math.max(policy.minimumIntervalMs,Math.ceil(next))),
    networkPressure,localPressure,localYieldMs};
}

export function readerWakeDelay(due,now,{adaptive,selectedManifest,withinDrain}) {
  if (!due||!(adaptive||selectedManifest||withinDrain)) return;
  const wait=due-now;
  // Keep an alarm for suspension. A running adaptive scan can use its actual
  // deadline even when it falls between the old short timer and the alarm.
  // The acquisition deadline already includes provider pacing, backoff and
  // local pressure. An extra 150 ms on *every* adaptive wake delayed even
  // independent upload acknowledgments and ready owner checks.
  if (wait<=(adaptive?30000:2500)) return Math.max(selectedManifest&&!adaptive?150:0,wait);
}

export function readerBackoffDue(retryAfter,now) {
  const value = typeof retryAfter==='string' ? retryAfter.trim() : '';
  const due = /^\d+$/u.test(value) ? now+Number(value)*1000 : Date.parse(value);
  return Math.max(now+readerBlockFloorMs,Number.isFinite(due) ? Math.min(8640000000000000,due) : 0);
}
