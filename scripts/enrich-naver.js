'use strict';
// 네이버 플레이스에서 메뉴·가격·사진·전화번호와 방문자 리뷰 수·블로그 리뷰 수·별점(있는 곳만)을 찾아 사이트에 채워 넣습니다.
// 네이버에 메뉴나 사진이 있으면 그것을 기준으로 쓰고(기존 값을 덮어씀), 없으면 기존 값(카카오맵 등)을 그대로 둡니다.
//
//   node scripts/enrich-naver.js           아직 네이버 정보가 없는 곳만
//   node scripts/enrich-naver.js --all     전부 다시
//   node scripts/enrich-naver.js --retry   지난번에 못 찾은 곳 다시
//   node scripts/enrich-naver.js --limit 10
//   node scripts/enrich-naver.js --menus   이미 연결된 곳의 메뉴만 다시 읽기 (네이버 '대표' 메뉴 표시 포함, 검색은 하지 않음)
//   node scripts/enrich-naver.js --cached  네이버에 새로 묻지 않고, 이미 찾아 둔 결과만 사이트에 반영
//
// 공식 공개 API가 아니라 네이버 지도 웹페이지가 쓰는 검색 화면을 읽습니다. 천천히(요청 간 3.5초) 조회합니다.
// 가까운 위치(와 비슷한 이름)의 장소만 같은 가게로 인정합니다.

const fs = require('node:fs');
const path = require('node:path');

const SITE = (process.env.LUNCH_URL || 'http://localhost:3000').replace(/\/$/, '');
const CACHE_FILE = path.join(__dirname, '..', 'data', 'naver-cache.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DELAY_MS = Number(process.env.NAVER_DELAY_MS) || 3500; // 네이버는 빠르게 조회하면 금방 막는다(HTTP 429)
const argv = process.argv.slice(2);
const ALL = argv.includes('--all');
const RETRY = argv.includes('--retry');
const CACHED = argv.includes('--cached');
const MENUS = argv.includes('--menus');
const LIMIT = argv.includes('--limit') ? Number(argv[argv.indexOf('--limit') + 1]) : Infinity;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const siteHeaders = () => {
  const h = { 'Content-Type': 'application/json' };
  if (process.env.LUNCH_PASSCODE) h['X-Passcode'] = encodeURIComponent(process.env.LUNCH_PASSCODE);
  return h;
};

const cleanName = name => name.replace(/\[[^\]]*\]/g, ' ').replace(/[()（）ㅣ|]/g, ' ').replace(/\s+/g, ' ').trim();
const coreName = name => cleanName(name.replace(/\([^)]*\)|（[^）]*）/g, ' '))
  .replace(/\s+\S*(지점|본점|직영점|\d호점|점)$/, '').replace(/\s+(삼성역|삼성|코엑스|강남|대치|봉은사역)$/, '').trim();
const norm = s => s.toLowerCase().replace(/[^0-9a-z가-힣]/g, '');
function similarity(a, b) {
  a = norm(a); b = norm(b);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.9;
  const grams = s => { const g = new Map(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); g.set(k, (g.get(k) || 0) + 1); } return g; };
  const ga = grams(a), gb = grams(b);
  let hit = 0;
  for (const [k, n] of ga) hit += Math.min(n, gb.get(k) || 0);
  return (2 * hit) / (Math.max(1, a.length - 1) + Math.max(1, b.length - 1));
}
function meters(lat1, lng1, lat2, lng2) {
  const rad = d => d * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(a));
}

