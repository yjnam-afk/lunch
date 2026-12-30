'use strict';

// ══════════ 도구 ══════════
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const won = n => Number(n).toLocaleString('ko-KR') + '원';
const LS = {
  get(k, d) { try { const v = localStorage.getItem('lunch.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('lunch.' + k, JSON.stringify(v)); } catch { /* 저장 불가 환경 */ } },
};
const todayKey = () => new Date().toLocaleDateString('sv-SE');
// 사진은 카카오 이미지 서버가 알맞은 크기로 줄여 준다
// 사진 크기 줄이기: 네이버 사진은 네이버, 그 밖은 카카오 썸네일 서버를 쓴다
const thumb = (url, spec = 'C480x360') => (/pstatic\.net\//.test(url)
  ? `https://search.pstatic.net/common/?src=${encodeURIComponent(url)}&type=f${spec.replace(/^\D+/, '').replace('x', '_')}`
  : `https://img1.kakaocdn.net/cthumb/local/${spec}.fwebp.q70/?fname=${encodeURIComponent(url)}`);

window.imgFail = img => { if (img.dataset.o && !img.dataset.retried) { img.dataset.retried = '1'; img.src = img.dataset.o; } else img.remove(); };

const toastEl = $('#toast');
toastEl.setAttribute('popover', 'manual');
let toastTimer;
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('ok', /했습니다|됐습니다|되었습니다|지웠습니다|저장|등록/.test(msg) && !/못|실패|필요/.test(msg));
  try { toastEl.hidePopover(); } catch { /* 이미 닫힘 */ }
  toastEl.showPopover(); // 다시 열어 대화상자 위로 올린다
  if (/평가를 (등록|수정)|결제 내역 \d+건을 가져왔|닉네임을 '/.test(msg) && typeof rain === 'function') rain(['🎉', '✨', '🍚', '🍜', '🥘', '🍣', '😋']);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { try { toastEl.hidePopover(); } catch { /* 이미 닫힘 */ } }, 2600);
}

const pageSeed = Math.floor(Math.random() * 1e9); // 이번 방문의 무작위 씨앗
let pending = 0, lastBtn = null, busyBtn = null;
document.addEventListener('click', e => { lastBtn = e.target.closest('button'); setTimeout(() => { lastBtn = null; }, 0); }, true);
function busy(on) {
  pending += on ? 1 : -1;
  document.body.classList.toggle('busy', pending > 0);
  if (on && lastBtn && lastBtn.classList.contains('btn') && !busyBtn) { busyBtn = lastBtn; busyBtn.classList.add('loading'); }
  if (pending <= 0 && busyBtn) { busyBtn.classList.remove('loading'); busyBtn = null; }
}
async function api(method, url, body) {
  busy(true);
  try { return await apiCall(method, url, body); } finally { busy(false); }
}
async function apiCall(method, url, body) {
  for (let attempt = 0; ; attempt++) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const code = LS.get('passcode', '');
    if (code) headers['X-Passcode'] = encodeURIComponent(code);
    const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 401 && attempt < 3) {
      const input = prompt(attempt ? '입장 코드가 맞지 않습니다. 다시 입력해 주세요.' : '입장 코드를 입력해 주세요.');
      if (input == null) throw new Error('입장 코드가 필요합니다.');
      LS.set('passcode', input.trim());
      continue;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `요청에 실패했습니다 (${res.status})`);
    return data;
  }
}

// ══════════ 상태 ══════════
const params = new URLSearchParams(location.search);
const paramLoc = (params.get('loc') || '').split(',').map(Number);
// 점심을 먹을 날: 식권대장은 주말·공휴일에 쓰지 않으므로, 그런 날에는 다음 근무일 점심을 추천한다
function lunchDay() {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  for (let i = 0; i < 14; i++, d.setDate(d.getDate() + 1)) {
    const key = d.toLocaleDateString('sv-SE');
    if (d.getDay() !== 0 && d.getDay() !== 6 && !HOLIDAYS.has(key)) return { date: d, key, today: i === 0 };
  }
  return { date: new Date(), key: todayKey(), today: true };
}
const dayIndex = () => (params.has('day') ? Number(params.get('day')) % 7 : lunchDay().date.getDay());
const savedMood = LS.get('mood', null);
// 기본값: 1인 예산 1만원, 인원 3~4명 (한 번 바꾸면 다음에 들어와도 마지막 선택을 그대로 기억)
const DEFAULT_BUDGET = 10000, DEFAULT_PARTY = 4;
const savedParty = LS.get('party2', null);
const state = {
  restaurants: [],
  loaded: false,
  q: '',
  cats: new Set(),
  tags: new Set(),
  dish: null,                 // 추천 메뉴 칩으로 고른 메뉴 종류
  maxPrice: null,
  maxWalk: null,
  minRating: null,
  sort: 'rec',
  limit: 24,
  loc: paramLoc.length === 2 && paramLoc.every(Number.isFinite)
    ? { name: '지정 위치', lat: paramLoc[0], lng: paramLoc[1], source: 'geo', fixed: true }
    : LS.get('loc', null),    // { name, lat, lng, source: 'geo' | 'manual' }
  weather: null,
  weatherState: 'idle',       // idle | loading | ok | error | noloc
  cond: null,
  mood: params.get('mood') || (savedMood && savedMood.date === todayKey() ? savedMood.key : null), // 기분은 하루 동안만 기억
  budget: params.has('budget') ? Number(params.get('budget')) || null : LS.get('budget2', DEFAULT_BUDGET), // 1인 예산(원). 계속 기억
  party: params.has('party') ? Number(params.get('party')) || null
    : (savedParty ? savedParty.n : DEFAULT_PARTY),                                                        // 인원. 계속 기억
  shuffle: 0,
  ctx: null,
  detailId: null,
  editId: null,
  reviews: null,       // 열려 있는 음식점의 평가 목록
  editReview: null,    // 수정 중인 평가
  editExtraTags: [],
  importItems: null,
  visits: [],                          // 내 방문 기록 [{ restaurant_id, visited_on, amount }]
  dayoffs: {},                         // 식대를 못 쓰는 날 { '2026-12-24': '연차' | '외근' | '출장' }
  budgets: {},                         // 내가 직접 정한 달별 식대 { '2026-12': 200000 }
  logMonth: '',                        // 내 기록에서 보고 있는 달 'YYYY-MM'
  pref: params.get('pref') || LS.get('pref', 'mix'),         // 추천 방식: mix 골고루 | regular 단골 위주 | new 색다른 곳
  fVisit: '',
};

// ══════════ 방문 기록 ══════════
const visitInfo = new Map(); // 음식점 id → { count, last, dates:Set }
function indexVisits() {
  visitInfo.clear();
  for (const v of state.visits) {
    let info = visitInfo.get(v.restaurant_id);
    if (!info) visitInfo.set(v.restaurant_id, info = { count: 0, last: '', dates: new Set() });
    info.count++; info.dates.add(v.visited_on);
    if (v.visited_on > info.last) info.last = v.visited_on;
  }
}
const NEW_DAYS = 14;
const daysSince = date => Math.round((Date.parse(todayKey()) - Date.parse(date)) / 86400000);
const agoText = date => { const d = daysSince(date); return d <= 0 ? '오늘' : d === 1 ? '어제' : d < 7 ? `${d}일 전` : `${Math.floor(d / 7)}주 전`; };
const shortDate = date => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
function myName(ask) {
  let name = params.get('nick') || LS.get('nickname', '');
  if (!name && ask) {
    name = (prompt('닉네임을 정해 주세요. 평가와 방문 기록에 쓰입니다.') || '').trim().slice(0, 20);
    if (name) LS.set('nickname', name);
  }
  return name;
}
async function loadVisits() {
  const name = myName(false);
  try {
    [state.visits, state.dayoffs, state.budgets] = name ? await Promise.all([
      api('GET', '/api/visits?nickname=' + encodeURIComponent(name)),
      api('GET', '/api/dayoffs?nickname=' + encodeURIComponent(name)),
      api('GET', '/api/budgets?nickname=' + encodeURIComponent(name)),
    ]) : [[], {}, {}];
    if (Array.isArray(state.dayoffs)) state.dayoffs = Object.fromEntries(state.dayoffs.map(d => [d, '연차']));
  } catch (e) { state.visits = []; state.dayoffs = {}; state.budgets = {}; toast(e.message); }
  indexVisits();
  updateLogBtn();
  visitsLoaded = true;
  render();
  if ($('#dlgDetail').open && state.detailId) renderDetail(state.reviews);
}
const PREFS = [['mix', '골고루'], ['regular', '단골 위주'], ['new', '색다른 곳']];

// ══════════ 메뉴 종류 사전 ══════════
// 가게 이름·메뉴에서 "어떤 음식을 파는 집인지" 알아내고, 음식마다 성격(속성)을 붙인다.
// 추천은 이 속성에 날씨·요일·기분별 가중치를 곱해 계산한다.
const DISHES = [
  { key: '국밥', icon: '🍲', re: /국밥|곰탕|설렁탕|갈비탕|해장국|감자탕|뼈해장|뼈전골|순대국|육개장|삼계탕|추어탕|미역국|도가니|내장탕|선지/, attrs: ['국물', '따뜻한', '든든한', '해장', '한식'] },
  { key: '찌개', icon: '🥘', re: /찌개|전골|순두부|부대|청국장|짜글이/, attrs: ['국물', '따뜻한', '한식'] },
  { key: '칼국수', icon: '🍜', re: /칼국수|수제비|만두국|떡국|(?<!콩|막|비빔|쟁반|쌀)국수/, attrs: ['국물', '따뜻한', '면', '비 오는 날', '순한'] },
  { key: '냉면', icon: '🧊', re: /냉면|막국수|밀면|콩국수|메밀|소바|모밀|물회/, attrs: ['시원한', '면'] },
  { key: '짬뽕', icon: '🌶️', re: /짬뽕/, attrs: ['국물', '따뜻한', '매콤한', '면', '해장', '비 오는 날'] },
  { key: '중식', icon: '🥟', re: /짜장|탕수육|마파|볶음밥|중식|딤섬|훠궈|양꼬치/, attrs: ['든든한'] },
  { key: '마라', icon: '🔥', re: /마라(?!\s*(해쉬|클래식|버거|치킨|너겟|맛))(?![^,]*(버거|크리스피|치킨|피자))|마라(탕|샹궈|전골|훠궈)/, attrs: ['매콤한', '국물', '따뜻한'] },
  { key: '돈까스', icon: '🍛', re: /돈까스|돈가스|카츠|까스/, attrs: ['든든한'] },
  { key: '초밥', icon: '🍣', re: /초밥|스시|사시미|회덮밥|카이센|오마카세|참치회/, attrs: ['가벼운', '특별한 날'] },
  { key: '라멘·우동', icon: '🍥', re: /라멘|우동|라면|츠케멘/, attrs: ['국물', '따뜻한', '면', '순한'] },
  { key: '덮밥', icon: '🍚', re: /덮밥|규동|텐동|카레|커리|오므라이스|오무|솥밥|함박/, attrs: ['든든한', '빠른 식사'] },
  { key: '비빔밥', icon: '🥗', re: /비빔밥|돌솥|쌈밥|보리밥/, attrs: ['가벼운', '한식'] },
  { key: '쌀국수', icon: '🍲', re: /쌀국수|베트남|팟타이|분짜|태국|똠얌|포메인|포베이/, attrs: ['국물', '따뜻한', '면', '해장', '가벼운', '순한'] },
  { key: '파스타', icon: '🍝', re: /파스타|피자|리조또|스테이크|브런치|이탈리(?!안\s*비엠티)|비스트로|뇨끼/, attrs: ['특별한 날'] },
  { key: '버거', icon: '🍔', re: /버거|맥도날드|롯데리아|쉐이크쉑|맘스터치|KFC|프랭크/i, attrs: ['빠른 식사', '든든한'] },
  { key: '샐러드', icon: '🥗', re: /샐러드|포케|샐러디|그릭|요거트볼/, attrs: ['가벼운', '시원한'] },
  { key: '분식', icon: '🍢', re: /김밥|떡볶이|분식|순대(?!국)|튀김|라볶이|쫄면/, attrs: ['빠른 식사', '가성비'] },
  { key: '고기', icon: '🥩', re: /불고기|제육|갈비(?!탕)|삼겹|목살|(?<!물)고기|(?<!생선|고등어|갈치|삼치|임연수|조기|장어|오징어|황태|더덕|새우|가자미|꽁치|굴비|이면수)\s?구이|한우|육회|보쌈|족발|수육|곱창|막창|닭갈비|찜닭/, attrs: ['고기', '든든한', '한식'] },
  { key: '치킨', icon: '🍗', re: /치킨|통닭|닭강정/, attrs: ['고기', '든든한'] },
  { key: '매운 볶음', icon: '🌶️', re: /낙지\s*(삼겹\s*|새우\s*|차돌\s*)?(볶음|쌈밥|정식)|낙지(마을)?$|쭈꾸미|주꾸미|불닭|아구찜|닭발|오징어볶음|닭갈비|매운\s*(돼지)?(갈비찜|스지볶음)|불족발|불보쌈/, attrs: ['매콤한', '든든한'] },
  { key: '샌드위치', icon: '🥪', re: /샌드위치|토스트|베이글|써브웨이|서브웨이|핫도그|파니니/, attrs: ['빠른 식사', '가벼운'] },
  { key: '백반', icon: '🍱', re: /백반|정식|정찬|한식뷔페|뷔페|도시락|밥상|집밥|가정식/, attrs: ['든든한', '한식', '가성비', '순한'] },
  { key: '죽', icon: '🥣', re: /죽(?![가-힣])|본죽|죽집|죽이야기|(스프|수프)(?![가-힣])/, attrs: ['따뜻한', '가벼운', '해장', '순한'] },
  { key: '전', icon: '🥞', re: /파전|빈대떡|부침|전집|막걸리/, attrs: ['비 오는 날'] },
  { key: '세계 음식', icon: '🌮', re: /타코|부리또|멕시|인도|케밥|쿠바|탄두리/, attrs: ['특별한 날'] },
];
// 메뉴 이름이 '제육김밥', '불고기버거', '제육덮밥'처럼 음식 형태로 끝나면 그 형태(김밥·버거·덮밥)만 그 메뉴의 종류로 친다.
// (속재료인 제육·불고기 때문에 김밥집이 '고기' 집으로 잡히지 않게)
const DISH_FORM = /(김밥|버거|샌드위치|토스트|피자|파스타|샐러드|덮밥|볶음밥|비빔밥|라면|라멘|우동|국수|떡볶이|주먹밥|컵밥|도시락|파니니|베이글|타코|부리또|찌개|국밥|카레|커리|돈까스|돈가스|카츠)(\s*\(.*\))?(\s*(세트|단품|콤보|라지|레귤러))*\s*$/; // '치킨버거 세트'도 버거다
function dishHit(d, name) {
  if (!d.re.test(name)) return false;
  // '돈까스 정식', '함박스테이크 정식'은 백반이 아니라 그 음식이다
  if (d.key === '백반' && !/백반|정찬|뷔페|도시락|밥상|집밥|가정식/.test(name) && DISHES.some(x => x !== d && x.re.test(name))) return false;
  const f = name.match(DISH_FORM);
  if (!f || d.re.test(f[1])) return true;
  return !DISHES.some(x => x.re.test(f[1]));
}
// 이 집을 "○○ 먹으러 가는 집"이라고 말해도 되는지: 가게 이름에 그 음식이 있거나, 메뉴의 5분의 1 이상이 그 음식일 때만
const claimable = r => !!(r._best && r._primary.has(r._best.key));
const SOLO_DISHES = ['국밥', '칼국수', '냉면', '짬뽕', '돈까스', '라멘·우동', '덮밥', '비빔밥', '쌀국수', '버거', '샐러드', '분식', '샌드위치', '백반', '죽'];
const SHARE_DISHES = ['찌개', '중식', '마라', '파스타', '고기', '치킨', '매운 볶음', '전', '초밥', '세계 음식'];
for (const d of DISHES) {
  if (SOLO_DISHES.includes(d.key)) d.attrs.push('혼밥');
  if (SHARE_DISHES.includes(d.key)) d.attrs.push('여럿이');
}
const dishByKey = Object.fromEntries(DISHES.map(d => [d.key, d]));
// 여럿이 시켜야 하는 메뉴 (혼자일 때는 추천 메뉴에서 뺀다)
// 식사가 아닌 곁들임 메뉴: 메뉴 종류 판단과 '오늘 먹을 메뉴'에서 뺀다
const SIDE_ITEM = /껍데기|계란찜|공깃밥|누룽지$|케이크|케익|쿠키|마카롱|푸딩|빙수|와플|타르트|젤라또|요거트|티라미수|크로플|도넛|도너츠|식혜|수정과|후식|선데이|맥플러리|소프트콘|스콘|머핀|붕어빵|호떡|십원빵|파이$|[가-힣]차$|곁들임|미니|라떼|아메리카노|커피|에이드|스무디|주스|쉐이크|밀크티|꽃빵|해쉬|해시브라운|감자튀김|후렌치|프렌치프라이|치즈스틱|너겟|사이드|토핑|추가|사리$|공기밥|소스|음료|콜라|사이다|맥주|소주|하이볼|디저트|아이스크림|\(\d+\s*(개|pcs|조각|p)\)/i;
const SHARE_ITEM = /[2-9]\s*인|\((중|대|특대|中|大)\)|한\s*마리|반\s*마리|세트|모둠|모듬|전골|플래터/;

// 화면에 보이는 태그 (직접 달 수도 있다)
const VOCAB = ['국물', '따뜻한', '시원한', '매콤한', '든든한', '가벼운', '면', '고기', '해장', '빠른 식사', '가성비', '특별한 날', '비 오는 날', '혼밥', '여럿이', '단체'];
const HIDDEN_ATTRS = new Set(['한식']);
const NOT_MENU = /콜라|사이다|보리차|음료|생수|공기밥|현미밥|변경|추가|환타|스프라이트|탄산|맥주|소주|쿠폰|\d원권|사리$|^\s*[▼▽■□◆◇★☆※●○=\-~*]|영업시간|단체예약|OPEN\b/; // 메뉴판 구분선·안내 문구도 메뉴가 아니다
const splitList = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);

function decorate(r) {
  // 이름 앞의 [점심전용] 같은 머리말은 배지로 뺀다
  const head = r.name.match(/^\s*\[([^\]]+)\]\s*/);
  r._badge = head && !/^h.?kitchen$/i.test(head[1].trim()) ? head[1] : ''; // [h'kitchen]은 이름에서만 떼고 딱지로는 보여 주지 않는다
  r._new = !!r.added_on && daysSince(r.added_on) < NEW_DAYS; // 새로 들어온 지 2주 안
  r._name = (head ? r.name.slice(head[0].length) : r.name).trim() || r.name;
  // 식권대장 분류가 틀린 곳 바로잡기: 버거·치킨 가게가 '카페/디저트'로 들어와 있는 경우 (KFC, 바스버거 등)
  if (/카페|디저트/.test(r.category) && /버거|KFC|맥도날드|롯데리아|버거킹|맘스터치|치킨/i.test(r.name)) r.category = '프랜차이즈';
  // '프랜차이즈'는 음식 종류가 아니라서 카페·한식·중식이 한데 섞인다: 이름으로 실제 음식 종류에 넣는다. 못 알아본 곳만 프랜차이즈로 남는다.
  if (r.category === '프랜차이즈') {
    const n = r._name;
    r.category = /^(CU|GS25|세븐일레븐|이마트24)/i.test(n) ? '편의점/마트'
      : /스타벅스|커피|카페|바나프레소|백미당|파스쿠찌|할리스|투썸|이디야|폴바셋|빽다방|메가MGC|컴포즈|매머드|레자미오네뜨|멜로드|비첸향|프레시크레딧|베이커리|도넛|케이크|샌드위치/i.test(n) ? '카페/디저트'
      : /버거|KFC|맥도날드|롯데리아|버거킹|맘스터치|써브웨이|피자/i.test(n) ? '양식'
      : /^도원|반점|짬뽕|마라/.test(n) ? '중식'
      : /마키|스시|초밥|카츠|돈까스|라멘|우동|소바/.test(n) ? '일식'
      : /치킨|가야|순옥이네|갈비|국밥|한우|밥상|김밥|족발|보쌈/.test(n) ? '한식'
      : '프랜차이즈';
  }
  // 식권대장에 분류가 엉뚱하게 올라온 곳: 이름으로 분명한 것만 바로잡는다 (우온정칼국수가 '아시안음식', 무탄이 '양식' 등)
  if (/칼국수|국밥|찌개|백반|곰탕|설렁탕|순대/.test(r.name) && !/한식|분식/.test(r.category)) r.category = '한식';
  else if (/^무탄/.test(r._name)) r.category = '중식';
  else if (/^쿠차라/.test(r._name)) r.category = '양식';       // 멕시칸 (다른 타코집과 같은 분류로)
  else if (/^그린파이브/.test(r._name)) r.category = '카페/디저트'; // 주스 가게

  let items = [];
  try { items = (JSON.parse(r.menu_json || '[]') || []).map(m => ({ n: m.n, p: m.p, i: m.i || '', r: !!m.r })); } catch { /* 형식 오류 */ }
  if (!items.length) items = splitList(r.menus).map(n => ({ n, p: null }));
  const food = items.filter(m => !NOT_MENU.test(m.n));
  r._items = food.length ? food : items;
  r._menus = r._items.slice(0, 6).map(m => m.n);

  // 곁들임 표시: 이름으로 알 수 있는 것 + 그 집 식사 메뉴의 절반 값도 안 되는 것(라멘집의 4,900원 미니 덮밥 등)
  const pricedAsc = r._items.map(m => m.p).filter(Boolean).sort((a, b) => a - b);
  const p75 = pricedAsc.length >= 4 ? pricedAsc[Math.floor(pricedAsc.length * 0.75)] : 0;
  for (const m of r._items) {
    m.side = SIDE_ITEM.test(m.n)
      || (p75 >= 9000 && m.p > 0 && m.p <= p75 * 0.5 && !/김밥|샌드위치|토스트|버거|주먹밥|샐러드|컵밥|도시락/.test(m.n));
    if (m.r && !SIDE_ITEM.test(m.n)) m.side = false; // 가게가 대표로 건 메뉴는 싸다는 이유만으로 곁들임 취급하지 않는다
  }
  // 카페는 음료·디저트가 본업이다: 곁들임으로 치지 않고 메뉴판 순서 그대로 둔다 (카페의 대표 메뉴가 '어묵탕'이 되지 않게)
  const cafe = /카페|디저트/.test(r.category) || /스타벅스|커피|카페|투썸|이디야|폴바셋|할리스|빽다방|메가MGC|컴포즈|바나프레소/i.test(r.name);
  if (cafe && r._items.filter(m => m.side).length > r._items.length / 2) for (const m of r._items) m.side = false;
  const mainItems = r._items.filter(m => !m.side);
  if (mainItems.length) r._items = [...mainItems, ...r._items.filter(m => m.side)]; // 식사 메뉴를 앞에
  r._menus = r._items.slice(0, 6).map(m => m.n);
  // 대표 메뉴: 가게 이름에 들어 있는 음식(○○국밥집의 국밥)이 있으면 그것, 없으면 메뉴판 맨 앞의 식사 메뉴
  const nameDish = DISHES.filter(d => d.re.test(r._name));
  // 1) 가게가 네이버에 '대표'로 건 메뉴 (여럿이면 점심값인 것 먼저) 2) 가게 이름의 음식 3) 점심특선·점심값인 식사 메뉴 4) 메뉴판 맨 앞
  {
    const mains = mainItems.length ? mainItems : r._items;
    const lunchy = m => /점심|런치/.test(m.n) || (m.p > 0 && m.p <= DAILY * 1.5);
    const repr = mains.filter(m => m.r);
    r._sig = repr.find(lunchy) || repr[0]
      || mains.find(m => nameDish.some(d => d.re.test(m.n)))
      || mains.find(m => /점심|런치/.test(m.n)) || (mains[0] && mains[0].p > DAILY * 2 && mains.find(lunchy))
      || r._items[0] || null;
    r._sigRepr = !!(r._sig && r._sig.r);
  }
  const dishSrc = mainItems.length ? mainItems : r._items;
  const text = `${r._name} ${dishSrc.map(m => m.n).join(' ')} ${r.category}`;
  r._dishes = DISHES.filter(d => d.re.test(r._name) || d.re.test(r.category) || dishSrc.some(m => dishHit(d, m.n)));
  const mainsForShare = mainItems.length ? mainItems : r._items;
  // 이 집의 주력 메뉴: 가게 이름에 있는 음식, 또는 메뉴에서 차지하는 몫이 가장 큰 축에 드는 음식
  {
    const share = new Map(r._dishes.map(d => [d.key, mainsForShare.length ? mainsForShare.filter(m => dishHit(d, m.n)).length / mainsForShare.length : 0]));
    const inName = r._dishes.filter(d => d.re.test(r._name)).map(d => d.key);
    const top = Math.max(0, ...share.values());
    r._primary = new Set(r._dishes.filter(d => inName.includes(d.key)
      || (!mainsForShare.length && d.re.test(r.category))
      || (share.get(d.key) >= 0.2 && share.get(d.key) >= top * 0.6
        // 가게 이름이 음식을 말하는 집(○○버거)은 그 음식이 주력이다: 다른 음식은 메뉴에서 이름의 음식만큼은 차지해야 주력으로 친다
        && (!inName.length || (share.get(d.key) >= 0.4 && share.get(d.key) >= Math.max(...inName.map(k => share.get(k)))))
        // 고기·치킨은 여러 요리의 재료 이름으로도 흔하다: 메뉴의 40% 이상일 때만, 고기는 중식·일식·양식 집이 아닐 때만
        && (!['고기', '치킨'].includes(d.key) || (share.get(d.key) >= 0.4 && !(d.key === '고기' && /중식|일식|양식|아시안/.test(r.category)))))).map(d => d.key));
  }
  // 메뉴만으로 주력을 가릴 수 없으면 분류가 말하는 음식(중식집의 중식)까지만 인정한다
  if (!r._primary.size) for (const d of r._dishes) if (d.re.test(r.category)) r._primary.add(d.key);
  r._strength = new Map(r._dishes.map(d => {
    if (d.re.test(r._name) || !mainsForShare.length) return [d.key, 1];
    const share = mainsForShare.filter(m => dishHit(d, m.n)).length / mainsForShare.length;
    // 메뉴판 맨 앞에 있다는 것만으로 그 집의 주력이라고 보지 않는다 (조금만 더 쳐 준다)
    return [d.key, Math.max(dishHit(d, mainsForShare[0].n) ? 0.6 : 0.3, Math.min(1, 0.3 + share * 2.3))];
  }));
  r._manual = splitList(r.tags);
  const attrs = new Set(r._dishes.flatMap(d => d.attrs));
  if (/한식/.test(r.category)) attrs.add('한식');
  if (r.price != null && r.price <= 9000) attrs.add('가성비');
  for (const t of r._manual) attrs.add(t);
  r._attrs = attrs;
  r._auto = [...attrs].filter(t => !r._manual.includes(t) && !HIDDEN_ATTRS.has(t));
  r._tags = new Set([...r._manual, ...r._auto]);
  r._photos = String(r.photos || r.image || '').split(/\s+/).filter(Boolean);
  // 점심 추천 대상인지: 분류가 카페·편의점이거나, 이름이 커피·편의점 체인이거나, 메뉴 절반 넘게가 음료·디저트면 뺀다
  const DRINK = /아메리카노|라떼|커피|에스프레소|카푸치노|마키아또|프라푸치노|콜드 ?브루|스무디|에이드|주스|쥬스|밀크티|프라페|아이스크림|케이크|케익|마카롱|도넛|빙수/;
  r._lunch = !/카페|디저트|편의점|마트|베이커리/.test(r.category)
    && !/^test[_\s]/i.test(r.name) // 시험용으로 넣은 항목
    && !/스타벅스|커피|coffee|파스쿠찌|투썸|이디야|할리스|폴 ?바셋|공차|빽다방|컴포즈|메가MGC|바나프레소|^CU\b|GS25|세븐일레븐|이마트24/i.test(r.name)
    && !(r._items.length >= 3 && r._items.filter(m => DRINK.test(m.n)).length / r._items.length > 0.5);
  r._hay = [r.name, r.category, r.address, r._items.map(m => m.n).join(' '), [...r._tags].join(' '), r._dishes.map(d => d.key).join(' '), r.memo].join(' ').toLowerCase();
  return r;
}

