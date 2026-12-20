'use strict';
// API 처리부 — 로컬 서버(server.js)와 Vercel 함수(api/index.js)가 함께 쓴다.
// DB: TURSO_DATABASE_URL 이 있으면 Turso(클라우드), 없으면 로컬 파일 data/lunch.db
const fs = require('node:fs');
const path = require('node:path');
const { createClient } = require('@libsql/client');
const { fetchUsage, SikdaeError } = require('./sikdae');

const MAX_BODY = 4 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- DB ----------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS restaurants (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    category   TEXT NOT NULL DEFAULT '기타',
    address    TEXT NOT NULL DEFAULT '',
    lat        REAL,
    lng        REAL,
    walk_min   INTEGER,
    price      INTEGER,
    menus      TEXT NOT NULL DEFAULT '',
    tags       TEXT NOT NULL DEFAULT '',
    phone      TEXT NOT NULL DEFAULT '',
    memo       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS reviews (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    restaurant_id INTEGER NOT NULL,
    nickname      TEXT NOT NULL,
    rating        INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment       TEXT NOT NULL DEFAULT '',
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_reviews_restaurant ON reviews(restaurant_id)`,
  // 방문 기록: 누가 어느 날 어디서 먹었는지
  // 직접 누른 기록(sikdae_id 없음)은 같은 날 같은 곳에 하나만, 식권대장에서 가져온 기록은 결제 건마다 하나씩
  `CREATE TABLE IF NOT EXISTS visits (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    restaurant_id INTEGER NOT NULL,
    nickname      TEXT NOT NULL,
    visited_on    TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    amount        INTEGER,
    sikdae_id     TEXT
  )`,
  // 연차 등 식대를 못 쓰는 날
  `CREATE TABLE IF NOT EXISTS dayoffs (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    nickname TEXT NOT NULL,
    day      TEXT NOT NULL,
    UNIQUE (nickname, day)
  )`,
  // 직접 정한 그 달 식대 (없으면 근무일 × 1만원)
  `CREATE TABLE IF NOT EXISTS budgets (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    nickname TEXT NOT NULL,
    month    TEXT NOT NULL,
    amount   INTEGER NOT NULL,
    UNIQUE (nickname, month)
  )`,
  // 식권대장 계정(해시) ↔ 닉네임: 다른 기기에서도 식권대장 로그인으로 같은 기록을 잇는다
  `CREATE TABLE IF NOT EXISTS nick_alias (old TEXT PRIMARY KEY, new TEXT NOT NULL)`,
  // "나 여기 갈래요": 그날 점심에 어디로 갈지 미리 알린다 (한 사람이 하루에 한 곳)
  `CREATE TABLE IF NOT EXISTS plans (
    nickname      TEXT NOT NULL,
    day           TEXT NOT NULL,
    restaurant_id INTEGER NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (nickname, day)
  )`,
  `CREATE TABLE IF NOT EXISTS sikdae_links (
    account  TEXT PRIMARY KEY,
    nickname TEXT NOT NULL
  )`,
];

// 나중에 추가된 열 (사진, 외부 링크, 외부 평점, 가격 포함 메뉴)
const EXTRA_COLUMNS = [
  "image TEXT NOT NULL DEFAULT ''",
  "photos TEXT NOT NULL DEFAULT ''",
  "link TEXT NOT NULL DEFAULT ''",
  'ext_score REAL',
  'ext_reviews INTEGER',
  "menu_json TEXT NOT NULL DEFAULT ''",
  "nv_link TEXT NOT NULL DEFAULT ''",
  'nv_score REAL',
  'nv_visitors INTEGER',
  'nv_blogs INTEGER',
  "nv_tip TEXT NOT NULL DEFAULT ''",
  "source TEXT NOT NULL DEFAULT ''", // 어디서 온 목록인지 (식권대장 동기화: 'sikdae')
  'closed_at TEXT',                   // 제휴 종료(폐업)로 숨긴 날
  'added_on TEXT',                    // 새로 등록된 날 (신규 표시용)
];

let dbPromise;
function getDb() {
  if (!dbPromise) {
    dbPromise = openDb().catch(err => { dbPromise = undefined; throw err; });
  }
  return dbPromise;
}

async function openDb() {
  let url = process.env.TURSO_DATABASE_URL;
  if (!url) {
    if (process.env.VERCEL) {
      throw new HttpError(500, 'DB가 연결되지 않았습니다. Vercel 환경변수 TURSO_DATABASE_URL, TURSO_AUTH_TOKEN 을 설정해 주세요.');
    }
    const file = process.env.LUNCH_DB || path.join(__dirname, '..', 'data', 'lunch.db');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    url = 'file:' + file.replace(/\\/g, '/');
  }
  const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });
  await client.batch(SCHEMA, 'write');
  for (const col of EXTRA_COLUMNS) {
    try { await client.execute(`ALTER TABLE restaurants ADD COLUMN ${col}`); }
    catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; }
  }
  try { await client.execute("ALTER TABLE dayoffs ADD COLUMN kind TEXT NOT NULL DEFAULT '연차'"); } // 연차·외근·출장
  catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; }
  try { await client.execute('ALTER TABLE visits ADD COLUMN amount INTEGER'); } // 그날 쓴 금액
  catch (e) { if (!/duplicate column/i.test(String(e.message))) throw e; }
  // 예전 표는 '같은 날 같은 곳은 한 번만'으로 묶여 있어 결제 건마다 따로 담을 수 없다 → 새 모양으로 한 번 옮긴다
  const cols = (await client.execute('PRAGMA table_info(visits)')).rows.map(r => r.name);
  if (!cols.includes('sikdae_id')) {
    await client.batch([
      'DROP TABLE IF EXISTS visits_new',
      `CREATE TABLE visits_new (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        restaurant_id INTEGER NOT NULL,
        nickname      TEXT NOT NULL,
        visited_on    TEXT NOT NULL,
        created_at    TEXT NOT NULL DEFAULT (datetime('now')),
        amount        INTEGER,
        sikdae_id     TEXT
      )`,
      'INSERT INTO visits_new (id, restaurant_id, nickname, visited_on, created_at, amount) SELECT id, restaurant_id, nickname, visited_on, created_at, amount FROM visits',
      'DROP TABLE visits',
      'ALTER TABLE visits_new RENAME TO visits',
    ], 'write');
  }
  await client.batch([
    'CREATE INDEX IF NOT EXISTS idx_visits_nickname ON visits(nickname)',
    'CREATE INDEX IF NOT EXISTS idx_visits_restaurant ON visits(restaurant_id)',
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_visits_manual ON visits(restaurant_id, nickname, visited_on) WHERE sikdae_id IS NULL',
    'CREATE UNIQUE INDEX IF NOT EXISTS uq_visits_sikdae ON visits(nickname, sikdae_id) WHERE sikdae_id IS NOT NULL',
  ], 'write');
  return client;
}

const plain = rs => rs.rows.map(row => Object.fromEntries(rs.columns.map(c => [c, row[c]])));
async function all(sql, args = []) { return plain(await (await getDb()).execute({ sql, args })); }
async function get(sql, args = []) { return (await all(sql, args))[0]; }
async function run(sql, args = []) { return (await getDb()).execute({ sql, args }); }

// ---------- 입력 정리 ----------
const str = (v, max) => (v == null ? '' : String(v)).trim().slice(0, max);
function num(v, { min, max, int } = {}) {
  if (v === '' || v == null) return null;
  const n = Number(String(v).replace(/[,\s원분]/g, ''));
  if (!Number.isFinite(n)) return null;
  if (min != null && n < min) return null;
  if (max != null && n > max) return null;
  return int ? Math.round(n) : n;
}
function list(v, maxItems, maxLen) {
  const arr = Array.isArray(v) ? v : String(v ?? '').split(/[,\n;|]/);
  const seen = new Set();
  for (const item of arr) {
    const s = str(item, maxLen);
    if (s) seen.add(s);
    if (seen.size >= maxItems) break;
  }
  return [...seen].join(',');
}

const url = v => { const u = str(v, 600); return /^https?:\/\/\S+$/i.test(u) ? u : ''; };
function urls(v, max) {
  const arr = Array.isArray(v) ? v : String(v ?? '').split(/\s+/);
  return [...new Set(arr.map(url).filter(Boolean))].slice(0, max).join(' ');
}
function menuJson(v) {
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return ''; } }
  if (!Array.isArray(v)) return '';
  const items = v.map(m => {
    const item = { n: str(m && (m.n ?? m.name), 60), p: num(m && (m.p ?? m.price), { min: 0, max: 10000000, int: true }) };
    const img = url(m && m.i);
    if (img) item.i = img; // 메뉴 사진
    if (m && m.r) item.r = 1; // 가게가 네이버에 '대표'로 걸어 둔 메뉴
    return item;
  }).filter(m => m.n).slice(0, 40);
  return items.length ? JSON.stringify(items) : '';
}

function cleanRestaurant(b) {
  if (!b || typeof b !== 'object') throw new HttpError(400, '잘못된 요청입니다.');
  const name = str(b.name, 100);
  if (!name) throw new HttpError(400, '음식점 이름을 입력해 주세요.');
  return {
    name,
    category: str(b.category, 30) || '기타',
    address: str(b.address, 200),
    lat: num(b.lat, { min: -90, max: 90 }),
    lng: num(b.lng, { min: -180, max: 180 }),
    walk_min: num(b.walk_min, { min: 0, max: 180, int: true }),
    price: num(b.price, { min: 0, max: 1000000, int: true }),
    menus: list(b.menus, 30, 40),
    tags: list(b.tags, 20, 20),
    phone: str(b.phone, 30),
    memo: str(b.memo, 500),
    image: url(b.image),
    photos: urls(b.photos, 8),
    link: url(b.link),
    ext_score: num(b.ext_score, { min: 0, max: 5 }),
    ext_reviews: num(b.ext_reviews, { min: 0, max: 10000000, int: true }),
    menu_json: menuJson(b.menu_json),
    nv_link: url(b.nv_link),
    nv_score: num(b.nv_score, { min: 0, max: 5 }),
    nv_visitors: num(b.nv_visitors, { min: 0, max: 100000000, int: true }),
    nv_blogs: num(b.nv_blogs, { min: 0, max: 100000000, int: true }),
    nv_tip: str(b.nv_tip, 80),
    source: str(b.source, 20),
  };
}

// ---------- 쿼리 ----------
const FIELDS = ['name', 'category', 'address', 'lat', 'lng', 'walk_min', 'price', 'menus', 'tags', 'phone', 'memo', 'image', 'photos', 'link', 'ext_score', 'ext_reviews', 'menu_json', 'nv_link', 'nv_score', 'nv_visitors', 'nv_blogs', 'nv_tip', 'source'];
const values = r => FIELDS.map(f => r[f]);
const SQL = {
  list: `SELECT r.*, COUNT(v.id) AS review_count, AVG(v.rating) AS rating_avg,
                (SELECT COUNT(*) FROM visits x WHERE x.restaurant_id = r.id) AS visit_count,
                (SELECT COUNT(DISTINCT x.nickname) FROM visits x WHERE x.restaurant_id = r.id) AS visitor_count
         FROM restaurants r LEFT JOIN reviews v ON v.restaurant_id = r.id
         GROUP BY r.id ORDER BY lower(r.name)`,
  one: `SELECT r.*, COUNT(v.id) AS review_count, AVG(v.rating) AS rating_avg,
                (SELECT COUNT(*) FROM visits x WHERE x.restaurant_id = r.id) AS visit_count,
                (SELECT COUNT(DISTINCT x.nickname) FROM visits x WHERE x.restaurant_id = r.id) AS visitor_count
        FROM restaurants r LEFT JOIN reviews v ON v.restaurant_id = r.id
        WHERE r.id = ? GROUP BY r.id`,
  byName: 'SELECT id FROM restaurants WHERE lower(trim(name)) = lower(?)',
  insert: `INSERT INTO restaurants (${FIELDS.join(',')}, added_on) VALUES (${FIELDS.map(() => '?').join(',')}, date('now'))`,
  insertOld: `INSERT INTO restaurants (${FIELDS.join(',')}) VALUES (${FIELDS.map(() => '?').join(',')})`,
  update: `UPDATE restaurants SET ${FIELDS.map(f => `${f} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`,
};

async function getRestaurant(id) {
  const row = await get(SQL.one, [id]);
  if (!row) throw new HttpError(404, '음식점을 찾을 수 없습니다.');
  return row;
}

async function importItems(items, sync) {
  if (!Array.isArray(items) || !items.length) throw new HttpError(400, '가져올 항목이 없습니다.');
  if (items.length > 3000) throw new HttpError(400, '한 번에 3000개까지만 가져올 수 있습니다.');
  const result = { inserted: 0, updated: 0, skipped: 0, closed: 0, reopened: 0 };
  sync = sync === 'sikdae' ? sync : '';
  const key = name => name.trim().toLowerCase();
  const existing = new Map((await all('SELECT * FROM restaurants')).map(r => [key(r.name), r]));
  const statements = [];
  const firstLoad = existing.size === 0; // 처음 한꺼번에 넣을 때는 '신규'로 표시하지 않는다
  const seen = new Set();

  for (const raw of items) {
    let item;
    try { item = cleanRestaurant(raw); } catch { result.skipped++; continue; }
    if (sync) item.source = sync;
    seen.add(key(item.name));
    const found = existing.get(key(item.name));
    if (!found) {
      statements.push({ sql: firstLoad ? SQL.insertOld : SQL.insert, args: values(item) });
      existing.set(key(item.name), { ...item, id: null }); // 붙여넣은 목록 안의 중복 방지
      result.inserted++;
      continue;
    }
    if (found.id == null) { result.skipped++; continue; }
    // 이미 있는 음식점: 새 데이터에 값이 있는 항목만 덮어쓴다 (직접 입력한 정보 보존)
    let changed = false;
    for (const f of FIELDS) {
      const v = item[f];
      const empty = v == null || v === '' || (f === 'category' && v === '기타');
      if (!empty && v !== found[f]) { found[f] = v; changed = true; }
    }
    if (changed) { statements.push({ sql: SQL.update, args: [...values(found), found.id] }); result.updated++; }
    else result.skipped++;
    if (sync && found.closed_at) { // 다시 제휴된 곳
      statements.push({ sql: "UPDATE restaurants SET closed_at = NULL, added_on = date('now') WHERE id = ?", args: [found.id] });
      result.reopened++;
    }
  }
  if (sync) {
    // 최신 목록에서 사라진 곳은 지우지 않고 '제휴 종료'로 숨긴다 (평가·방문 기록 보존)
    const mine = [...existing.values()].filter(r => r.id != null && r.source === sync && !r.closed_at);
    const gone = mine.filter(r => !seen.has(key(r.name)));
    if (mine.length >= 10 && gone.length > mine.length * 0.4) {
      throw new HttpError(400, `목록이 평소보다 너무 적습니다 (${mine.length}곳 중 ${gone.length}곳이 사라짐). 잘못 받은 목록일 수 있어 반영하지 않았습니다.`);
    }
    for (const r of gone) statements.push({ sql: "UPDATE restaurants SET closed_at = date('now') WHERE id = ?", args: [r.id] });
    result.closed = gone.length;
  }
  if (statements.length) await (await getDb()).batch(statements, 'write');
  return result;
}

// ---------- HTTP ----------
async function readJson(req) {
  // Vercel은 JSON 본문을 미리 파싱해 req.body 로 준다
  let parsed;
  try { parsed = req.body; } catch { throw new HttpError(400, 'JSON 형식이 올바르지 않습니다.'); }
  if (parsed !== undefined) {
    if (parsed && typeof parsed === 'object' && !Buffer.isBuffer(parsed)) return parsed;
    if (parsed == null || parsed === '') return {};
    try { return JSON.parse(parsed.toString('utf8')); }
    catch { throw new HttpError(400, 'JSON 형식이 올바르지 않습니다.'); }
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, '요청이 너무 큽니다.')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'JSON 형식이 올바르지 않습니다.')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

// LUNCH_PASSCODE 환경변수를 설정하면 그 코드를 아는 사람만 쓸 수 있다
function checkPasscode(req) {
  const need = process.env.LUNCH_PASSCODE;
  if (!need) return;
  let given = '';
  try { given = decodeURIComponent(String(req.headers['x-passcode'] || '')); } catch { /* 잘못된 인코딩 */ }
  if (given !== need) throw new HttpError(401, '입장 코드가 필요합니다.');
}

// 식권대장 사용 내역을 이 사이트의 방문 기록으로 옮긴다
const normName = v => String(v || '').replace(/\s+/g, '').toLowerCase();
async function sikdaeSync(body) {
  const id = str(body.id, 100), pw = body.pw == null ? '' : String(body.pw).slice(0, 200);
  const token = body.token == null ? '' : String(body.token).slice(0, 4000); // 이미 로그인해 둔 기기는 비밀번호 대신 이것을 보낸다
  if (!token && (!id || !pw)) throw new HttpError(400, '식권대장 아이디와 비밀번호를 입력해 주세요.');
  let usage;
  try { usage = await fetchUsage(id, pw, token ? { token, guid: str(body.guid, 100), refresh: body.refresh == null ? '' : String(body.refresh).slice(0, 4000) } : null); }
  catch (e) {
    if (e instanceof SikdaeError) { if (e.status === 419) return { expired: true }; throw new HttpError(e.status, e.message); }
    throw e;
  }

  let nickname = str(body.nickname, 20);
  // 닉네임은 기기가 아니라 식권대장 계정에 붙는다: 이 계정에 연결된 닉네임이 있으면 어느 기기에서 오든 그 닉네임으로 적는다.
  // (다른 기기가 바꾸기 전 닉네임을 들고 와도 옛 닉네임으로 다시 쌓이지 않게)
  {
    const link = await get('SELECT nickname FROM sikdae_links WHERE account = ?', [usage.account]);
    if (link) nickname = link.nickname;
    else {
      for (let i = 0; nickname && i < 5; i++) { // 바꾼 적 있는 닉네임이면 지금 닉네임으로 따라간다
        const a = await get('SELECT new FROM nick_alias WHERE old = ?', [nickname]);
        if (!a) break;
        nickname = a.new;
      }
      if (nickname && !token) await run('INSERT INTO sikdae_links (account, nickname) VALUES (?, ?) ON CONFLICT (account) DO NOTHING', [usage.account, nickname]);
    }
  }
  if (!nickname) return { needNickname: true };

  // 식권대장 내역이 기준이다: 결제 한 건이 기록 한 줄. 목록에 없는 식당은 숨긴 채(제휴 종료 상태)로 만들어 기록만 남긴다.
  const rows = await all('SELECT id, name FROM restaurants');
  const byName = new Map(rows.map(r => [normName(r.name), r.id]));
  const find = store => {
    const n = normName(store);
    if (byName.has(n)) return byName.get(n);
    const near = rows.filter(r => { const rn = normName(r.name); return rn.length >= 2 && n.length >= 2 && (rn.includes(n) || n.includes(rn)); });
    return near.length === 1 ? near[0].id : null;
  };
  const statements = [], extra = [];
  let added = 0;
  for (const u of usage.used) {
    if (!u.store) continue;
    let rid = find(u.store);
    if (rid == null) {
      const info = await run("INSERT INTO restaurants (name, source, closed_at) VALUES (?, 'sikdae', date('now'))", [u.store.slice(0, 80)]);
      rid = Number(info.lastInsertRowid);
      rows.push({ id: rid, name: u.store });
      byName.set(normName(u.store), rid);
      added++;
    }
    // 같은 결제가 예전 닉네임으로도 들어가 있으면 지운다 (닉네임을 바꾼 뒤 다른 기기가 옛 닉네임으로 올린 중복)
    // 주의: 식권대장 결제 번호는 함께 결제한 동료와 같을 수 있다. 다른 사람 기록을 지우지 않도록 '내가 예전에 쓰던 닉네임'의 것만 지운다
    extra.push({ sql: 'DELETE FROM visits WHERE sikdae_id = ? AND nickname IN (SELECT old FROM nick_alias WHERE new = ?)', args: [u.id, nickname] });
    // 같은 날 같은 집에 직접 눌러 둔 기록은 식권대장 기록으로 바꾼다 (두 번 세지 않게)
    statements.push({ sql: 'DELETE FROM visits WHERE restaurant_id = ? AND nickname = ? AND visited_on = ? AND sikdae_id IS NULL', args: [rid, nickname, u.date] });
    statements.push({
      sql: `INSERT INTO visits (restaurant_id, nickname, visited_on, amount, sikdae_id) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (nickname, sikdae_id) WHERE sikdae_id IS NOT NULL
            DO UPDATE SET restaurant_id = excluded.restaurant_id, visited_on = excluded.visited_on, amount = excluded.amount`,
      args: [rid, nickname, u.date, u.price, u.id],
    });
  }
  const count = statements.length / 2;
  statements.push(...extra);
  // 이번 달 받은 식대(= 지금 잔액 + 이번 달 결제 합계)도 적어 둔다: 달이 지나 식권대장에서 내역이 사라져도 그 달 숫자가 남게
  if (usage.balance != null) {
    const month = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 7);
    const paid = usage.used.reduce((t, u) => t + (u.date.startsWith(month) ? u.price : 0), 0);
    statements.push({ sql: 'INSERT INTO budgets (nickname, month, amount) VALUES (?, ?, ?) ON CONFLICT (nickname, month) DO UPDATE SET amount = excluded.amount', args: [nickname, month, usage.balance + paid] });
  }
  if (statements.length) await (await getDb()).batch(statements, 'write');
  return { nickname, balance: usage.balance, count, added, session: !token || usage.session.token !== token ? usage.session : undefined };
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const rewritten = url.searchParams.get('__path');
  const pathname = rewritten != null ? '/api/' + rewritten : url.pathname;
  const m = req.method;
  let match;

  checkPasscode(req);

  if (pathname === '/api/restaurants') {
    if (m === 'GET') return send(res, 200, await all(SQL.list));
    if (m === 'POST') {
      const r = cleanRestaurant(await readJson(req));
      if (await get(SQL.byName, [r.name])) throw new HttpError(409, '같은 이름의 음식점이 이미 있습니다.');
      const info = await run(SQL.insert, values(r));
      return send(res, 201, await getRestaurant(Number(info.lastInsertRowid)));
    }
  } else if (pathname === '/api/nickname') {
    // 닉네임 바꾸기: 이 닉네임으로 남긴 방문·평가·연차 표시·식대·식권대장 연결을 새 닉네임으로 옮긴다
    if (m === 'POST') {
      const b = await readJson(req);
      const from = str(b.from, 20), to = str(b.to, 20);
      if (!from || !to) throw new HttpError(400, '닉네임을 입력해 주세요.');
      if (from === to) return send(res, 200, { nickname: to, moved: 0 });
      const TABLES = ['visits', 'reviews', 'dayoffs', 'budgets', 'sikdae_links', 'plans'];
      for (const t of TABLES) {
        if (await get(`SELECT 1 AS x FROM ${t} WHERE nickname = ? LIMIT 1`, [to])) throw new HttpError(409, `'${to}'은(는) 이미 다른 사람이 쓰고 있는 닉네임입니다.`);
      }
      const moved = (await get('SELECT (SELECT COUNT(*) FROM visits WHERE nickname = ?) + (SELECT COUNT(*) FROM reviews WHERE nickname = ?) AS n', [from, from])).n;
      await (await getDb()).batch([
        ...TABLES.map(t => ({ sql: `UPDATE ${t} SET nickname = ? WHERE nickname = ?`, args: [to, from] })),
        { sql: 'DELETE FROM nick_alias WHERE old = ?', args: [to] }, // 예전 이름으로 되돌아가는 경우 고리가 생기지 않게
        { sql: 'UPDATE nick_alias SET new = ? WHERE new = ?', args: [to, from] },
        { sql: 'INSERT INTO nick_alias (old, new) VALUES (?, ?) ON CONFLICT (old) DO UPDATE SET new = excluded.new', args: [from, to] },
      ], 'write');
      return send(res, 200, { nickname: to, moved });
    }
  } else if (pathname === '/api/sikdae/sync') {
    if (m === 'POST') return send(res, 200, await sikdaeSync(await readJson(req)));
  } else if (pathname === '/api/import') {
    if (m === 'POST') { const body = await readJson(req); return send(res, 200, await importItems(body.items, body.sync)); }
  } else if ((match = pathname.match(/^\/api\/restaurants\/(\d+)$/))) {
    const id = Number(match[1]);
    if (m === 'GET') return send(res, 200, await getRestaurant(id));
    if (m === 'PUT') {
      const before = await getRestaurant(id);
      const r = cleanRestaurant({ ...before, ...(await readJson(req)) });
      const dup = await get(SQL.byName, [r.name]);
      if (dup && dup.id !== id) throw new HttpError(409, '같은 이름의 음식점이 이미 있습니다.');
      await run(SQL.update, [...values(r), id]);
      return send(res, 200, await getRestaurant(id));
    }
    if (m === 'DELETE') {
      await getRestaurant(id);
      await (await getDb()).batch([
        { sql: 'DELETE FROM reviews WHERE restaurant_id = ?', args: [id] },
        { sql: 'DELETE FROM visits WHERE restaurant_id = ?', args: [id] },
        { sql: 'DELETE FROM restaurants WHERE id = ?', args: [id] },
      ], 'write');
      return send(res, 200, { ok: true });
    }
  } else if ((match = pathname.match(/^\/api\/restaurants\/(\d+)\/reviews$/))) {
    const id = Number(match[1]);
    await getRestaurant(id);
    if (m === 'GET') return send(res, 200, await all('SELECT * FROM reviews WHERE restaurant_id = ? ORDER BY id DESC', [id]));
    if (m === 'POST') {
      const b = await readJson(req);
      const nickname = str(b.nickname, 20);
      const rating = num(b.rating, { min: 1, max: 5, int: true });
      if (!nickname) throw new HttpError(400, '닉네임을 입력해 주세요.');
      if (!rating) throw new HttpError(400, '별점을 선택해 주세요.');
      const info = await run('INSERT INTO reviews (restaurant_id, nickname, rating, comment) VALUES (?, ?, ?, ?)',
        [id, nickname, rating, str(b.comment, 500)]);
      return send(res, 201, await get('SELECT * FROM reviews WHERE id = ?', [Number(info.lastInsertRowid)]));
    }
  } else if (pathname === '/api/visits') {
    // 한 사람의 방문 기록 전체
    if (m === 'GET') {
      const nickname = str(url.searchParams.get('nickname'), 20);
      if (!nickname) return send(res, 200, []);
      return send(res, 200, await all(
        'SELECT id, restaurant_id, visited_on, amount, sikdae_id IS NOT NULL AS sikdae FROM visits WHERE nickname = ? ORDER BY visited_on DESC, id DESC LIMIT 3000', [nickname]));
    }
  } else if (pathname === '/api/plans') {
    // 그날 누가 어디로 가기로 했는지
    const okDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(Date.parse(d));
    if (m === 'GET') {
      const day = str(url.searchParams.get('day'), 10);
      if (!okDay(day)) return send(res, 200, []);
      return send(res, 200, await all('SELECT restaurant_id, nickname FROM plans WHERE day = ? ORDER BY created_at, nickname', [day]));
    }
    if (m === 'POST' || m === 'DELETE') {
      const b = await readJson(req);
      const nickname = str(b.nickname, 20), day = str(b.day, 10);
      if (!nickname) throw new HttpError(400, '닉네임을 입력해 주세요.');
      if (!okDay(day)) throw new HttpError(400, '날짜가 올바르지 않습니다.');
      const gap = (Date.parse(day) - Date.now()) / 86400000;
      if (gap < -2 || gap > 14) throw new HttpError(400, '지금은 그 날짜로 알릴 수 없습니다.');
      if (m === 'POST') {
        const id = num(b.restaurant_id, { min: 1, int: true });
        if (id == null) throw new HttpError(400, '음식점을 골라 주세요.');
        await getRestaurant(id);
        await run('INSERT INTO plans (nickname, day, restaurant_id) VALUES (?, ?, ?) ON CONFLICT (nickname, day) DO UPDATE SET restaurant_id = excluded.restaurant_id, created_at = datetime(\'now\')', [nickname, day, id]);
        await run("DELETE FROM plans WHERE day < date('now', '-30 days')"); // 지난 약속은 치운다
      }
      else await run('DELETE FROM plans WHERE nickname = ? AND day = ?', [nickname, day]);
      return send(res, 200, await all('SELECT restaurant_id, nickname FROM plans WHERE day = ? ORDER BY created_at, nickname', [day]));
    }
  } else if (pathname === '/api/budgets') {
    if (m === 'GET') {
      const nickname = str(url.searchParams.get('nickname'), 20);
      if (!nickname) return send(res, 200, {});
      return send(res, 200, Object.fromEntries((await all('SELECT month, amount FROM budgets WHERE nickname = ?', [nickname])).map(r => [r.month, r.amount])));
    }
    if (m === 'POST') {
      const b = await readJson(req);
      const nickname = str(b.nickname, 20);
      const month = str(b.month, 7);
      const amount = num(b.amount, { min: 0, max: 10000000, int: true });
      if (!nickname) throw new HttpError(400, '닉네임을 입력해 주세요.');
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400, '달이 올바르지 않습니다.');
      if (amount == null) await run('DELETE FROM budgets WHERE nickname = ? AND month = ?', [nickname, month]);
      else await run('INSERT INTO budgets (nickname, month, amount) VALUES (?, ?, ?) ON CONFLICT (nickname, month) DO UPDATE SET amount = excluded.amount', [nickname, month, amount]);
      return send(res, 200, { ok: true });
    }
  } else if (pathname === '/api/dayoffs') {
    // 연차: 그날은 식대를 쓸 수 없다
    if (m === 'GET') {
      const nickname = str(url.searchParams.get('nickname'), 20);
      if (!nickname) return send(res, 200, {});
      return send(res, 200, Object.fromEntries((await all('SELECT day, kind FROM dayoffs WHERE nickname = ? ORDER BY day', [nickname])).map(r => [r.day, r.kind])));
    }
    if (m === 'POST' || m === 'DELETE') {
      const b = await readJson(req);
      const nickname = str(b.nickname, 20);
      const date = str(b.date, 10);
      if (!nickname) throw new HttpError(400, '닉네임을 입력해 주세요.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw new HttpError(400, '날짜가 올바르지 않습니다.');
      if (m === 'POST') {
        const kind = ['연차', '외근', '출장'].includes(b.kind) ? b.kind : '연차';
        await run('INSERT INTO dayoffs (nickname, day, kind) VALUES (?, ?, ?) ON CONFLICT (nickname, day) DO UPDATE SET kind = excluded.kind', [nickname, date, kind]);
      }
      else await run('DELETE FROM dayoffs WHERE nickname = ? AND day = ?', [nickname, date]);
      return send(res, 200, { ok: true });
    }
  } else if ((match = pathname.match(/^\/api\/restaurants\/(\d+)\/visits$/))) {
    const id = Number(match[1]);
    // 이 집에 누가 언제 다녀갔는지 (금액은 본인만 보므로 내보내지 않는다)
    if (m === 'GET') return send(res, 200, await all('SELECT nickname, visited_on FROM visits WHERE restaurant_id = ? ORDER BY visited_on DESC, id DESC LIMIT 400', [id]));
    if (m === 'POST' || m === 'DELETE') {
      await getRestaurant(id);
      const b = await readJson(req);
      const nickname = str(b.nickname, 20);
      const date = str(b.date, 10);
      if (!nickname) throw new HttpError(400, '닉네임을 입력해 주세요.');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw new HttpError(400, '날짜가 올바르지 않습니다.');
      if (Date.parse(date) > Date.now() + 36 * 3600 * 1000) throw new HttpError(400, '미래 날짜는 기록할 수 없습니다.');
      if (m === 'POST') {
        const amount = num(b.amount, { min: 0, max: 1000000, int: true });
        await run(`INSERT INTO visits (restaurant_id, nickname, visited_on, amount) VALUES (?, ?, ?, ?)
                   ON CONFLICT (restaurant_id, nickname, visited_on) WHERE sikdae_id IS NULL DO UPDATE SET amount = COALESCE(excluded.amount, amount)`, [id, nickname, date, amount]);
      }
      else await run('DELETE FROM visits WHERE restaurant_id = ? AND nickname = ? AND visited_on = ?', [id, nickname, date]);
      return send(res, 200, await getRestaurant(id));
    }
  } else if ((match = pathname.match(/^\/api\/reviews\/(\d+)$/))) {
    if (m === 'PUT') {
      const review = await get('SELECT * FROM reviews WHERE id = ?', [Number(match[1])]);
      if (!review) throw new HttpError(404, '평가를 찾을 수 없습니다.');
      const b = await readJson(req);
      if (str(b.nickname, 20) !== review.nickname) throw new HttpError(403, '본인이 쓴 평가만 고칠 수 있습니다.');
      const rating = num(b.rating, { min: 1, max: 5, int: true });
      if (!rating) throw new HttpError(400, '별점을 선택해 주세요.');
      await run('UPDATE reviews SET rating = ?, comment = ? WHERE id = ?', [rating, str(b.comment, 500), review.id]);
      return send(res, 200, await get('SELECT * FROM reviews WHERE id = ?', [review.id]));
    }
    if (m === 'DELETE') {
      const review = await get('SELECT * FROM reviews WHERE id = ?', [Number(match[1])]);
      if (!review) throw new HttpError(404, '평가를 찾을 수 없습니다.');
      const nickname = str((await readJson(req)).nickname, 20);
      if (nickname !== review.nickname) throw new HttpError(403, '본인이 쓴 평가만 지울 수 있습니다.');
      await run('DELETE FROM reviews WHERE id = ?', [review.id]);
      return send(res, 200, { ok: true });
    }
  } else {
    throw new HttpError(404, '없는 주소입니다.');
  }
  throw new HttpError(405, '지원하지 않는 요청입니다.');
}

function handleApi(req, res) {
  return route(req, res).catch(err => {
    if (res.headersSent) return res.end();
    if (err instanceof HttpError) return send(res, err.status, { error: err.message });
    console.error(err);
    send(res, 500, { error: '서버 오류가 발생했습니다.' });
  });
}

module.exports = { handleApi };
