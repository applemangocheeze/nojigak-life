// 버스 배차간격 조회: /api/interval?q=652~목동역,98~신정네거리&day=wk
//   q   : "노선이름~첫 탑승 정류장" 을 쉼표로 나열 (정류장은 같은 번호 노선이 여러 개일 때 구분용)
//   day : wk(평일) | sat(토) | sun(일·공휴일)
// 1) 서울특별시_노선정보조회 서비스 → term (배차간격, 분)
// 2) 서울에 없으면 경기도_버스노선 조회 → 요일별 최대 배차시간 (안전하게 최대값 사용)
// 키: Vercel 환경변수 SEOUL_BUS_KEY (공공데이터포털 일반 인증키 하나로 두 서비스 모두 사용)
// 공공데이터라 서버 메모리에 12시간 캐시해요.

const CACHE = new Map();
const TTL = 12 * 60 * 60 * 1000;
const norm = (s) => String(s || '').replace(/\s+/g, '').trim();
const keyParam = (raw) => (raw.includes('%') ? raw : encodeURIComponent(raw));
const asList = (x) => (x == null ? [] : Array.isArray(x) ? x : [x]);
const int = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : null; };

async function getJSON(url) {
  const r = await fetch(url);
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { _xml: text }; }
}
function xmlItems(xml, tag) {
  const out = [];
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g');
  let m;
  while ((m = re.exec(xml))) {
    const o = {};
    for (const f of m[1].matchAll(/<(\w+)>([^<]*)<\/\1>/g)) o[f[1]] = f[2];
    out.push(o);
  }
  return out;
}
async function cached(k, fn) {
  const hit = CACHE.get(k);
  if (hit && Date.now() - hit.at < TTL) return hit.v;
  const v = await fn();
  CACHE.set(k, { v, at: Date.now() });
  return v;
}

// ── 서울 ──
async function seoul(name, key) {
  return cached('S:' + name, async () => {
    const b = await getJSON(`http://ws.bus.go.kr/api/rest/busRouteInfo/getBusRouteList?ServiceKey=${keyParam(key)}&strSrch=${encodeURIComponent(name)}&resultType=json`);
    const items = b._xml ? xmlItems(b._xml, 'itemList') : asList((b?.msgBody ?? b?.ServiceResult?.msgBody)?.itemList);
    const hit = items.find((it) => norm(it.busRouteNm) === name || norm(it.busRouteAbrv) === name);
    return hit ? int(hit.term) : null;
  });
}

// ── 경기 ──
const GG = 'https://apis.data.go.kr/6410000/busrouteservice/v2';
async function ggRoutes(name, key) {
  return cached('GL:' + name, async () => {
    const b = await getJSON(`${GG}/getBusRouteListv2?serviceKey=${keyParam(key)}&keyword=${encodeURIComponent(name)}&format=json`);
    const items = b._xml ? xmlItems(b._xml, 'busRouteList') : asList(b?.response?.msgBody?.busRouteList ?? b?.msgBody?.busRouteList);
    return items.filter((it) => norm(it.routeName) === name).map((it) => String(it.routeId));
  });
}
async function ggInfo(routeId, key) {
  return cached('GI:' + routeId, async () => {
    const b = await getJSON(`${GG}/getBusRouteInfoItemv2?serviceKey=${keyParam(key)}&routeId=${routeId}&format=json`);
    const it = b._xml ? xmlItems(b._xml, 'busRouteInfoItem')[0] : (b?.response?.msgBody?.busRouteInfoItem ?? b?.msgBody?.busRouteInfoItem);
    return it ? (Array.isArray(it) ? it[0] : it) : null;
  });
}
async function ggStations(routeId, key) {
  return cached('GS:' + routeId, async () => {
    const b = await getJSON(`${GG}/getBusRouteStationListv2?serviceKey=${keyParam(key)}&routeId=${routeId}&format=json`);
    const items = b._xml ? xmlItems(b._xml, 'busRouteStationList') : asList(b?.response?.msgBody?.busRouteStationList ?? b?.msgBody?.busRouteStationList);
    return items.map((s) => norm(s.stationName));
  });
}
function ggInterval(info, day) {
  // 요일별 최대 배차시간 → 없으면 평일 최대 → 평일 최소
  const pick = { wk: info.nPeekAlloc, sat: info.satNPeekAlloc, sun: info.sunNPeekAlloc ?? info.weNPeekAlloc }[day];
  return int(pick) ?? int(info.nPeekAlloc) ?? int(info.peekAlloc);
}
async function gyeonggi(name, stop, day, key) {
  let ids = await ggRoutes(name, key);
  if (!ids.length) return null;
  // 같은 번호 노선이 여러 도시에 있으면, 탑승 정류장이 지나는 노선만 남기기
  if (ids.length > 1 && stop) {
    const s = norm(stop);
    const matched = [];
    for (const id of ids.slice(0, 6)) {
      const st = await ggStations(id, key).catch(() => []);
      if (st.some((n) => n.includes(s) || s.includes(n))) matched.push(id);
    }
    if (matched.length) ids = matched;
  }
  const vals = [];
  for (const id of ids.slice(0, 6)) {
    const info = await ggInfo(id, key).catch(() => null);
    const v = info && ggInterval(info, day);
    if (v) vals.push(v);
  }
  return vals.length ? Math.max(...vals) : null; // 애매하면 더 긴 쪽(안전하게)
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  const key = process.env.SEOUL_BUS_KEY;
  if (!key) return res.status(200).json({ error: 'NO_KEY', intervals: {} });

  const day = ['wk', 'sat', 'sun'].includes(req.query.day) ? req.query.day : 'wk';
  const pairs = String(req.query.q || req.query.names || '')
    .split(',')
    .map((p) => { const [n, s] = p.split('~'); return { name: norm(n), stop: s || '' }; })
    .filter((p) => p.name)
    .slice(0, 20);

  const intervals = {}, source = {}, errors = [];
  await Promise.all(pairs.map(async ({ name, stop }) => {
    try {
      const s = await seoul(name, key);
      if (s) { intervals[name] = s; source[name] = 'seoul'; return; }
    } catch (e) { errors.push('seoul:' + e.message); }
    try {
      const g = await gyeonggi(name, stop, day, key);
      if (g) { intervals[name] = g; source[name] = 'gyeonggi'; }
    } catch (e) { errors.push('gyeonggi:' + e.message); }
  }));
  return res.status(200).json({ intervals, source, errors: errors.slice(0, 5) });
}
