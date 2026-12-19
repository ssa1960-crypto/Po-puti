// Netlify Function: поиск адреса в Москве и Московской области (Nominatim, OpenStreetMap). Ключ не нужен.
// Публичный Nominatim просит не более одного запроса в секунду: запросы выстраиваются в очередь, ответы кэшируются.
const UA = "po-puti-tourist-app/1.0 (educational project)";
const MIN_INTERVAL = 1100;
const CACHE_MS = 10 * 60 * 1000;
const cache = new Map();
let lastCall = 0;
let queue = Promise.resolve();

const json = (status, body) => ({
  statusCode: status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  body: JSON.stringify(body)
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function rateLimited(fn) {
  const p = queue.then(async () => {
    const wait = lastCall + MIN_INTERVAL - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    return fn();
  });
  queue = p.catch(() => {});
  return p;
}

async function nominatim(q) {
  const params = new URLSearchParams({
    format: "jsonv2", limit: "8", "accept-language": "ru", countrycodes: "ru",
    bounded: "1", viewbox: "36.5,56.5,38.5,55.0", q
  });
  const res = await fetch("https://nominatim.openstreetmap.org/search?" + params.toString(), {
    headers: { "User-Agent": UA, "Accept-Language": "ru" }
  });
  if (!res.ok) throw new Error(`Nominatim ответил ${res.status}`);
  const data = await res.json();
  return data
    .map((x) => ({ name: x.display_name, lat: Number(x.lat), lng: Number(x.lon) }))
    .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lng));
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Допустим только POST-запрос." });
  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch (_) { return json(400, { error: "Некорректный формат запроса." }); }
  const q = String(body.q || "").trim().slice(0, 120);
  if (q.length < 3) return json(400, { error: "Введите адрес: минимум 3 символа." });

  const hit = cache.get(q);
  if (hit && Date.now() - hit.at < CACHE_MS) return json(200, { results: hit.results });

  try {
    const results = await rateLimited(() => nominatim(q));
    cache.set(q, { at: Date.now(), results });
    return json(200, { results });
  } catch (err) {
    return json(502, { error: "Поиск адреса не сработал: " + err.message });
  }
};