// ══════════ 거리 ══════════
function walkOf(r) {
  if (r.walk_min != null) return r.walk_min;
  const loc = state.loc;
  if (!loc || loc.source !== 'geo' || r.lat == null || r.lng == null) return null;
  const rad = d => d * Math.PI / 180;
  const dLat = rad(r.lat - loc.lat), dLng = rad(r.lng - loc.lng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(loc.lat)) * Math.cos(rad(r.lat)) * Math.sin(dLng / 2) ** 2;
  const meters = 6371000 * 2 * Math.asin(Math.sqrt(a));
  const min = Math.ceil(meters * 1.3 / 75); // 직선거리 보정 1.3배, 분당 75m
  return min > 180 ? null : Math.max(1, min);
}

// ══════════ 날씨 ══════════
const WMO = [
  [0, '맑음', '☀️'], [1, '대체로 맑음', '🌤️'], [2, '구름 조금', '⛅'], [3, '흐림', '☁️'],
  [48, '안개', '🌫️'], [57, '이슬비', '🌦️'], [67, '비', '🌧️'], [77, '눈', '❄️'],
  [82, '소나기', '🌧️'], [86, '눈', '❄️'], [99, '뇌우', '⛈️'],
];
const wmo = code => WMO.find(([max]) => code <= max) || [code, '날씨', '🌡️'];

function analyze(w) {
  const c = w.code;
  const snow = (c >= 71 && c <= 77) || c === 85 || c === 86;
  const rain = !snow && ((c >= 51 && c <= 67) || (c >= 80 && c <= 82) || c >= 95 || w.precip > 0.2);
  const cold = w.feels <= 5;
  const chilly = !cold && w.feels <= 12;
  const hot = w.feels >= 28;
  const dust = (w.pm10 ?? 0) > 80 || (w.pm25 ?? 0) > 35;
  const nice = !rain && !snow && !dust && !cold && !chilly && !hot && c <= 2;
  const mood = snow ? 'snow' : rain ? 'rain' : hot ? 'hot' : cold ? 'cold' : dust ? 'dust' : c <= 1 ? 'sunny' : 'cloudy';
  return { snow, rain, cold, chilly, hot, dust, nice, mood };
}

async function loadWeather() {
  const loc = state.loc;
  if (!loc) { state.weatherState = 'noloc'; state.weather = state.cond = null; return render(); }
  state.weatherState = 'loading';
  renderHero();
  const json = async url => { const r = await fetch(url); if (!r.ok) throw new Error(r.status); return r.json(); };
  const p = `latitude=${loc.lat}&longitude=${loc.lng}`;
  try {
    const [w, air] = await Promise.all([
      json(`https://api.open-meteo.com/v1/forecast?${p}&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m&daily=weather_code,temperature_2m_max,apparent_temperature_max,precipitation_sum&forecast_days=14&timezone=auto`),
      json(`https://air-quality-api.open-meteo.com/v1/air-quality?${p}&current=pm10,pm2_5`).catch(() => null),
    ]);
    state.weather = {
      temp: w.current.temperature_2m,
      feels: w.current.apparent_temperature,
      precip: w.current.precipitation ?? 0,
      code: w.current.weather_code,
      pm10: air?.current?.pm10 ?? null,
      pm25: air?.current?.pm2_5 ?? null,
    };
    // 주말·공휴일에는 다음 근무일 점심을 추천하므로 그날 예보(낮 최고 기준)를 쓴다
    const ld = lunchDay(), di = ld.today || !w.daily ? -1 : w.daily.time.indexOf(ld.key);
    if (di >= 0) state.weather = {
      temp: w.daily.temperature_2m_max[di], feels: w.daily.apparent_temperature_max[di],
      precip: (w.daily.precipitation_sum[di] ?? 0) / 8, code: w.daily.weather_code[di], pm10: null, pm25: null, forecast: true,
    };
    state.cond = analyze(state.weather);
    state.weatherState = 'ok';
  } catch {
    state.weather = state.cond = null;
    state.weatherState = 'error';
  }
  intro();
  render();
}

function locateByGeo() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation || !window.isSecureContext) {
      return reject(new Error('이 주소(http)에서는 브라우저가 위치 사용을 막습니다. 지역 이름으로 설정해 주세요.'));
    }
    navigator.geolocation.getCurrentPosition(
      pos => resolve({ name: '현재 위치', lat: +pos.coords.latitude.toFixed(4), lng: +pos.coords.longitude.toFixed(4), source: 'geo' }),
      err => reject(new Error(err.code === 1 ? '위치 권한이 거부되었습니다. 지역 이름으로 설정해 주세요.' : '현재 위치를 가져오지 못했습니다.')),
      { timeout: 8000, maximumAge: 10 * 60 * 1000 },
    );
  });
}

function setLoc(loc) {
  state.loc = loc;
  if (!loc.fixed) LS.set('loc', loc);
  return loadWeather();
}

// ══════════ 추천: 날씨 × 요일 × 기분 ══════════
const DAYS = [
  { name: '일요일', theme: '가볍고 간단하게', w: { '가벼운': 1, '빠른 식사': 1 } },
  // 요일마다 메뉴를 정해 두지 않는다 (월요일이라고 한식, 수요일이라고 면일 이유가 없다). 금요일만 조금 특별한 곳을 살짝 올린다.
  { name: '월요일', theme: '', w: {} },
  { name: '화요일', theme: '', w: {} },
  { name: '수요일', theme: '', w: {} },
  { name: '목요일', theme: '', w: {} },
  { name: '금요일', theme: '금요일엔 조금 특별하게', w: { '특별한 날': 1.2 } },
  { name: '토요일', theme: '가볍고 간단하게', w: { '가벼운': 1, '빠른 식사': 1 } },
];

const MOODS = [
  { key: 'hearty', icon: '💪', label: '든든하게', reason: '든든하게', w: { '든든한': 3, '고기': 1.5, '가벼운': -2 } },
  { key: 'light', icon: '🥗', label: '가볍게', reason: '가볍게', w: { '가벼운': 3.2, '든든한': -1.5 } },
  { key: 'spicy', icon: '🌶️', label: '매콤하게', reason: '매콤하게 푸는 날', w: { '매콤한': 3.8 } },
  { key: 'soup', icon: '🍲', label: '국물이 당겨', reason: '국물이 당기는 날', w: { '국물': 3.6, '따뜻한': 0.8 } },
  { key: 'noodle', icon: '🍜', label: '면이 당겨', reason: '면이 당기는 날', w: { '면': 3.8 } },
  { key: 'hangover', icon: '🥴', label: '해장', reason: '속 풀리는 메뉴', w: { '해장': 3.8, '국물': 1.5, '특별한 날': -1 } },
  { key: 'mild', icon: '🍵', label: '속 편하게', reason: '속 편한 메뉴', w: { '순한': 3.8, '따뜻한': 0.8, '매콤한': -3.5 } },
  { key: 'treat', icon: '🎉', label: '기분 내고 싶어', reason: '기분 내는 날', w: { '특별한 날': 3.5, '가성비': -1 }, noPrice: true },
  { key: 'busy', icon: '⏰', label: '바빠요', reason: '빨리 먹기 좋음', w: { '빠른 식사': 3.2 }, near: 2.2 },
];
const moodByKey = Object.fromEntries(MOODS.map(m => [m.key, m]));

const BUDGETS = [[null, '상관없음'], [8000, '8천원'], [10000, '1만원'], [12000, '1.2만원'], [15000, '1.5만원'], [20000, '2만원']];
const PARTIES = [
  { n: null, label: '상관없음', w: {} },
  { n: 1, label: '혼자', reason: '혼밥하기 좋음', w: { '혼밥': 2.6, '여럿이': -2.6, '단체': -1 } },
  { n: 2, label: '2명', reason: '둘이 먹기 좋음', w: { '여럿이': 0.4 } },
  { n: 4, label: '3~4명', reason: '여럿이 나눠 먹기 좋음', w: { '여럿이': 2.2, '단체': 1.2, '빠른 식사': -0.6 } },
  { n: 6, label: '5명 이상', reason: '단체로 가기 좋음', w: { '여럿이': 2.6, '단체': 3.6, '혼밥': -1.4, '빠른 식사': -1 } },
];
const budgetLabel = b => (BUDGETS.find(x => x[0] === b) || [b, won(b)])[1];

// 지금 상황(날씨·요일·기분)을 "속성별 가중치"로 바꾼다
function buildContext() {
  const weights = new Map(); // 속성 → [{ w, label }]
  let src = 'weather'; // 이 가중치가 어디서 왔는지 (헤드라인 문구를 고를 때 쓴다)
  const add = (attr, w, label) => { if (!weights.has(attr)) weights.set(attr, []); weights.get(attr).push({ w, label, src }); };
  const ctx = { weights, free: 6, rate: 0.12, cheap: false, random: 1, noPrice: false, phrase: '오늘 점심은', day: DAYS[dayIndex()], mood: moodByKey[state.mood] || null };
  const c = state.cond;

  if (c) {
    if (c.rain || c.snow) {
      const label = c.snow ? '눈 오는 날' : '비 오는 날';
      add('비 오는 날', 2.2, `${label} 생각나는 메뉴`); add('국물', 1.6, `${label}엔 국물`); add('따뜻한', 0.8, null);
      ctx.free = 3; ctx.rate = 0.3;
      ctx.phrase = c.snow ? '눈 오는 날엔' : '비 오는 날엔';
    }
    if (c.cold) { add('국물', 2, '추운 날엔 뜨끈하게'); add('따뜻한', 1.4, '추운 날엔 뜨끈하게'); add('시원한', -2.5, null); if (!c.rain && !c.snow) ctx.phrase = '추운 날엔'; }
    if (c.chilly) { add('국물', 1, '쌀쌀한 날엔 따뜻하게'); add('따뜻한', 0.9, '쌀쌀한 날엔 따뜻하게'); add('시원한', -1, null); if (!c.rain && !c.snow) ctx.phrase = '쌀쌀한 날엔'; }
    if (c.hot) {
      add('시원한', 2.6, '더운 날엔 시원하게'); add('가벼운', 1, '더운 날엔 가볍게'); add('국물', -1.5, null); add('따뜻한', -1, null);
      ctx.free = 5; ctx.rate = 0.18;
      if (!c.rain) ctx.phrase = '더운 날엔';
    }
    if (c.dust) { ctx.free = Math.min(ctx.free, 4); ctx.rate = Math.max(ctx.rate, 0.22); if (!c.rain && !c.snow && !c.cold && !c.hot) ctx.phrase = '미세먼지 나쁜 날엔'; }
    if (c.nice) { ctx.free = 10; ctx.rate = 0.08; ctx.phrase = '날씨 좋은 날엔'; }
  }
  src = 'day';
  for (const [attr, w] of Object.entries(ctx.day.w)) add(attr, w, ctx.day.theme);
  src = 'mood';
  if (ctx.mood) {
    for (const [attr, w] of Object.entries(ctx.mood.w)) add(attr, w, ctx.mood.reason || null);
    if (ctx.mood.near) ctx.rate *= ctx.mood.near;
    if (ctx.mood.cheap) ctx.cheap = true;
    if (ctx.mood.random) ctx.random = ctx.mood.random;
    if (ctx.mood.noPrice) ctx.noPrice = true;
  }
  ctx.party = PARTIES.find(p => p.n === state.party && p.n != null) || null;
  src = 'party'; // 인원 때문에 붙은 점수를 '기분에 맞음'으로 세지 않는다
  if (ctx.party) for (const [attr, w] of Object.entries(ctx.party.w)) add(attr, w, w > 0 ? ctx.party.reason : null);
  ctx.budget = state.budget || null;
  ctx.pref = state.pref;
  ctx.shown = shownPenalty;
  // 내가 지금까지 먹어 본 메뉴 종류 (색다른 곳 추천에 쓴다)
  ctx.eaten = new Map();
  for (const [id, info] of visitInfo) {
    const r = state.restaurants.find(x => x.id === id);
    if (r) for (const d of r._dishes) ctx.eaten.set(d.key, (ctx.eaten.get(d.key) || 0) + info.count);
  }
  return ctx;
}

// 헤드라인 앞머리: 이 메뉴가 뽑힌 가장 큰 이유에 맞춘다 (날씨와 상관없는 메뉴에 '추운 날엔'을 붙이지 않는다)
const MOOD_ADVERB = { hearty: '든든하게', light: '가볍게', spicy: '매콤하게', hangover: '속 편하게', treat: '기분 내서', busy: '빠르게', save: '알뜰하게' };
function phraseFor(attrs, ctx) {
  const weather = ctx.phrase !== '오늘 점심은';
  // 기분을 골랐으면 날씨와 기분을 함께 말한다: "추운 날, 든든하게"
  const adv = ctx.mood && MOOD_ADVERB[ctx.mood.key];
  if (adv) return weather ? `${ctx.phrase.replace(/엔$/, '')}, ${adv}` : `오늘은 ${adv}`;
  const sum = { weather: 0, day: 0, mood: 0 };
  for (const a of attrs || []) for (const { w, src } of ctx.weights.get(a) || []) sum[src] += w;
  if (weather && sum.weather > 0.5) return ctx.phrase;
  if (sum.day > 0.5) return ctx.day.name + '엔';
  return '오늘 점심은';
}

// ══════════ 히어로 문구 ══════════
// 윗줄(상황): 날씨×기분 조합 → 기분 → 날씨 → 요일 순으로 가장 구체적인 것을 쓴다. 날마다, '다른 추천'마다 바뀐다.
const COPY_COMBO = {
  'cold+hearty': ['추위엔 역시 밥심이죠', '춥고 배고픈 건 못 참지', '체감 {t}°, 속부터 든든하게 채울 시간', '추울수록 든든하게, 그게 겨울의 법칙', '배가 든든해야 추위도 덜 탄다'],
  'cold+light': ['춥지만 무겁게 먹긴 싫은 날', '따뜻하되 가볍게, 욕심 많은 점심', '몸은 녹이고 속은 편하게', '체감 {t}°, 그래도 과식은 사양'],
  'cold+spicy': ['추위도 스트레스도 맵게 날려 버리기', '체감 {t}°, 매운맛으로 체온 올리기', '콧물 나게 매운 게 당기는 추위', '오늘의 난방은 캡사이신'],
  'cold+soup': ['체감 {t}°, 국물 말고는 답이 없다', '추운 날 국물은 반칙이지', '얼어붙은 속을 국물로 녹이기'], 'cold+noodle': ['추운 날엔 김 나는 면 한 그릇', '체감 {t}°엔 뜨끈한 국물 면'], 'cold+mild': ['춥고 속도 예민한 날엔 따끈하고 순하게'],
  'rain+soup': ['빗소리엔 역시 국물', '비 오는 날 국물은 못 참지'], 'rain+noodle': ['비 오는 날은 면 요리가 진리', '빗소리 들으며 후루룩'], 'hot+noodle': ['더운 날엔 시원한 면이 최고', '땀 나는 날의 면치기'],
  'cold+hangover': ['춥고 속 쓰린 날엔 국물이 약', '어제의 나를 뜨끈하게 용서하는 한 끼', '해장도 하고 몸도 녹이고', '체감 {t}°에 숙취까지, 국물이 시급하다'],
  'cold+treat': ['추운 날일수록 맛있는 걸 먹어야죠', '체감 {t}°를 뚫고 갈 만한 한 끼', '추위를 견딘 나에게 주는 상', '이 날씨에 나왔으면 제대로 먹어야지'],
  'cold+busy': ['춥고 바쁜 날, 가까운 데서 뜨끈하게', '멀리 갈 시간도, 추위에 떨 여유도 없다', '후딱 먹고 따뜻한 자리로 복귀'],
  'cold+save': ['춥다고 지갑까지 얼 순 없으니까', '가볍게 쓰고 따뜻하게 먹는 법', '난방비도 오르는데 점심은 알뜰하게'],
  'chilly+hearty': ['쌀쌀한 날엔 든든하게 채워야죠', '바람 찬 날의 밥심'], 'chilly+spicy': ['쌀쌀한 날엔 칼칼한 게 당긴다'], 'chilly+hangover': ['쌀쌀한 날의 해장은 국물로'],
  'rain+hearty': ['비 오는 날엔 든든한 게 최고', '빗소리 들으며 든든하게 한 끼', '축축한 날엔 배라도 든든해야'],
  'rain+light': ['비 오는 날, 속은 가볍게'], 'rain+spicy': ['빗소리엔 얼큰한 게 당기는 법', '꿉꿉한 기분은 매운맛으로 리셋'],
  'rain+hangover': ['비 오고 속 쓰린 날의 구원', '빗소리와 해장국의 조합'], 'rain+busy': ['우산 쓰고 멀리 갈 시간 없는 날', '비 맞기 전에 가까운 데서 해결'],
  'rain+treat': ['비 오는 날의 작은 사치', '비 온다고 기분까지 처질 순 없지'], 'rain+save': ['비 오는 날도 알뜰하게'],
  'hot+hearty': ['더워도 밥심은 포기 못 하지', '여름을 버티는 건 결국 든든한 한 끼'], 'hot+light': ['더운 날엔 가볍고 시원하게', '체감 {t}°, 무거운 건 사양'],
  'hot+spicy': ['이열치열, 땀 빼고 개운하게', '더위는 매운맛으로 이긴다'], 'hot+hangover': ['덥고 속 쓰린 날엔 시원하게 풀기'],
  'hot+busy': ['더운데 줄 서긴 싫은 날', '땀 나기 전에 후딱 먹고 복귀'], 'hot+treat': ['더위에 지친 나에게 주는 보상'], 'hot+save': ['더운 날도 알뜰하게, 시원하게'],
};
const COPY_MOOD = {
  soup: ['국물 없인 밥이 안 넘어가는 날', '숟가락부터 드는 점심', '후루룩 말고 호로록, 국물이 주인공', '뜨끈한 국물 한 모금이 간절한 날', '밥 말아 먹을 국물을 찾아서'],
  noodle: ['오늘은 밥보다 면', '후루룩 소리 내며 먹고 싶은 날', '면치기 한 번 하고 가야지', '탄수화물은 면으로 채우는 날', '젓가락으로 돌돌 말고 싶은 기분'],
  mild: ['속이 조용히 쉬고 싶다는 날', '자극 없이 순하게 한 끼', '위에게 휴가를 주는 점심', '맵고 짠 건 내일로 미루기', '부담 없이 술술 넘어가는 한 끼'],
  hearty: ['오후를 버틸 밥심이 필요한 날', '든든해야 일도 되는 법', '오늘은 배부르게 먹어도 되는 날', '점심을 대충 때우면 세 시에 후회한다', '밥심으로 굴러가는 직장인'],
  light: ['속은 가볍게, 오후는 가뿐하게', '졸리지 않을 만큼만 먹고 싶은 날', '식곤증 없는 오후를 위하여', '가볍게 먹고 가볍게 일하기', '오늘은 위에게 휴식을'],
  spicy: ['스트레스는 매운맛으로 태우는 날', '오늘은 땀 좀 흘려야 풀린다', '할 말은 많지만 일단 맵게 먹자', '화나는 일엔 캡사이신이 답', '맵게 먹고 개운하게 잊기'],
  hangover: ['어제의 나를 용서하는 한 끼', '속이 먼저 살려 달라는 날', '다시는 안 마신다던 그 다음 날', '해장은 과학입니다', '국물 한 숟갈에 정신이 돌아온다'],
  treat: ['오늘은 좀 써도 되는 날', '기분 내는 데 이유는 필요 없지', '열심히 번 돈, 맛있는 데 쓰자', '오늘의 나는 대접받을 자격이 있다', '점심 한 끼로 기분 전환'],
  busy: ['고민할 시간도 아까운 날', '빨리 먹고 빨리 복귀하는 날', '회의와 회의 사이, 15분의 점심', '바빠도 굶지는 말자', '주문부터 식사까지 속전속결'],
  save: ['지갑은 지키고 배는 채우기', '월급날까지 버티는 한 끼', '아낀 점심값이 모여 주말이 된다', '싸고 맛있으면 그게 맛집', '가성비로 승부하는 날'],
};
const COPY_WEATHER = {
  cold: ['체감 {t}°, 손끝까지 시린 날', '입김 나오는 점심시간', '패딩으로도 안 되는 추위엔', '코끝 빨개지는 날의 점심', '체감 {t}°, 김 나는 한 그릇이 간절하다', '칼바람 뚫고 갈 가치가 있는 곳'],
  chilly: ['바람이 제법 찬 오늘', '으슬으슬한 날엔 따뜻한 한 끼', '겉옷 여미게 되는 날씨엔', '따뜻한 게 슬슬 당기는 계절'],
  rain: ['빗소리 들리는 점심', '우산 쓰고 멀리 가긴 싫은 날', '비 오는 날엔 이런 게 당기죠', '창밖엔 비, 식탁엔 김', '축축한 날의 확실한 위로'],
  snow: ['눈 오는 날엔 따뜻한 한 끼가 낭만', '창밖은 눈, 식탁엔 김 나는 한 그릇', '눈길 조심, 가까운 맛집으로', '첫눈 같은 설렘으로 고른 점심'],
  hot: ['체감 {t}°, 불 앞에 서기 싫은 날', '땀 식힐 한 끼가 필요한 날', '에어컨 빵빵한 곳에서 한 끼', '더위 먹기 전에 맛있는 거 먹기', '체감 {t}°, 시원한 게 간절하다'],
  dust: ['미세먼지 나쁜 날, 멀리 가지 말고', '마스크 쓰고 멀리 갈 순 없으니', '공기 나쁜 날엔 가까운 곳이 최고'],
  nice: ['날씨가 아까운 점심', '걷기 좋은 날, 조금 멀리 가도 좋은', '이런 날 사무실에만 있긴 아깝다', '산책 겸 점심, 오늘이 그날', '하늘이 열일하는 날의 점심'],
};
const COPY_DAY = [
  ['오늘은 맛있는 거라도 먹어야지', '잘 먹을 자격 있는 날'],
  ['월요병엔 맛있는 점심이 약', '월요일을 버티게 하는 건 점심뿐', '아직 월요일이라니, 밥이라도 맛있게', '한 주의 첫 점심, 기분 좋게'],
  ['아직 화요일? 점심이라도 맛있게', '화요일의 낙은 점심시간', '월요일은 넘겼다, 이제 점심'],
  ['일주일의 반, 점심으로 넘기기', '주말까지 절반 남은 수요일', '수요일, 한 주의 고비는 점심으로'],
  ['금요일 같은 목요일을 위하여', '주말이 보이는 목요일', '하루만 더 버티면 금요일'],
  ['금요일이니까 조금 특별하게', '한 주 버틴 나에게 주는 점심', '불금의 시작은 점심부터', '이번 주도 수고한 우리에게'],
  ['오늘은 맛있는 거라도 먹어야지', '잘 먹을 자격 있는 날'],
];
const COPY_PARTY = {
  1: ['혼자여도 제대로 먹는 점심', '혼밥은 메뉴 선택이 자유라서 좋다', '눈치 볼 것 없는 혼밥 타임'],
  2: ['둘이서 오붓하게', '마주 앉아 먹기 좋은 곳으로'],
  4: ['셋넷이 모이면 메뉴 고르기가 일', '넷이서 나눠 먹으면 더 맛있다', '오늘 점심 멤버 확정, 이제 메뉴만'],
  6: ['다 같이 가는 날엔 자리 넉넉한 곳으로', '단체로 가도 눈치 안 보이는 곳'],
};
const COPY_BUDGET = ['{b} 안에서 고르는 최선', '예산 {b}, 그 안에서 제일 맛있게', '{b}으로 누리는 확실한 행복'];
// 식권대장을 쓸 수 있는 시간: 11시 ~ 15시
const OPEN_MIN = 11 * 60, CLOSE_MIN = 15 * 60;
const nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const span = m => (m >= 60 ? `${Math.floor(m / 60)}시간${m % 60 ? ` ${m % 60}분` : ''}` : `${m}분`);
const isWeekend = () => [0, 6].includes(new Date().getDay()) || HOLIDAYS.has(todayKey()); // 식권은 주말·공휴일에는 쓰지 않는다
function voucherHtml() {
  const m = nowMin();
  if (isWeekend()) return ''; // 주말·공휴일에는 다음 근무일 점심을 추천하므로 오늘 식권 시간 안내는 하지 않는다
  if (m < OPEN_MIN) return `<span class="vch">식권 11시부터 <em>${span(OPEN_MIN - m)} 뒤</em></span>`;
  if (m < CLOSE_MIN) return `<span class="vch on${CLOSE_MIN - m <= 30 ? ' soon' : ''}">식권 사용 가능 <em>3시까지 ${span(CLOSE_MIN - m)}</em></span>`;
  return '<span class="vch off">오늘 식권 시간 끝 <em>11시~3시</em></span>';
}
function timeSlot() {
  const m = nowMin();
  if (isWeekend()) return 'weekend';
  return m < OPEN_MIN ? 'before' : m < 690 ? 'early' : m <= 780 ? 'peak' : m < CLOSE_MIN - 30 ? 'late' : m < CLOSE_MIN ? 'last' : 'closed';
}
const COPY_TIME = {
  before: ['식권은 11시부터, 메뉴는 지금 정해 두기', '11시 땡 하면 바로 출발', '오전 내내 점심 생각뿐'],
  last: ['식권 마감 3시, 서두르세요', '3시 전에 결제해야 합니다, 얼른'],
  closed: ['오늘 식권 시간은 끝, 내일 메뉴 미리 정하기', '내일 점심은 미리 골라 두는 사람이 승자'],
  early: ['아직 이르지만 벌써 배고픈 사람', '줄 서기 전에 먼저 가는 사람이 승자'], peak: ['지금 나가면 딱 좋은 시간', '점심시간, 1분도 아깝다'], late: ['늦은 점심엔 한산해서 좋다', '남들 다 먹은 뒤의 여유로운 한 끼'] };
