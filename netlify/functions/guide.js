// Netlify Function: ИИ-гид и ИИ-подбор мест на базе языковой модели Groq (OpenAI-совместимый API).
// Ключ читается ТОЛЬКО из переменной окружения GROQ_API_KEY (файл .env или настройки Netlify).
// Режимы запроса (поле mode):
//   (нет)     — ответ на вопрос о месте или маршруте;
//   describe  — описания остановок маршрута, пишутся после построения маршрута;
//   select    — подбор мест из кандидатов с карты (ИИ выбирает только из переданного списка).

const API_URL = "https://api.groq.com/openai/v1/chat/completions";
const MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-120b";

const LENGTH_HINTS = {
  short: "Ответь коротко: 2–3 предложения, один интересный факт.",
  detailed: "Ответь подробно, но компактно: 1–2 абзаца.",
  tour: "Сделай мини-экскурсию: 4–6 коротких абзацев с историей, архитектурой и советом, на что смотреть."
};

const SYSTEM_PROMPT = `Ты — «Мой гид», живой экскурсовод по Москве в приложении «По пути».
Правила:
- Отвечай только на русском языке, простым и живым языком, как экскурсовод на прогулке.
- Для известных объектов (Кремль, музеи, храмы, парки, памятники, смотровые площадки) рассказывай историю, архитектуру и что посмотреть.
- Даты, имена и цифры называй только если уверен в них. Если не уверен, так и скажи («точную дату уточните») и не выдумывай.
- Если объект незнаком или в сведениях только адрес и категория, не придумывай его историю: расскажи, что известно из сведений.
- Легенды помечай словом «легенда». Подтверждённые факты отделяй от легенд.
- Не придумывай расписания, цены и часы работы — отсылай к официальным сайтам объекта.
- Если передан контекст маршрута, учитывай порядок остановок и подсказывай, как связать места по пути.
- Если вопрос не о Москве, вежливо верни разговор к городу.`;

const DESCRIBE_PROMPT = `Ты — ИИ-гид по Москве. Для каждого места из списка напиши описание на русском: 2–3 предложения о том, что это и чем примечательно, с советом, на что обратить внимание.
Опирайся на общие знания об известных объектах. Если объект незнаком, опиши его по категории и адресу и не выдумывай историю. Даты и цифры — только если уверен.
Верни ТОЛЬКО JSON-массив без пояснений и без markdown, вида: [{"id":"<id из списка>","text":"<описание>"}]`;

const SELECT_PROMPT = `Ты — ИИ-модуль подбора пешей прогулки по Москве. Выбери из списка кандидатов места, которые стоит посетить, и расставь их в порядке прохождения пешком.
Правила:
1) Используй только id из списка кандидатов. Ничего не выдумывай.
2) Не больше указанного количества мест.
3) Маршрут должен идти в одном направлении без возврата назад по уже пройденной дороге: при финише — от старта к финишу; без финиша — кругом вокруг старта, по возрастанию угла.
4) Учитывай интересы пользователя и время прогулки. Места одного района группируй.
5) Верни ТОЛЬКО JSON без пояснений и без markdown, вида: {"ids":["<id>", "<id>"]}`;

const json = (status, body) => ({
  statusCode: status,
  headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  body: JSON.stringify(body)
});

const clip = (s, n) => String(s == null ? "" : s).trim().slice(0, n);

// Один вызов модели Groq. Возвращает {text} или {status, error}.
async function callGroq(apiKey, system, userContent, maxTokens) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  let res;
  try {
    res = await fetch(API_URL, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Authorization": `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        temperature: 0.4,
        messages: [
          { role: "system", content: system },
          { role: "user", content: userContent }
        ]
      })
    });
  } catch (err) {
    return { status: 502, error: err && err.name === "AbortError" ? "ИИ-гид не ответил вовремя. Попробуйте ещё раз." : "Не удалось связаться с ИИ-гидом." };
  } finally {
    clearTimeout(timer);
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data && data.error && data.error.message;
    if (res.status === 401) return { status: 502, error: "Ключ ИИ-гида недействителен. Проверьте GROQ_API_KEY." };
    if (res.status === 429) return { status: 429, error: "Превышен лимит запросов к ИИ-гиду. Попробуйте позже." };
    return { status: 502, error: `Ошибка ИИ-сервиса${msg ? `: ${msg}` : ""}` };
  }
  const text = data && Array.isArray(data.choices) && data.choices[0] && data.choices[0].message
    ? String(data.choices[0].message.content || "").trim()
    : "";
  if (!text) return { status: 502, error: "ИИ-гид вернул пустой ответ. Попробуйте ещё раз." };
  return { text };
}

// Достаёт JSON из ответа модели (даже если она добавила лишний текст вокруг)
function parseJson(text, open, close) {
  const i = text.indexOf(open), j = text.lastIndexOf(close);
  if (i < 0 || j < i) return null;
  try { return JSON.parse(text.slice(i, j + 1)); } catch (_) { return null; }
}

