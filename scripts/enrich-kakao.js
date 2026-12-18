'use strict';
// 카카오맵에서 음식점 사진·메뉴·평점을 찾아 사이트에 채워 넣습니다.
//
//   node scripts/enrich-kakao.js           사진이 없는 곳만
//   node scripts/enrich-kakao.js --all     전부 다시
//   node scripts/enrich-kakao.js --limit 10
//
// 사이트에 등록된 이름·좌표로 카카오맵을 검색해, 가까운 위치(와 비슷한 이름)의 장소만 같은 가게로 인정합니다.
// 카카오맵의 공식 공개 API가 아니라 지도 웹페이지가 쓰는 주소를 호출합니다. 천천히(요청 간 0.35초) 조회합니다.
// 사진은 복사하지 않고 카카오 이미지 주소를 그대로 연결하며, 출처(카카오맵 장소 페이지) 링크를 함께 저장합니다.

const fs = require('node:fs');
const path = require('node:path');

const SITE = (process.env.LUNCH_URL || 'http://localhost:3000').replace(/\/$/, '');
const CACHE_FILE = path.join(__dirname, '..', 'data', 'kakao-cache.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const DELAY_MS = 350;
const argv = process.argv.slice(2);
const ALL = argv.includes('--all');
const RETRY = argv.includes('--retry'); // 지난번에 못 찾은 곳을 다시 찾아본다
const LIMIT = argv.includes('--limit') ? Number(argv[argv.indexOf('--limit') + 1]) : Infinity;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const siteHeaders = () => {
  const h = { 'Content-Type': 'application/json' };
  if (process.env.LUNCH_PASSCODE) h['X-Passcode'] = encodeURIComponent(process.env.LUNCH_PASSCODE);
  return h;
};

// ---------- 이름·거리 비교 ----------
const cleanName = name => name.replace(/\[[^\]]*\]/g, ' ').replace(/[()（）ㅣ|]/g, ' ').replace(/\s+/g, ' ').trim();
// 지점명·괄호·(주) 등을 뗀 가게 본이름. 예: "경성면옥(도심공항)" → "경성면옥", "리김밥 코엑스점" → "리김밥"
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

