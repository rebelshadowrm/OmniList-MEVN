import {accountOrigin} from './account.js';

const base = '/api/companion/link';
const client_id = 'omnilist-browser';
const scope = 'companion.catalog companion.tracking';
const validSecret = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const userCode = /^[BCDFGHJKLMNPQRSTVWXYZ23456789]{5}-[BCDFGHJKLMNPQRSTVWXYZ23456789]{5}$/;
const terminal = new Set(['access_denied','expired_token','invalid_grant']);
export const websitePermissionPattern = origin => accountOrigin(origin) + '/*';

export async function supportsLinkHandoff(origin,fetcher = fetch) {
  try {
    const response = await fetcher(accountOrigin(origin)+'/api/companion/v1/capabilities',{
      credentials:'omit',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(3500),
    });
    if (!response.ok) return false;
    const claims = await response.json();
    return claims?.available === true && claims?.deviceLink === true && claims?.linkHandoff === true;
  } catch { return false; }
}

export function linkPage(pending,origin) {
  const base = accountOrigin(origin)+'/link';
  if (pending?.verificationUri !== base || !userCode.test(pending.userCode)) {
    throw new Error('The website returned invalid sign-in details.');
  }
  return pending.handoff === true ? base+'#omnilist-code='+pending.userCode : base;
}

async function request(origin, path, body, token, fetcher) {
  const response = await fetcher(origin + base + path, {
    method:body === undefined ? 'GET' : 'POST', credentials:'omit', redirect:'error', cache:'no-store',
    signal:AbortSignal.timeout(10000), headers:{...(body && {'Content-Type':'application/json'}),
      ...(token && {Authorization:'Bearer ' + token})}, ...(body && {body:JSON.stringify(body)}),
  });
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const retry = response.headers.get('Retry-After');
    const retryMs = !retry ? 0 : /^\d+$/.test(retry) ? Number(retry)*1000 : Math.max(0,Date.parse(retry)-Date.now());
    const message = path === '/device' && response.status === 404
      ? 'This OmniList website release does not support companion sign-in yet.'
      : 'OmniList device sign-in returned HTTP ' + response.status + '.';
    throw Object.assign(new Error(message),
      {status:response.status, code:data?.error, retryMs:Number.isFinite(retryMs) ? retryMs : 0});
  }
  return data;
}

export async function startDevice(origin, fetcher = fetch, clock = Date.now) {
  origin = accountOrigin(origin);
  const body = await request(origin,'/device',{client_id},null,fetcher);
  if (!validSecret(body?.device_code) || !userCode.test(body?.user_code ?? '') ||
      body.verification_uri !== origin + '/link' || !Number.isInteger(body.expires_in) ||
      body.expires_in < 1 || body.expires_in > 600 || !Number.isInteger(body.interval) || body.interval < 1 ||
      body.interval > body.expires_in) throw new Error('The website returned invalid sign-in details.');
  const now = clock();
  return {origin, deviceCode:body.device_code, userCode:body.user_code, verificationUri:body.verification_uri,
    interval:body.interval*1000, nextAt:now+body.interval*1000, expiresAt:now+body.expires_in*1000};
}

function credentials(body, clock) {
  if (typeof body?.access_token !== 'string' || !/^[A-Za-z0-9_.-]{10,4096}$/.test(body.access_token) ||
      !validSecret(body.refresh_token) || body.token_type !== 'Bearer' || body.scope !== scope ||
      !Number.isInteger(body.expires_in) || body.expires_in < 1 || body.expires_in > 900) {
    throw new Error('The website returned an invalid companion session.');
  }
  return {token:body.access_token, refreshToken:body.refresh_token, expiresAt:clock()+body.expires_in*1000};
}

export async function pollDevice(pending, fetcher = fetch, clock = Date.now) {
  if (clock() >= pending.expiresAt) return {state:'expired_token'};
  if (clock() < pending.nextAt) return {state:'pending', pending};
  let body;
  try {
    body = await request(pending.origin,'/token',{
      client_id, grant_type:'urn:ietf:params:oauth:grant-type:device_code', device_code:pending.deviceCode,
    },null,fetcher);
  } catch (error) {
    if (terminal.has(error.code)) return {state:error.code};
    const interval = pending.interval + (error.code === 'slow_down' ? 5000 : 0);
    const transient = !error.status || error.status >= 500;
    if (error.status !== 429 && !transient && !['authorization_pending','slow_down'].includes(error.code)) throw error;
    const networkDelay = transient ? Math.min(60000,Math.max(5000,(pending.networkDelay ?? 0)*2)) : 0;
    return {state:'pending', pending:{...pending, interval, networkDelay,
      nextAt:clock()+Math.max(interval,error.retryMs ?? 0,networkDelay)}};
  }
  const tokens = credentials(body,clock);
  const user = await request(pending.origin,'/account',undefined,tokens.token,fetcher);
  if (!/^[a-f\d]{24}$/i.test(user?.id ?? '') || user.client_id !== client_id || user.scope !== scope) {
    throw new Error('The website could not confirm this companion account.');
  }
  return {state:'connected', account:{...tokens, auth:'device', origin:pending.origin,userId:user.id,
    name:typeof user.username === 'string' ? user.username : 'OmniList account'}};
}

export async function refreshDevice(account, fetcher = fetch, clock = Date.now) {
  const body = await request(account.origin,'/token',{client_id, grant_type:'refresh_token',
    refresh_token:account.refreshToken},null,fetcher);
  return {...account,...credentials(body,clock)};
}

export const revokeDevice = (account, fetcher = fetch) =>
  request(account.origin,'/revoke',{},account.token,fetcher);
