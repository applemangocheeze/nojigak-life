// 대중교통 경로 프록시: /api/route?sx=..&sy=..&ex=..&ey=..
// 카카오맵 대중교통 경로 조회 API 응답을 화면에서 쓰기 쉬운 형태로 정리해서 돌려줘요.
// 카카오 응답에는 "출발지 → 첫 정류장", "마지막 정류장 → 도착지" 도보 구간이 빠져 있어서
// 카카오 도보 경로 조회 API로 그 두 구간을 따로 계산해 앞뒤에 붙여요.
// 카카오 이용정책상 응답을 저장(캐시)하지 않고 매번 실시간으로 호출해요.

const KAKAO = 'https://dapi.kakao.com/v2/routing';

// 두 좌표 사이 직선거리(m) — 도보 API가 실패했을 때만 씀
function haversine(x1, y1, x2, y2) {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(y2 - y1), dLon = rad(x2 - x1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(y1)) * Math.cos(rad(y2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function walkLeg(key, x1, y1, x2, y2) {
  const straight = haversine(+x1, +y1, +x2, +y2);
  if (straight < 15) return { distance: 0, time: 0, est: false };
  try {
    const p = new URLSearchParams({ start_x: x1, start_y: y1, end_x: x2, end_y: y2 });
    const r = await fetch(`${KAKAO}/walk?${p}`, { headers: { Authorization: `KakaoAK ${key}` } });
    if (r.ok) {
      const j = await r.json();
      if (j.status === 'OK' && j.route?.properties) {
        return { distance: j.route.properties.totalDistance || 0, time: j.route.properties.totalTime || 0, est: false };
      }
      if (j.status === 'SAME_POINT') return { distance: 0, time: 0, est: false };
    }
  } catch (e) { /* 아래 추정값 사용 */ }
  // 실패하면 직선거리 × 1.3 (골목·횡단보도 우회 감안)
  const d = Math.round(straight * 1.3);
  return { distance: d, time: Math.round(d / 1.1), est: true };
}

const firstPoint = (s) => s?.path?.points?.[0];
const lastPoint = (s) => { const p = s?.path?.points; return p && p.length ? p[p.length - 1] : null; };

export default async function handler(req, res) {
  const key = process.env.KAKAO_REST_KEY;
  if (!key) return res.status(500).json({ error: 'NO_KEY' });

  const { sx, sy, ex, ey } = req.query;
  if (!sx || !sy || !ex || !ey) return res.status(400).json({ error: 'MISSING_COORDS' });

  const params = new URLSearchParams({ start_x: sx, start_y: sy, end_x: ex, end_y: ey });

  try {
    const r = await fetch(`${KAKAO}/publictraffic?${params}`, {
      headers: { Authorization: `KakaoAK ${key}` },
    });
    if (!r.ok) return res.status(r.status).json({ error: 'KAKAO_ERROR', status: r.status });
    const data = await r.json();
    res.setHeader('Cache-Control', 'no-store');

    if (data.status !== 'OK') return res.status(200).json({ status: data.status, routes: [] });

    const rawRoutes = (data.routes || []).slice(0, 5);
    const routes = await Promise.all(rawRoutes.map(async (rt) => {
      const rawSteps = rt.steps || [];
      const steps = rawSteps.map((s) => {
        const p = s.properties || {};
        return {
          type: p.type, // BUS | SUBWAY | WALKING
          guidance: p.guidance || '',
          distance: p.distance || 0, // 미터
          time: p.time || 0, // 초
          stops: (p.stops || []).map((x) => x.name),
          vehicles: (p.vehicles || []).map((v) => ({ type: v.type, name: v.name })),
        };
      });

      // 앞뒤 도보 구간 보충
      const rideIdx = steps.map((s, i) => (s.type === 'BUS' || s.type === 'SUBWAY' ? i : -1)).filter((i) => i >= 0);
      if (rideIdx.length) {
        const fi = rideIdx[0], li = rideIdx[rideIdx.length - 1];
        const board = firstPoint(rawSteps[fi]);
        const alight = lastPoint(rawSteps[li]);
        const [startLeg, endLeg] = await Promise.all([
          fi === 0 && board ? walkLeg(key, sx, sy, board[0], board[1]) : null,
          li === steps.length - 1 && alight ? walkLeg(key, alight[0], alight[1], ex, ey) : null,
        ]);
        if (startLeg && startLeg.distance > 0) steps.unshift({ type: 'WALKING', guidance: '출발지에서 정류장까지', distance: startLeg.distance, time: startLeg.time, stops: [], vehicles: [], edge: 'start', est: startLeg.est });
        if (endLeg && endLeg.distance > 0) steps.push({ type: 'WALKING', guidance: '도착지까지', distance: endLeg.distance, time: endLeg.time, stops: [], vehicles: [], edge: 'end', est: endLeg.est });
      }

      return {
        type: rt.properties?.type,
        totalTime: rt.properties?.totalTime, // 초
        transfers: rt.properties?.transfers,
        fare: rt.properties?.fare?.value ?? null,
        steps,
      };
    }));

    return res.status(200).json({ status: 'OK', landingURL: data.properties?.landingURL || null, routes });
  } catch (e) {
    return res.status(502).json({ error: 'FETCH_FAILED' });
  }
}
