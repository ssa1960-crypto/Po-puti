/* «По пути» — Москва. Карта: OpenStreetMap (Leaflet, ключ не нужен).
   Места: OpenStreetMap через Overpass. Маршрут: только пешеходный (Valhalla).
   ИИ-модуль подбора мест и ИИ-гид: языковая модель Groq через серверные функции. Без фреймворков. */
(function () {
  "use strict";

  const FN = "/.netlify/functions";
  const MOSCOW_CENTER = [55.7558, 37.6173];
  const WALK_SPEED_KMH = 4.5;
  const ROAD_FACTOR = 1.3;                 // запасной расчёт: пешеходный путь на 30% длиннее прямой
  const PLAN_VISIT_CAP = 15;               // минут на быстрый осмотр при планировании
  const HOURS_TO_STOPS = { 1: 3, 2: 4, 3: 5, 4: 6, 6: 8 };
  const ROUTE_COLOR = "#ff2d6f";
  const TAG_LABELS = {
    history: "История", architecture: "Архитектура", museum: "Музеи", park: "Парки",
    unusual: "Необычные места", view: "Виды"
  };
  const VISIT_BY_TAG = { museum: 90, park: 60, view: 30, history: 40, architecture: 30, unusual: 30 };
  const LS = { fav: "poputi.favorites", routes: "poputi.routes" };

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // Точка маршрута: {kind: "place"|"geo"|"address", id?, name, lat, lng, address?, category?}
  const state = {
    places: [],
    origin: null,
    destination: null,
    hours: 2,
    tags: new Set(Object.keys(TAG_LABELS)),
    count: 5,
    stops: [],                 // [{id, name, lat, lng, visit, category, address, desc}]
    routeLegs: null,           // [{km, min, approx}]
    routeTotals: null,         // {km, min}
    routeSource: null,         // "road" | null
    userPos: null,
    userHeading: null,
    watchId: null,
    follow: false,
    walk: null,
    currentPlace: null,
    guideLen: "detailed",
    guideBusy: false,
    addMode: false,
    catalogFilter: null,
    aiOk: null                 // null — неизвестно, true/false — после первого ответа гида
  };
  let BY_ID = {};

  let map = null, placesLayer = null, routeLayer = null, stopsLayer = null, userLayer = null, userMarker = null;

  // ---------- Хранилище (с защитой от ошибок) ----------
  function store(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (_) { toast("Не удалось сохранить данные в браузере", true); return false; }
  }

  // ---------- Вспомогательное ----------
  function toast(msg, isError = false) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.toggle("is-error", isError);
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 3800);
  }
  function setStatus(msg, isError = false) {
    const el = $("#routeStatus");
    el.textContent = msg;
    el.classList.toggle("error", !!isError);
  }
  function haversineKm(a, b) {
    const R = 6371, toRad = (x) => (x * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  // Пересчёт координат в километры относительно origin (локальная плоскость)
  function toLocal(origin, p) {
    const k = Math.cos((origin.lat * Math.PI) / 180);
    return { x: (p.lng - origin.lng) * 111.32 * k, y: (p.lat - origin.lat) * 110.57 };
  }
  function bearingDeg(a, b) {
    const toRad = (x) => (x * Math.PI) / 180;
    const p1 = toRad(a.lat), p2 = toRad(b.lat), dl = toRad(b.lng - a.lng);
    const y = Math.sin(dl) * Math.cos(p2);
    const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
    return (((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360;
  }
  function fmtKm(km) { return km < 1 ? `${Math.round(km * 1000)} м` : `${km.toFixed(1)} км`; }
  function fmtMin(min) {
    min = Math.round(min);
    if (min < 60) return `${min} мин`;
    const h = Math.floor(min / 60), m = min % 60;
    return m ? `${h} ч ${m} мин` : `${h} ч`;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  async function once(btn, fn) {
    if (btn.disabled) return;
    btn.disabled = true;
    try { return await fn(); } finally { btn.disabled = false; }
  }
  function postJson(url, data) {
    return fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
  }
  function fallbackDesc(s) {
    const parts = [TAG_LABELS[s.category] || s.category, s.address].filter(Boolean);
    return parts.length ? parts.join(" · ") : "Описание появится после построения маршрута";
  }

  function placeAsPoint(id) {
    const p = BY_ID[id];
    return p ? { kind: "place", id: p.id, name: p.name, lat: p.lat, lng: p.lng, address: p.address, category: p.category } : null;
  }
  function toStop(p) {
    return { id: p.id, name: p.name, lat: p.lat, lng: p.lng, visit: p.visit, category: p.category, address: p.address, desc: null };
  }
  function pointKey(pt) {
    if (!pt) return "none";
    if (pt.kind === "place") return "place:" + pt.id;
    if (pt.kind === "geo") return "geo";
    return "addr";
  }
  function routePoints() {
    const pts = [];
    if (state.origin) pts.push(state.origin);
    state.stops.forEach((s) => pts.push(s));
    if (state.destination) pts.push(state.destination);
    return pts;
  }

  // ---------- Карта ----------
  function showNotice(msg) {
    const el = $("#mapNotice");
    el.textContent = msg;
    el.hidden = false;
  }
  function hideNotice() { $("#mapNotice").hidden = true; }

  function initMap() {
    map = L.map("map", { center: MOSCOW_CENTER, zoom: 12 });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
    }).addTo(map);
    placesLayer = L.layerGroup().addTo(map);
    routeLayer = L.layerGroup().addTo(map);
    stopsLayer = L.layerGroup().addTo(map);
    userLayer = L.layerGroup().addTo(map);
  }

  function pinIcon(text, size, cls) {
    return L.divIcon({
      className: "pin-wrap",
      html: `<div class="pin ${cls}">${escapeHtml(text)}</div>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2]
    });
  }

  function flyTo(lat, lng, zoom = 15) {
    if (map) map.setView([lat, lng], zoom, { animate: true });
  }

  function fitTo(points) {
    if (!map || !points.length) return;
    if (points.length === 1) { flyTo(points[0].lat, points[0].lng, 15); return; }
    map.fitBounds(L.latLngBounds(points.map((p) => [p.lat, p.lng])), { padding: [40, 40], maxZoom: 16 });
  }

  function renderPlaces() {
    if (!map) return;
    placesLayer.clearLayers();
    state.places.forEach((p) => {
      L.circleMarker([p.lat, p.lng], {
        radius: 5, color: "#1f3358", weight: 2, fillColor: "#1f3358", fillOpacity: 0.85
      })
        .bindTooltip(p.name)
        .on("click", () => onMarkerClick(p.id))
        .addTo(placesLayer);
    });
  }

  function onMarkerClick(id) {
    if (state.addMode) {
      addStop(id);
      state.addMode = false;
      $("#addHint").hidden = true;
      return;
    }
    openPlace(id);
  }

  function renderStopMarkers() {
    if (!map) return;
    stopsLayer.clearLayers();
    if (state.origin && state.stops.length) {
      L.marker([state.origin.lat, state.origin.lng], { icon: pinIcon("A", 30, "pin-a"), title: "Старт" }).addTo(stopsLayer);
    }
    if (state.destination) {
      L.marker([state.destination.lat, state.destination.lng], { icon: pinIcon("Ф", 30, "pin-f"), title: "Финиш" }).addTo(stopsLayer);
    }
    state.stops.forEach((s, i) => {
      L.marker([s.lat, s.lng], { icon: pinIcon(String(i + 1), 34, "pin-num"), title: s.name })
        .on("click", () => openPlace(s.id))
        .addTo(stopsLayer);
    });
  }

  // Стрелка пользователя поворачивается по направлению движения
  function renderUser() {
    if (!map || !state.userPos) return;
    const c = [state.userPos.lat, state.userPos.lng];
    const deg = Math.round(state.userHeading || 0);
    const icon = L.divIcon({
      className: "you-wrap",
      html: `<svg viewBox="0 0 40 40" width="40" height="40" aria-hidden="true"><circle cx="20" cy="20" r="18" fill="rgba(37,99,235,0.18)"/><g transform="rotate(${deg} 20 20)"><path d="M20 6 L31 32 L20 26 L9 32 Z" fill="#2563eb" stroke="#ffffff" stroke-width="2" stroke-linejoin="round"/></g></svg>`,
      iconSize: [40, 40],
      iconAnchor: [20, 20]
    });
    if (!userMarker) {
      userMarker = L.marker(c, { icon, zIndexOffset: 1000, title: "Вы здесь" }).addTo(userLayer);
    } else {
      userMarker.setLatLng(c);
      userMarker.setIcon(icon);
    }
    if (state.follow) map.panTo(c, { animate: true });
  }

  // ---------- Пешеходный маршрут (Valhalla через серверную функцию) ----------
  function drawPath(path) {
    L.polyline(path, { color: "#ffffff", weight: 11, opacity: 0.9, lineCap: "round", lineJoin: "round" }).addTo(routeLayer);
    L.polyline(path, { color: ROUTE_COLOR, weight: 6, opacity: 0.95, lineCap: "round", lineJoin: "round" }).addTo(routeLayer);
  }

  async function calcRoad(points) {
    const res = await postJson(`${FN}/route`, { points: points.map((p) => ({ lat: p.lat, lng: p.lng })) });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !Array.isArray(data.legs)) {
      throw new Error((data && data.error) || `ошибка маршрутизатора (${res.status})`);
    }
    routeLayer.clearLayers();
    data.legs.forEach((leg) => drawPath(leg.path));
    return {
      legs: data.legs.map((l) => ({ km: l.km, min: l.min, approx: false, path: l.path })),
      totalKm: data.totalKm,
      totalMin: data.totalMin
    };
  }

  // Участок до каждой остановки и до финиша. Без маршрута — оценка по прямой (помечается)
  function legsForRender() {
    const pts = routePoints();
    const items = state.stops.concat(state.destination ? [state.destination] : []);
    const offset = state.origin ? 1 : 0;
    return items.map((item, k) => {
      const pi = k + offset;
      if (pi === 0) return null;
      if (state.routeLegs && state.routeLegs[pi - 1]) return { ...state.routeLegs[pi - 1] };
      const km = haversineKm(pts[pi - 1], item) * ROAD_FACTOR;
      return { km, min: (km / WALK_SPEED_KMH) * 60, approx: true };
    });
  }

  // ---------- Список остановок ----------
  function afterChange(opts = {}) {
    renderStops();
    renderStopMarkers();
    $("#stopsSection").hidden = state.stops.length === 0;
    if (opts.fit) fitTo(routePoints());
  }

  // Маршрут больше не соответствует списку точек: сбрасываем расчёт
  function invalidate(msg) {
    state.routeLegs = null;
    state.routeTotals = null;
    state.routeSource = null;
    if (routeLayer) routeLayer.clearLayers();
    if (msg) setStatus(msg);
    afterChange();
  }

  function renderStops() {
    const list = $("#stopsList");
    list.innerHTML = "";
    const legs = legsForRender();
    const approx = state.routeSource !== "road" || !state.routeLegs;

    state.stops.forEach((s, i) => {
      const leg = legs[i] || { km: 0, min: 0, approx: true };
      const planned = Math.min(s.visit || 30, PLAN_VISIT_CAP);
      const li = document.createElement("li");
      li.innerHTML = `
        <span class="stop-num">${i + 1}</span>
        <div>
          <div class="stop-name" tabindex="0">${escapeHtml(s.name)}</div>
          <div class="stop-meta">${i === 0 && !state.origin ? "Укажите старт: геолокация или адрес" : `${i === 0 ? "От старта" : "От предыдущей"}: ${fmtKm(leg.km)}, ~${fmtMin(leg.min)} пешком${leg.approx ? " (ориентировочно)" : ""}`}</div>
          <div class="stop-meta">Осмотр: ~${fmtMin(planned)}</div>
          <div class="stop-desc${s.desc ? "" : " is-base"}">${escapeHtml(s.desc || fallbackDesc(s))}</div>
        </div>
        <div class="stop-actions">
          <button type="button" data-up aria-label="Переместить выше">↑</button>
          <button type="button" data-down aria-label="Переместить ниже">↓</button>
          <button type="button" data-del aria-label="Убрать место">✕</button>
        </div>`;
      li.querySelector(".stop-name").addEventListener("click", () => openPlace(s.id));
      li.querySelector("[data-up]").addEventListener("click", () => moveStop(i, -1));
      li.querySelector("[data-down]").addEventListener("click", () => moveStop(i, 1));
      li.querySelector("[data-del]").addEventListener("click", () => {
        state.stops.splice(i, 1);
        invalidate("Место убрано. Нажмите «Пересчитать дорогу».");
      });
      list.appendChild(li);
    });

    const fin = $("#finishRow");
    if (state.destination && state.stops.length) {
      const leg = legs[state.stops.length] || { km: 0, min: 0 };
      fin.hidden = false;
      fin.innerHTML = `<span class="finish-flag">Ф</span><div><b>Финиш:</b> ${escapeHtml(state.destination.name)}<div class="stop-meta">${fmtKm(leg.km)}, ~${fmtMin(leg.min)} пешком${leg.approx ? " (ориентировочно)" : ""}</div></div>`;
    } else {
      fin.hidden = true;
    }

    let totalKm = 0, totalMin = 0;
    if (state.routeSource === "road" && state.routeTotals) {
      totalKm = state.routeTotals.km;
      totalMin = state.routeTotals.min;
    } else {
      legs.forEach((l) => { if (l) { totalKm += l.km; totalMin += l.min; } });
    }
    state.stops.forEach((s) => { totalMin += Math.min(s.visit || 30, PLAN_VISIT_CAP); });
    $("#totals").textContent = state.stops.length
      ? `Всего: ${fmtKm(totalKm)}, ~${fmtMin(totalMin)}${approx ? " (ориентировочно)" : ""}`
      : "";

    // Ссылка на пешеходный маршрут в Яндекс.Картах (открывается отдельно, ключ не нужен)
    const pts = routePoints();
    const nav = $("#navLink");
    if (pts.length >= 2) {
      nav.href = `https://yandex.ru/maps/?rtext=${pts.map((p) => `${p.lat},${p.lng}`).join("~")}&rtt=pd`;
      nav.removeAttribute("aria-disabled");
    } else {
      nav.href = "#";
      nav.setAttribute("aria-disabled", "true");
    }
    $("#aiHint").hidden = state.aiOk !== false;
  }

  function moveStop(i, dir) {
    const j = i + dir;
    if (j < 0 || j >= state.stops.length) return;
    [state.stops[i], state.stops[j]] = [state.stops[j], state.stops[i]];
    invalidate("Порядок изменён. Нажмите «Пересчитать дорогу».");
  }

  function addStop(id) {
    const p = BY_ID[id];
    if (!p) return;
    if (state.stops.some((s) => s.id === id)) { toast("Это место уже в маршруте"); return; }
    state.stops.push(toStop(p));
    invalidate("Место добавлено. Нажмите «Пересчитать дорогу».");
  }

  // ---------- Геолокация ----------
  function onGeoError(err) {
    const denied = err && err.code === 1;
    const msg = denied
      ? "Доступ к геолокации запрещён. Введите адрес старта."
      : "Не удалось определить местоположение.";
    $("#geoStatus").textContent = msg;
    toast(msg, true);
  }

  function onFix(pos) {
    const { latitude: lat, longitude: lng, heading } = pos.coords;
    const prev = state.userPos;
    state.userPos = { lat, lng };
    if (typeof heading === "number" && !Number.isNaN(heading) && heading >= 0) {
      state.userHeading = heading;
    } else if (prev && haversineKm(prev, state.userPos) * 1000 > 4) {
      state.userHeading = bearingDeg(prev, state.userPos);
    }
    if (state.origin && state.origin.kind === "geo") {
      state.origin.lat = lat;
      state.origin.lng = lng;
    }
    renderUser();
    if (state.walk) renderWalk();
  }

  let watchWarned = false;
  function onWatchError(err) {
    if (err && err.code === 1) {
      if (!watchWarned) onGeoError(err);
      watchWarned = true;
      return;
    }
    $("#geoStatus").textContent = "Сигнал GPS временно недоступен — позиция обновится, когда он появится.";
  }

  function ensureWatch() {
    if (state.watchId != null || !("geolocation" in navigator)) return;
    state.watchId = navigator.geolocation.watchPosition(onFix, onWatchError, {
      enableHighAccuracy: true, maximumAge: 5000, timeout: 20000
    });
  }

  function requestGeo() {
    return new Promise((resolve) => {
      if (!("geolocation" in navigator)) {
        onGeoError({ code: 2 });
        return resolve(false);
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => { onFix(pos); ensureWatch(); resolve(true); },
        (err) => { onGeoError(err); resolve(false); },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 }
      );
    });
  }

  // ---------- Загрузка мест из OpenStreetMap ----------
  async function loadPlaces() {
    setStatus("Загружаем места Москвы из OpenStreetMap… это может занять до полуминуты.");
    try {
      const res = await postJson(`${FN}/places`, {});
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !Array.isArray(data.places)) {
        throw new Error((data && data.error) || `ошибка загрузки (${res.status})`);
      }
      state.places = data.places.map((p) => ({
        ...p,
        tags: [p.category],
        visit: VISIT_BY_TAG[p.category] || 30
      }));
      BY_ID = Object.fromEntries(state.places.map((p) => [p.id, p]));
      renderPlaces();
      fillEndPlaces();
      buildCatalogFilters();
      hideNotice();
      setStatus(`Загружено мест: ${state.places.length} (OpenStreetMap). Выберите старт и нажмите «Построить маршрут».`);
    } catch (err) {
      showNotice(err.message);
      setStatus(err.message, true);
    }
  }

  // ---------- Старт и финиш ----------
  function fillSelects() {
    const start = $("#startSelect");
    start.add(new Option("Моё местоположение", "geo"));
    start.add(new Option("Ввести адрес…", "addr"));
    start.value = "geo";

    const end = $("#endSelect");
    end.add(new Option("Не задана", "none"));
    end.add(new Option("Ввести адрес…", "addr"));
  }

  function fillEndPlaces() {
    const end = $("#endSelect");
    const addrOpt = Array.from(end.options).find((o) => o.value === "addr");
    while (end.options.length) end.remove(0);
    end.add(new Option("Не задана", "none"));
    state.places.forEach((p) => end.add(new Option(p.name, "place:" + p.id)));
    end.add(addrOpt || new Option("Ввести адрес…", "addr"));
    // Браузер может выбрать не тот пункт после перестройки списка: ставим значение по состоянию
    end.value = pointKey(state.destination);
  }

  function syncControls() {
    const s = $("#startSelect"), e = $("#endSelect");
    s.value = state.origin ? pointKey(state.origin) : "geo";
    e.value = pointKey(state.destination);
    const startAddr = !!(state.origin && state.origin.kind === "address");
    $("#startAddrRow").hidden = !startAddr;
    if (startAddr) $("#startAddr").value = state.origin.name;
    const endAddr = !!(state.destination && state.destination.kind === "address");
    $("#endAddrRow").hidden = !endAddr;
    if (endAddr) $("#endAddr").value = state.destination.name;
  }

  async function onStartChange(e) {
    const v = e.target.value;
    if (v === "addr") {
      state.origin = null;
      $("#startAddrRow").hidden = false;
      $("#startAddr").focus();
      invalidate("Введите адрес старта и нажмите «Найти».");
      return;
    }
    $("#startAddrRow").hidden = true;
    const prev = state.origin ? pointKey(state.origin) : "geo";
    setStatus("Определяем ваше местоположение…");
    const ok = await requestGeo();
    if (!ok || !state.userPos) {
      e.target.value = prev;
      return setStatus("Нет доступа к геолокации. Введите адрес старта.", true);
    }
    state.origin = { kind: "geo", name: "Моё местоположение", lat: state.userPos.lat, lng: state.userPos.lng };
    invalidate(`Старт: ${state.origin.name}. Нажмите «Построить маршрут».`);
    flyTo(state.origin.lat, state.origin.lng, 15);
  }

  function onEndChange(e) {
    const v = e.target.value;
    if (v === "addr") {
      state.destination = null;
      $("#endAddrRow").hidden = false;
      $("#endAddr").focus();
      setStatus("Введите адрес финиша и нажмите «Найти».");
      return;
    }
    $("#endAddrRow").hidden = true;
    state.destination = v === "none" ? null : placeAsPoint(v.slice(6));
    invalidate(state.destination
      ? `Финиш: ${state.destination.name}.`
      : "Конечная точка не задана: маршрут закончится на последней остановке.");
  }

  // Поиск адреса через серверную функцию (Nominatim, OpenStreetMap)
  async function searchAddress(which) {
    const input = $(`#${which}Addr`), box = $(`#${which}AddrResults`), btn = $(`#${which}AddrBtn`);
    const q = input.value.trim();
    if (q.length < 3) { box.innerHTML = '<p class="hint error">Введите адрес: минимум 3 символа.</p>'; return; }
    box.innerHTML = '<p class="hint"><span class="loader"></span>Ищем адрес…</p>';
    await once(btn, async () => {
      try {
        const res = await postJson(`${FN}/geocode`, { q: /моск/i.test(q) ? q : `${q}, Москва` });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new Error((data && data.error) || `ошибка поиска (${res.status})`);
        const results = data.results || [];
        box.innerHTML = "";
        if (!results.length) {
          box.innerHTML = '<p class="hint">Ничего не найдено в Москве и Московской области. Уточните адрес.</p>';
          return;
        }
        results.forEach((r) => {
          const b = document.createElement("button");
          b.type = "button";
          b.textContent = r.name;
          b.addEventListener("click", () => chooseAddress(which, r));
          box.appendChild(b);
        });
      } catch (err) {
        box.innerHTML = "";
        const p = document.createElement("p");
        p.className = "hint error";
        p.textContent = err.message;
        box.appendChild(p);
      }
    });
  }

  function chooseAddress(which, r) {
    const pt = { kind: "address", name: r.name, lat: r.lat, lng: r.lng, address: r.name };
    if (which === "start") state.origin = pt; else state.destination = pt;
    $(`#${which}AddrResults`).innerHTML = "";
    $(`#${which}Addr`).value = r.name;
    invalidate(`${which === "start" ? "Старт" : "Финиш"}: ${r.name}. Нажмите «Построить маршрут».`);
    flyTo(r.lat, r.lng, 15);
  }

  function setupAddress() {
    ["start", "end"].forEach((which) => {
      $(`#${which}AddrBtn`).addEventListener("click", () => searchAddress(which));
      $(`#${which}Addr`).addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); searchAddress(which); }
      });
    });
  }

  // ---------- Подбор мест: ИИ, а при его недоступности — алгоритм ----------
  function candidatesFor(origin, destination) {
    const excludedId = destination && destination.id ? destination.id : null;
    let pool = state.places.filter((p) => p.id !== excludedId);
    const tagged = pool.filter((p) => p.tags.some((t) => state.tags.has(t)));
    if (tagged.length >= 3) pool = tagged;
    const score = (p) => haversineKm(origin, p) + (destination ? haversineKm(destination, p) : 0);
    return pool.slice().sort((a, b) => score(a) - score(b)).slice(0, 80);
  }

  // ИИ выбирает места из кандидатов. null — ИИ не настроен.
  async function aiSelect(origin, destination, cands, maxStops, budgetMin) {
    if (state.aiOk === false) return null;
    const res = await postJson(`${FN}/guide`, {
      mode: "select",
      origin: { name: origin.name, lat: origin.lat, lng: origin.lng },
      destination: destination ? { name: destination.name, lat: destination.lat, lng: destination.lng } : null,
      interests: Array.from(state.tags).map((t) => TAG_LABELS[t]),
      count: maxStops,
      minutes: budgetMin,
      candidates: cands.map((p) => ({
        id: p.id, name: p.name, category: TAG_LABELS[p.category] || "", address: p.address || "", lat: p.lat, lng: p.lng
      }))
    });
    if (res.status === 503) { state.aiOk = false; return null; }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !Array.isArray(data.ids)) {
      throw new Error((data && data.error) || `ошибка подбора (${res.status})`);
    }
    state.aiOk = true;
    return data.ids;
  }

  function walkTimeFor(origin, picks, destination) {
    const seq = [origin, ...picks, destination || origin];
    let min = 0;
    for (let i = 1; i < seq.length; i++) min += (haversineKm(seq[i - 1], seq[i]) * ROAD_FACTOR / WALK_SPEED_KMH) * 60;
    picks.forEach((p) => { min += Math.min(p.visit || 30, PLAN_VISIT_CAP); });
    return min;
  }

  // Порядок без возвратов: с финишем — вдоль прямой «старт → финиш»; без финиша — петля вокруг старта
  function pickAlongAxis(origin, dest, pool, n) {
    const D = toLocal(origin, dest);
    const L = Math.hypot(D.x, D.y);
    if (L < 0.4) return null;
    const ux = D.x / L, uy = D.y / L;
    const lateralMax = Math.max(0.5, 0.35 * L);
    const buckets = new Array(n).fill(null);
    const info = new Map();
    pool.forEach((p) => {
      const c = toLocal(origin, p);
      const t = (c.x * ux + c.y * uy) / L;
      const lat = Math.abs(c.x * uy - c.y * ux);
      info.set(p, { t, lat });
      if (t < 0.08 || t > 0.92 || lat > lateralMax) return;
      const b = Math.min(n - 1, Math.floor(((t - 0.08) / 0.84) * n));
      if (!buckets[b] || lat < buckets[b].lat) buckets[b] = { p, t, lat };
    });
    let picks = buckets.filter(Boolean).map((x) => x.p);
    if (picks.length < n) {
      const extra = pool
        .filter((p) => info.has(p) && !picks.includes(p) && info.get(p).t > 0.05 && info.get(p).t < 0.95)
        .sort((a, b) => info.get(a).lat - info.get(b).lat)
        .slice(0, n - picks.length);
      picks = picks.concat(extra);
    }
    return picks.sort((a, b) => info.get(a).t - info.get(b).t);
  }

  function pickLoop(origin, pool, n, budgetMin) {
    const walkKm = ((budgetMin * 0.5) / 60) * WALK_SPEED_KMH / ROAD_FACTOR;
    const R = Math.min(3.5, Math.max(0.4, walkKm / (2 * Math.PI)));
    const sectors = new Array(n).fill(null);
    const info = new Map();
    pool.forEach((p) => {
      const c = toLocal(origin, p);
      const d = Math.hypot(c.x, c.y);
      if (d < 0.05) return;
      const ang = Math.atan2(c.y, c.x) + Math.PI;
      info.set(p, { ang, d });
      const s = Math.min(n - 1, Math.floor((ang / (2 * Math.PI)) * n));
      const score = Math.abs(d - R);
      if (!sectors[s] || score < sectors[s].score) sectors[s] = { p, score };
    });
    let picks = sectors.filter(Boolean).map((x) => x.p);
    if (picks.length < n) {
      const extra = pool
        .filter((p) => info.has(p) && !picks.includes(p))
        .sort((a, b) => Math.abs(info.get(a).d - R) - Math.abs(info.get(b).d - R))
        .slice(0, n - picks.length);
      picks = picks.concat(extra);
    }
    return picks.sort((a, b) => info.get(a).ang - info.get(b).ang);
  }

  function pickPlaces(origin, destination, pool) {
    const maxStops = Math.min(state.count, HOURS_TO_STOPS[state.hours] || 5);
    const budgetMin = state.hours * 60;
    let picks = destination
      ? pickAlongAxis(origin, destination, pool, maxStops)
      : pickLoop(origin, pool, maxStops, budgetMin);
    if (!picks || picks.length < 2) {
      picks = pool.slice().sort((a, b) => haversineKm(origin, a) - haversineKm(origin, b)).slice(0, maxStops);
    }
    while (picks.length > 2 && walkTimeFor(origin, picks, destination) > budgetMin) picks = picks.slice(0, -1);
    return picks;
  }

  // ---------- Места рядом с дорогой ----------
  const ALONG_MAX_M = 40;      // место считается «рядом с дорогой», если ближе этого расстояния
  const ALONG_MAX_EXTRA = 4;   // сколько мест максимум добавляем сверх подобранных
  const ROUTE_MAX_POINTS = 25; // лимит точек маршрутизатора

  // Расстояние между точками в метрах (для коротких расстояний в городе достаточно точности)
  function distM(a, b) {
    const k = Math.cos(((a.lat + b.lat) / 2) * Math.PI / 180);
    return Math.hypot((a.lng - b.lng) * 111320 * k, (a.lat - b.lat) * 110540);
  }

  // Добавляет в state.stops места из списка, которые лежат рядом с построенным маршрутом.
  // Места вставляются в порядке прохождения: по участку маршрута и по положению на участке.
  // Возвращает количество добавленных мест.
  function insertAlongRoute(legs, pts) {
    const room = Math.min(ALONG_MAX_EXTRA, ROUTE_MAX_POINTS - pts.length);
    if (room <= 0 || !state.places.length) return 0;
    const offset = state.origin ? 1 : 0;
    const used = new Set(pts.map((p) => p.id).filter(Boolean));
    const best = new Map(); // id места -> ближайшее попадание на дорогу
    legs.forEach((leg, li) => {
      const path = leg.path || [];
      if (!path.length) return;
      state.places.forEach((p) => {
        if (used.has(p.id)) return;
        let d0 = Infinity, idx = -1;
        for (let i = 0; i < path.length; i++) {
          const d = distM({ lat: path[i][0], lng: path[i][1] }, p);
          if (d < d0) { d0 = d; idx = i; }
        }
        if (d0 <= ALONG_MAX_M) {
          const prev = best.get(p.id);
          if (!prev || d0 < prev.d) best.set(p.id, { p, li, idx, d: d0 });
        }
      });
    });
    const chosen = [...best.values()]
      .sort((a, b) => a.d - b.d)
      .slice(0, room)
      .sort((a, b) => (a.li - b.li) || (a.idx - b.idx));
    // Вставляем с конца, чтобы индексы более ранних мест не сдвигались
    for (let k = chosen.length - 1; k >= 0; k--) {
      const c = chosen[k];
      // Участок li идёт от точки pts[li]; новое место встаёт сразу после неё
      const at = Math.max(0, c.li - offset + 1);
      state.stops.splice(at, 0, toStop(c.p));
    }
    return chosen.length;
  }

  // ---------- Построение маршрута ----------
  async function computeRoute() {
    if (!state.origin) {
      invalidate("Укажите начальную точку: «Моё местоположение» или адрес.");
      return false;
    }
    const pts = routePoints();
    if (pts.length < 2) {
      invalidate("Добавьте хотя бы одно место в маршрут.");
      return false;
    }
    setStatus("Прокладываем пешеходный маршрут по дорогам…");
    try {
      let data = await calcRoad(pts);
      // Если рядом с дорогой есть места из списка, добавляем их остановками и пересчитываем маршрут
      const added = insertAlongRoute(data.legs, pts);
      if (added > 0) {
        setStatus(`По пути добавлено мест рядом с дорогой: ${added}. Пересчитываем маршрут…`);
        data = await calcRoad(routePoints());
      }
      state.routeLegs = data.legs;
      state.routeTotals = { km: data.totalKm, min: data.totalMin };
      state.routeSource = "road";
      const extra = added > 0 ? `, из них ${added} рядом с дорогой` : "";
      setStatus(`Пешеходный маршрут готов: ${state.stops.length} остановок${extra}.`);
    } catch (err) {
      state.routeLegs = null;
      state.routeTotals = null;
      state.routeSource = null;
      routeLayer.clearLayers();
      setStatus(`Пешеходный маршрут не построен: ${err.message.replace(/\.$/, "")}. Измените точки или попробуйте позже.`, true);
    }
    afterChange({ fit: true });
    return state.routeSource === "road";
  }

  // ИИ-гид пишет описания остановок после построения маршрута
  async function aiDescribe() {
    if (!state.stops.length) return;
    setStatus("ИИ-гид пишет описания мест…");
    try {
      const res = await postJson(`${FN}/guide`, {
        mode: "describe",
        stops: state.stops.map((s) => ({ id: s.id, name: s.name, category: TAG_LABELS[s.category] || "", address: s.address || "" }))
      });
      if (res.status === 503) {
        state.aiOk = false;
        renderStops();
        setStatus("Маршрут готов. ИИ-гид не настроен: описания базовые (см. подсказку ниже).");
        return;
      }
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !Array.isArray(data.items)) {
        throw new Error((data && data.error) || `ошибка гида (${res.status})`);
      }
      state.aiOk = true;
      const byId = new Map(data.items.map((i) => [i.id, i.text]));
      state.stops.forEach((s) => { if (byId.has(s.id)) s.desc = byId.get(s.id); });
      renderStops();
      renderWalkIfActive();
      setStatus(`Маршрут готов. ИИ-гид описал ${byId.size} мест — см. список остановок.`);
    } catch (err) {
      setStatus(`Маршрут готов, описания гида не получены: ${err.message}`, true);
    }
  }

  async function buildRoute() {
    const startVal = $("#startSelect").value;
    const endVal = $("#endSelect").value;

    if (startVal === "addr" && !(state.origin && state.origin.kind === "address")) {
      return setStatus("Найдите начальный адрес кнопкой «Найти» и выберите вариант.", true);
    }
    if (endVal === "addr" && !state.destination) {
      return setStatus("Найдите конечный адрес кнопкой «Найти» и выберите вариант.", true);
    }
    if (!state.places.length) {
      return setStatus("Места ещё не загружены из OpenStreetMap. Подождите или обновите страницу.", true);
    }

    if ((state.origin && state.origin.kind === "geo") || startVal === "geo") {
      if (!state.userPos) {
        setStatus("Определяем ваше местоположение…");
        await requestGeo();
      }
      if (!state.userPos) {
        return setStatus("Нет доступа к геолокации. Введите адрес старта.", true);
      }
      state.origin = { kind: "geo", name: "Моё местоположение", lat: state.userPos.lat, lng: state.userPos.lng };
    }
    if (!state.origin) return setStatus("Укажите начальную точку.", true);

    const maxStops = Math.min(state.count, HOURS_TO_STOPS[state.hours] || 5);
    const budgetMin = state.hours * 60;
    const cands = candidatesFor(state.origin, state.destination);
    if (!cands.length) return setStatus("Не нашлось мест для маршрута. Измените интересы.", true);

    setStatus("ИИ-модуль подбирает места…");
    let picks = null;
    let note = "";
    try {
      const ids = await aiSelect(state.origin, state.destination, cands, maxStops, budgetMin);
      if (ids) {
        picks = ids.map((id) => BY_ID[id]).filter((p, i, a) => p && a.indexOf(p) === i && (!state.destination || p.id !== state.destination.id)).slice(0, maxStops);
      }
    } catch (err) {
      note = ` ИИ-подбор недоступен (${err.message}).`;
    }
    if (!picks || picks.length < 2) {
      picks = pickPlaces(state.origin, state.destination, cands);
      if (!note) note = " ИИ не настроен: места подобраны по расстоянию и интересам.";
    }

    // Порядок: от текущей точки к ближайшей следующей (жадный обход по расстоянию),
    // чтобы маршрут не перескакивал через близкие места. Финиш остаётся последним.
    const ordered = [];
    let cur = state.origin;
    const left = picks.slice();
    while (left.length) {
      let bi = 0;
      for (let i = 1; i < left.length; i++) {
        if (distM(cur, left[i]) < distM(cur, left[bi])) bi = i;
      }
      cur = left.splice(bi, 1)[0];
      ordered.push(cur);
    }
    state.stops = ordered.map(toStop);
    const ok = await computeRoute();
    if (note) setStatus($("#routeStatus").textContent + note, !ok);
    if (ok) await aiDescribe();
  }

  // ---------- Карточка места и «Мой гид» ----------
  function routeContext() {
    const pts = routePoints();
    if (pts.length < 2) return "";
    return "Порядок точек маршрута пешком:\n" + pts.map((p, i) => `${i + 1}. ${p.name}${p.address ? ` (${p.address})` : ""}`).join("\n");
  }

  function openCard(p, opts = {}) {
    state.currentPlace = p;
    const photo = $("#placePhoto");
    photo.className = "photo";
    photo.textContent = p.name.charAt(0);

    $("#placeTitle").textContent = p.name;
    if (opts.route) {
      $("#placeMeta").textContent = "Экскурсия по вашему маршруту";
    } else {
      const parts = [`Рекомендуемое время: ~${fmtMin(p.visit || 30)}`];
      if (TAG_LABELS[p.category]) parts.push(TAG_LABELS[p.category]);
      $("#placeMeta").textContent = parts.join(" · ");
    }
    const desc = p.desc || "";
    $("#placeDesc").textContent = opts.route ? desc : [desc || fallbackDesc(p), p.address ? `Адрес: ${p.address}` : ""].filter(Boolean).join("\n");
    $("#placeFav").hidden = !!opts.route;
    $("#placeAdd").hidden = !!opts.route;
    $("#placeFav").textContent = isFav(p.id) ? "В избранном ✓" : "В избранное";
    $("#guideBox").hidden = !opts.route;
    $("#guideText").textContent = "";
    $("#guideText").classList.remove("is-error");
    $("#placeModal").hidden = false;
    $("#placeModal .modal-card").scrollTop = 0;
  }

  function openPlace(id) {
    const p = BY_ID[id];
    if (!p) return;
    const stop = state.stops.find((s) => s.id === id);
    openCard(stop && stop.desc ? { ...p, desc: stop.desc } : p);
  }

  // Экскурсия по всему маршруту
  function openRouteGuide() {
    if (!state.stops.length) return toast("Сначала постройте маршрут", true);
    const route = {
      id: null, name: "Маршрут прогулки",
      desc: `Остановки: ${state.stops.map((s) => s.name).join(" → ")}.`,
      tags: [], visit: 0, address: "", category: "", routeGuide: true
    };
    openCard(route, { route: true });
    askGuide("Проведи экскурсию по этому маршруту: расскажи о каждой остановке в порядке прохождения и подскажи, на что обратить внимание по пути.");
  }

  function walkAsk() {
    const cur = state.walk && walkSteps()[state.walk.index];
    const base = cur && cur.id ? BY_ID[cur.id] : null;
    if (!base) return toast("Для финиша нет описания: это точка маршрута", true);
    openPlace(base.id);
    $("#guideBox").hidden = false;
    askGuide(`Я подхожу к «${base.name}». Расскажи, что здесь посмотреть и интересную историю.`);
  }

  function setupModal() {
    $("#placeAsk").addEventListener("click", () => {
      $("#guideBox").hidden = false;
      askGuide(state.currentPlace.routeGuide
        ? "Проведи экскурсию по этому маршруту."
        : `Расскажи мне об этом месте: ${state.currentPlace.name}.`);
    });
    $("#guideForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const q = $("#guideInput").value.trim();
      if (!q) return;
      askGuide(q);
      $("#guideInput").value = "";
    });
    $$("[data-len]").forEach((c) => c.addEventListener("click", () => {
      state.guideLen = c.dataset.len;
      $$("[data-len]").forEach((x) => x.classList.toggle("is-on", x === c));
    }));
    $("#placeFav").addEventListener("click", () => {
      const id = state.currentPlace.id;
      const favs = new Set(store(LS.fav, []));
      favs.has(id) ? favs.delete(id) : favs.add(id);
      save(LS.fav, Array.from(favs));
      $("#placeFav").textContent = favs.has(id) ? "В избранном ✓" : "В избранное";
    });
    $("#placeAdd").addEventListener("click", () => {
      addStop(state.currentPlace.id);
      $("#placeModal").hidden = true;
    });
  }

  async function askGuide(question) {
    if (state.guideBusy) return;
    state.guideBusy = true;
    const btn = $("#placeAsk"), send = $("#guideSend"), box = $("#guideText");
    const place = state.currentPlace;
    btn.disabled = send.disabled = true;
    box.classList.remove("is-error");
    box.innerHTML = '<span class="loader"></span>Гид готовит ответ…';
    try {
      if (!navigator.onLine) throw new Error("Нет интернет-соединения. Проверьте сеть и попробуйте снова.");
      const res = await postJson(`${FN}/guide`, {
        name: place.name,
        desc: place.desc || "",
        address: place.address || "",
        category: TAG_LABELS[place.category] || "",
        context: routeContext(),
        question,
        length: state.guideLen
      });
      const data = await res.json().catch(() => null);
      if (res.status === 503) state.aiOk = false;
      if (!res.ok) throw new Error((data && data.error) || `Ошибка сервера (${res.status})`);
      if (!data || typeof data.text !== "string" || !data.text.trim()) throw new Error("Сервер вернул пустой ответ.");
      state.aiOk = true;
      box.textContent = data.text;
    } catch (err) {
      box.classList.add("is-error");
      box.textContent = err.message;
    } finally {
      state.guideBusy = false;
      btn.disabled = send.disabled = false;
    }
  }

  // ---------- Режим прогулки ----------
  function walkSteps() {
    const steps = state.stops.slice();
    if (state.destination) steps.push({ id: state.destination.id || null, name: state.destination.name, lat: state.destination.lat, lng: state.destination.lng, visit: 0, isFinish: true });
    return steps;
  }

  function startWalk() {
    if (!state.stops.length) { toast("Сначала постройте маршрут", true); return; }
    state.walk = { index: 0, visited: new Set(), notified: new Set() };
    state.follow = true;
    updateFollowBtn();
    $("#walkPanel").hidden = false;
    ensureWatch();
    renderWalk();
    renderUser();
  }

  function stopWalk() {
    state.walk = null;
    $("#walkPanel").hidden = true;
  }

  function renderWalkIfActive() { if (state.walk) renderWalk(); }

  function renderWalk() {
    const w = state.walk;
    if (!w) return;
    const steps = walkSteps();
    const cur = steps[w.index], next = steps[w.index + 1];
    $("#walkCurrent").textContent = cur ? cur.name : "—";
    $("#walkNext").textContent = next ? next.name : "Маршрут пройден";
    if (next) {
      const from = state.userPos || cur;
      const km = haversineKm(from, next);
      $("#walkDist").textContent = `До неё: ${fmtKm(km)}, ~${fmtMin((km * ROAD_FACTOR / WALK_SPEED_KMH) * 60)} пешком`;
      if (state.userPos && km < 0.08 && !w.notified.has(w.index + 1)) {
        w.notified.add(w.index + 1);
        toast(`Вы рядом с «${next.name}»`);
      }
    } else {
      $("#walkDist").textContent = "";
    }
    const text = cur ? (cur.desc || (cur.id && BY_ID[cur.id] && BY_ID[cur.id].desc) || (cur.isFinish ? "Финиш маршрута." : fallbackDesc(cur))) : "";
    $("#walkDesc").textContent = text;
    const hasDesc = !!(cur && (cur.desc || (cur.id && BY_ID[cur.id])));
    $("#walkSpeak").hidden = !("speechSynthesis" in window) || !text;
    $("#walkAsk").hidden = !hasDesc || !!(cur && cur.isFinish);
    $("#walkNextBtn").textContent = next ? "Следующая остановка" : "Завершить прогулку";
  }

  function setupWalk() {
    $("#walkClose").addEventListener("click", stopWalk);
    $("#walkHere").addEventListener("click", () => {
      if (!state.walk) return;
      state.walk.visited.add(state.walk.index);
      toast("Отмечено: вы здесь");
    });
    $("#walkNextBtn").addEventListener("click", () => {
      if (!state.walk) return;
      state.walk.visited.add(state.walk.index);
      if (state.walk.index + 1 < walkSteps().length) {
        state.walk.index++;
        renderWalk();
      } else {
        finishWalk();
      }
    });
    $("#walkAsk").addEventListener("click", walkAsk);
    $("#walkSpeak").addEventListener("click", () => {
      const text = $("#walkDesc").textContent;
      if (!text || !("speechSynthesis" in window)) return;
      speechSynthesis.cancel();
      speechSynthesis.speak(new SpeechSynthesisUtterance(text));
    });
  }

  function finishWalk() {
    const steps = walkSteps();
    const visited = Array.from(state.walk.visited).map((i) => steps[i]).filter(Boolean);
    stopWalk();
    $("#finishMeta").textContent = `Посещено мест: ${visited.length} из ${steps.length}`;
    $("#visitedList").innerHTML = visited.map((s) => `<li>${escapeHtml(s.name)}</li>`).join("") || "<li>Пока ничего не отмечено</li>";
    $("#finishModal").hidden = false;
  }

  // ---------- Кнопки на карте ----------
  function updateFollowBtn() {
    const b = $("#followBtn");
    b.textContent = state.follow ? "Слежу за вами ✓" : "Следовать за мной";
    b.setAttribute("aria-pressed", String(state.follow));
  }

  function setupMapControls() {
    $("#locateBtn").addEventListener("click", async () => {
      const ok = await requestGeo();
      if (ok) flyTo(state.userPos.lat, state.userPos.lng, 16);
    });
    $("#followBtn").addEventListener("click", async () => {
      state.follow = !state.follow;
      updateFollowBtn();
      if (state.follow) {
        if (!state.userPos) await requestGeo();
        ensureWatch();
        renderUser();
      }
    });
  }

  // ---------- Каталог, избранное, сохранённые маршруты ----------
  function buildCatalogFilters() {
    const box = $("#catalogFilters");
    box.innerHTML = "";
    const make = (label, tag) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip" + (state.catalogFilter === tag ? " is-on" : "");
      b.textContent = label;
      b.addEventListener("click", () => {
        state.catalogFilter = tag;
        buildCatalogFilters();
        renderCatalog();
      });
      box.appendChild(b);
    };
    make("Все", null);
    Object.keys(TAG_LABELS).forEach((t) => make(TAG_LABELS[t], t));
  }

  function renderCatalog() {
    const grid = $("#catalogGrid");
    grid.innerHTML = "";
    const list = state.places.filter((p) => !state.catalogFilter || p.category === state.catalogFilter);
    list.slice(0, 200).forEach((p) => {
      const card = document.createElement("article");
      card.className = "card";
      card.tabIndex = 0;
      card.innerHTML = `<div class="photo">${escapeHtml(p.name.charAt(0))}</div>
        <div class="card-body"><strong>${escapeHtml(p.name)}</strong><p>${escapeHtml(TAG_LABELS[p.category] || "")}${p.address ? " · " + escapeHtml(p.address) : ""}</p></div>`;
      card.addEventListener("click", () => openPlace(p.id));
      card.addEventListener("keydown", (e) => { if (e.key === "Enter") openPlace(p.id); });
      grid.appendChild(card);
    });
    if (!list.length) {
      grid.innerHTML = state.places.length
        ? '<p class="hint">В этой категории пока нет мест.</p>'
        : '<p class="hint">Места ещё не загружены из OpenStreetMap.</p>';
    }
  }

  function isFav(id) { return store(LS.fav, []).includes(id); }

  function renderSaved() {
    const favGrid = $("#favGrid");
    favGrid.innerHTML = "";
    const favs = store(LS.fav, []).filter((id) => BY_ID[id]);
    if (!favs.length) favGrid.innerHTML = '<p class="hint">Пока пусто. Добавляйте места кнопкой «В избранное».</p>';
    favs.forEach((id) => {
      const p = BY_ID[id];
      const card = document.createElement("article");
      card.className = "card";
      card.innerHTML = `<div class="card-body"><strong>${escapeHtml(p.name)}</strong><p>${escapeHtml(TAG_LABELS[p.category] || "")}</p></div>`;
      card.addEventListener("click", () => openPlace(id));
      favGrid.appendChild(card);
    });

    const list = $("#savedRoutes");
    list.innerHTML = "";
    const routes = store(LS.routes, []);
    if (!routes.length) list.innerHTML = '<li class="hint">Сохранённых маршрутов пока нет.</li>';
    routes.forEach((r, idx) => {
      const li = document.createElement("li");
      li.innerHTML = `<span><strong>${escapeHtml(r.name)}</strong><br><span class="meta">${r.stops.length} остановок · ${new Date(r.createdAt).toLocaleDateString("ru-RU")}</span></span>
        <span class="btn-row"><button class="btn btn-ghost" type="button" data-open>Открыть</button><button class="btn btn-ghost" type="button" data-del>Удалить</button></span>`;
      li.querySelector("[data-open]").addEventListener("click", () => applySaved(r));
      li.querySelector("[data-del]").addEventListener("click", () => {
        const all = store(LS.routes, []);
        all.splice(idx, 1);
        save(LS.routes, all);
        renderSaved();
      });
      list.appendChild(li);
    });
  }

  function applySaved(r) {
    state.origin = r.origin && r.origin.kind === "address" ? r.origin : null;
    state.destination = r.destination && r.destination.lat ? r.destination : null;
    state.stops = (r.stops || []).map((id) => BY_ID[id]).filter(Boolean).map(toStop);
    syncControls();
    switchView("map");
    invalidate("Маршрут загружен. Нажмите «Пересчитать дорогу», чтобы проложить путь по дорогам.");
  }

  function saveCurrentRoute() {
    if (!state.stops.length) { toast("Нет маршрута для сохранения", true); return; }
    const routes = store(LS.routes, []);
    routes.unshift({
      name: `Прогулка · ${state.stops.length} мест`,
      origin: state.origin && state.origin.kind === "address" ? state.origin : null,
      destination: state.destination && state.destination.kind === "place" ? state.destination : null,
      stops: state.stops.map((s) => s.id).filter((id) => BY_ID[id]),
      createdAt: Date.now()
    });
    if (save(LS.routes, routes.slice(0, 20))) toast("Маршрут сохранён в браузере");
  }

  function shareRouteLink() {
    if (!state.stops.length) { toast("Сначала постройте маршрут", true); return; }
    const ids = state.stops.map((s) => s.id).filter((id) => BY_ID[id]).join(",");
    const url = `${location.origin}${location.pathname}#route=${encodeURIComponent(ids)}`;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(() => toast("Ссылка скопирована"), () => toast(url));
    } else {
      toast(url);
    }
  }

  function readRouteFromHash() {
    const m = location.hash.match(/route=([^&]+)/);
    if (!m) return;
    const ids = decodeURIComponent(m[1]).split(",").filter((id) => BY_ID[id]);
    if (!ids.length) return;
    state.stops = ids.map((id) => toStop(BY_ID[id]));
    syncControls();
    invalidate("Маршрут загружен по ссылке. Нажмите «Пересчитать дорогу», чтобы проложить путь по дорогам.");
  }

  // ---------- Управление формой и вкладками ----------
  function setupControls() {
    $$("#durationChips .chip").forEach((c) => c.addEventListener("click", () => {
      state.hours = Number(c.dataset.hours);
      $$("#durationChips .chip").forEach((x) => x.setAttribute("aria-checked", String(x === c)));
    }));
    $$("#interestChips .chip").forEach((c) => c.addEventListener("click", () => {
      const tag = c.dataset.tag;
      if (state.tags.has(tag)) state.tags.delete(tag); else state.tags.add(tag);
      c.classList.toggle("is-on", state.tags.has(tag));
    }));
    $("#countRange").addEventListener("input", (e) => {
      state.count = Number(e.target.value);
      $("#countOut").textContent = state.count;
    });

    $("#startSelect").addEventListener("change", onStartChange);
    $("#endSelect").addEventListener("change", onEndChange);

    $("#routeForm").addEventListener("submit", (e) => {
      e.preventDefault();
      once($("#buildBtn"), () => buildRoute());
    });
    $("#recalcBtn").addEventListener("click", () => {
      if (!state.stops.length) return toast("Сначала добавьте места в маршрут", true);
      once($("#recalcBtn"), async () => {
        const ok = await computeRoute();
        if (ok) await aiDescribe();
      });
    });
    $("#clearBtn").addEventListener("click", () => {
      state.stops = [];
      state.addMode = false;
      $("#addHint").hidden = true;
      invalidate("Маршрут очищен. Старт и финиш сохранены.");
    });
    $("#heroBtn").addEventListener("click", () => {
      $("#panel").scrollIntoView({ behavior: "smooth", block: "start" });
    });

    $("#addBtn").addEventListener("click", () => {
      state.addMode = true;
      $("#addHint").hidden = false;
      toast("Выберите точку на карте");
    });
    $("#removeBtn").addEventListener("click", () => {
      if (!state.stops.length) return;
      state.stops.pop();
      invalidate("Последнее место убрано. Нажмите «Пересчитать дорогу».");
    });
    $("#routeGuideBtn").addEventListener("click", openRouteGuide);
    $("#walkBtn").addEventListener("click", startWalk);
    $("#saveRouteBtn").addEventListener("click", saveCurrentRoute);
    $("#shareBtn").addEventListener("click", shareRouteLink);

    $$(".tab").forEach((t) => t.addEventListener("click", () => switchView(t.dataset.view)));
    $$("[data-close]").forEach((b) => b.addEventListener("click", (e) => { e.target.closest(".modal").hidden = true; }));
    $$(".modal").forEach((m) => m.addEventListener("click", (e) => { if (e.target === m) m.hidden = true; }));
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") $$(".modal").forEach((m) => { m.hidden = true; });
    });

    window.addEventListener("online", () => { $("#offlineBadge").hidden = true; toast("Соединение восстановлено"); });
    window.addEventListener("offline", () => { $("#offlineBadge").hidden = false; });
    if (!navigator.onLine) $("#offlineBadge").hidden = false;
  }

  function switchView(view) {
    $$(".tab").forEach((t) => {
      t.classList.toggle("is-active", t.dataset.view === view);
      t.setAttribute("aria-selected", String(t.dataset.view === view));
    });
    const isMap = view === "map";
    $(".map-wrap").hidden = !isMap;
    $("#panel").hidden = !isMap;
    $("#catalogView").hidden = view !== "catalog";
    $("#savedView").hidden = view !== "saved";
    $("#hero").hidden = !isMap;
    if (view === "catalog") { buildCatalogFilters(); renderCatalog(); }
    if (view === "saved") renderSaved();
    if (isMap && map) setTimeout(() => map.invalidateSize(), 50);
  }

  // ---------- Старт ----------
  function init() {
    fillSelects();
    setupControls();
    setupAddress();
    setupModal();
    setupWalk();
    setupMapControls();
    updateFollowBtn();
    initMap();
    readRouteFromHash();
    if (!state.stops.length) syncControls();
    switchView("map");
    afterChange();
    loadPlaces();
  }
  document.addEventListener("DOMContentLoaded", init);
})();
