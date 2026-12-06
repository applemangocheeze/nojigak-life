{
// ───────── 기본값 ─────────
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 걸음 속도 (분당 m) — 가정값. 실제로 재보고 바꿔도 돼요.
const SPEED = {
  slow: { m: 55, t: '느림' },
  normal: { m: 70, t: '보통' },
  fast: { m: 85, t: '빠름' },
};

// 배차간격 추정값 (분). 카카오 경로 API는 배차간격을 주지 않아서 노선 종류별 대략값을 써요.
// 나중에 서울시 버스 노선 API 등으로 실제 값을 붙이면 여기만 바꾸면 돼요.
// '일반 길찾기 기준' 비교용 걸음 속도 (분당 m)
const BASE = 70;

const INTERVAL = { SUBWAY: 7, 간선: 10, 지선: 10, 순환: 12, 광역: 15, 공항: 20, 마을: 15, 급행: 15, 좌석: 15, 일반: 12 };
const DEFAULT_BUS_IV = 12;

const store = {
  get(k, d) { try { const v = localStorage.getItem('nj_' + k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('nj_' + k, JSON.stringify(v)); } catch (e) {} },
};

const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const addMin = (d, m) => new Date(d.getTime() + m * 60000);
const arrivalDate = () => { const [y, mo, d] = S.date.split('-').map(Number); const [h, mi] = S.time.split(':').map(Number); return new Date(y, mo - 1, d, h, mi); };

const S = {
  from: null, to: null,
  date: today(), time: '09:00',
  speed: store.get('speed', 'normal'),
  o: store.get('opts', { wait: true, tr: true, buf: 5 }),
  favs: store.get('favs', []),
  edit: false, routes: [], sel: 0, demo: false, landing: null,
  ivMap: {}, // 서울시 버스 실제 배차간격 (노선명 → 분)
};

// ───────── API ─────────
async function api(path) {
  const r = await fetch(path);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || 'HTTP_' + r.status); e.code = j.error; throw e; }
  return j;
}
async function searchPlaces(q) {
  if (S.demo) return [{ name: q, address: '예시 데이터', x: '0', y: '0' }];
  try {
    const j = await api('/api/search?q=' + encodeURIComponent(q));
    return j.places || [];
  } catch (e) {
    if (e.code === 'NO_KEY' || e.message.startsWith('HTTP_404')) { setDemo(true); return [{ name: q, address: '예시 데이터', x: '0', y: '0' }]; }
    throw e;
  }
}
function setDemo(on) {
  S.demo = on;
  $('modeNote').textContent = on ? '카카오 API 키가 아직 없어서 예시 데이터로 계산하고 있어요' : '';
}

