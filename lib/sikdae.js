'use strict';
// 식권대장 로그인 → 내 남은 금액·사용 내역 조회 (읽기만 한다)
//
// 아이디/비밀번호는 로그인 요청에만 쓰고 어디에도 저장하거나 기록하지 않는다.
// 식권대장의 공식 공개 API가 아니라 앱이 쓰는 주소를 그대로 호출한다. (scripts/sikdae-import.js 와 같은 방식)
const crypto = require('node:crypto');

const OAUTH = 'https://oauth.sikdae.com';
const API = 'https://api.sikdae.com';
// 앱에 내장된 값(모든 설치본에 공통). 개인 계정 정보가 아니다.
const CLIENT_ID = '66BF21D3-C4D0-4EB2-BA95-8ECBC5392681';
const CLIENT_SECRET = 'fneDHgNPDnKI75Pj01AFtC9MLAHGRzlPvHiT7EdBIVwxmFPqfsSXC8gvHKt84YNH';
const KMS_KEY_ID = '019A9FE4-3BA4-7AAE-BDFD-B54DA102D536';
const PAGE_ROW = 50, MAX_PAGES = 4; // 최근 200건까지

class SikdaeError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function headers(s, auth) {
  const ua = 'Vendys/1.0' + JSON.stringify({
    client: 'SikdaeUser', clientVersion: '3.129.1', os: 'Android', osVersion: '15(35)',
    deviceModel: 'SM-A156E', net: 'wifi', 'vendys-ad-id': s.adId,
  });
  const h = {
    'Content-Type': 'application/json', 'X-Sikdae-Guid': s.guid, 'X-User-Agent': ua, 'User-Agent': ua,
    'Accept-Language': 'ko', 'App-Session': String(Date.now()), 'App-Installation': s.installation,
  };
  if (auth) h.Authorization = `Bearer ${s.token}`;
  return h;
}

async function call(s, method, url, { auth = false, body } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers: headers(s, auth), body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) });
  } catch { throw new SikdaeError(502, '식권대장 서버에 연결하지 못했습니다. 잠시 뒤 다시 시도해 주세요.'); }
  let data = {};
  try { data = await res.json(); } catch { /* 본문 없음 */ }
  return { status: res.status, ok: res.ok, data };
}