const COPY_PLAIN = ['오늘 점심, 고민은 여기까지', '뭐 먹을지 정해 드릴게요', '점심 메뉴 결정 장애 해결사', '"아무거나" 금지, 오늘은 이걸로', '결정은 제가, 식사는 맛있게'];
// 아랫줄(메뉴): [앞, 뒤] 사이에 메뉴 이름이 들어간다
const COPY_DISH = {
  '국밥': [['뜨끈한 ', ' 한 뚝배기'], ['', '에 밥 말 시간'], ['뚝배기째 들이켜는 ', ''], ['깍두기 얹어 ', ' 한 술']],
  '찌개': [['보글보글 ', ' 한 냄비'], ['밥도둑 ', ' 어때요?'], ['공깃밥 추가 각, ', ''], ['숟가락이 바빠지는 ', '']],
  '칼국수': [['후루룩 ', ' 한 그릇'], ['김 폴폴 ', ' 어때요?'], ['겉절이 곁들여 ', ''], ['손맛 가득 ', '']],
  '냉면': [['살얼음 동동 ', ''], ['시원하게 ', ' 한 그릇'], ['가위는 넣어 두세요, ', ''], ['이가 시리도록 ', '']],
  '짬뽕': [['얼큰하게 ', ' 한 사발'], ['국물까지 싹 ', ''], ['불맛 제대로 ', ''], ['해물 듬뿍 ', ' 어때요?']],
  '중식': [['오늘은 ', ' 당기는 날'], ['짜장이냐 짬뽕이냐, ', ''], ['탕수육은 부먹 찍먹? ', ''], ['웍 소리 들리는 ', '']],
  '마라': [['혀끝 얼얼하게 ', ''], ['맵부심 켜고 ', ''], ['재료 담는 재미, ', ''], ['중독은 이미 시작됐다, ', '']],
  '돈까스': [['바삭하게 ', ' 한 판'], ['겉바속촉 ', ''], ['소스 듬뿍 ', ' 어때요?'], ['칼질하는 맛, ', '']],
  '초밥': [['한 점 한 점 ', ''], ['깔끔하게 ', ' 어때요?'], ['간장 살짝 찍어 ', ''], ['입에서 녹는 ', '']],
  '라멘·우동': [['진한 국물 ', ''], ['면발 탱글한 ', ''], ['국물부터 한 모금, ', ''], ['후루룩 소리 나게 ', '']],
  '덮밥': [['한 그릇 뚝딱 ', ''], ['쓱 비벼 ', ' 한 그릇'], ['숟가락 하나면 충분한 ', ''], ['밥 위의 행복, ', '']],
  '비빔밥': [['쓱쓱 비벼서 ', ''], ['', ' 한 그릇의 균형'], ['고추장 한 숟갈 ', ''], ['채소 듬뿍 ', ' 어때요?']],
  '쌀국수': [['담백하고 뜨끈한 ', ''], ['고수 팍팍 ', ''], ['국물이 맑아서 좋은 ', ''], ['숙주 듬뿍 ', ' 한 그릇']],
  '파스타': [['포크 돌돌 ', ''], ['오늘은 ', ' 기분'], ['크림이냐 토마토냐, ', ''], ['점심의 작은 호사, ', '']],
  '버거': [['한 입 가득 ', ''], ['육즙 가득 ', ' 어때요?'], ['두 손으로 꽉 쥐고 ', ''], ['감튀는 거들 뿐, ', '']],
  '샐러드': [['산뜻하게 ', ' 한 접시'], ['가볍게 ', ' 어때요?'], ['죄책감 없는 ', ''], ['아삭아삭 ', ' 한 끼']],
  '분식': [['떡볶이엔 튀김, ', ' 한 상'], ['추억의 맛 ', ''], ['이것저것 시켜 나눠 먹는 ', ''], ['학교 앞 그 맛, ', '']],
  '고기': [['오늘은 ', ' 앞으로'], ['불맛 가득 ', ''], ['점심부터 ', ', 안 될 이유 없죠'], ['쌈 한 입 크게, ', '']],
  '치킨': [['바삭한 ', ' 어때요?'], ['점심부터 ', ''], ['치킨은 언제나 옳다, ', ''], ['한 조각의 행복 ', '']],
  '매운 볶음': [['밥 비벼 먹는 ', ''], ['매콤하게 ', ' 한 판'], ['불판 위에서 지글지글 ', ''], ['볶음밥까지가 코스, ', '']],
  '샌드위치': [['간단하게 ', ' 하나'], ['한 손에 ', ''], ['든든하고 깔끔한 ', ''], ['자리에서도 좋은 ', '']],
  '백반': [['집밥 같은 ', ' 한 상'], ['반찬 푸짐한 ', ''], ['엄마 손맛 그리운 날 ', ''], ['질리지 않는 ', ' 어때요?']],
  '죽': [['속 편하게 ', ' 한 그릇'], ['부드럽게 ', ''], ['위를 달래 주는 ', ''], ['따끈하고 순한 ', '']],
  '전': [['지글지글 ', ' 한 판'], ['노릇노릇 ', ''], ['기름 냄새에 끌리는 ', ''], ['막걸리는 참고 ', '만']],
  '세계 음식': [['오늘은 색다르게 ', ''], ['멀리 안 가도 ', ''], ['점심에 떠나는 여행, ', ''], ['늘 먹던 거 말고 ', '']],
};
const COPY_DISH_ANY = [['오늘의 정답은 ', ''], ['고민 끝, ', ''], ['', ' 먹으러 갈 사람?'], ['오늘은 ', ' 어때요?'], ['이럴 땐 역시 ', ''], ['', ', 콜?'],
  ['점심은 ', ', 이의 없죠?'], ['', ' 당기지 않아요?'], ['슬쩍 던져 보는 ', ''], ['', ' 한 표!'], ['만장일치 예감, ', ''], ['오늘의 메뉴 추첨 결과: ', ''],
  ['', ', 어떠세요 팀장님'], ['가만 보면 답은 늘 ', ''], ['이 조합엔 ', '{이} 딱'], ['오늘 같은 날엔 ', '{이} 정답'], ['', '{을} 이길 메뉴가 없다'], ['', ' 말고 생각나는 게 없다']];
// 1순위 식당의 실제 정보로 만드는 윗줄
const COPY_FACT = {
  walk: ['걸어서 {w}분, 고민하는 시간보다 가깝다', '도보 {w}분이면 도착하는 행복', '{w}분만 걸으면 됩니다'],
  far: ['{w}분 걸을 가치가 있는 집', '조금 걸어도 후회 없는 선택'],
  reviews: ['리뷰 {n}개가 보증하는 맛', '{n}명이 먼저 다녀간 집', '줄 서는 데는 이유가 있다'],
  score: ['네이버 별점 {s}, 실패 없는 선택', '별점 {s}의 자신감'],
  price: ['{p}으로 누리는 한 끼의 행복', '한 끼 {p}, 맛은 그 이상'],
  fresh: ['새로 생긴 집, 먼저 가 보는 사람이 승자', '따끈따끈한 신상 맛집'],
  regular: ['{c}번이나 간 데는 이유가 있다', '결국 돌아오게 되는 단골집'],
  never: ['아직 안 가 본 집, 오늘이 기회', '늘 가던 데 말고 새로운 곳으로'],
};
// 페이지를 열 때마다, 그리고 조건을 바꾸거나 '다른 추천'을 누를 때마다 다른 문구가 나오게 한다
const copySeed = pageSeed;
const usedCopy = LS.get('copyUsed', []); // 최근에 보여 준 문구 (다시 나오지 않게)
function pickCopy(list, salt) {
  const fresh = [...new Set(list)].filter(x => !usedCopy.includes(JSON.stringify(x)));
  if (fresh.length) list = fresh;
  let h = copySeed; const key = [state.shuffle, state.mood, state.budget, state.party, state.pref, salt].join('|');
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return list[h % list.length];
}
function heroCopy(dish, ctx) {
  const c = state.cond, w = state.weather;
  const wk = !c ? '' : c.snow ? 'snow' : c.rain ? 'rain' : c.hot ? 'hot' : c.cold ? 'cold' : c.chilly ? 'chilly' : c.dust ? 'dust' : c.nice ? 'nice' : '';
  const mk = ctx.mood && COPY_MOOD[ctx.mood.key] ? ctx.mood.key : '';
  const fits = { weather: 0, day: 0 };
  for (const a of (dish && dish.attrs) || []) for (const { w: wt, src } of ctx.weights.get(a) || []) if (src in fits) fits[src] += wt;
  // 지금 상황에 맞는 문구를 모두 모은다. 구체적인 조합일수록 여러 번 넣어 더 자주 나오게 한다.
  const pool = [], add = (list, times = 1) => { for (let i = 0; i < times; i++) pool.push(...(list || [])); };
  const weatherOk = wk && (fits.weather > 0.5 || wk === 'nice' || wk === 'dust'); // 날씨와 상관없는 메뉴엔 날씨 얘기를 하지 않는다
  if (mk) { add(COPY_COMBO[(wk === 'snow' ? 'cold' : wk) + '+' + mk], 3); add(COPY_MOOD[mk], 2); }
  if (weatherOk) add(COPY_WEATHER[wk], mk ? 1 : 3);
  if (!mk) add(COPY_DAY[dayIndex()]); // 요일 문구는 메뉴와 상관없는 말만 쓴다. 기분을 골랐으면 기분 문구가 먼저라 뺀다
  if (ctx.party) add(COPY_PARTY[ctx.party.n]);
  if (ctx.budget) add(COPY_BUDGET.map(x => x.replace('{b}', budgetLabel(ctx.budget))));
  const slot = timeSlot();
  add(COPY_TIME[slot], slot === 'last' || slot === 'closed' || slot === 'before' ? 2 : 1); // 주말·공휴일(weekend)에는 식권 시간 문구를 넣지 않는다
  if (pool.length < 4) add(COPY_PLAIN);
  // 1순위 식당의 사실: 가까움·리뷰·가격·신규·단골
  const r = (state.picks || [])[0];
  if (r) {
    const fill = (list, map) => add(list.map(x => x.replace(/\{(\w)\}/g, (_, k) => map[k])));
    if (r._walk != null && r._walk <= 5) fill(COPY_FACT.walk, { w: r._walk });
    else if (r._walk >= 9) fill(COPY_FACT.far, { w: r._walk });
    if (nvCount(r) >= 200) fill(COPY_FACT.reviews, { n: compact(nvCount(r)) });
    if (r.nv_score >= 4.4) fill(COPY_FACT.score, { s: r.nv_score.toFixed(2) });
    if (r._item && r._item.p && r._item.p <= 10000) fill(COPY_FACT.price, { p: won(r._item.p) });
    if (r._new) add(COPY_FACT.fresh, 2);
    const vi = visitInfo.get(r.id);
    if (vi && vi.count >= 2) fill(COPY_FACT.regular, { c: vi.count });
    else if (!vi && visitInfo.size) add(COPY_FACT.never);
  }
  const raw = pickCopy(pool, 'k');
  const kicker = raw.replace('{t}', w ? Math.round(w.feels) : '');
  const [pre, post] = pickCopy([...((dish && COPY_DISH[dish.key]) || []), ...((dish && COPY_DISH[dish.key]) || []), ...COPY_DISH_ANY], 'd');
  // 조사는 메뉴 이름의 받침에 맞춘다: {이}→이/가, {은}→은/는, {을}→을/를
  const dk = dish ? dish.key : '', last = dk.charCodeAt(dk.length - 1), batchim = last >= 0xAC00 && last <= 0xD7A3 && (last - 0xAC00) % 28 > 0;
  const josa = t => t.replace(/\{(이|은|을)\}/g, (_, j) => (batchim ? j : { 이: '가', 은: '는', 을: '를' }[j]));
  // 다음 근무일 점심을 추천할 때는 '오늘' 대신 그 요일로 말한다
  const day = t => (lunchDay().today ? t : t.replace(/오늘/g, ctx.day.name));
  return { kicker: day(kicker), pre: day(josa(pre)), post: day(josa(post)), raw, pair: [pre, post] };
}
function rememberCopy(...items) {
  for (const x of items) { const k = JSON.stringify(x); if (!usedCopy.includes(k)) usedCopy.push(k); }
  while (usedCopy.length > 90) usedCopy.shift(); // 한 번 나온 문구는 다른 문구가 다 돌 때까지 쉰다
  LS.set('copyUsed', usedCopy);
}

function attrScore(attrs, ctx) {
  let s = 0;
  const why = [];
  const by = { weather: 0, day: 0, mood: 0, party: 0 };
  for (const a of attrs) for (const { w, label, src } of ctx.weights.get(a) || []) {
    s += w; by[src] += w;
    if (w > 0 && label) why.push({ w, label });
  }
  // 날씨와 기분에 둘 다 맞는 메뉴를 한쪽만 맞는 메뉴보다 앞세운다
  if (ctx.mood && by.mood > 0) s += by.weather > 0 ? 1.6 : by.weather < 0 ? -1 : 0;
  return { s, why, by };
}

function jitter(id) {
  const key = `${id}|${pageSeed}|${state.shuffle}`; // 페이지를 열 때마다, '다른 추천'마다 달라진다
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967296;
}

// 네이버 리뷰 점수(5점 만점): 리뷰가 얼마나 많은지(60%) + 별점(40%, 별점을 공개하지 않는 곳은 중간값)
const nvCount = r => (r.nv_visitors || 0) + (r.nv_blogs || 0);
function naverPoint(r) {
  if (!r.nv_link) return null;
  const pop = Math.min(1, Math.log10(1 + nvCount(r)) / 3.5);
  const q = r.nv_score ? Math.max(0, Math.min(1, (r.nv_score - 4) / 0.9)) : 0.5;
  return 2.5 + 2.5 * (0.6 * pop + 0.4 * q);
}
const compact = n => (n >= 10000 ? (n / 10000).toFixed(1).replace(/\.0$/, '') + '만' : n >= 1000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + '천' : String(n));

