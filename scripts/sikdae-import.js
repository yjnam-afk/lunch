'use strict';
// 식권대장 제휴 식당 가져오기
//
// 본인 식권대장 계정으로 로그인해, 앱에서 보이는 제휴 식당 목록을 읽어와
// 이 사이트(기본 http://localhost:3000)에 등록합니다. 읽기(조회)만 합니다.
//
//   node scripts/sikdae-import.js            전체 (주소·전화·메뉴 포함, 식당당 요청 2회)
//   node scripts/sikdae-import.js --quick    목록만 (이름·분류·좌표)
//   node scripts/sikdae-import.js --check    로그인 없이 식권대장 서버 연결만 확인
//   node scripts/sikdae-import.js --usage    내 남은 금액과 사용 내역(날짜·식당·금액)만 조회 (사이트에는 올리지 않음)
//
//   node scripts/sikdae-import.js --save-login   자동 실행용으로 로그인 정보를 이 PC에 암호화 저장
//   node scripts/sikdae-import.js --auto         저장해 둔 로그인 정보로 묻지 않고 실행 (작업 스케줄러용)
//
// 아이디/비밀번호는 실행할 때 직접 입력하며, --save-login 을 쓸 때만 저장합니다.
// 저장은 Windows 데이터 보호(DPAPI)로 암호화해 data/sikdae-login.dat 에 두며, 이 PC의 이 Windows 계정에서만 풀립니다.
// (환경변수 SIKDAE_ID / SIKDAE_PW 로 줄 수도 있습니다.)
//
// 받은 목록에 없는 기존 식권대장 식당은 '제휴 종료'로 숨기고, 처음 보는 식당은 신규로 등록합니다.
//
// 주의: 식권대장의 공식 공개 API가 아니라 앱이 쓰는 주소를 그대로 호출합니다.
// 앱이 바뀌면 동작하지 않을 수 있고, 식권대장 이용약관상 허용되지 않을 수 있습니다.
// API 형식은 공개 저장소 nzin4x/sikdae-auto-salad-autoever, noeulnight/sikdae 를 참고했습니다.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');

const OAUTH = 'https://oauth.sikdae.com';
const API = 'https://api.sikdae.com';
// 앱에 내장된 값(모든 설치본에 공통). 개인 계정 정보가 아니다.
const CLIENT_ID = '66BF21D3-C4D0-4EB2-BA95-8ECBC5392681';
const CLIENT_SECRET = 'fneDHgNPDnKI75Pj01AFtC9MLAHGRzlPvHiT7EdBIVwxmFPqfsSXC8gvHKt84YNH';
const KMS_KEY_ID = '019A9FE4-3BA4-7AAE-BDFD-B54DA102D536';

const args = new Set(process.argv.slice(2));
const SITE = (process.env.LUNCH_URL || 'http://localhost:3000').replace(/\/$/, '');
const OUT_FILE = path.join(__dirname, '..', 'data', 'sikdae-stores.json');
const DELAY_MS = 150; // 식권대장 서버에 부담을 주지 않도록 요청 사이에 쉰다

const session = { guid: '', token: '', installation: crypto.randomUUID(), adId: crypto.randomUUID() };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function headers(auth) {
  const ua = 'Vendys/1.0' + JSON.stringify({
    client: 'SikdaeUser', clientVersion: '3.129.1', os: 'Android', osVersion: '15(35)',
    deviceModel: 'SM-A156E', net: 'wifi', 'vendys-ad-id': session.adId,
  });
  const h = {
    'Content-Type': 'application/json',
    'X-Sikdae-Guid': session.guid,
    'X-User-Agent': ua,
    'User-Agent': ua,
    'Accept-Language': 'ko',
    'App-Session': String(Date.now()),
    'App-Installation': session.installation,
  };
  if (auth) h.Authorization = `Bearer ${session.token}`;
  return h;
}

