// Локальный сервер для «По пути». Без зависимостей: только Node.js 18+.
// Раздаёт статические файлы и запускает те же обработчики, что и Netlify Functions:
//   POST /.netlify/functions/places   — места Москвы из OpenStreetMap (Overpass)
//   POST /.netlify/functions/route    — пешеходный маршрут (Valhalla)
//   POST /.netlify/functions/geocode  — поиск адреса (Nominatim)
//   POST /.netlify/functions/guide    — ИИ-гид и ИИ-подбор мест (Groq)
// Переменные GROQ_API_KEY и GROQ_MODEL читаются из файла .env (если он есть).

const http = require("http");
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8888;

// --- Загрузка .env без внешних пакетов ---
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
loadEnv(path.join(ROOT, ".env"));

const FUNCTIONS = {
  "/.netlify/functions/guide": require("./netlify/functions/guide.js").handler,
  "/.netlify/functions/places": require("./netlify/functions/places.js").handler,
  "/.netlify/functions/route": require("./netlify/functions/route.js").handler,
  "/.netlify/functions/geocode": require("./netlify/functions/geocode.js").handler
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp"
};

// Не отдаём служебные файлы (.env, код сервера и функций) как статику
const BLOCKED = /^\/(\.env|\.git|netlify|node_modules|server\.js|package(-lock)?\.json|README\.md|netlify\.toml)/i;

function readBody(req, limit = 200 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleFunction(req, res, fn) {
  let body;
  try { body = await readBody(req); }
  catch (_) {
    res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ error: "Слишком большой запрос." }));
  }
  const event = { httpMethod: req.method, headers: req.headers, body };
  try {
    const result = await fn(event, {});
    res.writeHead(result.statusCode || 200, result.headers || { "Content-Type": "application/json; charset=utf-8" });
    res.end(result.body || "");
  } catch (err) {
    console.error("Ошибка функции:", err);
    res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Внутренняя ошибка локального сервера. Смотрите консоль." }));
  }
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === "/") rel = "/index.html";
  if (BLOCKED.test(rel)) { res.writeHead(404); return res.end("Не найдено"); }
  const file = path.normalize(path.join(ROOT, rel));
  if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end("Запрещено"); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }); return res.end("Не найдено"); }
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      "Cache-Control": "no-cache"
    });
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const fn = FUNCTIONS[url.pathname];
  if (fn) {
    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ error: "Допустим только POST-запрос." }));
    }
    return handleFunction(req, res, fn);
  }
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
  serveStatic(req, res, url.pathname);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`\n  Порт ${PORT} уже занят другой программой.`);
    console.error(`  Запустите на другом порту: PORT=3000 npm start (Windows: set PORT=3000 && npm start)\n`);
  } else {
    console.error("Ошибка сервера:", err.message);
  }
  process.exit(1);
});

// Слушаем и IPv4, и IPv6-адрес localhost: браузер может обратиться к localhost через ::1.
// Если IPv6 отключён в системе, ошибка игнорируется — IPv4 продолжит работать.
const ipv6Server = http.createServer(server.listeners("request")[0]);
ipv6Server.on("error", () => {});
ipv6Server.listen(PORT, "::1");

server.listen(PORT, "127.0.0.1", () => {
  console.log("");
  console.log("  «По пути» запущен локально.");
  console.log(`  Откройте в браузере: http://localhost:${PORT}`);
  console.log("");
  console.log(`  ИИ-гид и подбор:  ${process.env.GROQ_API_KEY ? "ключ Groq найден" : "НЕ настроены (нет GROQ_API_KEY в .env)"}`);
  console.log("  Карта:            OpenStreetMap (ключ не нужен)");
  console.log("  Места:            OpenStreetMap / Overpass API");
  console.log("  Маршруты:         только пешеходные (Valhalla)");
  console.log("  Остановка: Ctrl+C");
  console.log("");
});