function scoreOf(r, ctx) {
  // 1) 평점: 네이버 리뷰 점수가 기준. 우리 평가가 쌓이면 함께 반영하고, 네이버 정보가 없으면 카카오맵 평점을 약하게 참고한다
  const n = r.review_count, avg = r.rating_avg ?? 0;
  const nv = naverPoint(r);
  let s;
  const ours = n * 3; // 우리 평가 1건은 네이버 점수 3건만큼 친다: 두 명만 남겨도 우리 평가가 절반을 넘는다
  if (nv != null) s = 3.5 + ((nv * 4 + avg * ours) / (4 + ours) - 3.5) * 0.9;
  else {
    const kw = r.ext_score ? Math.min(r.ext_reviews || 0, 10) * 0.3 : 0;
    s = (3.5 * 3 + avg * ours + (r.ext_score || 0) * kw) / (3 + ours + kw) - 0.4;
  }

  // 2) 오늘 상황과 이 집 메뉴가 얼마나 맞는지
  let best = null, why = [];
  let fit = { weather: 0, day: 0, mood: 0 };
  const scored = r._dishes.map(d => {
    const a = attrScore(d.attrs, ctx), k = r._strength.get(d.key) || 1;
    // 주력이 아닌 메뉴는 좋은 점수를 그만큼 깎는다
    return { d, why: a.why, s: a.s > 0 ? a.s * k : a.s, by: { weather: a.by.weather * k, day: a.by.day * k, mood: a.by.mood * k } };
  }).sort((a, b) => b.s - a.s);
  // 메뉴판 귀퉁이에 한두 개 있는 음식은 이 집의 '오늘 메뉴'로 내세우지 않는다 (주력 메뉴가 있을 때)
  {
    const prim = scored.filter(x => r._primary.has(x.d.key));
    const strong = prim.length ? prim : scored.filter(x => (r._strength.get(x.d.key) || 1) >= 0.5);
    if (strong.length) scored.splice(0, scored.length, ...strong);
  }
  if (scored.length) {
    best = scored[0].d; fit = scored[0].by;
    s += scored[0].s + (scored[1] ? scored[1].s * 0.25 : 0);
    why = scored[0].why;
    const extra = attrScore(r._manual.filter(t => !best.attrs.includes(t)), ctx); // 직접 단 태그
    s += extra.s * 0.6; why.push(...extra.why);
  } else {
    const a = attrScore(r._attrs, ctx);
    s += a.s * 0.6 - 1.2; why = a.why;
  }
  // 어제·그제 1순위였던 집은 잠시 쉬게 해서 매일 같은 집이 나오지 않게 한다
  s -= (ctx.shown && ctx.shown.get(r.id)) || 0;
  if (best) s -= dishPenalty.get(best.key) || 0; // 방금 헤드라인에 나온 메뉴 종류는 잠시 쉰다

  // 3) 거리, 가격
  const walk = r._walk;
  const reasons = [];
  const prio = []; // 가장 앞에 보여 줄 이유
  if (walk != null) {
    s -= Math.max(0, walk - ctx.free) * ctx.rate + Math.max(0, walk - 15) * 0.3;
    if (walk <= 5) reasons.push(`도보 ${walk}분`);
    else if (state.cond && state.cond.nice && walk >= 7 && walk <= 13) { s += 0.4; reasons.push('산책 겸 걷기 좋은 거리'); }
  }
  if (ctx.cheap) s -= r.price == null ? 0.6 : Math.max(0, r.price - 9000) / 1500;
  else if (!ctx.noPrice && r.price != null) s -= Math.max(0, r.price - 16000) / 4000;

  // 예산: 이 집에서 예산 안에 먹을 수 있는 식사 메뉴가 있는지 실제 메뉴 가격으로 본다
  const solo = ctx.party && ctx.party.n === 1;
  const month = new Date().getMonth() + 1;
  const offSeason = month >= 10 || month <= 3 ? /여름|하절기|냉면|냉모밀|콩국수|물회/ : month >= 6 && month <= 8 ? /겨울|동절기/ : null;
  const orderable = r._items.filter(m => !(solo && SHARE_ITEM.test(m.n)) && !(offSeason && /\(.*(여름|겨울|하절기|동절기).*\)/.test(m.n) && offSeason.test(m.n)));
  { const mainsOnly = orderable.filter(m => !m.side); if (mainsOnly.length) orderable.splice(0, orderable.length, ...mainsOnly); }
  let affordable = orderable;
  if (ctx.budget) {
    const mains = orderable.filter(m => m.p >= 5500);
    affordable = orderable.filter(m => m.p && m.p <= ctx.budget);
    if (mains.length) {
      const cheapest = Math.min(...mains.map(m => m.p));
      if (cheapest > ctx.budget) s -= 6 + (cheapest - ctx.budget) / 1000;           // 예산으로는 먹을 게 없음
      else { s += 0.5 + 0.9 * mains.filter(m => m.p <= ctx.budget).length / mains.length; reasons.push(`예산 ${budgetLabel(ctx.budget)} 안에서 가능`); }
    } else if (r.price != null) {
      if (r.price > ctx.budget) s -= 4 + (r.price - ctx.budget) / 1500;
      else { s += 0.8; reasons.push(`예산 ${budgetLabel(ctx.budget)} 안에서 가능`); }
    } else s -= 1.5;                                                                // 가격을 모르는 집은 뒤로
  }

  // 방문 기록: 최근에 간 곳은 잠시 쉬게 하고, 추천 방식에 따라 단골/새로운 곳을 올린다
  const vi = visitInfo.get(r.id);
  if (vi) {
    const ago = daysSince(vi.last);
    if (ago <= 0) s -= 5;                       // 오늘 이미 간 곳
    else if (ago <= 2) s -= ctx.pref === 'regular' ? 1.2 : 3;
    else if (ago <= 6) s -= ctx.pref === 'regular' ? 0 : 1.2;
  }
  if (ctx.pref === 'regular') {
    if (vi) { s += 1.2 + Math.min(vi.count, 6) * 0.9; prio.push(vi.count >= 2 ? `단골집 · ${vi.count}번 방문` : '가 본 곳'); }
    else if (visitInfo.size) s -= 1;
  } else if (ctx.pref === 'new') {
    if (!vi) {
      s += 2.4;
      if (visitInfo.size) prio.push('아직 안 가본 곳');
      if (best && visitInfo.size && !ctx.eaten.has(best.key)) { s += 1.2; prio.push(`처음 먹어 보는 ${best.key}`); }
    } else s -= 1 + vi.count * 0.8;
  } else if (vi && vi.count >= 3) { s += 0.4; prio.push(`단골집 · ${vi.count}번 방문`); }
  if (r._new && !vi) { s += ctx.pref === 'new' ? 1.6 : ctx.pref === 'regular' ? 0.3 : 0.9; prio.push('새로 생긴 곳'); }

  if (!r._lunch) s -= 6;         // 카페·편의점은 점심 추천에서 뒤로
  if (r.image) s += 0.25;
  s += jitter(r.id) * 2.4 * ctx.random; // 열 때마다, 그리고 '다른 추천'마다 다르게

  why.sort((a, b) => b.w - a.w);
  // 이유 순서: 가장 큰 이유 → 예산 → 나머지
  const whyLabels = [...new Set(why.map(x => x.label))];
  const budgetWhy = reasons.filter(x => x.startsWith('예산'));
  const labels = [...new Set([...prio.slice(-1), ...whyLabels.slice(0, 1), ...budgetWhy, ...whyLabels.slice(1), ...reasons])];
  if (n && avg >= 4) labels.unshift(`우리 평가 ★${avg.toFixed(1)} · ${n}명`);
  else if (nv != null && nv >= 4) labels.push(r.nv_score ? `네이버 ★${r.nv_score.toFixed(2)}` : `네이버 리뷰 ${compact(nvCount(r))}`);
  else if (nv == null && r.ext_score >= 4 && r.ext_reviews >= 5) labels.push(`카카오맵 ${r.ext_score.toFixed(1)}`);

  // 이 집에서 오늘 먹을 메뉴 한 가지
  // 예산이 있으면 그 안에서 가장 든든한(비싼) 식사 메뉴를, 없으면 메뉴판 순서대로
  let from = orderable;
  if (ctx.budget) {
    const mainsIn = affordable.filter(m => m.p >= 5500).sort((a, b) => b.p - a.p);
    from = mainsIn.length ? mainsIn : [...affordable].sort((a, b) => b.p - a.p);
  }
  let item = null;
  if (best) item = from.find(m => dishHit(best, m.n)) || from.find(m => best.re.test(m.n)) || null;
  if (!item) item = from[0] || (ctx.budget ? null : r._items[0]) || null;
  return { score: s, reasons: labels.slice(0, 3), best, item, fit, inBudget: !ctx.budget || budgetWhy.length > 0 };
}

// 추천 카드: 점수 순으로 5개를 뽑지 않고, 서로 다른 관점(종합·날씨·기분/요일·가깝고 알뜰·새로운 곳)에서 한 곳씩 고른다
const SEEN_REST = 100;
function pickTop(count) {
  const ctx = state.ctx;
  const pool = state.restaurants.filter(r => r._lunch).sort((a, b) => b._score - a._score);
  if (!pool.length) return [];
  const floor = pool[0]._score - 7; // 너무 안 맞는 집은 어떤 관점으로도 뽑지 않는다
  const picks = [], kinds = new Set();
  const kindOf = r => (r._best ? r._best.key : r.category);
  const take = (role, value, ok = () => true, anyScore = false) => {
    if (picks.length >= count) return;
    let best = null, bestV = -Infinity;
    for (const r of pool) {
      if (picks.includes(r) || (!anyScore && r._score < floor) || !ok(r)) continue;
      const v = value(r) - (kinds.has(kindOf(r)) ? 2.5 : 0); // 같은 종류 음식은 피한다
      if (v > bestV) { best = r; bestV = v; }
    }
    if (best) { best._role = role; picks.push(best); kinds.add(kindOf(best)); }
  };
  // 돌려 가며 추천: 최근 일주일 안에 카드로 보여 준 집(최근 100장)과, 최근 1순위로 내세운 메뉴 8가지는 일단 빼고 고른다.
  // (날씨·요일 점수가 큰 겨울엔 감점만으로는 매번 같은 찌개집이 이겨서, 아예 차례를 넘긴다. 뺄 만큼 뺐는데 남는 집이 없으면 그때만 다시 넣는다)
  const nowT = Date.now();
  const seenList = LS.get('shown', []).filter(t => nowT - t.t < 7 * 86400000).slice(-SEEN_REST).map(t => t.id);
  const seenRest = new Set(seenList);
  // 조건에 맞는 집을 이미 다 보여 줬다면, 그중 가장 오래전에 보여 준 집부터 다시 꺼낸다
  const stale = r => { const i = seenList.lastIndexOf(r.id); return i < 0 ? 0 : 8 * (i + 1) / seenList.length; };
  const seenDish = new Set([...new Set(LS.get('shownDish', []).filter(t => nowT - t.t < 96 * 3600000).map(t => t.k).reverse())].slice(0, 8));
  const fresh = r => !seenRest.has(r.id);
  const newDish = r => !(r._best && seenDish.has(r._best.key));
  const takeFresh = (role, value, ok = () => true, anyScore = false) => {
    const n = picks.length;
    take(role, value, r => ok(r) && fresh(r), anyScore);
    if (picks.length === n) take(role, r => value(r) - stale(r), ok, anyScore);
  };
  // 1순위는 헤드라인에 "○○ 어때요"로 나가므로, 그 음식이 정말 주력인 집에서만 고른다 (없으면 전체에서)
  // 기분을 골랐으면 1순위는 반드시 그 기분에 맞는 집이어야 한다 (날씨·요일보다 기분이 먼저)
  const topRole = `${lunchDay().today ? '오늘' : ctx.day.name}의 1순위`;
  if (ctx.mood) takeFresh(topRole, r => r._score + r._fit.mood, r => claimable(r) && r._fit.mood > 0.8, true); // 날씨 때문에 점수가 낮아도 기분이 먼저
  if (!picks.length) take(topRole, r => r._score, r => claimable(r) && fresh(r) && newDish(r));
  if (!picks.length) take(topRole, r => r._score - stale(r), r => claimable(r) && newDish(r));
  if (!picks.length) take(topRole, r => r._score - stale(r), claimable);
  if (!picks.length) take(topRole, r => r._score);
  if (ctx.phrase !== '오늘 점심은') takeFresh('날씨 맞춤', r => r._score + r._fit.weather * 1.5, r => r._fit.weather > 0.8);
  if (ctx.mood && MOOD_ADVERB[ctx.mood.key]) takeFresh('기분 맞춤', r => r._score + r._fit.mood * 1.5, r => r._fit.mood > 0.8);
  else takeFresh(ctx.day.name + ' 테마', r => r._score + r._fit.day * 2, r => r._fit.day > 0.5);
  takeFresh('가깝고 알뜰', r => r._score - (r._walk || 0) * 0.5 - (r.price || 12000) / 2500, r => r._walk != null && r._walk <= 6 && r._inBudget && r.price != null);
  if (visitInfo.size) takeFresh('안 가본 곳', r => r._score + (r._new ? 1.5 : 0), r => !visitInfo.has(r.id));
  else takeFresh('인기 맛집', r => r._score + Math.log10(1 + nvCount(r)) * 1.5, r => nvCount(r) >= 300);
  for (const r of pool) { if (picks.length >= count) break; if (!picks.includes(r) && !kinds.has(kindOf(r)) && fresh(r) && r._score >= floor) { r._role = '이런 곳도'; picks.push(r); kinds.add(kindOf(r)); } }
  for (const r of pool) { if (picks.length >= count) break; if (!picks.includes(r) && !kinds.has(kindOf(r))) { r._role = '이런 곳도'; picks.push(r); kinds.add(kindOf(r)); } }
  for (const r of pool) { if (picks.length >= count) break; if (!picks.includes(r)) { r._role = '이런 곳도'; picks.push(r); } }
  return picks;
}

// 최근에 '오늘의 추천'으로 보여 준 집 (이 기기 기준). 방금 본 집일수록 크게 뒤로 미뤄, 열 때마다 다른 집이 나오게 한다.
const shownPenalty = new Map();
{
  const now = Date.now();
  for (const t of LS.get('shown', [])) {
    const h = (now - t.t) / 3600000;
    const p = h < 0.5 ? 3.2 : h < 6 ? 2.4 : h < 30 ? 1.6 : h < 80 ? 0.8 : 0;
    if (p) shownPenalty.set(t.id, Math.max(p * (t.top ? 1.3 : 1), shownPenalty.get(t.id) || 0));
  }
}
const dishPenalty = new Map();
{
  const now = Date.now();
  for (const t of LS.get('shownDish', [])) {
    const h = (now - t.t) / 3600000;
    const p = h < 0.5 ? 4.5 : h < 6 ? 3 : h < 30 ? 1.8 : 0; // 방금 추천한 메뉴 종류는 한동안 다시 내세우지 않는다
    if (p) dishPenalty.set(t.k, Math.max(p, dishPenalty.get(t.k) || 0));
  }
}
let shownSaved = -1;
function rememberShown(picks) {
  if (shownSaved === state.shuffle || !picks.length) return; // 한 번 연 화면(또는 '다른 추천' 한 번)에 한 번만 기록
  shownSaved = state.shuffle;
  const now = Date.now();
  const list = LS.get('shown', []).filter(t => now - t.t < 7 * 86400000).slice(-(SEEN_REST + 20));
  picks.forEach((r, i) => list.push({ id: r.id, t: now, top: i === 0 ? 1 : 0 }));
  LS.set('shown', list);
  if (picks[0]._best) LS.set('shownDish', [...LS.get('shownDish', []).filter(t => now - t.t < 96 * 3600000).slice(-24), { k: picks[0]._best.key, t: now }]);
  const hl = $('#headline');
  if (hl && hl.dataset.copy) rememberCopy(...JSON.parse(hl.dataset.copy));
}

// ══════════ 그리기 ══════════
const CAT_ICONS = [
  [/한식|백반|국밥|찌개|고기|구이/, '🍚'], [/중식|중국|마라/, '🥟'], [/일식|초밥|돈까스|돈가스|라멘/, '🍣'],
  [/양식|파스타|피자|스테이크/, '🍝'], [/분식|떡볶이|김밥/, '🍢'], [/아시안|베트남|태국|쌀국수|인도/, '🍜'],
  [/프랜차이즈|패스트|버거|치킨|샌드위치/, '🍔'], [/샐러드|포케/, '🥗'], [/카페|디저트|베이커리|빵/, '☕'], [/편의점|마트/, '🏪'], [/뷔페|구내/, '🍱'],
];
const catIcon = cat => (CAT_ICONS.find(([re]) => re.test(cat)) || [, '🍽️'])[1];
// 그 집의 주력 음식일 때만 음식 아이콘을 쓴다. 주력을 가릴 수 없는 집은 짐작하지 않고 분류(한식·일식…) 아이콘으로
const iconOf = r => (claimable(r) ? r._best.icon : r._primary.size ? r._dishes.find(d => r._primary.has(d.key)).icon : /스타벅스|커피|카페|투썸|이디야|폴바셋|할리스|빽다방|메가MGC|컴포즈/i.test(r.name) ? '☕' : catIcon(r.category));

let introTimer;
function intro() {
  document.body.classList.add('intro');
  clearTimeout(introTimer);
  introTimer = setTimeout(() => document.body.classList.remove('intro'), 900);
}

// 별 다섯 개: 반 개 단위까지 그린다 (3.5 → ★★★ + 반쪽 + ☆)
function starsHtml(v) {
  const x = Math.round(v * 2) / 2, full = Math.floor(x), half = x > full;
  return `<span class="stars">${'★'.repeat(full)}${half ? '<span class="half">☆</span>' : ''}${'☆'.repeat(5 - full - (half ? 1 : 0))}</span>`;
}
const starWord = v => (v ? `${v}점 · ${STAR_WORDS[Math.ceil(v)]}` : '');
function ratingHtml(r) {
  if (r.review_count) {
    return `${starsHtml(r.rating_avg)} ${r.rating_avg.toFixed(1)} <span class="none">우리 평가 ${r.review_count}</span>`;
  }
  if (r.nv_link && (r.nv_score || nvCount(r))) return `<span class="src">네이버</span>${r.nv_score ? `<span class="stars">★</span> ${r.nv_score.toFixed(2)} ` : ''}<span class="none">리뷰 ${compact(nvCount(r))}</span>`;
  if (r.ext_score) return `<span class="src">카카오맵</span><span class="stars">★</span> ${r.ext_score.toFixed(1)} <span class="none">리뷰 ${r.ext_reviews}</span>`;
  return '<span class="none">아직 평가 없음</span>';
}
// 어디 평점인지 꼭 밝힌다 (네이버·카카오 숫자를 우리 평가로 착각하지 않게)
const ratingShort = r => (r.review_count ? `우리 평가 ★ ${r.rating_avg.toFixed(1)} · ${r.review_count}명` : r.nv_score ? `네이버 ★ ${r.nv_score.toFixed(1)}` : r.nv_link && nvCount(r) ? `네이버 리뷰 ${compact(nvCount(r))}` : r.ext_score ? `카카오 ★ ${r.ext_score.toFixed(1)}` : '');

const fixPhoto = u => (u && window.PHOTO_FIX && window.PHOTO_FIX[u]) || u; // 음식이 아닌 대표 사진은 골라 둔 음식 사진으로
function photoHtml(r, spec) {
  const ph = `<span class="ph">${iconOf(r)}</span>`;
  const src = fixPhoto((r._sig && r._sig.i) || r.image); // 대표 메뉴 사진이 있으면 그것을 메인 사진으로
  return src ? `${ph}<img src="${esc(thumb(src, spec))}" data-o="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" decoding="async" onerror="imgFail(this)">` : ph;
}

// 처음 열 때는 음식점·날씨·내 기록이 차례로 도착하며 추천이 그때마다 바뀐다.
// 셋이 다 모일 때까지 헤드라인을 기다리게 해, 문구가 바뀌며 줄 수가 달라지는 일이 없게 한다. (늦어도 3.5초 뒤에는 보여 준다)
let heroReady = false, visitsLoaded = false, heroKept = null;
let syncPending = false; // 식권대장 내역을 새로 받는 중이면 그것까지 기다린다
let geoPending = false;  // 현재 위치를 다시 확인하는 중이면 그것까지 기다린다
setTimeout(() => { if (!heroReady) { heroReady = true; if (state.loaded) { intro(); render(); } } }, 3500);

// 글꼴은 글자 묶음별로 필요할 때 내려받는다. 새 헤드라인의 글자가 아직 안 왔으면 기본 글꼴(폭이 다름)로 먼저 그려져
// 줄바꿈 위치가 달랐다가 돌아온다. 그 글자들의 글꼴이 올 때까지(최대 0.8초) 헤드라인을 감춰 두었다가 한 번에 보여 준다.
// 헤드라인 줄바꿈: 앞 구절과 '메뉴 + 뒷말'을 각각 한 덩어리로 묶어, 두 줄이 될 때는 그 사이에서만 줄이 바뀌게 한다.
// 덩어리로 묶었더니 오히려 줄이 늘어나는(한 덩어리가 한 줄보다 긴) 문구는 묶지 않고 그대로 흘린다.
function fitHeadline() {
  const el = $('#headline');
  if (!el.querySelector('.hseg')) return;
  el.classList.remove('segs');
  const plain = el.offsetHeight;
  el.classList.add('segs');
  if (el.offsetHeight > plain + 2) el.classList.remove('segs');
}
window.addEventListener('resize', () => fitHeadline());
if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => fitHeadline());
function holdForFont(el) {
  if (!document.fonts || !document.fonts.load || !document.fonts.check) return;
  const text = el.textContent, spec = '850 36px "Pretendard Variable"';
  if (el.dataset.ft === text) return; // 같은 문구를 다시 그릴 때는 건드리지 않는다
  el.dataset.ft = text;
  let ready = false;
  try { ready = document.fonts.check(spec, text); } catch { ready = true; }
  if (ready) return;
  el.style.visibility = 'hidden';
  const show = () => { if (el.dataset.ft === text && el.style.visibility) { fitHeadline(); el.style.visibility = ''; intro(); } };
  Promise.race([document.fonts.load(spec, text), new Promise(r => setTimeout(r, 800))]).then(show, show);
}

function renderHero() {
  const ctx = state.ctx || buildContext();
  if (!heroReady && state.loaded && visitsLoaded && !syncPending && !geoPending && ['ok', 'error', 'noloc'].includes(state.weatherState)) { heroReady = true; intro(); }
  const now = new Date();
  const ld = lunchDay();
  $('#picksTitle').textContent = `${ld.today ? '오늘' : ctx.day.name}의 추천`;
  const dateText = `${ld.today ? '' : '다음 근무일 · '}${ld.date.getMonth() + 1}월 ${ld.date.getDate()}일 ${ctx.day.name}`;
  let weatherText;
  if (state.weatherState === 'ok') {
    const w = state.weather;
    const [, desc, icon] = wmo(w.code);
    const dust = w.pm10 != null && w.pm10 > 80 ? ' · 미세먼지 나쁨' : ''; // 나쁠 때만 알린다
    weatherText = `<span>${icon} ${Math.round(w.temp)}° ${desc} <em>${w.forecast ? '예보 · ' : ''}체감 ${Math.round(w.feels)}°${dust}</em></span>`;
  } else if (state.weatherState === 'noloc') weatherText = '<span>날씨 추천을 받으려면 위치를 설정하세요</span>';
  else if (state.weatherState === 'error') weatherText = '<span>날씨를 불러오지 못했어요 <button class="link" data-act="reload-weather">다시 시도</button></span>';
  else weatherText = '<span>날씨 확인 중…</span>';
  $('#eyebrow').innerHTML = `<span>${dateText}</span>${weatherText}
    <button class="link" data-act="loc">📍 ${state.loc ? esc(state.loc.name) : '위치 설정'}</button><span id="vch">${voucherHtml()}</span>`;
  document.body.dataset.mood = state.cond ? state.cond.mood : '';

  const first = heroReady ? (state.picks || [])[0] : null;
  $('#headline').classList.toggle('wait', !heroReady); // 재료가 모이기 전에는 임시 문구 대신 빈 자리표시만 보여 준다
  $('#subline').classList.toggle('wait', !heroReady);
  const topDish = first && claimable(first) && first._best; // 주력이 아닌 음식 이름을 헤드라인에 걸지 않는다
  if (topDish) {
    // 같은 조건·같은 메뉴라면 문구를 다시 뽑지 않는다 (뒤늦게 다시 그려질 때 문구가 바뀌며 줄 수가 달라지지 않게)
    const copyKey = [state.shuffle, state.mood, state.budget, state.party, state.pref, topDish.key, ld.key].join('|');
    const copy = heroKept && heroKept.key === copyKey ? heroKept.copy : heroCopy(topDish, ctx);
    heroKept = { key: copyKey, copy };
    let wi = 0;
    const words = t => esc(t).split(/(\s+)/).map(x => (x.trim() ? `<span class="w" style="--i:${wi++}">${x}</span>` : x)).join('');
    const kick = words(copy.kicker), pre = words(copy.pre.trim());
    $('#headline').dataset.copy = JSON.stringify([copy.raw, copy.pair]);
    // 메뉴 이름 바로 뒤에 붙는 글자(조사·쉼표: '찌개가', '국밥,')는 메뉴와 한 덩어리로 묶어 그 사이에서 줄이 바뀌지 않게 한다
    const stuck = copy.post.match(/^\S*/)[0], rest = copy.post.slice(stuck.length);
    $('#headline').innerHTML = `<span class="kicker">${kick}</span>${pre ? `<span class="hseg">${pre}</span> ` : ''}<span class="hseg"><span class="hd w" style="--i:${wi++}"><button type="button" class="emo" data-act="emo" aria-label="다른 추천 보기">${topDish.icon}</button><mark>${esc(topDish.key)}</mark>${esc(stuck)}</span>${words(rest)}</span>`;
    fitHeadline();
    holdForFont($('#headline'));
  } else if (first) {
    $('#headline').innerHTML = `<span class="kicker">${esc(ld.today ? pickCopy(COPY_PLAIN, 'k') : pickCopy(COPY_PLAIN, 'k').replace(/오늘/g, ctx.day.name))}</span>${ld.today ? '오늘' : ctx.day.name}은 <span class="hd"><span class="emo">${catIcon(first.category)}</span><mark>${esc(first.category)}</mark></span> 어때요?`;
  } else { delete $('#headline').dataset.copy; $('#headline').innerHTML = '<span class="kicker">오늘 점심, 고민은 여기까지</span>오늘 점심, 뭐 먹지?'; }
  $('#subline').innerHTML = [
    ctx.mood && `<span>${ctx.mood.icon} ${esc(ctx.mood.reason || ctx.mood.label)}</span>`,
    ctx.party && `<span>${'🧑'.repeat({ 1: 1, 2: 2, 4: 3, 6: 4 }[ctx.party.n] || 2)} ${esc(ctx.party.label)}</span>`, // 고른 인원만큼 사람 수가 달라진다
    ctx.budget && `<span>💰 1인 ${budgetLabel(ctx.budget)} 이내</span>`,
  ].filter(Boolean).join('');
  $('#budgets').innerHTML = BUDGETS.map(([v, label]) =>
    `<button type="button" class="${(state.budget || null) === v ? 'on' : ''}" data-budget="${v ?? ''}">${label}</button>`).join('');
  $('#parties').innerHTML = PARTIES.map(p =>
    `<button type="button" class="${(state.party || null) === p.n ? 'on' : ''}" data-party="${p.n ?? ''}">${p.label}</button>`).join('');
  $('#prefs').innerHTML = PREFS.map(([k, label]) =>
    `<button type="button" class="${state.pref === k ? 'on' : ''}" data-pref="${k}">${label}</button>`).join('');
  // 모바일에서는 같은 선택을 한 줄짜리 선택 상자로 보여 준다
  const opts = (list, cur) => list.map(([v, label]) => `<option value="${v ?? ''}"${String(cur ?? '') === String(v ?? '') ? ' selected' : ''}>${label}</option>`).join('');
  $('#budgetSel').innerHTML = opts(BUDGETS.map(([v, l]) => [v, v ? '예산 ' + l : '예산 상관없음']), state.budget);
  $('#partySel').innerHTML = opts(PARTIES.map(p => [p.n, p.n ? '인원 ' + p.label : '인원 상관없음']), state.party);
  $('#prefSel').innerHTML = opts(PREFS, state.pref);

  $('#moodSel').innerHTML = opts([['', '🙂 오늘 기분은? (고르면 추천이 바뀌어요)'], ...MOODS.map(m => [m.key, m.icon + ' ' + m.label])], state.mood);
  $('#moodSel').classList.toggle('on', !!state.mood);
  $('#moods').innerHTML = MOODS.map(m =>
    `<button type="button" class="mood${state.mood === m.key ? ' on' : ''}" data-mood="${m.key}" aria-pressed="${state.mood === m.key}"><span>${m.icon}</span>${m.label}</button>`).join('');
}

