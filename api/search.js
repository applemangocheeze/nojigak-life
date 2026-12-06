// 장소 검색 프록시: /api/search?q=숭실대학교
// 카카오 REST API 키는 Vercel 환경변수 KAKAO_REST_KEY 에만 저장돼요 (브라우저에 노출 안 됨).
export default async function handler(req, res) {
  const key = process.env.KAKAO_REST_KEY;
  if (!key) return res.status(500).json({ error: 'NO_KEY' });

  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'EMPTY_QUERY' });

  const params = new URLSearchParams({ query: q, size: '6' });
  if (req.query.x && req.query.y) {
    params.set('x', String(req.query.x));
    params.set('y', String(req.query.y));
  }

  try {
    const r = await fetch(`https://dapi.kakao.com/v2/local/search/keyword.json?${params}`, {
      headers: { Authorization: `KakaoAK ${key}` },
    });
    if (!r.ok) return res.status(r.status).json({ error: 'KAKAO_ERROR', status: r.status });
    const data = await r.json();
    const places = (data.documents || []).map((d) => ({
      name: d.place_name,
      address: d.road_address_name || d.address_name,
      x: d.x,
      y: d.y,
    }));
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ places });
  } catch (e) {
    return res.status(502).json({ error: 'FETCH_FAILED' });
  }
}
