// Netlify Function: места Москвы из OpenStreetMap (Overpass API). Ключ не нужен.
// Собственной базы в проекте нет: все объекты берутся из OpenStreetMap.

// Несколько зеркал Overpass: если один не отвечает, пробуем следующий
const ENDPOINTS = [
  "https://overpass-api.de/api/interpreter",
  "https://lz4.overpass-api.de/api/interpreter"
];
const ENDPOINT_TIMEOUT_MS = 75000;
const UA = "po-puti-tourist-app/1.0 (educational project)";
// Москва в границах города: юг, запад, север, восток
const BBOX = "55.45,37.30,55.95,37.95";
const MAX_PLACES = 500;
const CACHE_MS = 24 * 60 * 60 * 1000;

// Облегчённый запрос: только туристические объекты, исторические места и парки.
// Храмы с историей обычно уже попадают в historic.
const QUERY = `[out:json][timeout:60];
(
  nwr["tourism"~"^(attraction|museum|gallery|viewpoint|artwork)$"]["name"](${BBOX});
  nwr["historic"]["name"](${BBOX});
  nwr["leisure"~"^(park|garden)$"]["name"](${BBOX});
);
out center tags;`;

let cache = { at: 0, data: null };

const json = (status, body) => ({
  statusCode: status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  body: JSON.stringify(body)
});

function categorize(t) {
  if (t.tourism === "museum" || t.tourism === "gallery") return "museum";
  if (t.tourism === "viewpoint") return "view";
  if (t.tourism === "artwork") return "unusual";
  if (t.leisure === "park" || t.leisure === "garden") return "park";
  if (t.historic) return "history";
  return "architecture";
}

async function fetchOverpass(query) {
  let lastErr = new Error("Overpass недоступен");
  for (const url of ENDPOINTS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ENDPOINT_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "User-Agent": UA, "Content-Type": "application/x-www-form-urlencoded" },
        body: "data=" + encodeURIComponent(query),
        signal: ctrl.signal
      });
      if (!res.ok) throw new Error(`Overpass ответил ${res.status}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Допустим только POST-запрос." });
  if (cache.data && Date.now() - cache.at < CACHE_MS) return json(200, cache.data);
  try {
    const raw = await fetchOverpass(QUERY);
    const seen = new Set();
    const items = [];
    for (const el of raw.elements || []) {
      const t = el.tags || {};
      const name = (t["name:ru"] || t.name || "").trim();
      const lat = typeof el.lat === "number" ? el.lat : el.center && el.center.lat;
      const lng = typeof el.lon === "number" ? el.lon : el.center && el.center.lon;
      if (!name || typeof lat !== "number" || typeof lng !== "number") continue;
      const key = name.toLowerCase() + "@" + lat.toFixed(4) + "," + lng.toFixed(4);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        id: `${el.type}/${el.id}`,
        name,
        lat: Number(lat.toFixed(6)),
        lng: Number(lng.toFixed(6)),
        category: categorize(t),
        address: [t["addr:street"], t["addr:housenumber"]].filter(Boolean).join(", "),
        desc: (t["description:ru"] || t.description || "").slice(0, 400),
        score: (t.wikipedia || t.wikidata ? 2 : 0) + (t.tourism ? 1 : 0)
      });
    }
    items.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, "ru"));
    const places = items.slice(0, MAX_PLACES).map(({ score, ...p }) => p);
    cache = { at: Date.now(), data: { places, source: "OpenStreetMap" } };
    return json(200, cache.data);
  } catch (err) {
    const reason = err && err.name === "AbortError"
      ? "сервер OpenStreetMap не ответил вовремя. Обновите страницу через минуту."
      : (err && err.message) || "неизвестная ошибка";
    return json(502, { error: "Не удалось загрузить места из OpenStreetMap: " + reason });
  }
};