function visibleList() {
  const tokens = state.q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = state.restaurants.filter(r => {
    if (tokens.some(t => !r._hay.includes(t))) return false;
    if (state.cats.size && !state.cats.has(r.category)) return false;
    if (state.dish && !r._dishes.some(d => d.key === state.dish)) return false;
    for (const t of state.tags) if (!r._tags.has(t)) return false;
    if (state.maxPrice != null && !(r.price != null && r.price <= state.maxPrice)) return false;
    if (state.maxWalk != null && !(r._walk != null && r._walk <= state.maxWalk)) return false;
    if (state.minRating != null && !((r.review_count ? r.rating_avg : r.nv_score || r.ext_score || 0) >= state.minRating)) return false;
    if (state.fVisit === 'new' && visitInfo.has(r.id)) return false;
    if (state.fVisit === 'been' && !visitInfo.has(r.id)) return false;
    if (state.fVisit === 'fresh' && !r._new) return false;
    return true;
  });
  const last = v => (v == null ? Infinity : v);
  const rate = r => (r.review_count ? r.rating_avg : r.nv_score || r.ext_score || 0);
  const sorters = {
    rec: (a, b) => b._score - a._score,
    rating: (a, b) => rate(b) - rate(a) || b.review_count - a.review_count,
    reviews: (a, b) => b.review_count - a.review_count || rate(b) - rate(a),
    naver: (a, b) => (naverPoint(b) || 0) - (naverPoint(a) || 0) || nvCount(b) - nvCount(a),
    walk: (a, b) => last(a._walk) - last(b._walk),
    price: (a, b) => last(a.price) - last(b.price),
    name: (a, b) => a._name.localeCompare(b._name, 'ko'),
  };
  return list.sort(sorters[state.sort] || sorters.rec);
}

function chip(label, on, attrs) {
  return `<button type="button" class="chip${on ? ' on' : ''}" ${attrs} aria-pressed="${on}">${esc(label)}</button>`;
}

function render() {
  const ctx = state.ctx = buildContext();
  for (const r of state.restaurants) {
    r._walk = walkOf(r);
    const s = scoreOf(r, ctx);
    r._score = s.score; r._reasons = s.reasons; r._best = s.best; r._item = s.item; r._fit = s.fit; r._inBudget = s.inBudget; r._role = '';
  }
  const picks = state.picks = pickTop(5);
  if (state.loaded && ['ok', 'error', 'noloc'].includes(state.weatherState)) clearTimeout(rememberShown.timer), rememberShown.timer = setTimeout(() => rememberShown(state.picks), 1500); // 잠깐 스쳐 간 화면은 세지 않는다
  renderHero();

  // 추천 카드
  $('#btnShuffle').hidden = state.restaurants.length <= 5;
  $('#btnSharePicks').hidden = !heroReady || !picks.length;
  // 내용이 그대로인 카드는 다시 튀어 오르지 않게 한다 (바뀐 카드만 등장 효과)
  const cards = picks.map((r, i) => `
      <article class="pick${r.image ? '' : ' noimg'}" data-id="${r.id}" tabindex="0" role="button">
        <div class="pick-photo">${photoHtml(r, i ? 'C480x480' : 'C960x720')}</div>
        <div class="pick-top"><span class="rank">${i + 1}</span><span class="role">${esc(r._role || '')}</span>${r._new ? '<span class="glass new">NEW</span>' : ''}${ratingShort(r) ? `<span class="glass">${ratingShort(r)}</span>` : ''}${r._walk != null ? `<span class="glass">🚶 ${r._walk}분</span>` : ''}${visitInfo.has(r.id) ? `<span class="glass">✓ ${visitInfo.get(r.id).count}번</span>` : ''}</div>
        <div class="pick-body">
          <span class="pick-cat">${claimable(r) ? `${r._best.icon} ${esc(r._best.key)} · ` : `${catIcon(r.category)} `}${esc(r.category)}${r._badge ? ' · ' + esc(r._badge) : ''}</span>
          <span class="pick-name">${esc(r._name)}</span>
          ${r._sig ? `<span class="pick-menu"><span class="sig-chip">대표</span>${esc(r._sig.n)}${r._sig.p ? ` <b>${won(r._sig.p)}</b>` : ''}</span>` : ''}
          ${r._item && (!r._sig || r._item.n !== r._sig.n) ? `<span class="pick-menu"><span class="sig-chip today">${lunchDay().today ? '오늘' : state.ctx.day.name[0] + '요일'} 추천</span>${esc(r._item.n)}${r._item.p ? ` <b>${won(r._item.p)}</b>` : ''}</span>` : ''}
          ${ctx.party && ctx.party.n > 1 && r._item && r._item.p && !SHARE_ITEM.test(r._item.n) ? `<span class="pick-total">${ctx.party.n === 6 ? '5명' : ctx.party.n === 4 ? '4명' : '2명'} 기준 약 ${won(r._item.p * (ctx.party.n === 6 ? 5 : ctx.party.n))}</span>` : ''}
          <span class="why">${r._reasons.map(x => `<i>${esc(x)}</i>`).join('')}</span>
        </div>
      </article>`);
  const prev = render.cards || [];
  const html = !heroReady ? '<div class="skeleton tall"></div>' : picks.length
    ? cards.map((c, i) => (c === prev[i] ? c.replace('class="pick', 'class="pick stay') : c)).join('')
    : state.loaded ? '<p class="hint">음식점을 등록하면 날씨·요일·기분에 맞춰 골라 드려요.</p>' : '<div class="skeleton tall"></div>';
  if (html !== render.html) $('#picks').innerHTML = render.html = html;
  render.cards = cards;

  renderMine();
  renderList();
}

const MINE_TOP = 5;
// 단골집 이름: 끝의 (지점명)은 따로 감싸 좁은 화면에서는 숨긴다
const regName = r => { const m = r._name.match(/^(.*?\S)\s*([(（][^)）]*[)）])\s*$/); return m ? esc(m[1]) + '<em class="br"> ' + esc(m[2]) + '</em>' : esc(r._name); };
function setMine(h) { if (h !== setMine.last) $('#mine').innerHTML = setMine.last = h; }
function renderMine() {
  const ranked = [...visitInfo].map(([id, v]) => ({ r: byId(id), v })).filter(x => x.r)
    .sort((a, b) => b.v.count - a.v.count || b.v.last.localeCompare(a.v.last));
  if (!heroReady || !state.restaurants.length) { setMine(''); return; }
  // 모두의 단골집: 우리가 다 합쳐 두 번 이상 간 곳, 많이 간 순서로 5곳 (여러 명이 간 곳 먼저)
  const all = state.restaurants.filter(r => r.visit_count >= 2)
    .sort((a, b) => b.visit_count - a.visit_count || (b.visitor_count || 0) - (a.visitor_count || 0) || a._name.localeCompare(b._name));
  const allShown = all.slice(0, MINE_TOP); // 딱 5곳만: 펼쳐서 길게 늘어놓지 않는다
  const everyone = all.length ? `
    <div class="mine-head all"><h3>모두의 단골집</h3><span class="mine-sub">우리가 가장 많이 간 곳</span></div>
    <div class="regulars">${allShown.map(r =>
      `<button type="button" class="regular" data-id="${r.id}"><span>${iconOf(r)}</span>${regName(r)}${r.visitor_count > 1 ? ` <small>${r.visitor_count}명</small>` : ''}<b>${r.visit_count}</b></button>`).join('')}</div>` : '';
  if (!ranked.length) {
    setMine.v = '<p class="hint">식권대장으로 로그인하면 결제한 곳이 자동으로 쌓여 단골집이 보이고, 안 가본 곳만 골라 추천받을 수 있어요.</p>' + everyone;
    setMine(setMine.v); return;
  }
  // 단골집: 두 번 이상 간 곳만(없으면 가 본 곳), 많이 간 순서로 5곳. 나머지는 '더 보기'를 눌러야 펼친다.
  const twice = ranked.filter(x => x.v.count >= 2), often = twice.length ? twice : ranked;
  const shown = often.slice(0, MINE_TOP); // 딱 5곳만. 전체는 '내 기록'에서 본다
  setMine.v = `
    <div class="mine-head"><h3>${esc(myName(false))}님의 단골집</h3>
      <button class="link" data-act="log">내 기록 · ${state.visits.length}번 ${ranked.length}곳</button></div>
    <div class="regulars my">${shown.map(({ r, v }) =>
      `<button type="button" class="regular" data-id="${r.id}"><span>${iconOf(r)}</span>${regName(r)} <small>${agoText(v.last)}</small><b>${v.count}</b></button>`).join('')}</div>${everyone}`;
  setMine(setMine.v);
}

// 검색·필터 중에는 이 부분만 다시 그린다 (추천 카드는 그대로 두어 깜빡이지 않게)
function renderList() {
  const anchor = document.activeElement === $('#q') ? $('#q') : null;
  const before = anchor ? anchor.getBoundingClientRect().top : 0;

  // 필터 칩
  const catCount = new Map();
  for (const r of state.restaurants) catCount.set(r.category, (catCount.get(r.category) || 0) + 1);
  $('#catChips').innerHTML = (state.dish ? chip(`${dishByKey[state.dish].icon} ${state.dish} ✕`, true, 'data-clear-dish') : '')
    + [...catCount].sort((a, b) => b[1] - a[1]).map(([c, n]) => chip(c, state.cats.has(c), `data-cat="${esc(c)}" data-n="${n}"`)).join('');
  const present = new Set(state.restaurants.flatMap(r => [...r._tags]));
  $('#tagChips').innerHTML = [...VOCAB.filter(t => present.has(t)), ...[...present].filter(t => !VOCAB.includes(t)).sort()]
    .map(t => chip('#' + t, state.tags.has(t), `data-tag="${esc(t)}"`)).join('');

  { // 모바일: 필터는 '필터' 버튼을 누르면 아래에서 올라오는 창에 모아 둔다 (고른 조건 개수를 버튼에 보여 준다)
    const n = state.cats.size + state.tags.size + (state.dish ? 1 : 0) + ['#fPrice', '#fWalk', '#fVisit', '#fRating'].filter(s => $(s).value).length;
    $('#btnFilter').innerHTML = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2.2"/><circle cx="8" cy="17" r="2.2"/></svg>필터' + (n ? '<b>' + n + '</b>' : '');
    $('#btnFilter').classList.toggle('on', n > 0);
    $('#fsheetDone').textContent = visibleList().length + '곳 보기';
  }
  // 목록
  const list = visibleList();
  $('#count').textContent = state.restaurants.length
    ? (list.length !== state.restaurants.length ? `${list.length} / ${state.restaurants.length}` : `${list.length}`) : '';
  $('#btnMore').hidden = list.length <= state.limit;
  $('#btnMore').textContent = `더 보기 (${Math.max(0, list.length - state.limit)}곳 남음)`;
  if (!state.loaded || !heroReady) { // 추천 순서가 정해질 때까지는 자리만 잡아 둔다
    $('#list').innerHTML = '<div class="skeleton"></div>'.repeat(8);
  } else if (!state.restaurants.length) {
    $('#list').innerHTML = `<div class="empty"><strong>아직 등록된 음식점이 없어요</strong>
      식권대장 목록을 가져오면 여기에 나타납니다.</div>`;
  } else if (!list.length) {
    $('#list').innerHTML = `<div class="empty"><strong>조건에 맞는 음식점이 없어요</strong>
      <button class="link" data-act="reset">검색 조건 지우기</button></div>`;
  } else {
    $('#list').innerHTML = list.slice(0, state.limit).map(r => {
      const meta = [r._walk != null ? `🚶 ${r._walk}분` : '', r.price != null ? `약 ${won(r.price)}` : '']
        .filter(Boolean).map(m => `<span>${m}</span>`).join('');
      return `
      <article class="card" data-id="${r.id}" tabindex="0" role="button">
        <div class="card-photo">${photoHtml(r, 'C480x360')}${r._new || r._badge ? `<span class="badge">${r._new ? '<span class="glass new">NEW</span>' : ''}${r._badge ? `<span class="glass">${esc(r._badge)}</span>` : ''}</span>` : ''}${visitInfo.has(r.id) ? `<span class="glass been">✓ ${visitInfo.get(r.id).count}번 · ${agoText(visitInfo.get(r.id).last)}</span>` : ''}</div>
        <div class="card-body">
          <div class="card-title"><h3>${esc(r._name)}</h3><span class="cat">${esc(r.category)}</span></div>
          <div class="rating">${ratingHtml(r)}</div>
          ${r._sig ? `<div class="menus"><span class="sig-chip">대표</span><b>${esc(r._sig.n)}</b>${r._sig.p ? ` <span class="sig-price">${won(r._sig.p)}</span>` : ''}</div>` : ''}
          ${r._items.length > 1 ? `<ul class="more-menus">${r._items.filter(m => m !== r._sig).slice(0, 3).map(m => `<li><span>${esc(m.n)}</span>${m.p ? `<b>${won(m.p)}</b>` : ''}</li>`).join('')}</ul>` : ''}
          ${meta ? `<div class="meta">${meta}</div>` : ''}
          ${tagsHtml(r, 4)}
        </div>
      </article>`;
    }).join('');
  }
  if (state.view === 'map' && state.loaded && heroReady && !skipMap) renderMap(list);
  // 입력 중인 검색창이 화면에서 움직이지 않도록 스크롤을 보정한다
  if (anchor) {
    const moved = anchor.getBoundingClientRect().top - before;
    if (Math.abs(moved) > 1) window.scrollBy(0, moved);
  }
}

function tagsHtml(r, max = 99) {
  const all = [...r._manual.map(t => [t, '']), ...r._auto.map(t => [t, ' auto'])].slice(0, max);
  if (!all.length) return '';
  return `<div class="tags">${all.map(([t, cls]) => `<span class="tag${cls}">#${esc(t)}</span>`).join('')}</div>`;
}

// ══════════ 데이터 ══════════
async function loadRestaurants() {
  try {
    const rows = await api('GET', '/api/restaurants');
    state.closed = new Map(rows.filter(r => r.closed_at).map(r => [r.id, r.name])); // 제휴 종료된 곳은 숨긴다
    state.restaurants = rows.filter(r => !r.closed_at).map(decorate);
  } catch (e) {
    toast(e.message);
  }
  state.loaded = true;
  intro();
  render();
  // 주소 끝에 #r12 처럼 붙이면 그 음식점을 바로 연다 (링크 공유용)
  const linked = location.hash.match(/^#r(\d+)$/);
  if (linked && byId(Number(linked[1]))) openDetail(Number(linked[1]));
  if (location.hash === '#log' && myName(false)) loadVisits().then(openLog); // #log: 내 기록(식대) 바로 열기
}

// ══════════ 상세 / 평가 ══════════
const byId = id => state.restaurants.find(r => r.id === id);
const fmtDate = s => {
  const d = new Date(String(s).replace(' ', 'T') + 'Z');
  return isNaN(d) ? '' : d.toLocaleDateString('ko-KR');
};
let draftRating = 0;
const starClass = n => (n <= draftRating ? 'on' : n - 0.5 === draftRating ? 'half' : '');
const STAR_WORDS = ['', '다신 안 가요 😵', '그냥 그래요 😐', '괜찮아요 🙂', '맛있어요 😋', '인생 맛집! 🤩'];

// 공유: 휴대폰은 공유 시트(카톡 등), PC는 링크 복사
function shareRestaurant(r) {
  const url = location.origin + location.pathname + '#r' + r.id;
  const bits = [r.category, r._sig && r._sig.n ? '대표 ' + r._sig.n + (r._sig.p ? ' ' + won(r._sig.p) : '') : '', r._walk != null ? '도보 ' + r._walk + '분' : ''].filter(Boolean);
  const text = '오늘 점심 여기 어때요? ' + r._name + (bits.length ? ' (' + bits.join(' · ') + ')' : '');
  return shareOut(r._name + ' · MoMuChi', text, url);
}
// 오늘의 추천 묶음 공유
function sharePicks() {
  const picks = state.picks || [];
  if (!picks.length) return;
  const lines = picks.map((r, i) => {
    const m = r._item || r._sig;
    const bits = [m && m.n ? m.n + (m.p ? ' ' + won(m.p) : '') : '', r._walk != null ? '도보 ' + r._walk + '분' : ''].filter(Boolean);
    return (i + 1) + '. ' + r._name + (bits.length ? ' — ' + bits.join(' · ') : '');
  });
  return shareOut('오늘의 추천 · MoMuChi', '오늘 점심 어디 갈까요? MoMuChi 추천\n' + lines.join('\n'), location.origin + location.pathname);
}
async function shareOut(title, text, url) {
  const dlg = document.querySelector('dialog[open]');
  if (navigator.share && matchMedia('(pointer: coarse)').matches) {
    try { await navigator.share({ title, text, url }); return; }
    catch (e) { if (e && e.name === 'AbortError') return; }
  }
  const full = text + '\n' + url;
  try { await navigator.clipboard.writeText(full); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = full; ta.style.cssText = 'position:fixed;opacity:0';
    (dlg || document.body).appendChild(ta); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* 복사 불가 */ }
    ta.remove();
    if (!ok) return void prompt('아래 링크를 복사해서 보내세요', url);
  }
  toast('복사했습니다. 붙여넣어 보내세요');
}

async function openDetail(id) {
  state.detailId = id;
  state.editReview = null;
  state.reviews = null;
  state.visitors = null;
  draftRating = 0;
  renderDetail(null);
  const dlg = $('#dlgDetail');
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
  try {
    const [reviews, visitors] = await Promise.all([api('GET', `/api/restaurants/${id}/reviews`), api('GET', `/api/restaurants/${id}/visits`)]);
    if (state.detailId === id) { state.reviews = reviews; state.visitors = visitors; renderDetail(reviews); }
  } catch (e) { toast(e.message); }
}

function renderDetail(reviews) {
  const r = byId(state.detailId);
  if (!r) return $('#dlgDetail').close();
  const row = (k, v) => (v ? `<dt>${k}</dt><dd>${v}</dd>` : '');
  const naverUrl = 'https://map.naver.com/p/search/' + encodeURIComponent(`${r._name} ${r.address}`.trim());
  const me = LS.get('nickname', '');
  const priced = r._items.some(m => m.p);
  const editing = state.editReview;
  $('#detail').innerHTML = `
    ${r._photos.length ? `<div class="gallery">${r._photos.map(u => `<img src="${esc(thumb(u, 'C640x480'))}" data-o="${esc(u)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="imgFail(this)">`).join('')}</div>` : ''}
    <div class="d-cols"><div class="d-col">
    <div class="d-head">
      <div>
        <span class="cat">${esc(r.category)}${r._badge ? ' · ' + esc(r._badge) : ''}</span>
        <h2>${esc(r._name)}${r._new ? ' <span class="new-tag">NEW</span>' : ''}</h2>
        <div class="rating">${ratingHtml(r)}</div>
      </div>
      <button type="button" class="btn small share-btn" data-act="share"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3M7 8l5-5 5 5M5 13v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6"/></svg>공유</button>
    </div>
    ${r._reasons.length ? `<div class="why big">${r._reasons.map(x => `<i>${esc(x)}</i>`).join('')}</div>` : ''}
    <dl class="d-info">
      ${row('가격', r.price != null ? '1인 약 ' + won(r.price) : '')}
      ${row('거리', r._walk != null ? `도보 ${r._walk}분${r.walk_min == null ? ' (현재 위치 기준 추정)' : ''}` : '')}
      ${row('주소', esc(r.address))}
      ${row('전화', r.phone ? `<a href="tel:${esc(r.phone)}">${esc(r.phone)}</a>` : '')}
      ${row('메모', esc(r.memo))}
      <dt>지도</dt><dd><a href="${esc(r.nv_link || naverUrl)}" target="_blank" rel="noopener">네이버 지도</a>${r.link ? ` · <a href="${esc(r.link)}" target="_blank" rel="noopener">카카오맵</a>` : ''}</dd>
      ${row('네이버', r.nv_link ? `${r.nv_score ? `★ ${r.nv_score.toFixed(2)} ` : ''}${nvReviewLinks(r)}${r.nv_tip ? `<br><span class="hint">“${esc(r.nv_tip)}”</span>` : ''}` : '')}
    </dl>
    ${r._items.length ? `<div class="d-section"><h3>메뉴</h3>
      <div class="sig-box">${r._sig.i ? `<img class="sig-img" src="${esc(thumb(fixPhoto(r._sig.i), 'C160x160'))}" data-o="${esc(fixPhoto(r._sig.i))}" alt="" referrerpolicy="no-referrer" onerror="imgFail(this)">` : ''}<span class="sig-chip">대표 메뉴</span><strong>${esc(r._sig.n)}</strong>${r._sig.p ? `<b>${won(r._sig.p)}</b>` : ''}</div>
      ${r._item && r._item.n !== r._sig.n ? `<div class="sig-box today"><span class="sig-chip">오늘 추천</span><strong>${esc(r._item.n)}</strong>${r._item.p ? `<b>${won(r._item.p)}</b>` : ''}</div>` : ''}
      <ul class="menu-list${priced ? '' : ' plain'}">${r._items.filter(m => m !== r._sig && !(r._item && m.n === r._item.n)).slice(0, 14).map(m =>
        `<li${r._item && m.n === r._item.n ? ' class="hit"' : ''}><span>${esc(m.n)}${m.side ? ' <small class="side">곁들임</small>' : ''}</span>${m.p ? `<b>${won(m.p)}</b>` : ''}</li>`).join('')}</ul></div>` : ''}
    ${tagsHtml(r)}
    ${r.link || r.nv_link ? `<p class="hint">${/(ldb|pup-review|naverbooking|myplace)-phinf\.pstatic\.net/.test(r.image) ? '사진·메뉴·리뷰 출처: 네이버 플레이스' : `사진·메뉴 출처: 카카오맵${r.nv_link ? ' · 리뷰 수·별점 출처: 네이버 플레이스' : ''}`}</p>` : ''}
    <div class="dlg-actions">
      <button class="btn small danger" data-act="delete">삭제</button>
      <button class="btn small" data-act="edit">정보 수정</button>
    </div>
    </div><div class="d-col ours">
    <div class="ours-head"><span class="ours-chip">💬 우리 이야기</span><span class="ours-sub">우리가 남긴 평가와 방문 기록</span></div>
    ${visitBoxHtml(r)}
    <div class="d-section">
      <h3>${editing ? '내 평가 수정' : '평가 남기기'}</h3>
      <form class="review-form${editing ? ' editing' : ''}" id="formReview">
        <div class="line">
          <div class="star-input" role="radiogroup" aria-label="별점">
            ${[1, 2, 3, 4, 5].map(n => `<button type="button" data-star="${n}" class="${starClass(n)}" aria-label="${n}점 ${n > 1 ? ` (왼쪽 절반을 누르면 ${n - 0.5}점)` : ''}">★</button>`).join('')}
          </div>
          <span class="star-label" id="starLabel">${starWord(draftRating)}</span>
          <input name="nickname" placeholder="닉네임" maxlength="20" required value="${esc(editing ? editing.nickname : me)}"${editing ? ' readonly' : ''}>
        </div>
        <textarea name="comment" rows="2" maxlength="500" placeholder="한 줄 후기 (선택) — 추천 메뉴, 웨이팅, 양 등">${editing ? esc(editing.comment) : ''}</textarea>
        <div class="dlg-actions">${editing ? '<button type="button" class="btn" data-act="cancel-edit">취소</button>' : ''}<button class="btn primary">${editing ? '수정 저장' : '평가 등록'}</button></div>
      </form>
    </div>
    <div class="d-section"${reviews && !reviews.length ? ' hidden' : ''}>
      <h3>우리 평가 ${reviews ? reviews.length : ''}</h3>
      <div id="reviews">${reviews == null ? '<p class="hint">불러오는 중…</p>'
        : reviews.length ? reviews.map(v => `
          <div class="review${editing && editing.id === v.id ? ' editing' : ''}">
            <div class="review-top">
              <span><span class="who">${esc(v.nickname)}</span> <span class="rating">${starsHtml(v.rating)}</span></span>
              <span class="when">${fmtDate(v.created_at)}${v.nickname === me ? ` <button class="btn small" data-edit-review="${v.id}">수정</button> <button class="btn small danger" data-del-review="${v.id}">삭제</button>` : ''}</span>
            </div>
            ${v.comment ? `<p>${esc(v.comment)}</p>` : ''}
          </div>`).join('')
        : '<p class="hint">첫 평가를 남겨 주세요.</p>'}</div>
    </div>
    ${visitorsHtml()}
    </div></div>`;
}