async function call(method, url, { auth = false, body } = {}) {
  const res = await fetch(url, {
    method, headers: headers(auth), body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  let data = {};
  try { data = await res.json(); } catch { /* 본문 없음 */ }
  return { status: res.status, ok: res.ok, data };
}

// ---------- 입력 ----------
// 입력창은 하나만 열어 아이디와 비밀번호를 차례로 묻는다
function createPrompt() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const queue = [], waiters = [];
  let muted = false, current = '', closed = false;
  const write = rl._writeToOutput.bind(rl);
  // 숨김 상태에서는 질문 문구만 통과시키고 입력 글자는 찍지 않는다
  rl._writeToOutput = text => {
    if (!muted) write(text);
    else if (current && text.includes(current)) write(current);
  };
  rl.on('line', line => { const w = waiters.shift(); if (w) w.resolve(line); else queue.push(line); });
  rl.on('close', () => {
    closed = true;
    for (const w of waiters.splice(0)) w.reject(new Error('입력이 중단되었습니다.'));
  });
  const question = async (text, hidden) => {
    current = text;
    rl.setPrompt(text);
    muted = false;
    rl.prompt();
    muted = !!hidden;
    let line;
    try {
      line = queue.length ? queue.shift() : await new Promise((resolve, reject) => {
        if (closed) reject(new Error('입력이 중단되었습니다.')); else waiters.push({ resolve, reject });
      });
    } finally { muted = false; current = ''; rl.setPrompt(''); }
    if (hidden) process.stdout.write('\n');
    return hidden ? line : line.trim();
  };
  return { question, close: () => rl.close() };
}

// ---------- 로그인 정보 저장 (Windows DPAPI) ----------
const LOGIN_FILE = path.join(__dirname, '..', 'data', 'sikdae-login.dat');
function powershell(script, input) {
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { input, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error('Windows 암호화 기능을 쓰지 못했습니다: ' + String(r.stderr || '').trim().split('\n')[0]);
  return r.stdout.trim();
}
function saveLogin(id, pw) {
  const plain = Buffer.from(JSON.stringify({ id, pw }), 'utf8').toString('base64');
  const enc = powershell('$p = [Console]::In.ReadToEnd().Trim(); ConvertTo-SecureString $p -AsPlainText -Force | ConvertFrom-SecureString', plain);
  fs.mkdirSync(path.dirname(LOGIN_FILE), { recursive: true });
  fs.writeFileSync(LOGIN_FILE, enc);
}
function loadLogin() {
  if (!fs.existsSync(LOGIN_FILE)) throw new Error('저장된 로그인 정보가 없습니다. sikdae-auto-setup.bat 을 먼저 실행해 주세요.');
  const plain = powershell('$s = [Console]::In.ReadToEnd().Trim() | ConvertTo-SecureString; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))', fs.readFileSync(LOGIN_FILE, 'utf8'));
  return JSON.parse(Buffer.from(plain, 'base64').toString('utf8'));
}

// ---------- 로그인 ----------
async function fetchPublicKey() {
  const r = await call('GET', `${OAUTH}/open/v2/kms/public/${KMS_KEY_ID}`);
  if (!r.ok || !r.data.publicKey) throw new Error(`공개키를 받지 못했습니다 (HTTP ${r.status}). 앱이 바뀌었을 수 있습니다.`);
  const body = r.data.publicKey.replace(/-----[^-]+-----|\s/g, '').match(/.{1,64}/g).join('\n');
  return `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`;
}

function encrypt(password, key, padding) {
  return crypto.publicEncrypt({ key, padding }, Buffer.from(password, 'utf8')).toString('base64');
}

async function login(id, pw) {
  const sso = await call('GET', `${OAUTH}/sso/v2?signId=${encodeURIComponent(id)}`);
  if (sso.data && sso.data.sso) {
    throw new Error('이 계정은 회사 통합 로그인(SSO) 대상이라 아이디/비밀번호 방식으로는 로그인할 수 없습니다.');
  }
  const key = await fetchPublicKey();
  let last;
  for (const padding of [crypto.constants.RSA_PKCS1_PADDING, crypto.constants.RSA_PKCS1_OAEP_PADDING]) {
    last = await call('POST', `${OAUTH}/vendys/v2/token`, {
      body: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'password', username: id, password: encrypt(pw, key, padding) },
    });
    if (last.data.access_token) {
      session.token = last.data.access_token;
      session.guid = (last.data.account && last.data.account.guid) || '';
      return;
    }
    if (last.data.status !== 4001) break; // 4001(암호 해독 실패)일 때만 다른 방식으로 다시 시도한다. 아이디/비밀번호 문제면 같다
  }
  const msg = last.data.error_description || last.data.message || `HTTP ${last.status}`;
  throw new Error(`로그인 실패: ${msg}`);
}

// ---------- 변환 ----------
function median(nums) {
  if (!nums.length) return null;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)];
}

