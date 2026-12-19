// Netlify Function: ТОЛЬКО пешеходный маршрут по дорогам и тротуарам (Valhalla, данные OpenStreetMap). Ключ не нужен.
// Паромы отключены (use_ferry: 0), чтобы маршрут не шёл по воде. Другой сервер Valhalla: переменная VALHALLA_URL.
const VALHALLA_URL = process.env.VALHALLA_URL || "https://valhalla1.openstreetmap.de/route";
const UA = "po-puti-tourist-app/1.0 (educational project)";
const MAX_POINTS = 25;

const json = (status, body) => ({
  statusCode: status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  body: JSON.stringify(body)
});

// Декодирование polyline с точностью 6 знаков (формат Valhalla)
function decodePolyline(str, precision = 6) {
  const factor = Math.pow(10, precision);
  let index = 0, lat = 0, lng = 0;
  const out = [];
  const readValue = () => {
    let result = 0, shift = 0, b;
    do {
      b = str.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (index < str.length) {
    lat += readValue();
    lng += readValue();
    out.push([lat / factor, lng / factor]);
  }
  return out;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Допустим только POST-запрос." });
  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch (_) { return json(400, { error: "Некорректный формат запроса." }); }

  const pts = (Array.isArray(body.points) ? body.points : []).map((p) => ({ lat: Number(p && p.lat), lng: Number(p && p.lng) }));
  if (pts.length < 2 || pts.length > MAX_POINTS) return json(400, { error: `Нужно от 2 до ${MAX_POINTS} точек.` });
  const outOfArea = pts.some((p) => !Number.isFinite(p.lat) || !Number.isFinite(p.lng) || p.lat < 54 || p.lat > 58 || p.lng < 35 || p.lng > 40);
  if (outOfArea) return json(400, { error: "Точки должны быть в Москве и Московской области." });

  const payload = {
    locations: pts.map((p) => ({ lat: p.lat, lon: p.lng, type: "break" })),
    costing: "pedestrian",
    // use_tracks: 1 — разрешаем лесные и грунтовые тропинки (track), а не только дороги и тротуары
    costing_options: { pedestrian: { walking_speed: 4.5, use_ferry: 0, use_tracks: 1, use_living_streets: 1 } },
    directions_options: { units: "kilometers", language: "ru-RU" },
    shape_format: "polyline6"
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  let res;
  try {
    res = await fetch(VALHALLA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
  } catch (err) {
    return json(502, { error: "Сервер пешеходных маршрутов не ответил. Попробуйте позже." });
  } finally {
    clearTimeout(timer);
  }

  const data = await res.json().catch(() => null);
  if (!res.ok || !data || !data.trip || !Array.isArray(data.trip.legs)) {
    const detail = data && data.error ? ` (${data.error})` : "";
    return json(502, { error: `Пешеходный маршрут не найден${detail}.` });
  }

  const legs = data.trip.legs.map((leg) => ({
    km: leg.summary.length,
    min: leg.summary.time / 60,
    path: decodePolyline(leg.shape, 6)
  }));
  return json(200, {
    legs,
    totalKm: data.trip.summary.length,
    totalMin: data.trip.summary.time / 60,
    costing: "pedestrian"
  });
};