// 다녀온 기록: 누가 언제 갔는지 (평가처럼 모두에게 보인다)
function visitorsHtml() {
  const list = state.visitors;
  if (!list) return '';
  const auto = sikdaeOn() ? '<p class="went-auto">내 식사는 식권대장 결제 내역에서 자동으로 들어와요</p>' : '';
  if (!list.length) return auto && `<div class="d-section"><h3>다녀온 기록</h3><div class="went-empty">아직 다녀온 사람이 없어요</div>${auto}</div>`;
  // 한 사람당 한 줄로 묶는다: 몇 번 왔는지 · 마지막으로 온 날 · 최근 날짜 몇 개
  const me = myName(false), week = ['일', '월', '화', '수', '목', '금', '토'];
  const day = d => `${shortDate(d)} ${week[new Date(d + 'T00:00:00').getDay()]}`;
  const by = new Map();
  for (const v of list) { if (!by.has(v.nickname)) by.set(v.nickname, []); by.get(v.nickname).push(v.visited_on); }
  const people = [...by].sort((a, b) => (b[0] === me) - (a[0] === me) || (a[1][0] < b[1][0] ? 1 : a[1][0] > b[1][0] ? -1 : b[1].length - a[1].length));
  const SHOW = 5, DAYS = 4; // 날짜는 휴대폰에서도 한 줄에 들어가는 만큼만
  const row = ([name, days]) => `<li class="${name === me ? 'me' : ''}">
      <div class="went-top"><b>${esc(name)}</b>${name === me ? '<em>나</em>' : ''}<span class="went-n">${days.length}번</span><span class="went-last">마지막 ${agoText(days[0])}</span></div>
      <div class="went-days">${days.slice(0, DAYS).map(d => `<i>${day(d)}</i>`).join('')}</div></li>`;
  return `<div class="d-section">
    <h3>다녀온 기록<small class="went-sum"><b>${people.length}</b>명 · <b>${list.length}</b>번${people.length > SHOW ? ` · 최근 ${SHOW}명` : ''}</small></h3>
    <ul class="went">${people.slice(0, SHOW).map(row).join('')}</ul>
    ${auto}
  </div>`;
}

// 네이버 방문자 리뷰·블로그 리뷰를 새 창에서 바로 연다 (리뷰 탭으로)
function nvReviewLinks(r) {
  const id = (String(r.nv_link).match(/place\/(\d+)/) || [])[1];
  const link = (tab, label, n) => (id
    ? `<a class="nv-go" href="https://m.place.naver.com/place/${id}/review/${tab}" target="_blank" rel="noopener">${label} <b>${(n || 0).toLocaleString()}</b><i>↗</i></a>`
    : `<span class="nv-go">${label} <b>${(n || 0).toLocaleString()}</b></span>`);
  return `<span class="nv-links">${link('visitor', '방문자 리뷰', r.nv_visitors)}${link('ugc', '블로그 리뷰', r.nv_blogs)}</span>`;
}

function visitBtnLabel(id, date) {
  const vi = visitInfo.get(id), had = !!(vi && vi.dates.has(date)), today = date === todayKey();
  return { had, text: had ? (today ? '✓ 오늘 기록됨' : `✓ ${shortDate(date)} 기록됨`) : (today ? '오늘 먹었어요' : `${shortDate(date)}에 먹었어요`) };
}
function visitBoxHtml(r) {
  if (sikdaeOn()) return ''; // 식권대장 연동 중엔 직접 적을 게 없고, 내 횟수·마지막 방문은 아래 '다녀온 기록'의 내 줄에 나온다
  const vi = visitInfo.get(r.id);
  const today = todayKey();
  const lb = visitBtnLabel(r.id, today);
  const paid = (r._item && r._item.p) || (r._sig && !r._sig.side && r._sig.p) || r.price || '';
  const mine = vi ? `<b>${vi.count}번</b> 왔어요 · 마지막 ${shortDate(vi.last)} (${agoText(vi.last)})` : '아직 안 가본 곳';
  return `<div class="visit-box">
    <div class="vb-head">
      <strong>${sikdaeOn() ? '내 방문 기록' : '여기서 먹었어요'}</strong>
      <span>${mine}</span>
    </div>
    ${sikdaeOn() ? '<p class="vb-note">식사 기록은 식권대장 결제 내역에서 자동으로 들어옵니다.</p>' : ''}
    <div class="vb-row"${sikdaeOn() ? ' hidden' : ''}>
      <label class="vb-f"><span>날짜</span><input type="date" id="visitDate" max="${today}" value="${today}"></label>
      <label class="vb-f"><span>쓴 금액</span><span class="vb-won"><input type="number" id="visitAmt" min="0" step="100" inputmode="numeric" value="${paid}" placeholder="0"><i>원</i></span></label>
      <button type="button" class="btn primary${lb.had ? ' on' : ''}" data-act="visit" id="visitBtn">${lb.text}</button>
    </div>
    <p class="vb-note" id="visitNote"${sikdaeOn() ? ' hidden' : ''}>${lb.had ? '다시 누르면 기록이 지워집니다.' : '쓴 금액은 내 기록의 이번 달 식대에서 빠집니다.'}</p>
  </div>`;
}

async function toggleVisit(id, date, amount) {
  const name = myName(true);
  if (!name) return toast('닉네임이 필요합니다.');
  const vi = visitInfo.get(id);
  const had = !!(vi && vi.dates.has(date));
  await api(had ? 'DELETE' : 'POST', `/api/restaurants/${id}/visits`, { nickname: name, date, amount });
  state.visits = await api('GET', '/api/visits?nickname=' + encodeURIComponent(name));
  indexVisits();
  updateLogBtn();
  await refreshOne(id);
  toast(had ? `${shortDate(date)} 방문 기록을 지웠습니다.` : `${shortDate(date)} 방문을 기록했습니다.`);
}

// ══════════ 내 기록 ══════════
// 식대: 근무일 하루 1만원. 주말·공휴일, 그리고 연차·외근·출장인 날은 빠진다.
const OFF_KINDS = ['연차', '외근', '출장'];
const DAILY = 10000;
const HOLIDAYS = new Set(('2026-12-25 2027-01-01 2027-02-08 2027-02-09 2027-03-01 2027-05-05 2027-05-13 2027-08-16 ' +
  '2027-09-14 2027-09-15 2027-09-16 2027-10-04 2027-10-11 2027-12-27').split(' '));
const pad2 = n => String(n).padStart(2, '0');
function monthInfo(ym) {
  const [y, m] = ym.split('-').map(Number);
  const off = state.dayoffs, spent = new Map(), today = todayKey();
  for (const v of state.visits) if (v.visited_on.startsWith(ym)) spent.set(v.visited_on, (spent.get(v.visited_on) || 0) + (v.amount || 0));
  const cells = [];
  let work = 0, leave = 0, left = 0, used = 0;
  const kinds = {};
  for (let d = 1, n = new Date(y, m, 0).getDate(); d <= n; d++) {
    const key = ym + '-' + pad2(d), dow = new Date(y, m - 1, d).getDay();
    const kind = dow === 0 || dow === 6 ? 'we' : HOLIDAYS.has(key) ? 'hol' : off[key] && !spent.has(key) ? 'off' : 'work';
    if (kind === 'work') { work++; if (key >= today && !spent.has(key)) left++; }
    if (kind === 'off') { leave++; kinds[off[key]] = (kinds[off[key]] || 0) + 1; }
    used += spent.get(key) || 0;
    cells.push({ d, key, dow, kind, off: off[key], amt: spent.get(key), has: spent.has(key), today: key === today });
  }
  // 식대: 직접 정한 금액이 있으면 그 금액에서 연차만큼 빼고, 없으면 근무일 × 1만원
  // 식권대장으로 로그인했으면 이번 달은 식권대장 숫자가 기준이다: 받은 식대 = 식권대장 잔액 + 이번 달 식권대장 결제 합계
  const sk = LS.get('sikdae', null);
  const live = ym === today.slice(0, 7) && sk && sk.balance != null && sikdaeOn();
  const paid = live ? state.visits.reduce((t, v) => t + (v.sikdae && v.visited_on.startsWith(ym) ? v.amount || 0 : 0), 0) : 0;
  const locked = sikdaeOn(); // 식권대장으로 로그인했으면 식대를 직접 고치지 않는다
  const future = ym > today.slice(0, 7);
  const set = live || (locked && future) ? null : state.budgets[ym], base = live ? sk.balance + paid : set != null ? set : (work + leave) * DAILY;
  const budget = Math.max(0, base - leave * DAILY);
  return { y, m, cells, work, leave, kinds, left, used, set, live, locked, future, base, hold: base - budget, budget, remain: budget - used };
}
// 상단 버튼: 닉네임과 이번 달 남은 식대
function updateLogBtn() {
  const name = myName(false), btn = $('#btnLog');
  if (!name) { btn.textContent = '로그인'; btn.title = '식권대장 계정으로 로그인'; LS.set('logBtn', null); return; }
  const mi = monthInfo(todayKey().slice(0, 7));
  const text = mi.remain < 0 ? won(-mi.remain) + ' 초과' : won(mi.remain) + ' 남음';
  btn.innerHTML = `<span class="who">${esc(name)}</span><b class="${mi.remain < 0 ? 'over' : ''}">${text}</b>`;
  LS.set('logBtn', { name, text, over: mi.remain < 0, day: todayKey() }); // 다음에 열 때 처음부터 이 글자를 보여 준다 (index.html)
  btn.title = '내 기록 · 이번 달 식대';
}
function shiftMonth(ym, by) {
  const [y, m] = ym.split('-').map(Number), d = new Date(y, m - 1 + by, 1);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1);
}

function renderLog() {
  updateLogBtn();
  const name = myName(false);
  const ym = state.logMonth || (state.logMonth = todayKey().slice(0, 7));
  const mi = monthInfo(ym);
  const list = state.visits.filter(v => v.visited_on.startsWith(ym));
  const week = ['일', '월', '화', '수', '목', '금', '토'];
  const cell = c => {
    const txt = c.kind === 'off' ? c.off : c.kind === 'hol' ? '공휴일' : c.has ? (c.amt ? c.amt.toLocaleString('ko-KR') : '방문') : '';
    const next = OFF_KINDS[OFF_KINDS.indexOf(c.off) + 1];
    const cls = 'cal-d ' + c.kind + (c.kind === 'off' ? ' k' + OFF_KINDS.indexOf(c.off) : '') + (c.has ? ' paid' : '') + (c.today ? ' today' : '');
    if (c.has && c.kind === 'work') return `<button type="button" class="${cls}" data-paid="${c.key}" title="식사 기록이 있는 날"><i>${c.d}</i><em>${txt}</em></button>`;
    return c.kind === 'work' || c.kind === 'off'
      ? `<button type="button" class="${cls}" data-off="${c.key}" title="${next ? next + '(으)로 표시' : '표시 지우기'}"><i>${c.d}</i><em>${txt}</em></button>`
      : `<span class="${cls}"><i>${c.d}</i><em>${txt}</em></span>`;
  };
  const pct = n => (mi.base > 0 ? Math.max(0, Math.min(100, n / mi.base * 100)) : 0).toFixed(1);
  const dayName = d => week[new Date(d + 'T00:00:00').getDay()];
  $('#log').innerHTML = `
    <div class="log-head"><span class="cat">내 기록</span>
      <h2>${esc(name)}<button type="button" class="link" data-act="rename">닉네임 바꾸기</button><button type="button" class="link" data-act="logout">로그아웃</button></h2>
      ${sikdaeLive() ? '' : `<button type="button" class="btn small" data-act="sikdae">${sikdaeOn() ? '식권대장 다시 로그인' : '식권대장 로그인'}</button>`}</div>
    <section class="wallet">
      <div class="cal-nav"><button type="button" data-month="-1" aria-label="이전 달">‹</button>
        <b>${mi.y}년 ${mi.m}월</b>
        <button type="button" data-month="1" aria-label="다음 달">›</button></div>
      <p class="wallet-k">${mi.remain < 0 ? '초과해서 쓴 돈' : '더 쓸 수 있는 돈'}</p>
      <p class="wallet-n${mi.remain < 0 ? ' over' : ''}"><b>${Math.abs(mi.remain).toLocaleString('ko-KR')}</b>원</p>
      <p class="wallet-s">${mi.left && mi.remain > 0 ? `남은 근무일 ${mi.left}일 · 하루 ${won(Math.floor(mi.remain / mi.left / 100) * 100)}꼴` : '&nbsp;'}</p>
      <div class="bar" aria-hidden="true"><i style="width:${pct(mi.used)}%"></i><u style="width:${pct(mi.hold)}%"></u></div>
      ${sikdaeNote()}
      <dl class="ledger">
        <div><dt>받은 식대</dt>
 <dd>${mi.locked ? won(mi.base) : `<button type="button" data-act="budget" title="식대 금액 바꾸기">${won(mi.base)} ✎</button>`}</dd>
          <small>${mi.live ? '식권대장 기준' : mi.locked && mi.future ? `예상 · 평일 ${mi.work + mi.leave}일 × ${DAILY / 10000}만원` : mi.set != null ? '직접 입력' : `평일 ${mi.work + mi.leave}일 × ${DAILY / 10000}만원`}</small></div>
        <div class="l-used"><dt>쓴 금액</dt><dd>${won(mi.used)}</dd><small>식사 ${list.length}번</small></div>
        <div class="l-hold"><dt>남겨야 하는 돈</dt><dd>${won(mi.hold)}</dd>
          <small>${mi.leave ? OFF_KINDS.filter(k => mi.kinds[k]).map(k => `${k} ${mi.kinds[k]}`).join(' · ') + '일' : '연차·외근·출장 없음'}</small></div>
      </dl>
    </section>
    <section class="log-sec">
      <div class="log-sec-head"><h3>달력</h3>
        <div class="legend"><span class="lg-paid">식사</span><span class="lg-k0">연차</span><span class="lg-k1">외근</span><span class="lg-k2">출장</span></div></div>
      <div class="cal">${week.map(w => `<span class="cal-h">${w}</span>`).join('')}${'<span></span>'.repeat(mi.cells[0].dow)}${mi.cells.map(cell).join('')}</div>
      <div class="cal-tip">
        <div class="tip-row"><span class="tip-k">평일을 누르면</span><span class="tip-steps"><i class="k0">연차</i><i class="k1">외근</i><i class="k2">출장</i><i>지움</i></span></div>
        <div class="tip-row"><span class="tip-k">표시한 날은</span><span>하루 <b>${won(DAILY)}</b>씩 남겨 둬요</span></div>
      </div>
    </section>
    <section class="log-sec">
      <div class="log-sec-head"><h3>${mi.m}월 식사 <span class="count">${list.length}</span></h3></div>
      ${list.length ? `<ul class="log-list">${list.map(v => {
        const r = byId(v.restaurant_id);
        return `<li><span class="when">${shortDate(v.visited_on)} ${dayName(v.visited_on)}</span>
          <button class="link" data-id="${v.restaurant_id}">${esc(r ? r._name : state.closed && state.closed.has(v.restaurant_id) ? state.closed.get(v.restaurant_id) + ' (제휴 종료)' : '(삭제된 음식점)')}</button>
          ${v.sikdae ? `<span class="amt sk" title="식권대장 결제 내역">${won(v.amount || 0)}</span>`
            : `<button type="button" class="amt${v.amount == null ? ' empty' : ''}" data-amt="${v.restaurant_id}|${v.visited_on}" title="금액 고치기">${v.amount != null ? won(v.amount) : '금액 입력'}</button>
          <button type="button" class="del" data-unvisit="${v.restaurant_id}|${v.visited_on}" aria-label="기록 지우기" title="기록 지우기">✕</button>`}</li>`;
      }).join('')}</ul>` : `<p class="hint">${sikdaeOn() ? '이 달 결제 내역이 없습니다.' : '이 달 기록이 없습니다. 음식점을 열어 <b>오늘 여기서 먹었어요</b>를 눌러 보세요.'}</p>`}
    </section>
    <div class="log-stats two"><div><b>${state.visits.length.toLocaleString('ko-KR')}번</b>전체 방문</div><div><b>${visitInfo.size.toLocaleString('ko-KR')}곳</b>가본 곳</div></div>`;
}
// ── 식권대장에서 불러오기 ──
// 마지막으로 불러온 결과(잔액·사이트에 없는 식당 내역)는 이 기기에만 적어 둔다. 비밀번호는 어디에도 남기지 않는다.
const sikdaeOn = () => !!(LS.get('sikdae', null) && myName(false)); // 식권대장으로 로그인한 상태인지
const sikdaeLive = () => { const sk = LS.get('sikdae', null); return sikdaeOn() && !!sk.token; }; // 만료 시각은 어림값이라 믿지 않는다: 식권대장이 실제로 거절했을 때만 풀린 것으로 본다 // 로그인이 살아 있는지
// 로그인해 둔 기기는 사이트를 열 때·다시 볼 때·내 기록을 열 때마다 식권대장 내역을 알아서 새로 받는다 (1분 안에는 다시 받지 않음, 비밀번호 없이)
let syncing = false;
async function autoSync() {
  const sk = LS.get('sikdae', null);
  if (syncing || !sikdaeLive() || Date.now() - sk.at < 60000) return;
  syncing = true;
  try {
    const r = await apiCall('POST', '/api/sikdae/sync', { token: sk.token, guid: sk.guid, refresh: sk.refresh, nickname: sk.nickname });
    // 응답을 기다리는 사이에 로그아웃했거나 다른 계정으로 바뀌었으면, 받아 온 결과로 로그인을 되살리지 않는다
    const now = LS.get('sikdae', null);
    if (!now || now.token !== sk.token || !myName(false)) return;
    if (r.expired) LS.set('sikdae', { ...sk, token: '' }); // 로그인이 풀렸다 → '다시 로그인' 버튼이 나온다
    else {
      if (r.nickname && r.nickname !== myName(false)) LS.set('nickname', r.nickname); // 다른 기기에서 닉네임을 바꿨으면 이 기기도 따라간다
      LS.set('sikdae', { ...sk, ...(r.session || {}), nickname: r.nickname || sk.nickname, balance: r.balance, at: Date.now() });
      await loadVisits(); updateLogBtn();
    }
    if ($('#dlgLog').open) renderLog();
  } catch { /* 다음에 다시 시도한다 */ }
  finally { syncing = false; if (syncPending) { syncPending = false; render(); } }
}
// 로그아웃: 이 기기에 적어 둔 닉네임과 식권대장 로그인 상태를 지운다. 서버의 기록은 그대로 남아 다시 로그인하면 보인다.
async function logout() {
  if (!confirm('로그아웃할까요? 기록은 지워지지 않고, 다시 로그인하면 그대로 보입니다.')) return;
  LS.set('nickname', '');
  LS.set('sikdae', null);
  LS.set('logBtn', null);
  if ($('#dlgLog').open) $('#dlgLog').close();
  await loadVisits();
  updateLogBtn();
  render();
  toast('로그아웃했습니다.');
}
function sikdaeNote() {
  const sk = LS.get('sikdae', null);
  if (!sk || !sikdaeOn() || sk.balance == null) return '';
  const t = new Date(sk.at);
  return `<p class="wallet-sk">식권대장 실제 잔액 <b>${won(sk.balance)}</b> <span>${t.getMonth() + 1}/${t.getDate()} ${pad2(t.getHours())}:${pad2(t.getMinutes())} 기준</span></p>`;
}
function openSikdae() {
  $('#skMsg').textContent = '';
  $('#formSikdae').elements.pw.value = '';
  if (!$('#dlgSikdae').open) $('#dlgSikdae').showModal();
}
$('#formSikdae').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('button.primary'), msg = $('#skMsg');
  const id = f.elements.id.value.trim(), pw = f.elements.pw.value;
  if (!id || !pw) return;
  btn.disabled = true;
  msg.textContent = '식권대장에서 불러오는 중…';
  try {
    let r = await api('POST', '/api/sikdae/sync', { id, pw, nickname: myName(false) });
    if (r.needNickname) { // 이 계정으로는 처음: 닉네임을 정한 뒤 다시 보낸다
      const name = myName(true);
      if (!name) { msg.textContent = '닉네임을 정해야 기록을 저장할 수 있습니다.'; return; }
      r = await api('POST', '/api/sikdae/sync', { id, pw, nickname: name });
    }
    f.elements.pw.value = '';
    if (r.nickname !== myName(false)) LS.set('nickname', r.nickname); // 이 계정으로 쓰던 닉네임으로 잇는다
    LS.set('sikdae', { nickname: r.nickname, balance: r.balance, at: Date.now(), ...(r.session || {}) });
    closeCoach();
    await loadVisits();
    $('#dlgSikdae').close();
    openLog();
    toast(`식권대장 결제 내역 ${r.count}건을 가져왔습니다.`);
  } catch (err) { msg.textContent = err.message; }
  finally { btn.disabled = false; }
});

function openLog() {
  if (!myName(false)) return openSikdae(); // 로그인 전이면 로그인부터
  autoSync();

  renderLog();
  if (!$('#dlgLog').open) $('#dlgLog').showModal();
}

async function refreshOne(id) {
  const fresh = decorate(await api('GET', `/api/restaurants/${id}`));
  const i = state.restaurants.findIndex(r => r.id === id);
  if (i >= 0) state.restaurants[i] = fresh; else state.restaurants.push(fresh);
  render();
}

$('#detail').addEventListener('click', async e => {
  const id = state.detailId;
  const star = e.target.closest('[data-star]');
  if (star) {
    // 별의 왼쪽 절반을 누르면 반 개 (키보드로 누르면 한 개)
    const box = star.getBoundingClientRect(), n = Number(star.dataset.star);
    draftRating = Math.max(1, e.detail && e.clientX - box.left < box.width / 2 ? n - 0.5 : n); // 최저는 1점
    for (const b of $('#detail').querySelectorAll('[data-star]')) b.className = starClass(Number(b.dataset.star));
    return;
  }
  const edit = e.target.closest('[data-edit-review]');
  if (edit) {
    const review = (state.reviews || []).find(v => v.id === Number(edit.dataset.editReview));
    if (!review) return;
    state.editReview = review;
    draftRating = review.rating;
    renderDetail(state.reviews);
    $('#formReview').scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('#formReview textarea').focus({ preventScroll: true });
    return;
  }
  if (e.target.closest('[data-act="cancel-edit"]')) {
    state.editReview = null;
    draftRating = 0;
    return renderDetail(state.reviews);
  }
  const del = e.target.closest('[data-del-review]');
  try {
    if (del) {
      if (!confirm('이 평가를 삭제할까요?')) return;
      await api('DELETE', `/api/reviews/${del.dataset.delReview}`, { nickname: LS.get('nickname', '') });
      await refreshOne(id);
      return openDetail(id);
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'visit') {
      await toggleVisit(id, ($('#visitDate') && $('#visitDate').value) || todayKey(), $('#visitAmt') ? $('#visitAmt').value : '');
      state.visitors = await api('GET', `/api/restaurants/${id}/visits`);
      return renderDetail(state.reviews);
    }
    if (act === 'share') return shareRestaurant(byId(id));
    if (act === 'edit') { $('#dlgDetail').close(); openEdit(id); }
    if (act === 'delete') {
      const r = byId(id);
      if (!confirm(`'${r.name}'을(를) 삭제할까요? 평가 ${r.review_count}개도 함께 지워집니다.`)) return;
      await api('DELETE', `/api/restaurants/${id}`);
      state.restaurants = state.restaurants.filter(x => x.id !== id);
      $('#dlgDetail').close();
      render();
      toast('삭제했습니다.');
    }
  } catch (err) { toast(err.message); }
});