function toRestaurant(store, detail, menuGroups) {
  const category = (store.mainCategories && store.mainCategories[0] && store.mainCategories[0].name)
    || (store.category && store.category.name) || '기타';
  const loc = (detail && detail.location) || store.location || {};
  const items = (menuGroups || []).flatMap(g => g.contents || []);
  const prices = items.map(m => m.salesPrice || m.price).filter(p => p >= 3000 && p <= 40000);
  const supply = (store.supplyTypes || []).map(t => t.name).filter(Boolean);
  const memo = [
    supply.length ? supply.join('·') : '',
    store.reviewCount ? `식권대장 평점 ${Number(store.score).toFixed(1)} (리뷰 ${store.reviewCount})` : '',
    (store.intro || '').replace(/\s+/g, ' ').trim(),
  ].filter(Boolean).join(' / ').slice(0, 480);
  return {
    name: String(store.name || '').trim(),
    category,
    address: (detail && detail.addr) || '',
    lat: loc.gpslat || null,
    lng: loc.gpslon || null,
    phone: (detail && detail.tel) || '',
    menus: [...new Set(items.map(m => String(m.name || '').replace(/,/g, ' ').trim()).filter(Boolean))].slice(0, 8).join(','),
    price: median(prices),
    memo,
    source: 'sikdae',
  };
}

// ---------- 내 잔액·사용 내역 ----------
// 조회만 한다. 결과는 화면에 보여 주고 data/sikdae-usage.json 에만 저장하며 사이트로 보내지 않는다.
const USAGE_FILE = path.join(__dirname, '..', 'data', 'sikdae-usage.json');
const PAGE_ROW = 50, MAX_PAGES = 40;

async function showUsage() {
  console.log('남은 금액을 확인하는 중…');
  const pol = await call('GET', `${API}/account/v6/policy?groupType=MEAL`, { auth: true });
  if (!pol.ok) throw new Error(`잔액 조회 실패 (HTTP ${pol.status})`);
  const p = pol.data.policy || {};
  const policies = [p.dayPolicy, ...(p.longterm || []), ...(p.infinite || []), ...(p.demand || []), ...(p.day || [])].filter(Boolean);
  const policy = policies.find(x => x.isAvailable) || policies[0] || null;
  const balance = pol.data.budget >= 0 ? pol.data.budget : (policy ? policy.amount : null);

  const used = [];
  if (policy) {
    console.log('사용 내역을 받는 중…');
    for (let page = 1; page <= MAX_PAGES; page++) {
      const q = new URLSearchParams({ isPolicyInfo: String(page === 1), page: String(page), pageRow: String(PAGE_ROW), policyIdx: String(policy.id), searchType: '' });
      const h = await call('GET', `${API}/account/v3/policy/history?${q}`, { auth: true });
      if (!h.ok) throw new Error(`사용 내역 조회 실패 (HTTP ${h.status})`);
      const rows = h.data.history || [];
      for (const r of rows) {
        if (r.type !== 'USED') continue; // 충전·지급 등은 제외
        used.push({
          date: new Date(r.useDate).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 16),
          store: String(r.title || '').trim(),
          price: Math.abs(Number(r.amount) || 0),
        });
      }
      if (rows.length < PAGE_ROW) break;
      await sleep(DELAY_MS);
    }
  }

  const won = n => Number(n).toLocaleString('ko-KR') + '원';
  console.log('\n남은 금액: ' + (balance == null ? '확인하지 못했습니다' : won(balance)));
  console.log(`사용 내역: ${used.length}건` + (used.length ? `, 합계 ${won(used.reduce((s, u) => s + u.price, 0))}` : ''));
  for (const u of used) console.log(`  ${u.date}  ${won(u.price).padStart(9)}  ${u.store}`);

  fs.mkdirSync(path.dirname(USAGE_FILE), { recursive: true });
  fs.writeFileSync(USAGE_FILE, JSON.stringify({ fetchedAt: new Date().toISOString(), balance, used }, null, 2));
  console.log('\n저장: ' + USAGE_FILE);
}