async function login(s, id, pw) {
  const sso = await call(s, 'GET', `${OAUTH}/sso/v2?signId=${encodeURIComponent(id)}`);
  if (sso.data && sso.data.sso) throw new SikdaeError(400, '회사 통합 로그인(SSO) 계정은 아이디/비밀번호로 불러올 수 없습니다.');
  const k = await call(s, 'GET', `${OAUTH}/open/v2/kms/public/${KMS_KEY_ID}`);
  if (!k.ok || !k.data.publicKey) throw new SikdaeError(502, '식권대장 로그인 준비에 실패했습니다. 앱이 바뀌었을 수 있습니다.');
  const key = `-----BEGIN PUBLIC KEY-----\n${k.data.publicKey.replace(/-----[^-]+-----|\s/g, '').match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
  let last;
  for (const padding of [crypto.constants.RSA_PKCS1_PADDING, crypto.constants.RSA_PKCS1_OAEP_PADDING]) {
    let password;
    try { password = crypto.publicEncrypt({ key, padding }, Buffer.from(pw, 'utf8')).toString('base64'); } catch { continue; }
    last = await call(s, 'POST', `${OAUTH}/vendys/v2/token`, {
      body: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'password', username: id, password },
    });
    if (last.data.access_token) {
      s.token = last.data.access_token;
      s.refresh = last.data.refresh_token || ''; // 있으면 만료됐을 때 비밀번호 없이 로그인을 잇는 데 쓴다
      s.guid = (last.data.account && last.data.account.guid) || '';
      const ttl = Number(last.data.expire_time || last.data.expires_in);
      s.exp = ttl > 0 ? Date.now() + ttl * 1000 : null; // 로그인이 풀리는 시각
      return;
    }
    if (last.data.status !== 4001) break; // 4001(암호 해독 실패)일 때만 다른 방식으로 다시 시도한다. 아이디/비밀번호 문제면 같다
  }
  if (!last) throw new SikdaeError(502, '식권대장 로그인 준비에 실패했습니다.');
  const said = last.data.error_description || last.data.message;
  throw new SikdaeError(said ? 400 : 502, '식권대장 로그인 실패: ' + (said || `HTTP ${last.status}`));
}

const kstDate = ms => new Date(Number(ms) + 9 * 3600000).toISOString().slice(0, 10);

// → { account, balance, used: [{ id, date:'YYYY-MM-DD', store, price }] } (최근 것부터, 결제 건마다 하나)
// 로그인해 둔 상태(session = { token, guid })가 있으면 비밀번호 없이 그것으로 조회한다
async function fetchUsage(id, pw, session) {
  const s = { guid: '', token: '', installation: crypto.randomUUID(), adId: crypto.randomUUID() };
  if (session) { s.token = String(session.token || ''); s.guid = String(session.guid || ''); s.refresh = String(session.refresh || ''); }
  else await login(s, id, pw);
  let pol = await call(s, 'GET', `${API}/account/v6/policy?groupType=MEAL`, { auth: true });
  if (session && (pol.status === 401 || pol.status === 403) && s.refresh) { // 만료: 갱신 토큰으로 한 번 이어 본다
    const t = await call(s, 'POST', `${OAUTH}/vendys/v2/token`, { body: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'refresh_token', refresh_token: s.refresh } });
    if (t.data.access_token) {
      s.token = t.data.access_token; s.refresh = t.data.refresh_token || s.refresh;
      pol = await call(s, 'GET', `${API}/account/v6/policy?groupType=MEAL`, { auth: true });
    }
  }
  if (session && (pol.status === 401 || pol.status === 403)) throw new SikdaeError(419, '식권대장 로그인이 만료되었습니다.');
  if (!pol.ok) throw new SikdaeError(502, `식권대장 잔액 조회 실패 (HTTP ${pol.status})`);
  const p = pol.data.policy || {};
  const policies = [p.dayPolicy, ...(p.longterm || []), ...(p.infinite || []), ...(p.demand || []), ...(p.day || [])].filter(Boolean);
  const policy = policies.find(x => x.isAvailable) || policies[0] || null;
  const balance = pol.data.budget >= 0 ? pol.data.budget : (policy ? policy.amount : null);

  const used = [];
  for (let page = 1; policy && page <= MAX_PAGES; page++) {
    const q = new URLSearchParams({ isPolicyInfo: String(page === 1), page: String(page), pageRow: String(PAGE_ROW), policyIdx: String(policy.id), searchType: '' });
    const h = await call(s, 'GET', `${API}/account/v3/policy/history?${q}`, { auth: true });
    if (!h.ok) throw new SikdaeError(502, `식권대장 사용 내역 조회 실패 (HTTP ${h.status})`);
    const rows = h.data.history || [];
    for (const r of rows) {
      if (r.type !== 'USED' || !r.useDate) continue; // 충전·지급 등은 제외
      const store = String(r.title || '').trim(), price = Math.abs(Number(r.amount) || 0);
      used.push({ id: String(r.id || `${r.useDate}|${store}|${price}`).slice(0, 120), date: kstDate(r.useDate), store, price }); // 결제 한 건마다 하나
    }
    if (rows.length < PAGE_ROW) break;
  }
  // 계정을 구분하는 값은 그대로 두지 않고 해시로만 쓴다
  const account = crypto.createHash('sha256').update('sikdae:' + (s.guid || String(id).trim().toLowerCase())).digest('hex');
  return { account, balance, used, session: { token: s.token, guid: s.guid, exp: s.exp || null, refresh: s.refresh || '' } };
}

module.exports = { fetchUsage, SikdaeError };