async function naverSearch(query, r) {
  const res = await fetch(`https://pcmap.place.naver.com/place/list?query=${encodeURIComponent(query)}&x=${r.lng}&y=${r.lat}`, {
    headers: { 'User-Agent': UA, Referer: 'https://map.naver.com/', 'Accept-Language': 'ko-KR,ko;q=0.9' }, signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`검색 HTTP ${res.status}`);
  const text = await res.text();
  const m = text.match(/window\.__APOLLO_STATE__\s*=\s*(\{.*?\});\s*\n/s);
  if (!m) throw new Error('검색 결과를 읽지 못했습니다');
  const state = JSON.parse(m[1]);
  return Object.values(state).filter(e => e && e.id && e.name && e.x && e.visitorReviewCount !== undefined);
}

const CHAIN = /^(CU|GS25|세븐일레븐|이마트24|스타벅스|투썸|파리바게뜨|뚜레쥬르|메가|컴포즈|빽다방|바나프레소|매머드|이디야|할리스|파스쿠찌|맥도날드|롯데리아|써브웨이|본죽)/i;
function pickMatch(r, places) {
  let best = null;
  const chain = CHAIN.test(cleanName(r.name));
  for (const p of places) {
    const lat = Number(p.y), lon = Number(p.x);
    if (!lat || !lon) continue;
    const dist = meters(r.lat, r.lng, lat, lon);
    const core = similarity(coreName(r.name), coreName(p.name));
    const full = similarity(cleanName(r.name), p.name);
    const sim = Math.max(full, core);
    const ok = chain ? (dist <= 60 && full >= 0.6) || (dist <= 200 && full >= 0.9)
      : (dist <= 150 && sim >= 0.4) || (dist <= 250 && core >= 0.85) || (dist <= 400 && sim >= 0.7);
    if (!ok) continue;
    const score = sim - dist / 1000;
    if (!best || score > best.score) best = { p, dist: Math.round(dist), sim: +sim.toFixed(2), score };
  }
  return best;
}

const count = v => { const n = Number(String(v ?? '').replace(/[^0-9]/g, '')); return Number.isFinite(n) ? n : 0; };
async function findPlace(r) {
  const name = cleanName(r.name), core = coreName(r.name);
  const road = (r.address.match(/([가-힣0-9]+(?:로|길))\s*\d/) || [])[1];
  const dong = (r.address.match(/([가-힣0-9]+동)\b/) || [])[1];
  const parts = r.name.replace(/\[[^\]]*\]/g, ' ').split(/[ㅣ|]/).map(coreName).filter(p => p.length >= 2);
  const queries = [...new Set([name, road && `${core} ${road}`, dong && `${core} ${dong}`, core,
    ...(parts.length > 1 ? parts.map(p => (road ? `${p} ${road}` : p)) : [])].filter(q => q && q.length >= 2))];
  for (const q of queries) {
    const match = pickMatch(r, await naverSearch(q, r));
    await sleep(DELAY_MS);
    if (match) {
      const p = match.p, score = Number(p.visitorReviewScore);
      return {
        id: String(p.id), name: p.name, dist: match.dist, sim: match.sim,
        update: {
          name: r.name,
          nv_link: `https://map.naver.com/p/entry/place/${p.id}`,
          nv_score: score > 0 && score <= 5 ? score : null,
          nv_visitors: count(p.visitorReviewCount),
          nv_blogs: count(p.blogCafeReviewCount),
          nv_tip: typeof p.microReview === 'string' ? p.microReview : Array.isArray(p.microReview) ? String(p.microReview[0] || '') : '',
        },
      };
    }
  }
  return null;
}