async function describe(apiKey, body) {
  const stops = (Array.isArray(body.stops) ? body.stops : []).slice(0, 12).map((s) => ({
    id: clip(s && s.id, 80), name: clip(s && s.name, 120),
    category: clip(s && s.category, 60), address: clip(s && s.address, 160)
  })).filter((s) => s.id && s.name);
  if (!stops.length) return json(400, { error: "Нет мест для описания." });

  const list = stops.map((s, i) => `${i + 1}. id="${s.id}" — ${s.name}; категория: ${s.category || "нет"}; адрес: ${s.address || "нет"}`).join("\n");
  const r = await callGroq(apiKey, DESCRIBE_PROMPT, `Места маршрута в порядке прохождения:\n${list}`, 1500);
  if (r.error) return json(r.status, { error: r.error });

  const arr = parseJson(r.text, "[", "]");
  if (!Array.isArray(arr)) return json(502, { error: "ИИ-гид вернул описания в неверном формате. Попробуйте ещё раз." });
  const ids = new Set(stops.map((s) => s.id));
  const items = arr
    .filter((x) => x && ids.has(String(x.id)))
    .map((x) => ({ id: String(x.id), text: clip(x.text, 600) }))
    .filter((x) => x.text);
  return json(200, { items });
}

async function select(apiKey, body) {
  const count = Math.min(10, Math.max(2, Number(body.count) || 4));
  const minutes = Math.min(600, Math.max(30, Number(body.minutes) || 120));
  const cands = (Array.isArray(body.candidates) ? body.candidates : []).slice(0, 80).map((c) => ({
    id: clip(c && c.id, 80), name: clip(c && c.name, 120), category: clip(c && c.category, 60),
    address: clip(c && c.address, 160), lat: Number(c && c.lat), lng: Number(c && c.lng)
  })).filter((c) => c.id && c.name && Number.isFinite(c.lat) && Number.isFinite(c.lng));
  if (cands.length < 2) return json(400, { error: "Мало кандидатов для подбора." });

  const origin = body.origin || {};
  const dest = body.destination || null;
  const interests = (Array.isArray(body.interests) ? body.interests : []).slice(0, 10).map((x) => clip(x, 40)).filter(Boolean);
  const list = cands.map((c) => `- id="${c.id}" — ${c.name}; ${c.category || "категория не указана"}; ${c.address || "адрес не указан"}; координаты ${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}`).join("\n");
  const user = [
    `Старт: ${clip(origin.name, 120) || "точка старта"} (${Number(origin.lat).toFixed(5)}, ${Number(origin.lng).toFixed(5)}).`,
    dest
      ? `Финиш: ${clip(dest.name, 120)} (${Number(dest.lat).toFixed(5)}, ${Number(dest.lng).toFixed(5)}).`
      : "Финиша нет: маршрут возвращается к старту.",
    `Интересы: ${interests.join(", ") || "любые"}.`,
    `Время прогулки: ${minutes} мин, включая ходьбу и осмотр (около 15 мин на место). Выбери не больше ${count} мест.`,
    "",
    "Кандидаты:",
    list
  ].join("\n");

  const r = await callGroq(apiKey, SELECT_PROMPT, user, 600);
  if (r.error) return json(r.status, { error: r.error });

  const obj = parseJson(r.text, "{", "}");
  if (!obj || !Array.isArray(obj.ids)) return json(502, { error: "ИИ-подбор вернул ответ в неверном формате." });
  // Принимаем только id из переданного списка, без повторов и не больше count
  const known = new Set(cands.map((c) => c.id));
  const seen = new Set();
  const ids = [];
  for (const id of obj.ids.map(String)) {
    if (known.has(id) && !seen.has(id) && ids.length < count) { seen.add(id); ids.push(id); }
  }
  return json(200, { ids });
}

async function answer(apiKey, body) {
  const name = clip(body.name, 120);
  const desc = clip(body.desc, 800);
  const address = clip(body.address, 200);
  const category = clip(body.category, 200);
  const routeContext = clip(body.context, 1500);
  const question = clip(body.question, 500);
  const length = LENGTH_HINTS[body.length] ? body.length : "detailed";
  if (!name || !question) return json(400, { error: "Укажите место и вопрос." });

  const userContent = `Сведения о месте:
Название: ${name}
Адрес: ${address || "нет"}
Категория (по OpenStreetMap): ${category || "нет"}
Описание: ${desc || "нет"}
${routeContext ? `\nКонтекст маршрута прогулки:\n${routeContext}\n` : ""}
Формат ответа: ${LENGTH_HINTS[length]}

Вопрос пользователя: ${question}`;

  const r = await callGroq(apiKey, SYSTEM_PROMPT, userContent, length === "tour" ? 1200 : 600);
  if (r.error) return json(r.status, { error: r.error });
  return json(200, { text: r.text });
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return json(405, { error: "Допустим только POST-запрос." });

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return json(503, { error: "ИИ-гид не настроен: добавьте GROQ_API_KEY в файл .env (для локального запуска) или в переменные окружения Netlify." });
  }

  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch (_) { return json(400, { error: "Некорректный формат запроса." }); }

  if (body.mode === "describe") return describe(apiKey, body);
  if (body.mode === "select") return select(apiKey, body);
  return answer(apiKey, body);
};