// ---------- 실행 ----------
async function main() {
  if (args.has('--check')) {
    await fetchPublicKey();
    console.log('식권대장 로그인 서버에 연결됩니다. (공개키 수신 확인)');
    return;
  }

  let id, pw;
  if (args.has('--auto')) ({ id, pw } = loadLogin());
  else {
    const prompt = createPrompt();
    id = process.env.SIKDAE_ID || await prompt.question('식권대장 아이디: ');
    pw = process.env.SIKDAE_PW || await prompt.question('비밀번호 (입력해도 화면에 표시되지 않습니다. 입력 후 Enter): ', true);
    prompt.close();
  }
  if (!id || !pw) throw new Error('아이디와 비밀번호가 필요합니다.');

  console.log('로그인 중…');
  await login(id, pw);
  if (args.has('--save-login')) {
    saveLogin(id, pw);
    console.log('로그인 확인됨. 로그인 정보를 이 PC에 암호화해 저장했습니다: ' + LOGIN_FILE);
    return;
  }

  if (args.has('--usage')) return showUsage();

  console.log('제휴 식당 목록을 받는 중…');
  const listRes = await call('GET', `${API}/store/v5`, { auth: true });
  if (!listRes.ok) throw new Error(`식당 목록 조회 실패 (HTTP ${listRes.status})`);
  const seen = new Set();
  const stores = [...(listRes.data.stores || []), ...(listRes.data.recommendedStores || [])]
    .filter(s => s && s.id && s.name && !seen.has(s.id) && seen.add(s.id));
  if (!stores.length) throw new Error('받은 식당이 0곳입니다. 응답 형식이 바뀌었을 수 있습니다.');
  console.log(`  ${stores.length}곳 확인`);

  const today = new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD
  const restaurants = [];
  let detailFailed = 0;
  for (let i = 0; i < stores.length; i++) {
    const store = stores[i];
    let detail = null, menus = null;
    if (!args.has('--quick')) {
      try {
        const d = await call('GET', `${API}/store/v6/${encodeURIComponent(store.id)}`, { auth: true });
        if (d.ok) detail = d.data.store || null; else detailFailed++;
        await sleep(DELAY_MS);
        const m = await call('GET', `${API}/store/v5/${encodeURIComponent(store.id)}/menu?date=${today}`, { auth: true });
        if (m.ok) menus = m.data.menus || null;
        await sleep(DELAY_MS);
      } catch { detailFailed++; }
      process.stdout.write(`\r  상세 정보 ${i + 1}/${stores.length}`);
    }
    restaurants.push(toRestaurant(store, detail, menus));
  }
  if (!args.has('--quick')) process.stdout.write('\n');
  if (detailFailed) console.log(`  (상세 정보를 못 받은 곳 ${detailFailed}곳 — 이름·분류만 등록됩니다)`);

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(restaurants, null, 2));
  console.log(`목록 저장: ${OUT_FILE}`);

  try {
    const h = { 'Content-Type': 'application/json' };
    if (process.env.LUNCH_PASSCODE) h['X-Passcode'] = encodeURIComponent(process.env.LUNCH_PASSCODE);
    const res = await fetch(`${SITE}/api/import`, { method: 'POST', headers: h, body: JSON.stringify({ items: restaurants, sync: 'sikdae' }) });
    const r = await res.json();
    if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
    console.log(`사이트(${SITE}) 등록 완료 — 신규 ${r.inserted}곳, 갱신 ${r.updated}곳, 변동 없음 ${r.skipped}곳, 제휴 종료 ${r.closed || 0}곳, 재제휴 ${r.reopened || 0}곳`);
  } catch (e) {
    console.log(`사이트(${SITE})에 바로 넣지는 못했습니다: ${e.message}`);
    console.log('사이트를 켠 뒤 "가져오기"에 위 파일 내용을 붙여넣으면 됩니다.');
  }
}

main().catch(e => { console.error('\n오류: ' + e.message); process.exitCode = 1; });