// ───────── 경로 → 계산 ─────────
const normName = (s) => String(s || '').replace(/\s+/g, '');
// 배차간격: 서울시 API 실제 값이 있으면 그걸, 없으면 노선 종류별 추정값
function ivOf(step) {
  if (step.type === 'SUBWAY') return { iv: INTERVAL.SUBWAY, real: false };
  const real = (step.vehicles || []).map((v) => S.ivMap[normName(v.name)]).filter((x) => x > 0);
  if (real.length) return { iv: Math.min(...real), real: true };
  const ivs = (step.vehicles || []).map((v) => INTERVAL[v.type] ?? DEFAULT_BUS_IV);
  return { iv: ivs.length ? Math.min(...ivs) : DEFAULT_BUS_IV, real: false };
}
async function loadIntervals(rawRoutes) {
  // 요일이 바뀌면 (경기도 버스는 요일별 배차가 달라서) 다시 조회
  const wd = new Date(S.date + 'T12:00').getDay();
  const day = wd === 0 ? 'sun' : wd === 6 ? 'sat' : 'wk';
  if (S.ivDay !== day) { S.ivMap = {}; S.ivDay = day; }
  const want = new Map(); // 노선이름 → 첫 탑승 정류장
  for (const r of rawRoutes) for (const st of r.steps) if (st.type === 'BUS')
    for (const v of st.vehicles || []) { const n = normName(v.name); if (n && !(n in S.ivMap) && !want.has(n)) want.set(n, (st.stops?.[0] || '').replace(/[,~]/g, ' ')); }
  if (!want.size || S.demo) return;
  const q = [...want].slice(0, 20).map(([n, stop]) => `${n}~${stop}`).join(',');
  try {
    const j = await Promise.race([
      api(`/api/interval?day=${day}&q=` + encodeURIComponent(q)),
      new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT')), 6000)),
    ]);
    Object.assign(S.ivMap, j.intervals || {});
  } catch (e) { /* 실패하면 추정값 사용 */ }
}
function lineOf(step) {
  const names = (step.vehicles || []).map((v) => v.name).filter(Boolean);
  if (names.length) return names.slice(0, 3).join(' / ') + (names.length > 3 ? ' 외' : '');
  return step.guidance || (step.type === 'SUBWAY' ? '지하철' : '버스');
}
function plan(route) {
  const sp = SPEED[S.speed].m;
  const steps = route.steps;
  const isRide = (s) => s.type === 'BUS' || s.type === 'SUBWAY';
  let walk = 0, wait = 0, ride = 0, baseSum = 0;
  const out = steps.map((s, i) => {
    if (isRide(s)) {
      const r = Math.max(1, Math.ceil(s.time / 60));
      const { iv, real } = ivOf(s);
      const w = S.o.wait ? iv : 0;
      wait += w; ride += r; baseSum += r;
      return { k: 'ride', mode: s.type === 'SUBWAY' ? '지하철' : '버스', line: lineOf(s), min: r, iv, real, wait: w, stops: s.stops };
    }
    const xfer = steps.slice(0, i).some(isRide) && steps.slice(i + 1).some(isRide);
    const next = steps[i + 1];
    const to = next?.stops?.[0] || (i === steps.length - 1 ? '도착지' : '다음 정류장');
    const mins = xfer && !S.o.tr ? 0 : Math.max(s.distance > 0 ? 1 : 0, Math.ceil(s.distance / sp));
    walk += mins;
    baseSum += Math.ceil(s.distance / BASE);
    return { k: xfer ? 'xfer' : 'walk', m: s.distance, mins, to, est: !!s.est };
  });
  const worst = walk + wait + ride + S.o.buf;
  const best = Math.max(Math.ceil(route.totalTime / 60), baseSum);
  const arr = arrivalDate();
  const sig = out.filter((s) => s.k === 'ride').map((s) => s.line).join(' > ');
  return { steps: out, worst, best, walk, wait, ride, buf: S.o.buf, arr, dep: addMin(arr, -worst), transfers: route.transfers ?? Math.max(0, out.filter((s) => s.k === 'ride').length - 1), sig };
}