// 장소 상세(홈 탭): 메뉴·가격·사진·전화
async function naverDetail(id) {
  const res = await fetch(`https://pcmap.place.naver.com/restaurant/${id}/home`, {
    headers: { 'User-Agent': UA, Referer: 'https://map.naver.com/', 'Accept-Language': 'ko-KR,ko;q=0.9' }, signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`상세 HTTP ${res.status}`);
  const m = (await res.text()).match(/window\.__APOLLO_STATE__\s*=\s*(\{.*?\});\s*\n/s);
  if (!m) throw new Error('상세 정보를 읽지 못했습니다');
  const state = JSON.parse(m[1]);
  const of = type => Object.entries(state).filter(([k]) => k.startsWith(type + ':')).map(([, v]) => v);
  const price = p => { const t = p && (p.displayText || p); const n = typeof t === 'string' ? Number((t.match(/[\d,]+/) || [''])[0].replace(/,/g, '')) : Number(t); return n > 0 ? n : null; };
  const base = of('PlaceDetailBase')[0] || {};
  // 메뉴: 네이버가 '대표'(repr)로 표시한 메뉴를 맨 앞으로. 메뉴 사진이 있으면 함께 둔다.
  const menu = of('PlaceMenuItem').filter(x => x && x.name)
    .map((x, i) => ({ n: String(x.name).trim(), p: price(x.price), i: (x.images && x.images[0] && x.images[0].url) || '', top: /repr|대표/.test(JSON.stringify([x.badges, x.labels])) ? 0 : 1, o: i }))
    .sort((a, b) => a.top - b.top || a.o - b.o).slice(0, 40);
  // 사진: 음식 사진을 앞에 둔다 (대표 메뉴 사진 → 네이버가 '음식'으로 분류한 사진 → 메뉴 사진 → 방문자 사진 → 가게가 올린 사진 → 내부)
  const tops = of('PlaceDetailTopPhotoItem').filter(x => x && x.originalUrl && (x.mediaFormat || 'image') === 'image' && x.mediaSource !== 'clip' && x.subFilterId !== 'MENU');
  const rank = x => (x.subFilterId === 'FOOD' ? 1 : /^MENU_NAME/.test(x.subFilterId || '') ? 2 : x.mediaSource === 'placeReview' ? 4 : x.subFilterId === 'INTERIOR' || x.subFilterId === 'EXTERIOR' ? 6 : 5);
  const reprImg = menu.filter(m => !m.top && m.i).map(m => m.i);
  const photos = [...new Set([...reprImg, ...tops.filter(x => rank(x) <= 2).sort((a, b) => rank(a) - rank(b)).map(x => x.originalUrl),
    ...menu.filter(m => m.i).slice(0, 2).map(m => m.i), ...tops.filter(x => rank(x) > 2).sort((a, b) => rank(a) - rank(b)).map(x => x.originalUrl)])].slice(0, 8);
  return { v: 2, menu: menu.map(({ n, p, i, top }) => ({ n, p, ...(i ? { i } : {}), ...(top === 0 ? { r: 1 } : {}) })), photos, phone: base.virtualPhone || base.phone || '' };
}

// 사이트에 보낼 값: 리뷰 정보 + (네이버에 있으면) 메뉴·가격·사진
function buildUpdate(r, entry) {
  const out = { ...entry.update };
  const d = entry.detail;
  if (!d) return out;
  if (d.photos.length) { out.image = d.photos[0]; out.photos = d.photos; }
  if (d.menu.length) {
    out.menu_json = d.menu;
    out.menus = d.menu.slice(0, 8).map(x => x.n.replace(/,/g, ' '));
    const prices = d.menu.map(x => x.p).filter(p => p >= 3000 && p <= 40000).sort((a, b) => a - b);
    if (prices.length >= 3 || (prices.length && r.price == null)) out.price = prices[Math.floor((prices.length - 1) / 2)];
  }
  if (d.phone && !r.phone) out.phone = d.phone;
  return out;
}

// 이미 네이버에 연결된 곳(nv_link)의 메뉴만 다시 읽어 메뉴판을 갱신한다. 다른 정보는 건드리지 않는다.
async function refreshMenus(all) {
  const targets = all.filter(r => !r.closed_at && /place\/\d+/.test(r.nv_link || '')).slice(0, LIMIT);
  console.log(`메뉴 다시 읽기: ${targets.length}곳`);
  const stat = { ok: 0, repr: 0, empty: 0, failed: 0 };
  let pending = [], blocked = 0, streak = 0;
  const flush = async () => {
    if (!pending.length) return;
    const res = await fetch(`${SITE}/api/import`, { method: 'POST', headers: siteHeaders(), body: JSON.stringify({ items: pending }) });
    if (!res.ok) throw new Error(`사이트 저장 실패 HTTP ${res.status}`);
    pending = [];
  };
  for (let i = 0; i < targets.length; i++) {
    const r = targets[i];
    try {
      const d = await naverDetail(r.nv_link.match(/place\/(\d+)/)[1]);
      await sleep(DELAY_MS);
      streak = 0;
      if (d.menu.length) {
        stat.ok++; if (d.menu.some(m => m.r)) stat.repr++;
        pending.push({ name: r.name, menu_json: d.menu, menus: d.menu.slice(0, 8).map(x => x.n.replace(/,/g, ' ')) });
      } else stat.empty++;
    } catch (e) {
      stat.failed++;
      if (/429/.test(e.message) && ++blocked >= 2) { console.log('네이버가 조회를 잠시 막았습니다(HTTP 429). 여기까지 저장하고 멈춥니다.'); break; }
      if (/429/.test(e.message)) { await sleep(90000); i--; stat.failed--; continue; }
      if (++streak >= 6) { console.log(`연속 ${streak}회 실패(${e.message}) — 중단합니다.`); break; }
      await sleep(5000);
    }
    if ((i + 1) % 20 === 0 || i === targets.length - 1) { await flush(); console.log(`${i + 1}/${targets.length}  메뉴 ${stat.ok} (대표 표시 있음 ${stat.repr})  메뉴 없음 ${stat.empty}  오류 ${stat.failed}`); }
  }
  await flush();
}

async function main() {
  const all = await (await fetch(`${SITE}/api/restaurants`, { headers: siteHeaders() })).json();
  if (!Array.isArray(all)) throw new Error(`사이트(${SITE})에서 음식점 목록을 읽지 못했습니다.`);
  if (MENUS) return refreshMenus(all);
  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { /* 처음 실행 */ }
  const done = r => r.nv_link && cache[r.name] && cache[r.name].detail && cache[r.name].detail.v === 2;
  const targets = all.filter(r => r.lat && r.lng && !r.closed_at && (ALL || CACHED || !done(r))).slice(0, LIMIT);
  console.log(`대상 ${targets.length}곳 (전체 ${all.length}곳)`);
  const save = () => fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));

  const stat = { matched: 0, scored: 0, menu: 0, photo: 0, none: 0, failed: 0 };
  let pending = [], streak = 0, blocked = 0;
  const flush = async () => {
    if (!pending.length) return;
    const res = await fetch(`${SITE}/api/import`, { method: 'POST', headers: siteHeaders(), body: JSON.stringify({ items: pending }) });
    if (!res.ok) throw new Error(`사이트 저장 실패 HTTP ${res.status}`);
    pending = [];
  };

  for (let i = 0; i < targets.length; i++) {
    const r = targets[i];
    try {
      let entry = !ALL && cache[r.name];
      if (RETRY && entry && !entry.id) entry = null;
      if (!entry && CACHED) continue;
      if (!entry) { entry = (await findPlace(r)) || { id: null }; cache[r.name] = entry; }
      if (entry.id && !(entry.detail && entry.detail.v === 2) && !CACHED) { entry.detail = await naverDetail(entry.id); await sleep(DELAY_MS); }
      streak = 0;
      if (entry.id) {
        stat.matched++; if (entry.update.nv_score) stat.scored++;
        if (entry.detail && entry.detail.menu.length) stat.menu++;
        if (entry.detail && entry.detail.photos.length) stat.photo++;
        pending.push(buildUpdate(r, entry));
      }
      else stat.none++;
    } catch (e) {
      stat.failed++;
      if (/429/.test(e.message) && ++blocked >= 2) { console.log('\n네이버가 조회를 잠시 막았습니다(HTTP 429). 여기까지 저장하고 멈춥니다. 한참 뒤에 다시 실행하면 이어서 합니다.'); break; }
      if (/429/.test(e.message)) { await sleep(90000); i--; continue; }
      if (++streak >= 6) { console.log(`\n연속 ${streak}회 실패(${e.message}) — 차단됐을 수 있어 중단합니다. 나중에 다시 실행하면 이어서 합니다.`); break; }
      await sleep(5000);
    }
    if ((i + 1) % 20 === 0 || i === targets.length - 1) {
      await flush(); save();
      console.log(`${i + 1}/${targets.length}  찾음 ${stat.matched} (메뉴 ${stat.menu}, 사진 ${stat.photo}, 별점 ${stat.scored})  못 찾음 ${stat.none}  오류 ${stat.failed}`);
    }
  }
  await flush(); save();
  const missed = targets.filter(r => cache[r.name] && !cache[r.name].id).map(r => r.name);
  if (missed.length) console.log(`\n네이버에서 못 찾은 곳 ${missed.length}곳:\n  ` + missed.join('\n  '));
}

main().catch(e => { console.error('오류: ' + e.message); process.exitCode = 1; });
