// 대중교통 경로 프록시: /api/route?sx=..&sy=..&ex=..&ey=..
// 카카오맵 대중교통 경로 조회 API 응답을 화면에서 쓰기 쉬운 형태로 정리해서 돌려줘요.
// 카카오 이용정책상 응답을 저장(캐시)하지 않고 매번 실시간으로 호출해요.
export default async function handler(req, res) {
  const key = process.env.KAKAO_REST_KEY;
  if (!key) return res.status(500).json({ error: 'NO_KEY' });

  const { sx, sy, ex, ey } = req.query;
  if (!sx || !sy || !ex || !ey) return res.status(400).json({ error: 'MISSING_COORDS' });

  const params = new URLSearchParams({ start_x: sx, start_y: sy, end_x: ex, end_y: ey });

  try {
    const r = await fetch(`https://dapi.kakao.com/v2/routing/publictraffic?${params}`, {
      headers: { Authorization: `KakaoAK ${key}` },
    });
    if (!r.ok) return res.status(r.status).json({ error: 'KAKAO_ERROR', status: r.status });
    const data = await r.json();
    res.setHeader('Cache-Control', 'no-store');

    if (data.status !== 'OK') return res.status(200).json({ status: data.status, routes: [] });

    const routes = (data.routes || []).map((rt) => ({
      type: rt.properties?.type,
      totalTime: rt.properties?.totalTime, // 초
      transfers: rt.properties?.transfers,
      fare: rt.properties?.fare?.value ?? null,
      steps: (rt.steps || []).map((s) => {
        const p = s.properties || {};
        return {
          type: p.type, // BUS | SUBWAY | WALKING
          guidance: p.guidance || '',
          distance: p.distance || 0, // 미터
          time: p.time || 0, // 초
          stops: (p.stops || []).map((x) => x.name),
          vehicles: (p.vehicles || []).map((v) => ({ type: v.type, name: v.name })),
        };
      }),
    }));
    return res.status(200).json({ status: 'OK', landingURL: data.properties?.landingURL || null, routes });
  } catch (e) {
    return res.status(502).json({ error: 'FETCH_FAILED' });
  }
}