// 예시 경로 (API 키 없을 때)
function demoRoutes() {
  const v = (type, name) => ({ type, name });
  return [
    { totalTime: 2700, transfers: 1, steps: [
      { type: 'WALKING', distance: 500, time: 420, stops: [], vehicles: [] },
      { type: 'BUS', distance: 4000, time: 840, stops: ['출발 정류장', 'a', 'b', 'c', 'd', 'e', 'f', '환승 정류장'], vehicles: [v('간선', '652')] },
      { type: 'WALKING', distance: 280, time: 240, stops: [], vehicles: [] },
      { type: 'SUBWAY', distance: 7000, time: 900, stops: ['환승역', 'a', 'b', 'c', 'd', 'e', '도착역'], vehicles: [v('SUBWAY', '7호선')] },
      { type: 'WALKING', distance: 350, time: 300, stops: [], vehicles: [] } ] },
    { totalTime: 3120, transfers: 0, steps: [
      { type: 'WALKING', distance: 650, time: 540, stops: [], vehicles: [] },
      { type: 'SUBWAY', distance: 14000, time: 1800, stops: ['출발역', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', '도착역'], vehicles: [v('SUBWAY', '2호선')] },
      { type: 'WALKING', distance: 420, time: 360, stops: [], vehicles: [] } ] },
  ];
}

// ───────── 화면 ─────────
function show(v) { for (const s of document.querySelectorAll('.view')) s.classList.toggle('on', s.id === 'v-' + v); window.scrollTo(0, 0); }
function toast(t) { const e = $('toast'); e.textContent = t; e.style.display = 'block'; clearTimeout(toast.h); toast.h = setTimeout(() => (e.style.display = 'none'), 2400); }
function err(t) { $('err').textContent = t; $('err').style.display = t ? 'block' : 'none'; }

const STAR = '<svg width="16" height="16" viewBox="0 0 24 24" fill="#F5B301" stroke="#F5B301" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>';

function renderInput() {
  $('from').value = S.from?.name || '';
  $('to').value = S.to?.name || '';
  $('date').value = S.date; $('time').value = S.time;
  for (const b of $('speed').children) b.classList.toggle('on', b.dataset.v === S.speed);
  $('spdNote').textContent = `도보·환승 이동 시간에 반영돼요 · ${SPEED[S.speed].t} = 분당 약 ${SPEED[S.speed].m}m (가정값)`;
  $('setSum').textContent = [S.o.wait ? '배차 최대' : '배차 제외', S.o.tr ? '환승 포함' : '환승 제외', '여유 ' + S.o.buf + '분'].join(' · ');
  $('editFav').textContent = S.edit ? '완료' : '편집';
  $('favs').innerHTML = S.favs.map((f) => `<div class="fav card">
      ${S.edit ? `<button class="del" data-del="${f.id}" aria-label="${esc(f.name)} 삭제">×</button>` : ''}
      <span class="t">${STAR}${esc(f.name)}</span>
      <span class="sub" style="font-size:12px">${f.sig ? '고정 경로 · ' + esc(f.sig) : '경로 자동 추천'}</span>
      <div class="times">${f.times.map((t) => `<button class="chip" data-fav="${f.id}" data-t="${esc(t)}">${esc(t)}</button>`).join('')}<button class="chip" data-fav="${f.id}" data-t="">직접</button></div>
    </div>`).join('') + '<button class="addfav" id="addFav">+ 추가</button>';
}

function renderResult() {
  const r = S.routes[S.sel];
  $('rSum').textContent = `${S.from.name} → ${S.to.name} · ${S.date === today() ? '오늘' : S.date.slice(5).replace('-', '/')} ${S.time} 도착`;
  $('rDep').innerHTML = esc(hm(r.dep)) + '<small> 까지 출발</small>';
  const diff = r.worst - r.best;
  $('rCmp').textContent = `최대 ${r.worst}분 · 일반 길찾기 기준(${r.best}분)보다 ${diff > 0 ? diff + '분 일찍' : '여유 있음'}`;
  const now = new Date();
  $('rWarn').innerHTML = r.dep < now ? `<div class="warn">이미 출발 시각이 지났어요. 지금 나가면 최악의 경우 ${esc(hm(addMin(now, r.worst)))} 도착이에요.</div>` : '';
  const parts = [['도보·환승 이동', r.walk, '#8A9097'], ['배차 대기 최대', r.wait, '#F5B301'], ['탑승', r.ride, '#1D4ED8'], ['추가 여유', r.buf, '#DDE1E6']];
  $('rBar').innerHTML = parts.filter((p) => p[1] > 0).map((p) => `<div style="flex:${p[1]};background:${p[2]}"></div>`).join('');
  $('rLeg').innerHTML = parts.map((p) => `<span><i style="background:${p[2]}"></i>${p[0]} ${p[1]}분</span>`).join('');
  $('rList').innerHTML = S.routes.map((x, i) => {
    const rides = x.steps.filter((s) => s.k === 'ride');
    const fav = favFor();
    const tag = i === S.sel ? '<span class="tag">선택됨 · 상세 보기 ›</span>' : (fav?.sig && fav.sig === x.sig ? '<span class="tag">고정 경로</span>' : `<span class="sub" style="font-size:12px">${x.transfers ? '환승 ' + x.transfers + '회' : '환승 없음'}</span>`);
    return `<button class="rt card${i === S.sel ? ' on' : ''}" data-r="${i}">
      <div class="h"><b>${esc(hm(x.dep))} 출발</b>${tag}</div>
      <span style="font-size:14px">${rides.map((s) => esc(s.mode + ' ' + s.line)).join(' → ')}</span>
      <span class="sub" style="font-size:12px">배차 ${rides.map((s) => (s.real ? '' : '약 ') + s.iv + '분').join(' · ')} · 최적 ${x.best}분 · 최대 ${x.worst}분</span>
    </button>`;
  }).join('');
  const anyEst = S.routes.some((x) => x.steps.some((s) => s.k === 'ride' && !s.real));
  const anyReal = S.routes.some((x) => x.steps.some((s) => s.k === 'ride' && s.real));
  $('rNote').textContent = (S.demo ? '예시 데이터예요. ' : '') + (anyReal ? '버스 배차간격은 서울·경기 버스 정보 기준이에요. ' : '') + (anyEst ? "'약'이 붙은 배차간격은 추정값이에요." : '');
}

function renderDetail() {
  const r = S.routes[S.sel];
  let t = r.dep;
  const rows = [];
  const row = (time, c, title, note, d, w) => rows.push(`<div class="st"><span class="t">${esc(time)}</span><span class="dot"><i style="background:${c}"></i><s></s></span><span class="tx"><b>${esc(title)}</b><span class="sub" style="font-size:12px">${esc(note)}</span></span><span class="d${w ? ' w' : ''}">${esc(d)}</span></div>`);
  row(hm(t), '#1F2328', '출발', S.from.name, '');
  for (const s of r.steps) {
    if (s.k === 'ride') {
      if (s.wait) { row(hm(t), '#F5B301', s.mode + ' 대기', `배차 ${s.real ? '' : '약 '}${s.iv}분${s.real ? ' (버스 정보)' : ' (추정)'} · 막 놓친 경우로 계산`, '최대 ' + s.wait + '분', true); t = addMin(t, s.wait); }
      const n = Math.max(0, (s.stops?.length || 1) - 1);
      row(hm(t), '#1D4ED8', `${s.mode} ${s.line} 탑승`, `${s.stops?.[0] || ''}${n ? ` → ${s.stops[s.stops.length - 1]} (${n}개 ${s.mode === '지하철' ? '역' : '정류장'})` : ''}`, s.min + '분');
      t = addMin(t, s.min);
    } else if (s.mins) {
      row(hm(t), '#8A9097', (s.k === 'xfer' ? '환승 이동 → ' : '도보 → ') + s.to, `${s.m}m${s.est ? '(추정)' : ''} · 걸음 ${SPEED[S.speed].t} 기준`, s.mins + '분');
      t = addMin(t, s.mins);
    }
  }
  row(hm(t), '#1F2328', '도착', `${S.to.name} · 목표 ${S.time}`, '');
  $('dTl').innerHTML = rows.join('');
  $('dTitle').textContent = hm(r.dep) + ' 출발 경로';
  $('dArr').innerHTML = esc(hm(t)) + ` <span style="font-size:13px;font-weight:400">(${r.buf}분 여유)</span>`;
  const f = favFor();
  $('pin').textContent = f && f.sig === r.sig ? '고정된 경로예요' : (f ? `이 경로로 고정 (${f.name})` : '이 경로로 자주 가는 길 추가');
  const a = $('kakaoLink');
  if (S.landing) { a.href = S.landing; a.style.display = 'block'; } else a.style.display = 'none';
}

const favFor = () => S.favs.find((f) => f.from.name === S.from?.name && f.to.name === S.to?.name);

// ───────── 계산 ─────────
async function resolvePlace(inputId, cur) {
  const typed = $(inputId).value.trim();
  if (!typed) return null;
  if (cur && cur.name === typed) return cur;
  const list = await searchPlaces(typed);
  return list[0] ? { name: list[0].name, x: list[0].x, y: list[0].y } : null;
}

async function go() {
  err('');
  S.date = $('date').value || today();
  S.time = $('time').value;
  if (!S.time) return err('도착 시간을 넣어주세요.');
  const btn = $('calc');
  btn.disabled = true; btn.textContent = '계산하는 중…';
  try {
    S.from = await resolvePlace('from', S.from);
    S.to = await resolvePlace('to', S.to);
    if (!S.from || !S.to) return err('출발지와 도착지를 찾지 못했어요. 다른 이름으로 검색해 보세요.');
    let raw;
    if (S.demo) { raw = demoRoutes(); S.landing = null; }
    else {
      const j = await api(`/api/route?sx=${S.from.x}&sy=${S.from.y}&ex=${S.to.x}&ey=${S.to.y}`);
      if (j.status !== 'OK' || !j.routes.length) {
        const msg = { EQUAL_POINTS: '출발지와 도착지가 같아요.', NO_RESULTS: '대중교통 경로가 없어요. 걸어갈 만한 거리일 수 있어요.', STARTNODES_NULL: '출발지 근처에 정류장이 없어요.', ENDNODES_NULL: '도착지 근처에 정류장이 없어요.' }[j.status];
        return err(msg || '경로를 찾지 못했어요.');
      }
      raw = j.routes; S.landing = j.landingURL;
      await loadIntervals(raw);
    }
    S.routes = raw.map(plan).sort((a, b) => b.dep - a.dep);
    S.sel = 0;
    const f = favFor();
    if (f) {
      const i = f.sig ? S.routes.findIndex((r) => r.sig === f.sig) : -1;
      if (i >= 0) S.sel = i;
      if (!f.times.includes(S.time) && f.times.length < 4) { f.times.push(S.time); f.times.sort(); store.set('favs', S.favs); }
    }
    renderResult(); show('result');
  } catch (e) {
    err('잠시 후 다시 시도해 주세요. (' + e.message + ')');
  } finally {
    btn.disabled = false; btn.textContent = '출발 시각 계산하기';
  }
}

// ───────── 자동완성 ─────────
function wireSuggest(inputId, boxId, key) {
  const inp = $(inputId), box = $(boxId);
  let timer, list = [];
  inp.addEventListener('input', () => {
    S[key] = null;
    clearTimeout(timer);
    const q = inp.value.trim();
    if (q.length < 2 || S.demo) { box.classList.remove('on'); return; }
    timer = setTimeout(async () => {
      try { list = await searchPlaces(q); } catch (e) { list = []; }
      if (inp.value.trim() !== q || !list.length) { box.classList.remove('on'); return; }
      box.innerHTML = list.map((p, i) => `<button data-i="${i}"><b>${esc(p.name)}</b><span>${esc(p.address)}</span></button>`).join('');
      box.classList.add('on');
    }, 250);
  });
  box.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const p = list[+b.dataset.i];
    S[key] = { name: p.name, x: p.x, y: p.y };
    inp.value = p.name; box.classList.remove('on');
  });
  inp.addEventListener('blur', () => setTimeout(() => box.classList.remove('on'), 200));
}
wireSuggest('from', 'sg-from', 'from');
wireSuggest('to', 'sg-to', 'to');