// ---------- 카카오맵 ----------
async function kakaoSearch(query) {
  const res = await fetch(`https://search.map.kakao.com/mapsearch/map.daum?callback=&q=${encodeURIComponent(query)}&msFlag=A&sort=0`, {
    headers: { 'User-Agent': UA, Referer: 'https://map.kakao.com/' }, signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`검색 HTTP ${res.status}`);
  const text = await res.text();
  const json = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
  return json.place || [];
}

async function kakaoPlace(id) {
  const res = await fetch(`https://place-api.map.kakao.com/places/panel3/${id}`, {
    headers: {
      'User-Agent': UA, pf: 'web', appVersion: '6.6.0', Accept: 'application/json',
      Origin: 'https://place.map.kakao.com', Referer: 'https://place.map.kakao.com/',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`장소 HTTP ${res.status}`);
  return res.json();
}

function pickMatch(r, places) {
  let best = null;
  for (const p of places) {
    const lat = Number(p.lat), lon = Number(p.lon);
    if (!lat || !lon) continue;
    const dist = meters(r.lat, r.lng, lat, lon);
    const core = similarity(coreName(r.name), coreName(p.name || ''));
    const sim = Math.max(similarity(cleanName(r.name), p.name || ''), core);
    // 가까우면 이름이 조금 달라도, 본이름이 같으면 조금 멀어도 같은 가게로 본다
    // 지점이 촘촘한 체인(편의점·카페 등)은 본이름만 같다고 같은 가게로 보지 않는다
    const chain = /^(CU|GS25|세븐일레븐|이마트24|스타벅스|투썸|파리바게뜨|뚜레쥬르|메가|컴포즈|빽다방|바나프레소|매머드|이디야|할리스|파스쿠찌|맥도날드|롯데리아|써브웨이|본죽)/i.test(cleanName(r.name));
    const full = similarity(cleanName(r.name), p.name || '');
    const ok = chain ? (dist <= 60 && full >= 0.6) || (dist <= 200 && full >= 0.9)
      : (dist <= 150 && sim >= 0.4) || (dist <= 250 && core >= 0.85) || (dist <= 400 && sim >= 0.7);
    if (!ok) continue;
    const score = sim - dist / 1000;
    if (!best || score > best.score) best = { id: p.confirmid, name: p.name, dist: Math.round(dist), sim: +sim.toFixed(2), score };
  }
  return best;
}

async function findPlace(r) {
  const name = cleanName(r.name);
  const road = (r.address.match(/([가-힣0-9]+(?:로|길))\s*\d/) || [])[1];
  const gu = (r.address.match(/([가-힣]+구)\b/) || [])[1];
  const core = coreName(r.name);
  const dong = (r.address.match(/([가-힣0-9]+동)\b/) || [])[1];
  const parts = r.name.replace(/\[[^\]]*\]/g, ' ').split(/[ㅣ|]/).map(coreName).filter(p => p.length >= 2);
  const queries = [...new Set([
    name, gu && `${name} ${gu}`, road && `${name} ${road}`,
    core, road && `${core} ${road}`, dong && `${core} ${dong}`, gu && `${core} ${gu}`,
    ...(parts.length > 1 ? parts.flatMap(p => [p, road && `${p} ${road}`]) : []),
  ].filter(q => q && q.length >= 2))];
  for (const q of queries) {
    const match = pickMatch(r, await kakaoSearch(q));
    await sleep(DELAY_MS);
    if (match) return match;
  }
  return null;
}

const https = u => String(u || '').replace(/^http:\/\//, 'https://');
function toUpdate(r, match, panel) {
  const photos = [panel.summary && panel.summary.main_photo_url, ...((panel.photos && panel.photos.photos) || []).map(p => p.url)]
    .filter(Boolean).map(https);
  const unique = [...new Set(photos)].slice(0, 6);
  const items = ((panel.menu && panel.menu.menus && panel.menu.menus.items) || [])
    .filter(m => m && m.name).map(m => ({ n: String(m.name).trim(), p: Number(m.price) || null }));
  // 메뉴 대부분에 가격이 없고 한두 개만 적혀 있으면 오래된 값일 가능성이 높아 가격을 쓰지 않는다
  if (items.length >= 6 && items.filter(m => m.p).length <= 2) items.forEach(m => { m.p = null; });
  const prices = items.map(m => m.p).filter(p => p >= 3000 && p <= 40000).sort((a, b) => a - b);
  const score = panel.kakaomap_review && panel.kakaomap_review.score_set;
  const out = {
    name: r.name,
    image: unique[0] || '',
    photos: unique,
    link: `https://place.map.kakao.com/${match.id}`,
    ext_score: score && score.review_count ? score.average_score : null,
    ext_reviews: score && score.review_count ? score.review_count : null,
    menu_json: items.slice(0, 40),
  };
  // 식권대장에서 받은 메뉴·가격·전화가 있으면 그대로 둔다
  if (!r.menus && items.length) out.menus = items.slice(0, 8).map(m => m.n.replace(/,/g, ' '));
  if (r.price == null && prices.length) out.price = prices[Math.floor((prices.length - 1) / 2)];
  return out;
}

async function main() {
  const all = await (await fetch(`${SITE}/api/restaurants`, { headers: siteHeaders() })).json();
  if (!Array.isArray(all)) throw new Error(`사이트(${SITE})에서 음식점 목록을 읽지 못했습니다.`);
  const targets = all.filter(r => r.lat && r.lng && (ALL || !r.image)).slice(0, LIMIT);
  console.log(`대상 ${targets.length}곳 (전체 ${all.length}곳)`);

  let cache = {};
  try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch { /* 처음 실행 */ }
  const save = () => fs.writeFileSync(CACHE_FILE, JSON.stringify(cache));

  const stat = { matched: 0, withPhoto: 0, withMenu: 0, none: 0, failed: 0 };
  let pending = [], streak = 0;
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
      if (RETRY && entry && !entry.match) entry = null;
      if (!entry) {
        const match = await findPlace(r);
        if (match) {
          const panel = await kakaoPlace(match.id);
          await sleep(DELAY_MS);
          entry = { match, update: toUpdate(r, match, panel) };
        } else entry = { match: null };
        cache[r.name] = entry;
      }
      streak = 0;
      if (entry.match) {
        stat.matched++;
        if (entry.update.image) stat.withPhoto++;
        if (entry.update.menu_json.length) stat.withMenu++;
        pending.push(entry.update);
      } else stat.none++;
    } catch (e) {
      stat.failed++;
      if (++streak >= 8) { console.log(`\n연속 ${streak}회 실패(${e.message}) — 차단됐을 수 있어 중단합니다. 나중에 다시 실행하면 이어서 합니다.`); break; }
      await sleep(2000);
    }
    if ((i + 1) % 20 === 0 || i === targets.length - 1) {
      await flush(); save();
      console.log(`${i + 1}/${targets.length}  찾음 ${stat.matched} (사진 ${stat.withPhoto}, 메뉴 ${stat.withMenu})  못 찾음 ${stat.none}  오류 ${stat.failed}`);
    }
  }
  await flush(); save();
  const missed = targets.filter(r => cache[r.name] && !cache[r.name].match).map(r => r.name);
  if (missed.length) console.log(`\n카카오맵에서 못 찾은 곳 ${missed.length}곳:\n  ` + missed.join('\n  '));
}

main().catch(e => { console.error('오류: ' + e.message); process.exitCode = 1; });