// 날짜를 바꾸면 그 날 기록이 있는지에 맞춰 버튼 글자를 바꾼다
$('#detail').addEventListener('change', e => {
  if (e.target.id !== 'visitDate' || !state.detailId) return;
  const lb = visitBtnLabel(state.detailId, e.target.value || todayKey());
  $('#visitBtn').textContent = lb.text;
  $('#visitBtn').classList.toggle('on', lb.had);
  $('#visitNote').textContent = lb.had ? '다시 누르면 기록이 지워집니다.' : '쓴 금액은 내 기록의 이번 달 식대에서 빠집니다.';
});
$('#detail').addEventListener('submit', async e => {
  e.preventDefault();
  if (e.target.id !== 'formReview') return;
  const id = state.detailId;
  const f = new FormData(e.target);
  const nickname = String(f.get('nickname')).trim();
  if (!draftRating) return toast('별점을 선택해 주세요.');
  if (!nickname) return toast('닉네임을 입력해 주세요.');
  const btn = e.target.querySelector('button.primary');
  btn.disabled = true;
  try {
    const editing = state.editReview;
    if (editing) await api('PUT', `/api/reviews/${editing.id}`, { nickname: editing.nickname, rating: draftRating, comment: f.get('comment') });
    else await api('POST', `/api/restaurants/${id}/reviews`, { nickname, rating: draftRating, comment: f.get('comment') });
    if (!editing && nickname !== myName(false)) { LS.set('nickname', nickname); await loadVisits(); }
    await refreshOne(id);
    toast(editing ? '평가를 수정했습니다.' : '평가를 등록했습니다.');
    openDetail(id);
  } catch (err) { toast(err.message); btn.disabled = false; }
});

// ══════════ 추가 / 수정 ══════════
function openEdit(id) {
  state.editId = id ?? null;
  const r = id != null ? byId(id) : null;
  const form = $('#formEdit');
  form.reset();
  $('#editTitle').textContent = r ? '음식점 정보 수정' : '음식점 추가';
  if (r) {
    for (const k of ['name', 'category', 'price', 'walk_min', 'menus', 'address', 'phone', 'lat', 'lng', 'memo']) {
      form.elements[k].value = r[k] ?? '';
    }
  }
  const manual = r ? r._manual : [];
  state.editExtraTags = manual.filter(t => !VOCAB.includes(t));
  $('#editTags').innerHTML = VOCAB.map(t => chip(t, manual.includes(t), `data-edit-tag="${esc(t)}"`)).join('');
  $('#catList').innerHTML = [...new Set(['한식', '중식', '일식', '양식', '분식', '아시안음식', '프랜차이즈', '샐러드', '카페/디저트', ...state.restaurants.map(x => x.category)])]
    .map(c => `<option value="${esc(c)}">`).join('');
  $('#dlgEdit').showModal();
}

$('#editTags').addEventListener('click', e => {
  const c = e.target.closest('[data-edit-tag]');
  if (!c) return;
  const on = !c.classList.contains('on');
  c.classList.toggle('on', on);
  c.setAttribute('aria-pressed', on);
});

$('#formEdit').addEventListener('submit', async e => {
  e.preventDefault();
  const form = e.target;
  const body = Object.fromEntries(new FormData(form));
  body.tags = [...form.querySelectorAll('[data-edit-tag].on')].map(c => c.dataset.editTag).concat(state.editExtraTags).join(',');
  const before = state.editId != null ? byId(state.editId) : null;
  if (before && body.menus !== before.menus) body.menu_json = []; // 메뉴를 직접 고쳤으면 가져온 메뉴판은 비운다
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    const saved = state.editId != null
      ? await api('PUT', `/api/restaurants/${state.editId}`, body)
      : await api('POST', '/api/restaurants', body);
    const fresh = decorate(saved);
    const i = state.restaurants.findIndex(r => r.id === fresh.id);
    if (i >= 0) state.restaurants[i] = fresh; else state.restaurants.push(fresh);
    $('#dlgEdit').close();
    render();
    toast('저장했습니다.');
  } catch (err) { toast(err.message); }
  btn.disabled = false;
});

// ══════════ 가져오기 ══════════
const ALIASES = {
  name: ['name', 'storename', 'storenm', 'shopname', 'restaurantname', 'placename', 'title', '상호', '상호명', '가게명', '식당명', '식당', '음식점', '음식점명', '매장명', '제휴점명', '제휴식당', '이름'],
  category: ['category', 'categoryname', 'catename', 'foodtype', 'type', '업종', '카테고리', '분류', '종류'],
  address: ['address', 'addr', 'roadaddress', 'fulladdress', 'address1', '주소', '도로명주소'],
  lat: ['lat', 'latitude', 'gpslat', 'y', 'mapy', '위도'],
  lng: ['lng', 'lon', 'long', 'longitude', 'gpslon', 'x', 'mapx', '경도'],
  phone: ['phone', 'tel', 'telephone', 'phonenumber', 'telno', '전화', '전화번호', '연락처'],
  menus: ['menus', 'menu', 'mainmenu', 'menulist', '메뉴', '대표메뉴'],
  price: ['price', 'avgprice', 'averageprice', '가격', '가격대', '평균가격'],
  walk_min: ['walk', 'walkmin', 'walkminutes', '도보', '도보분', '도보시간', '거리분'],
  tags: ['tags', 'tag', '태그'],
  memo: ['memo', 'note', 'description', 'desc', '메모', '비고', '설명'],
  image: ['image', 'img', 'photo', 'thumbnail', '사진', '이미지'],
  link: ['link', 'url', 'homepage', '링크'],
};
const PASS_THROUGH = ['photos', 'menu_json', 'ext_score', 'ext_reviews', 'nv_link', 'nv_score', 'nv_visitors', 'nv_blogs', 'nv_tip']; // 우리 스크립트가 만든 파일을 붙여넣을 때 그대로 통과
const normKey = k => String(k).toLowerCase().replace(/[\s_\-()（）.]/g, '');
const KEY_TO_FIELD = new Map(Object.entries(ALIASES).flatMap(([field, keys]) => keys.map(k => [normKey(k), field])));

function flatten(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(x => (x && typeof x === 'object' ? (x.name ?? x.menuName ?? x.title ?? '') : x)).filter(Boolean).join(',');
  if (typeof v === 'object') return v.name ?? v.title ?? '';
  return String(v).trim();
}

function mapObject(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (PASS_THROUGH.includes(k)) { out[k] = v; continue; }
    const field = KEY_TO_FIELD.get(normKey(k));
    if (field && out[field] === undefined) out[field] = flatten(v);
  }
  // 식권대장 결제 내역처럼 가게 정보가 한 단계 안쪽(storeInfo 등)에 들어 있는 경우
  if (!out.name) {
    for (const v of Object.values(obj)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const inner = mapObject(v);
      if (inner.name) return { ...inner, price: undefined };
    }
  }
  return out;
}

// JSON 안 어디에 있든 "이름 있는 객체들의 배열" 중 가장 큰 것을 찾는다
function findArray(node, best = { items: [] }) {
  if (Array.isArray(node)) {
    const mapped = node.filter(x => x && typeof x === 'object' && !Array.isArray(x)).map(mapObject).filter(x => x.name);
    if (mapped.length > best.items.length) best.items = mapped;
    node.forEach(x => findArray(x, best));
  } else if (node && typeof node === 'object') {
    Object.values(node).forEach(x => findArray(x, best));
  }
  return best;
}

function parseDelimited(text) {
  const delim = text.includes('\t') ? '\t' : ',';
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  row.push(cell); rows.push(row);
  return rows.map(r => r.map(c => c.trim())).filter(r => r.some(Boolean));
}