// ───────── 이벤트 ─────────
$('speed').addEventListener('click', (e) => { const v = e.target.dataset.v; if (v) { S.speed = v; store.set('speed', v); renderInput(); } });
$('swap').addEventListener('click', () => { [S.from, S.to] = [S.to, S.from]; const a = $('from').value; $('from').value = $('to').value; $('to').value = a; });
$('here').addEventListener('click', () => {
  if (!navigator.geolocation) return toast('이 브라우저는 위치를 지원하지 않아요');
  toast('현재 위치를 찾는 중…');
  navigator.geolocation.getCurrentPosition(
    (p) => { S.from = { name: '현재 위치', x: String(p.coords.longitude), y: String(p.coords.latitude) }; $('from').value = '현재 위치'; toast('현재 위치로 설정했어요'); },
    () => toast('위치 권한이 필요해요 (설정 › 사파리 › 위치)'),
    { enableHighAccuracy: true, timeout: 10000 }
  );
});
$('calc').addEventListener('click', go);
$('editFav').addEventListener('click', () => { S.edit = !S.edit; renderInput(); });
$('favs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.id === 'addFav') {
    if (!S.from || !S.to) return toast('출발지와 도착지를 먼저 검색해서 골라주세요');
    $('fName').value = `${S.from.name} → ${S.to.name}`; $('fTimes').value = $('time').value || '';
    $('fInfo').textContent = `${S.from.name} → ${S.to.name} 으로 저장돼요. 경로는 상세 화면에서 '이 경로로 고정'을 누르면 저장돼요.`;
    $('favSheet').classList.add('on'); return;
  }
  if (b.dataset.del) { S.favs = S.favs.filter((f) => String(f.id) !== b.dataset.del); store.set('favs', S.favs); renderInput(); return; }
  const f = S.favs.find((x) => String(x.id) === b.dataset.fav); if (!f) return;
  S.from = { ...f.from }; S.to = { ...f.to };
  $('from').value = f.from.name; $('to').value = f.to.name; $('date').value = today();
  if (b.dataset.t) { $('time').value = b.dataset.t; go(); } else { $('time').focus(); toast('도착 시간을 고르고 계산하기를 눌러주세요'); }
});
$('fSave').addEventListener('click', () => {
  const times = $('fTimes').value.split(/[,\s]+/).filter((t) => /^\d{1,2}:\d{2}$/.test(t)).map((t) => t.padStart(5, '0')).slice(0, 4).sort();
  S.favs.push({ id: Date.now(), name: $('fName').value.trim() || `${S.from.name} → ${S.to.name}`, from: { ...S.from }, to: { ...S.to }, sig: '', times });
  store.set('favs', S.favs); $('favSheet').classList.remove('on'); renderInput(); toast('자주 가는 길에 추가했어요');
});
$('openSet').addEventListener('click', () => { $('oWait').checked = S.o.wait; $('oTr').checked = S.o.tr; renderBuf(); $('setSheet').classList.add('on'); });
function renderBuf() { $('oBuf').innerHTML = [0, 5, 10].map((m) => `<button class="chip${S.o.buf === m ? ' on' : ''}" data-b="${m}">${m}분</button>`).join(''); }
$('oBuf').addEventListener('click', (e) => { const m = e.target.dataset.b; if (m != null) { S.o.buf = +m; renderBuf(); } });
$('oWait').addEventListener('change', (e) => (S.o.wait = e.target.checked));
$('oTr').addEventListener('change', (e) => (S.o.tr = e.target.checked));
for (const sc of document.querySelectorAll('.scrim')) sc.addEventListener('click', (e) => {
  if (e.target === sc || e.target.hasAttribute('data-close')) { sc.classList.remove('on'); if (sc.id === 'setSheet') { store.set('opts', S.o); renderInput(); } }
});
for (const b of document.querySelectorAll('.back')) b.addEventListener('click', () => { if (b.dataset.go === 'input') renderInput(); show(b.dataset.go); });
$('rList').addEventListener('click', (e) => { const b = e.target.closest('.rt'); if (!b) return; const i = +b.dataset.r; if (i === S.sel) { renderDetail(); show('detail'); } else { S.sel = i; renderResult(); } });
$('pin').addEventListener('click', () => {
  const r = S.routes[S.sel];
  let f = favFor();
  if (!f) { f = { id: Date.now(), name: `${S.from.name} → ${S.to.name}`, from: { ...S.from }, to: { ...S.to }, sig: '', times: [S.time] }; S.favs.push(f); }
  f.sig = r.sig; store.set('favs', S.favs); renderDetail(); toast('자주 가는 길에 이 경로를 고정했어요');
});

// 시작
S.time = (() => { const d = addMin(new Date(), 60); return `${pad(d.getHours())}:00`; })();
renderInput();
// API 키가 설정됐는지 미리 확인
fetch('/api/search?q=%EC%84%9C%EC%9A%B8%EC%97%AD').then((r) => r.json().then((j) => { if (!r.ok && (j.error === 'NO_KEY')) setDemo(true); })).catch(() => setDemo(true));
}