function parseImport(text) {
  text = text.trim().replace(/^\uFEFF/, '');
  if (!text) return [];
  if (/^[[{]/.test(text)) {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('JSON 형식이 올바르지 않습니다. 전체를 빠짐없이 복사했는지 확인해 주세요.'); }
    return findArray(Array.isArray(data) ? data : [data]).items;
  }
  const rows = parseDelimited(text);
  if (!rows.length) return [];
  const header = rows[0].map(h => KEY_TO_FIELD.get(normKey(h)));
  const fields = header.includes('name') ? header : null;
  const order = ['name', 'category', 'address', 'menus', 'price']; // 제목 줄이 없을 때의 열 순서
  return (fields ? rows.slice(1) : rows).map(r => {
    const out = {};
    r.forEach((v, i) => {
      const f = fields ? fields[i] : order[i];
      if (f && v && out[f] === undefined) out[f] = v;
    });
    return out;
  }).filter(x => x.name);
}

$('#btnPreview').addEventListener('click', () => {
  const box = $('#importPreview');
  state.importItems = null;
  $('#btnDoImport').disabled = true;
  try {
    const items = parseImport($('#importText').value);
    if (!items.length) throw new Error('음식점 이름을 찾지 못했습니다. 첫 줄에 "이름" 열 제목이 있는지 확인해 주세요.');
    state.importItems = items;
    const label = { name: '이름', category: '분류', address: '주소', lat: '위도', lng: '경도', phone: '전화', menus: '메뉴', price: '가격', walk_min: '도보', tags: '태그', memo: '메모' };
    const cols = Object.keys(label).filter(f => items.some(x => x[f]));
    box.innerHTML = `<p><b>${items.length}곳</b>을 찾았습니다. 앞 ${Math.min(5, items.length)}개 미리보기:</p>
      <div class="preview"><table><tr>${cols.map(c => `<th>${label[c]}</th>`).join('')}</tr>
      ${items.slice(0, 5).map(x => `<tr>${cols.map(c => `<td>${esc(x[c] ?? '')}</td>`).join('')}</tr>`).join('')}</table></div>`;
    $('#btnDoImport').disabled = false;
  } catch (err) {
    box.innerHTML = `<p class="preview"><span class="err">${esc(err.message)}</span></p>`;
  }
});

$('#btnDoImport').addEventListener('click', async e => {
  if (!state.importItems) return;
  e.target.disabled = true;
  try {
    const r = await api('POST', '/api/import', { items: state.importItems });
    toast(`새로 ${r.inserted}곳, 갱신 ${r.updated}곳, 변동 없음 ${r.skipped}곳`);
    state.importItems = null;
    $('#importText').value = '';
    $('#importPreview').innerHTML = '';
    $('#dlgImport').close();
    await loadRestaurants();
  } catch (err) { toast(err.message); e.target.disabled = false; }
});

// ══════════ 위치 ══════════
$('#btnGeo').addEventListener('click', async () => {
  $('#geoMsg').textContent = '현재 위치 확인 중…';
  try {
    const loc = await locateByGeo();
    $('#geoMsg').textContent = '';
    $('#dlgLoc').close();
    await setLoc(loc);
  } catch (err) { $('#geoMsg').textContent = err.message; }
});

$('#formLoc').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('#locQuery').value.trim();
  const box = $('#locResults');
  if (!name) return;
  box.innerHTML = '<p class="hint">찾는 중…</p>';
  try {
    const res = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=6&language=ko&countryCode=KR`);
    const results = (await res.json()).results || [];
    box.innerHTML = results.length
      ? results.map((g, i) => `<button type="button" class="btn" data-loc="${i}">${esc(g.name)} <span class="hint">${esc([g.admin1, g.admin2].filter(Boolean).join(' '))}</span></button>`).join('')
      : '<p class="hint">결과가 없습니다. 시·구·동 이름으로 다시 찾아보세요.</p>';
    box.onclick = ev => {
      const b = ev.target.closest('[data-loc]');
      if (!b) return;
      const g = results[Number(b.dataset.loc)];
      $('#dlgLoc').close();
      setLoc({ name: g.name, lat: g.latitude, lng: g.longitude, source: 'manual' });
    };
  } catch { box.innerHTML = '<p class="hint">지역 검색에 실패했습니다.</p>'; }
});

// ══════════ 공통 이벤트 ══════════
function openCard(e) {
  const card = e.target.closest('[data-id]');
  if (!card) return;
  if (e.type === 'keydown') {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
  }
  openDetail(Number(card.dataset.id));
}
for (const sel of ['#list', '#picks']) {
  $(sel).addEventListener('click', openCard);
  $(sel).addEventListener('keydown', openCard);
}

document.addEventListener('click', e => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'loc') { $('#geoMsg').textContent = ''; $('#dlgLoc').showModal(); }
  if (act === 'log') openLog();
  if (act === 'sikdae') openSikdae();
  if (act === 'logout') logout();
  if (act === 'nick-only') { $('#dlgSikdae').close(); if (myName(true)) { closeCoach(); loadVisits().then(openLog); } }
  if (act === 'reload-weather') loadWeather();
  if (act === 'reset') resetFilters();
  if (e.target.closest('[data-close]')) e.target.closest('dialog')?.close();
  if (e.target instanceof HTMLDialogElement) e.target.close(); // 바깥(배경) 클릭
});

const refilter = full => { state.limit = 24; if (full === true) render(); else renderList(); };
function resetFilters() {
  state.q = ''; state.cats.clear(); state.tags.clear(); state.dish = null;
  state.maxPrice = state.maxWalk = state.minRating = null;
  $('#q').value = ''; $('#fPrice').value = ''; $('#fWalk').value = ''; $('#fRating').value = ''; $('#fVisit').value = ''; state.fVisit = '';
  refilter();
}

$('#moods').addEventListener('click', e => {
  const b = e.target.closest('[data-mood]');
  if (!b) return;
  state.mood = state.mood === b.dataset.mood ? null : b.dataset.mood;
  LS.set('mood', { key: state.mood, date: todayKey() });
  state.shuffle = 0;
  intro(); refilter(true);
});
$('#budgets').addEventListener('click', e => {
  const b = e.target.closest('[data-budget]');
  if (!b) return;
  state.budget = b.dataset.budget ? Number(b.dataset.budget) : null;
  LS.set('budget2', state.budget);
  state.shuffle = 0; intro(); refilter(true);
});
$('#parties').addEventListener('click', e => {
  const b = e.target.closest('[data-party]');
  if (!b) return;
  state.party = b.dataset.party ? Number(b.dataset.party) : null;
  LS.set('party2', { n: state.party, date: todayKey() });
  state.shuffle = 0; intro(); refilter(true);
});
// 모바일: 기분도 옆으로 미는 줄 대신 선택 상자로 고른다 (같은 버튼을 누른 것과 똑같이 처리)
$('#moodSel').addEventListener('change', e => {
  const v = e.target.value, b = $('#moods').querySelector('[data-mood="' + (v || state.mood) + '"]');
  if (b && (v ? state.mood !== v : state.mood)) b.click();
});
$('#budgetSel').addEventListener('change', e => {
  state.budget = e.target.value ? Number(e.target.value) : null;
  LS.set('budget2', state.budget);
  state.shuffle = 0; intro(); refilter(true);
});
$('#partySel').addEventListener('change', e => {
  state.party = e.target.value ? Number(e.target.value) : null;
  LS.set('party2', { n: state.party, date: todayKey() });
  state.shuffle = 0; intro(); refilter(true);
});
$('#prefSel').addEventListener('change', e => {
  state.pref = e.target.value;
  LS.set('pref', state.pref);
  state.shuffle = 0; intro(); refilter(true);
});
$('#q').addEventListener('input', e => { state.q = e.target.value; refilter(); });
const numOrNull = v => (v === '' ? null : Number(v));
$('#fPrice').addEventListener('change', e => { state.maxPrice = numOrNull(e.target.value); refilter(); });
$('#fWalk').addEventListener('change', e => { state.maxWalk = numOrNull(e.target.value); refilter(); });
$('#fRating').addEventListener('change', e => { state.minRating = numOrNull(e.target.value); refilter(); });
$('#fSort').addEventListener('change', e => { state.sort = e.target.value; refilter(); });
const toggle = (set, v) => { set.has(v) ? set.delete(v) : set.add(v); refilter(); };
$('#catChips').addEventListener('click', e => {
  if (e.target.closest('[data-clear-dish]')) { state.dish = null; return refilter(); }
  const c = e.target.closest('[data-cat]'); if (c) toggle(state.cats, c.dataset.cat);
});
const fsheet = on => document.body.classList.toggle('fsheet-open', on);
$('#btnFilter').addEventListener('click', () => fsheet(true));
$('#fsheetBg').addEventListener('click', () => fsheet(false));
$('#fsheet').addEventListener('click', e => { const a = e.target.closest('[data-fsheet]'); if (!a) return; if (a.dataset.fsheet === 'reset') { const q = state.q; resetFilters(); state.q = q; $('#q').value = q; refilter(); } else fsheet(false); });
addEventListener('keydown', e => { if (e.key === 'Escape') fsheet(false); });
$('#tagChips').addEventListener('click', e => { const c = e.target.closest('[data-tag]'); if (c) toggle(state.tags, c.dataset.tag); });
// 더 보기: 보고 있던 자리는 그대로 두고 그 아래로 목록만 이어 붙인다 (버튼을 따라 맨 아래로 끌려가지 않게)
$('#btnMore').addEventListener('click', () => {
  const y = window.scrollY;
  state.limit += 24;
  renderList();
  const keep = () => window.scrollTo({ top: y, behavior: 'instant' });
  keep(); requestAnimationFrame(keep);
});
$('#btnSharePicks').addEventListener('click', sharePicks);
$('#btnShuffle').addEventListener('click', e => {
  const b = e.currentTarget; b.classList.remove('spin'); void b.offsetWidth; b.classList.add('spin'); // 주사위 굴리기
  (state.picks || []).forEach((r, i) => shownPenalty.set(r.id, (shownPenalty.get(r.id) || 0) + (i ? 2 : 3)));
  const top = (state.picks || [])[0];
  if (top && top._best) dishPenalty.set(top._best.key, (dishPenalty.get(top._best.key) || 0) + 5); // 방금 1순위였던 메뉴 종류는 크게 뒤로
  for (const r of (state.picks || []).slice(1)) if (r._best) dishPenalty.set(r._best.key, (dishPenalty.get(r._best.key) || 0) + 1.2); // 함께 나온 종류도 조금 뒤로
  const hl = $('#headline');
  if (hl.dataset.copy) rememberCopy(...JSON.parse(hl.dataset.copy));
  state.shuffle++; intro(); render();
});
$('#prefs').addEventListener('click', e => {
  const b = e.target.closest('[data-pref]');
  if (!b) return;
  state.pref = b.dataset.pref;
  LS.set('pref', state.pref);
  state.shuffle = 0; intro(); refilter(true);
});
$('#fVisit').addEventListener('change', e => { state.fVisit = e.target.value; refilter(); });
$('#mine').addEventListener('click', openCard);
// 닉네임을 아직 안 정한 사람에게 '내 기록'이 뭔지 알려 주는 말풍선 (✕로 닫으면 그날만 쉰다)
function closeCoach(snooze) {
  if ($('#coach').hidden) return;
  $('#coach').hidden = true;
  document.body.classList.remove('has-coach');
  if (snooze) LS.set('coachSnooze', todayKey());
}
if (params.get('tip') || (!myName(false) && LS.get('coachSnooze', '') !== todayKey())) {
  setTimeout(() => {
    if (document.querySelector('dialog[open]')) return;
    $('#coach').hidden = false;
    document.body.classList.add('has-coach');
    document.body.classList.remove('nav-hide');
  }, 1400);
}
$('#coach').addEventListener('click', e => {
  const act = e.target.closest('[data-coach]');
  if (!act) return;
  closeCoach(act.dataset.coach === 'x');
  if (act.dataset.coach === 'go') openLog();
});
$('#btnLog').addEventListener('click', () => { closeCoach(); openLog(); });
$('#log').addEventListener('click', async e => {
  const un = e.target.closest('[data-unvisit]');
  const open = e.target.closest('[data-id]');
  try {
    if (un) {
      const [id, date] = un.dataset.unvisit.split('|');
      if (!confirm(`${shortDate(date)} 방문 기록을 지울까요?`)) return;
      await toggleVisit(Number(id), date);
      return renderLog();
    }
    const mv = e.target.closest('[data-month]');
    if (mv) { state.logMonth = shiftMonth(state.logMonth, Number(mv.dataset.month)); return renderLog(); }
    if (e.target.closest('[data-act="budget"]')) {
      const ym = state.logMonth, cur = state.budgets[ym];
      const val = prompt(`${Number(ym.slice(5))}월 식대를 입력해 주세요(원). 연차·외근·출장을 빼기 전 금액입니다.\n비워 두면 자동 계산(근무일 × ${won(DAILY)})으로 돌아갑니다.`, cur != null ? cur : monthInfo(ym).base);
      if (val == null) return;
      const amount = /\d/.test(val) ? Number(val.replace(/[^\d]/g, '')) : null;
      await api('POST', '/api/budgets', { nickname: myName(false), month: ym, amount });
      if (amount == null) delete state.budgets[ym]; else state.budgets[ym] = amount;
      return renderLog();
    }
    if (e.target.closest('[data-paid]')) return toast('식사 기록이 있는 날입니다. 연차·외근·출장으로 바꾸려면 아래 목록에서 그날 기록을 먼저 지워 주세요.');
    const off = e.target.closest('[data-off]');
    if (off) {
      const date = off.dataset.off, kind = OFF_KINDS[OFF_KINDS.indexOf(state.dayoffs[date]) + 1];
      await api(kind ? 'POST' : 'DELETE', '/api/dayoffs', { nickname: myName(false), date, kind });
      if (kind) state.dayoffs[date] = kind; else delete state.dayoffs[date];
      toast(kind ? `${shortDate(date)} ${kind}(으)로 표시했습니다.` : `${shortDate(date)} 표시를 지웠습니다.`);
      return renderLog();
    }
    const amt = e.target.closest('[data-amt]');
    if (amt) {
      const [id, date] = amt.dataset.amt.split('|');
      const cur = state.visits.find(v => v.restaurant_id === Number(id) && v.visited_on === date && !v.sikdae);
      const val = prompt(`${shortDate(date)}에 쓴 금액(원)`, cur && cur.amount != null ? cur.amount : '');
      if (val == null || !/\d/.test(val)) return;
      const name = myName(false);
      await api('POST', `/api/restaurants/${id}/visits`, { nickname: name, date, amount: val });
      state.visits = await api('GET', '/api/visits?nickname=' + encodeURIComponent(name));
      indexVisits();
      return renderLog();
    }
    if (open && byId(Number(open.dataset.id))) { $('#dlgLog').close(); return openDetail(Number(open.dataset.id)); }
    if (e.target.closest('[data-act="rename"]')) {
      const name = (prompt('사용할 닉네임을 입력해 주세요.', myName(false)) || '').trim().slice(0, 20);
      const old = myName(false);
      if (!name || name === old) return;
      while (syncing) await new Promise(r => setTimeout(r, 200)); // 동기화가 옛 닉네임으로 쓰는 도중에 바꾸지 않는다
      const res = await api('POST', '/api/nickname', { from: old, to: name }); // 기존 방문·평가·연차 표시까지 새 닉네임으로 옮긴다
      LS.set('nickname', name);
      const sk = LS.get('sikdae', null); if (sk && sk.nickname === old) LS.set('sikdae', { ...sk, nickname: name });
      const lb = LS.get('logBtn', null); if (lb && lb.name === old) LS.set('logBtn', { ...lb, name });
      await loadVisits();
      updateLogBtn();
      renderLog();
      toast(res.moved ? `닉네임을 '${name}'(으)로 바꿨어요. 기록 ${res.moved}건도 함께 옮겼습니다.` : `닉네임을 '${name}'(으)로 바꿨어요.`);
    }
  } catch (err) { toast(err.message); }
});

// ══════════ 시작 ══════════
if (!myName(false)) updateLogBtn(); // 로그인 전이면 처음부터 '로그인'으로 보여 준다
// ══════════ 지도 보기 ══════════
// 목록과 같은 검색·필터 결과를 지도에 찍는다. 지도 도구(Leaflet)와 지도 그림(OpenStreetMap)은 '지도'를 처음 눌렀을 때만 내려받는다.
// 같은 건물(백화점·몰)에 있는 가게는 좌표가 겹치므로 한 핀으로 묶어 개수를 보여 주고, 누르면 그 안의 가게 목록이 나온다.
let mapFit = null, mapObj = null, mapLayer = null, mapPins = null, mapLoading = null, mapKey = '';
function loadLeaflet() {
  if (window.L) return Promise.resolve();
  if (mapLoading) return mapLoading;
  mapLoading = new Promise((ok, fail) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
    document.head.append(css);
    const js = document.createElement('script');
    js.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
    js.onload = ok; js.onerror = () => { mapLoading = null; fail(new Error('지도를 불러오지 못했습니다.')); };
    document.head.append(js);
  });
  return mapLoading;
}
function setView(v) {
  state.view = v === 'map' ? 'map' : 'list';
  LS.set('view', state.view);
  for (const b of $('#viewSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.view === state.view);
  $('#browse').classList.toggle('as-map', state.view === 'map');
  $('#mapBox').hidden = state.view !== 'map';
  renderList();
}
const mapRow = r => `<button type="button" class="map-row" data-id="${r.id}"><span class="map-ico">${iconOf(r)}</span><span class="map-txt"><b>${esc(r._name)}</b>
  <small>${[esc(r.category), r._sig ? esc(r._sig.n) + (r._sig.p ? ' ' + won(r._sig.p) : '') : '', r._walk != null ? `🚶 ${r._walk}분` : '', ratingShort(r)].filter(Boolean).join(' · ')}</small></span></button>`;
// 핀 그리기: 지금 확대 정도에서 화면상 가까이 겹치는 가게끼리 한 핀으로 묶는다 (확대하면 풀린다). 핀 아래에 가게 이름을 적는다.
let mapData = null, skipMap = false;
// 지도 핀을 누르면 목록에서 그 가게 카드를 강조하고 보이는 곳으로 옮긴다 (목록과 지도가 나란히 보일 때만)
function markCards(ids) {
  for (const c of $('#list').querySelectorAll('.pinned')) c.classList.remove('pinned');
  if (!ids.length || !matchMedia('(min-width: 1100px)').matches) return;
  const order = visibleList().map(r => r.id), last = Math.max(...ids.map(id => order.indexOf(id)));
  if (last >= state.limit) { // 아직 '더 보기' 뒤에 있는 가게면 거기까지 펼친다 (핀·말풍선은 그대로 둔다)
    state.limit = Math.ceil((last + 1) / 24) * 24;
    skipMap = true; try { renderList(); } finally { skipMap = false; }
  }
  const cards = ids.map(id => $('#list').querySelector('[data-id="' + id + '"]')).filter(Boolean);
  for (const c of cards) c.classList.add('pinned');
  cards.sort((a, b) => a.offsetTop - b.offsetTop);
  if (cards[0]) cards[0].scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}
const pinOf = new Map(); // 가게 id → 그 가게가 들어 있는 핀 (목록에 마우스를 올리면 지도에서 짚어 준다)
let pinLit = null;
function lightPin(id) {
  const m = id == null ? null : pinOf.get(id);
  if (m === pinLit) return;
  for (const [x, on] of [[pinLit, false], [m, true]]) {
    const el = x && x.getElement();
    if (el) { el.classList.toggle('lit', on); x.setZIndexOffset(on ? 2000 : 0); }
  }
  pinLit = m;
}
function drawPins() {
  if (!mapObj || !mapData) return;
  const L = window.L, z = mapObj.getZoom(), { placed, top } = mapData;
  const groups = new Map();
  for (const r of placed) {
    const p = mapObj.project([r.lat, r.lng], z), k = Math.round(p.x / 92) + ':' + Math.round(p.y / 58); // 이름표가 겹치지 않을 만큼 간격을 둔다
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  mapPins.clearLayers();
  pinOf.clear();
  for (const g of groups.values()) {
    const lat = g.reduce((t, r) => t + r.lat, 0) / g.length, lng = g.reduce((t, r) => t + r.lng, 0) / g.length;
    const hot = g.some(r => top.has(r.id));
    const icon = L.divIcon({
      className: '', iconSize: [38, 38], iconAnchor: [19, 19], popupAnchor: [0, -18],
      html: `<span class="pin${hot ? ' hot' : ''}${g.length > 1 ? ' many' : ''}">${g.length > 1 ? g.length : iconOf(g[0])}</span><span class="pin-name${hot ? ' hot' : ''}">${esc((g.find(r => top.has(r.id)) || g[0])._name.replace(/\s*[(（][^)）]*[)）]\s*$/, ''))}${g.length > 1 ? ` <i>외 ${g.length - 1}</i>` : ''}</span>`,
    });
    const m = L.marker([lat, lng], { icon, title: g.length > 1 ? `${g[0]._name} 외 ${g.length - 1}곳` : g[0]._name, zIndexOffset: hot ? 500 : 0 }).addTo(mapPins);
    for (const r of g) pinOf.set(r.id, m);
    // 많이 묶인 핀은 누르면 그 자리를 확대하고, 더 확대할 수 없거나 몇 곳 안 되면 목록을 보여 준다
    const spread = Math.max(...g.map(r => Math.abs(r.lat - lat) * 111000 + Math.abs(r.lng - lng) * 88000));
    if (g.length > 6 && z < 19 && spread > 12) m.on('click', () => mapObj.fitBounds(g.map(r => [r.lat, r.lng]), { padding: [60, 60], maxZoom: Math.min(19, z + 2) }));
    else m.on('popupopen', () => markCards(g.map(r => r.id))).on('popupclose', () => markCards([])).bindPopup(`<div class="map-pop">${g.length > 1 ? `<p class="map-n">이 자리에 ${g.length}곳</p>` : ''}${g.map(mapRow).join('')}</div>`, { maxWidth: 300, minWidth: 220 });
  }
}
async function renderMap(list) {
  const box = $('#map');
  try { await loadLeaflet(); } catch (e) { $('#mapNote').textContent = e.message; return; }
  if (state.view !== 'map') return;
  const L = window.L;
  if (!mapObj) {
    mapObj = L.map(box, { scrollWheelZoom: true, wheelPxPerZoomLevel: 90, zoomControl: false, zoomSnap: 0.5 }).setView([37.5095, 127.0605], 16);
    L.control.zoom({ position: 'bottomright', zoomInTitle: '확대', zoomOutTitle: '축소' }).addTo(mapObj);
    // '전체 보기': 확대·이동한 뒤 처음 화면으로 돌아오는 버튼
    const Fit = L.Control.extend({ options: { position: 'bottomright' }, onAdd() { const b = L.DomUtil.create('button', 'map-fit'); b.type = 'button'; b.textContent = '전체 보기'; L.DomEvent.disableClickPropagation(b); b.onclick = () => mapFit && mapObj.fitBounds(mapFit, { padding: [40, 40], maxZoom: 17 }); return b; } });
    new Fit().addTo(mapObj);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>' }).addTo(mapObj);
    mapPins = L.layerGroup().addTo(mapObj);
    mapLayer = L.layerGroup().addTo(mapObj);
    mapObj.on('zoomend', drawPins);
  }
  mapObj.invalidateSize();
  const placed = list.filter(r => r.lat && r.lng);
  const top = new Set((state.picks || []).map(r => r.id));
  mapData = { placed, top };
  drawPins();
  const pts = placed.map(r => [r.lat, r.lng]);
  mapLayer.clearLayers();
  if (state.loc) {
    pts.push([state.loc.lat, state.loc.lng]);
    L.marker([state.loc.lat, state.loc.lng], { icon: L.divIcon({ className: '', iconSize: [20, 20], iconAnchor: [10, 10], html: '<span class="pin-me"></span>' }), title: '기준 위치', zIndexOffset: 900, interactive: false }).addTo(mapLayer);
  }
  $('#mapNote').textContent = !placed.length ? '조건에 맞는 음식점이 없어요.'
    : `${placed.length}곳${placed.length < list.length ? ` · 위치 정보가 없는 ${list.length - placed.length}곳은 빠짐` : ''} · 숫자 핀은 여러 곳이 모인 자리(누르면 확대) · 주황 핀은 오늘의 추천`;
  // 검색·필터가 바뀌었을 때만 화면을 다시 맞춘다 (핀을 눌러 보는 중에 지도가 튀지 않게)
  const key = placed.map(r => r.id).join(',') + '|' + (state.loc ? state.loc.lat + ',' + state.loc.lng : '');
  if (key !== mapKey && pts.length) {
    mapKey = key;
    // 멀리 떨어진 몇 곳 때문에 지도가 너무 넓어지지 않게, 가운데(중앙값)에서 700m 안의 핀에 화면을 맞춘다
    const mid = a => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
    const cy = mid(pts.map(p => p[0])), cx = mid(pts.map(p => p[1]));
    const near = pts.filter(p => Math.hypot((p[0] - cy) * 111000, (p[1] - cx) * 88000) <= 700);
    mapFit = near.length >= pts.length * 0.6 ? near : pts;
    mapObj.fitBounds(mapFit, { padding: [40, 40], maxZoom: 17 });
  }
}
$('#viewSeg').addEventListener('click', e => { const b = e.target.closest('[data-view]'); if (b) setView(b.dataset.view); });
$('#map').addEventListener('click', e => { const b = e.target.closest('[data-id]'); if (b) openDetail(Number(b.dataset.id)); });
$('#list').addEventListener('mouseover', e => { const c = e.target.closest('[data-id]'); if (c && state.view === 'map') lightPin(Number(c.dataset.id)); });
$('#list').addEventListener('mouseleave', () => lightPin(null));
// PC 화면에서는 처음부터 목록과 지도를 함께 보여 준다 (직접 고른 적이 있으면 그 선택을 따른다)
if (LS.get('view', matchMedia('(min-width: 1100px)').matches ? 'map' : 'list') === 'map') { state.view = 'map'; $('#browse').classList.add('as-map'); $('#mapBox').hidden = false; for (const b of $('#viewSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.view === 'map'); }

{ const sk = LS.get('sikdae', null); syncPending = sikdaeLive() && Date.now() - sk.at >= 60000; } // 곧 식권대장 내역을 새로 받을 예정인지
render();
// 예전 방식으로 닉네임만 바꿔서 식권대장 로그인과 닉네임이 어긋난 기기를 바로잡는다: 기록을 새 닉네임으로 옮기고 로그인은 그대로 둔다
async function healNickname() {
  const sk = LS.get('sikdae', null), name = myName(false);
  if (!sk || !name || !sk.nickname || sk.nickname === name) return;
  try { await apiCall('POST', '/api/nickname', { from: sk.nickname, to: name }); LS.set('sikdae', { ...sk, nickname: name }); }
  catch (e) { if (!/이미/.test(e.message)) return; LS.set('nickname', sk.nickname); } // 옮길 수 없으면(이미 쓰는 닉네임) 식권대장에 연결된 닉네임으로 되돌린다
  updateLogBtn();
}
loadRestaurants().then(healNickname).then(loadVisits).then(autoSync);
// 창을 다시 보거나 눌렀을 때, 그리고 화면을 켜 둔 동안에는 2분마다 식권대장 내역을 새로 받는다 (휴대폰 앱으로 결제해도 PC 화면의 남은 금액이 따라오게)
// 방금(1분 안에) 받았으면 건너뛰는데, 그 직후에 결제하고 돌아온 경우를 위해 1분이 지나는 대로 한 번 더 받는다.
let syncRetry;
function syncSoon() {
  if (document.hidden || !state.loaded || !sikdaeLive()) return;
  const wait = 60000 - (Date.now() - LS.get('sikdae', null).at);
  clearTimeout(syncRetry);
  if (wait > 0) syncRetry = setTimeout(syncSoon, wait + 500); else autoSync();
}
document.addEventListener('visibilitychange', syncSoon);
window.addEventListener('focus', syncSoon);
window.addEventListener('pageshow', e => { if (e.persisted) syncSoon(); }); // 뒤로 가기로 되살아난 화면
setInterval(syncSoon, 120000); // 다른 앱(식권대장)에서 결제하고 돌아왔을 때
// '현재 위치'를 쓰는 기기(주로 휴대폰)는 열 때마다 위치를 다시 확인하고, 달라졌으면 추천이 바뀐다.
// 그 확인이 끝난 뒤에 헤드라인을 띄워야, 먼저 나온 문구가 곧바로 다른 문구로 바뀌는 일이 없다.
geoPending = !state.loc || (state.loc.source === 'geo' && !state.loc.fixed);
(async () => {
  try {
    if (state.loc) {
      await loadWeather();
      if (state.loc.source !== 'geo' || state.loc.fixed) return;
    }
    // 저장된 위치가 없거나 '현재 위치'였다면 조용히 다시 확인한다
    try {
      const loc = await locateByGeo();
      if (!state.loc || Math.abs(loc.lat - state.loc.lat) > 0.005 || Math.abs(loc.lng - state.loc.lng) > 0.005) await setLoc(loc);
    } catch {
      if (!state.loc) await loadWeather(); // '위치 설정' 안내 표시
    }
  } finally {
    if (geoPending) { geoPending = false; render(); }
  }
})();


// ══════════ 인터랙션 ══════════
const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
const buzz = ms => { try { if (navigator.vibrate) navigator.vibrate(ms); } catch { /* 지원 안 함 */ } };

// 이모지가 사방으로 튀는 효과
function burst(el, emojis, count = 10, at) {
  if (calm || !el) return;
  // 누른 버튼이 다시 그려져 사라졌으면 누른 자리를 쓴다
  const box = el.getBoundingClientRect(), gone = !el.isConnected || (!box.width && !box.height);
  if (gone && !at) return;
  const cx = gone ? at.clientX : box.left + box.width / 2, cy = gone ? at.clientY : box.top + box.height / 2;
  for (let i = 0; i < count; i++) {
    const s = document.createElement('span');
    s.className = 'particle';
    s.textContent = emojis[i % emojis.length];
    s.style.left = cx + 'px'; s.style.top = cy + 'px';
    document.body.appendChild(s);
    const ang = Math.random() * Math.PI * 2, dist = 50 + Math.random() * 80;
    s.animate([
      { transform: 'translate(-50%, -50%) scale(.4)', opacity: 1 },
      { transform: `translate(calc(-50% + ${Math.cos(ang) * dist}px), calc(-50% + ${Math.sin(ang) * dist - 40}px)) scale(1.15) rotate(${Math.random() * 120 - 60}deg)`, opacity: 1, offset: .6 },
      { transform: `translate(calc(-50% + ${Math.cos(ang) * dist * 1.2}px), calc(-50% + ${Math.sin(ang) * dist + 40}px)) scale(.8)`, opacity: 0 },
    ], { duration: 750 + Math.random() * 350, easing: 'cubic-bezier(.2,.7,.3,1)' }).onfinish = () => s.remove();
  }
}

// 누른 자리에서 물결이 퍼진다
document.addEventListener('pointerdown', e => {
  const b = e.target.closest('.btn, .chip, .mood, .seg button, .regular');
  if (!b || calm) return;
  const box = b.getBoundingClientRect(), d = Math.max(box.width, box.height) * 2;
  const r = document.createElement('span');
  r.className = 'ripple';
  r.style.cssText = `width:${d}px;height:${d}px;left:${e.clientX - box.left - d / 2}px;top:${e.clientY - box.top - d / 2}px`;
  b.appendChild(r);
  r.addEventListener('animationend', () => r.remove());
});

// 누른 자리에서 색색 방울이 톡 튀고, 누른 것은 젤리처럼 한 번 출렁인다 (모든 버튼·칩·카드 공통)
const CANDY = ['#ff4f1a', '#ffb400', '#2ecc71', '#4d8dff', '#ff5fa2'];
function sparks(x, y, n = 7) {
  if (calm) return;
  const ring = document.createElement('span');
  ring.className = 'spark ring'; ring.style.left = x + 'px'; ring.style.top = y + 'px';
  document.body.appendChild(ring); ring.addEventListener('animationend', () => ring.remove());
  for (let i = 0; i < n; i++) {
    const s = document.createElement('span');
    s.className = 'spark'; s.style.left = x + 'px'; s.style.top = y + 'px'; s.style.background = CANDY[i % CANDY.length];
    document.body.appendChild(s);
    const ang = (Math.PI * 2 * i) / n + Math.random() * 0.6, dist = 26 + Math.random() * 30;
    s.animate([
      { transform: 'scale(.4)', opacity: 1 },
      { transform: `translate(${Math.cos(ang) * dist}px, ${Math.sin(ang) * dist}px) scale(1)`, opacity: 1, offset: .55 },
      { transform: `translate(${Math.cos(ang) * dist * 1.25}px, ${Math.sin(ang) * dist * 1.25 + 14}px) scale(.2)`, opacity: 0 },
    ], { duration: 480 + Math.random() * 160, easing: 'cubic-bezier(.2,.8,.3,1)' }).onfinish = () => s.remove();
  }
}
const TAPPABLE = '.btn, .chip, .mood, .seg button, .regular, .to-top, .nv-go, .went-more, #btnLog, .dlg-x button, button.cal-d, .log-stats button, [data-star], .link';
document.addEventListener('pointerdown', e => {
  if (calm) return;
  const t = e.target.closest(TAPPABLE), big = e.target.closest('.pick, .card');
  if (!t && !big) return;
  sparks(e.clientX, e.clientY, t ? 7 : 5);
}, { passive: true });
document.addEventListener('click', e => {
  if (calm) return;
  const t = e.target.closest(TAPPABLE);
  if (!t || !t.isConnected) return;
  t.classList.remove('jelly'); void t.offsetWidth; t.classList.add('jelly');
  t.addEventListener('animationend', () => t.classList.remove('jelly'), { once: true });
});
// 축하할 일(평가 등록·로그인 성공 등)엔 음식이 위에서 쏟아진다
function rain(emojis, count = 16) {
  if (calm) return;
  for (let i = 0; i < count; i++) {
    const s = document.createElement('span');
    s.className = 'emo-drop'; s.textContent = emojis[i % emojis.length];
    s.style.left = Math.random() * 100 + 'vw';
    document.body.appendChild(s);
    const h = innerHeight + 80, spin = Math.random() * 360 - 180;
    s.animate([{ transform: 'translateY(0) rotate(0deg)' }, { transform: `translateY(${h}px) rotate(${spin}deg)` }],
      { duration: 1100 + Math.random() * 900, delay: Math.random() * 350, easing: 'cubic-bezier(.3,.1,.6,1)' }).onfinish = () => s.remove();
  }
}

// 기분을 고르면 그 이모지가 튄다 / 방문 체크·평가 등록은 축하 / 주사위는 음식이 쏟아진다
document.addEventListener('click', e => {
  const mood = e.target.closest('.mood');
  if (mood) { // 기분은 요란하게: 그 기분 그림이 잔뜩 터지고, 반짝이가 한 번 더 터진다
    const icon = mood.querySelector('span').textContent;
    burst(mood, [icon], 18, e);
    setTimeout(() => burst(mood, ['✨', '💥', '⭐', icon], 12, e), 110);
    buzz([14, 30, 14, 30, 24]);
  }
  const visit = e.target.closest('[data-act="visit"]');
  if (visit && !visit.classList.contains('on')) { burst(visit, ['🎉', '✨', '🍚', '👍', '😋'], 14, e); buzz([10, 40, 10]); }
  if (e.target.closest('#btnShuffle')) { burst(e.target.closest('#btnShuffle'), ['🎲', '🍜', '🍣', '🍔', '🥘', '🍛'], 9, e); buzz(12); }
  const star = e.target.closest('[data-star]');
  if (star) {
    const n = draftRating, label = document.getElementById('starLabel');
    if (label) { label.textContent = starWord(n); label.classList.remove('show'); void label.offsetWidth; label.classList.add('show'); }
    if (n === 5) burst(star, ['⭐', '🤩', '✨'], 8, e);
    buzz(6);
  }
  // 헤드라인의 음식 이모지를 누르면 다른 추천 (숨은 기능)
  if (e.target.closest('[data-act="emo"]')) $('#btnShuffle').click();
  if (e.target.closest('.seg button, .chip')) buzz(5);
  if (e.target.closest('.logo')) { scrollTo({ top: 0, behavior: calm ? 'auto' : 'smooth' }); const l = e.target.closest('.logo'); l.classList.remove('hop'); void l.offsetWidth; l.classList.add('hop'); }
});

// 추천 카드: 마우스를 따라 살짝 기울어진다
if (!calm && matchMedia('(hover: hover)').matches) {
  const tiltOff = el => { el.style.transform = ''; el.style.removeProperty('--gx'); };
  $('#picks').addEventListener('pointermove', e => {
    const p = e.target.closest('.pick');
    if (!p) return;
    const b = p.getBoundingClientRect(), x = (e.clientX - b.left) / b.width - 0.5, y = (e.clientY - b.top) / b.height - 0.5;
    p.style.transform = `perspective(900px) rotateX(${(-y * 5).toFixed(2)}deg) rotateY(${(x * 6).toFixed(2)}deg) translateY(-4px)`;
    p.style.setProperty('--gx', `${((x + 0.5) * 100).toFixed(0)}%`); p.style.setProperty('--gy', `${((y + 0.5) * 100).toFixed(0)}%`);
  });
  $('#picks').addEventListener('pointerout', e => { const p = e.target.closest('.pick'); if (p && !p.contains(e.relatedTarget)) tiltOff(p); });
}

// 스크롤: 헤더에 그림자, 목록 카드는 보일 때 떠오른다
// 내려갈 때 상단 바를 감추고, 올라가면 다시 보인다
$('#btnTop').addEventListener('click', () => scrollTo({ top: 0, behavior: calm ? 'auto' : 'smooth' }));
let lastY = scrollY;
addEventListener('scroll', () => {
  const y = Math.max(0, scrollY), cl = document.body.classList;
  cl.toggle('scrolled', y > 8);
  $('#btnTop').classList.toggle('show', y > 700); // 한참 내려왔을 때만 '맨 위로' 버튼을 보여 준다
  if (y < 80) cl.remove('nav-hide');
  else if (y > lastY + 6) { if (!cl.contains('has-coach')) cl.add('nav-hide'); }
  else if (y < lastY - 6) cl.remove('nav-hide');
  else return;
  lastY = y;
}, { passive: true });
document.querySelector('.top').addEventListener('focusin', () => document.body.classList.remove('nav-hide'));
if (!calm && 'IntersectionObserver' in window) {
  const io = new IntersectionObserver(entries => {
    for (const en of entries) if (en.isIntersecting) { en.target.classList.add('seen'); io.unobserve(en.target); }
  }, { rootMargin: '0px 0px -6% 0px' });
  const watch = () => { for (const el of $('#list').querySelectorAll('.card:not(.seen):not(.wait)')) { el.classList.add('wait'); io.observe(el); } };
  new MutationObserver(watch).observe($('#list'), { childList: true });
  watch();
}

// 내 기록의 숫자는 0부터 올라간다
new MutationObserver(() => {
  if (calm) return;
  for (const b of $('#log').querySelectorAll('.wallet-n b:not([data-done])')) {
    b.dataset.done = '1';
    const to = Number(b.textContent.replace(/,/g, '')) || 0, t0 = performance.now();
    if (to < 2) continue;
    const tick = t => { const k = Math.min(1, (t - t0) / 600); b.textContent = Math.round(to * (1 - Math.pow(1 - k, 3))).toLocaleString('ko-KR'); if (k < 1) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }
}).observe($('#log'), { childList: true });

// 식권 사용 시간 안내는 1분마다 새로 쓴다
setInterval(() => { const el = document.getElementById('vch'); if (el) el.innerHTML = voucherHtml(); }, 60000);
