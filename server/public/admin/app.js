'use strict';
/* Админ-панель логиста. Без сборки: чистый JS + Leaflet (OpenStreetMap). */

const $ = (s) => document.querySelector(s);
let token = sessionStorageGet('token');
let checkpoints = [];
let map, markers = [];
let selectedPointId = null;

function sessionStorageGet(k) { try { return sessionStorage.getItem(k); } catch { return null; } }
function sessionStorageSet(k, v) { try { v === null ? sessionStorage.removeItem(k) : sessionStorage.setItem(k, v); } catch { /* ignore */ } }

/** Создание элементов без innerHTML, чтобы введённые данные не исполнялись как разметка */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && url !== '/api/admin/login') { logout(); throw new Error('Сессия истекла'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || `Ошибка ${res.status}`);
  return data;
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), 4000);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message); } };

// Время показываем по Бишкеку (UTC+6), как в ТЗ
function bishkek(iso, withDate = true) {
  if (!iso) return '—';
  const d = new Date(new Date(iso).getTime() + 6 * 3600e3);
  const p = (n) => String(n).padStart(2, '0');
  const time = `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  return withDate ? `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()} ${time}` : time;
}
const STATUS = { pending: 'Ожидает подтверждения', confirmed: 'Подтверждено', rejected: 'Отклонено' };
const TRIP_STATUS = { planned: 'Запланирован', in_transit: 'В пути', arrived: 'Прибыл', completed: 'Завершён', cancelled: 'Отменён' };

// ---------- вход ----------
$('#loginForm').addEventListener('submit', guard(async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    const r = await api('POST', '/api/admin/login', { login: f.get('login'), password: f.get('password') });
    token = r.token;
    sessionStorageSet('token', token);
    start();
  } catch (err) { $('#loginError').textContent = err.message; }
}));
$('#logout').addEventListener('click', guard(async () => { await api('POST', '/api/admin/logout').catch(() => {}); logout(); }));
function logout() {
  token = null;
  sessionStorageSet('token', null);
  $('#main').classList.add('hidden');
  $('#login').classList.remove('hidden');
}

// ---------- вкладки ----------
document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
function showTab(name) {
  document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('hidden', s.id !== `tab-${name}`));
  ({ messages: () => window.chatUi.open(), live: loadLive, settings: loadSettings, points: loadPoints, trips: loadTrips, drivers: loadDrivers, checkpoints: loadCheckpoints, alerts: loadAlerts, report: () => {} })[name]?.();
  if (name === 'points' && map) setTimeout(() => map.invalidateSize(), 0);
  if (name === 'live' && liveMap) setTimeout(() => liveMap.invalidateSize(), 0);
}

// ---------- точки ----------
function initMap() {
  if (map || !window.L) return;
  map = L.map('map').setView([46, 62], 4);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap' }).addTo(map);
}

async function loadSlots() {
  const slots = await api('GET', '/api/admin/slots');
  const sel = $('#slotSelect');
  const prev = sel.value;
  sel.replaceChildren(h('option', { value: '' }, 'Все срезы'),
    ...slots.map((s) => h('option', { value: s.slot_at }, `${bishkek(s.slot_at)} — ${s.pending} из ${s.total} ждут`)));
  if (prev) sel.value = prev;
  else if (slots[0]) sel.value = slots[0].slot_at;
}

const loadPoints = guard(async () => {
  initMap();
  await loadSlots();
  const q = new URLSearchParams();
  if ($('#statusSelect').value) q.set('status', $('#statusSelect').value);
  if ($('#slotSelect').value) q.set('slotAt', $('#slotSelect').value);
  const points = await api('GET', `/api/admin/points?${q}`);
  $('#confirmSlot').disabled = !$('#slotSelect').value;
  renderPoints(points);
});
$('#statusSelect').addEventListener('change', loadPoints);
$('#slotSelect').addEventListener('change', loadPoints);
$('#confirmSlot').addEventListener('click', guard(async () => {
  const slotAt = $('#slotSelect').value;
  if (!slotAt || !confirm(`Подтвердить все ожидающие точки среза ${bishkek(slotAt)}?`)) return;
  const r = await api('POST', '/api/admin/points/confirm-slot', { slotAt });
  toast(`Подтверждено: ${r.confirmed}${r.skipped.length ? `, пропущено без текста: ${r.skipped.length}` : ''}`);
  loadPoints();
}));

function checkpointSelect(p) {
  const options = checkpoints.filter((c) => c.active && (!p.route_code || c.route_code === p.route_code));
  const sel = h('select', {}, h('option', { value: '' }, '— без чекпоинта —'),
    ...options.map((c) => h('option', { value: c.id }, c.phrase)));
  sel.value = p.checkpoint_id || p.suggested_checkpoint_id || '';
  return sel;
}

function renderPoints(points) {
  markers.forEach((m) => m.remove());
  markers = [];
  const rows = points.map((p) => {
    const pending = p.status === 'pending';
    const sel = checkpointSelect(p);
    const text = h('input', { value: p.address_text || '', placeholder: 'Текст для клиента' });
    sel.addEventListener('change', () => {
      const c = checkpoints.find((x) => String(x.id) === sel.value);
      if (c) text.value = c.phrase;
    });
    const tr = h('tr', { 'data-id': p.id, onclick: () => focusPoint(p) },
      h('td', {}, h('div', {}, h('b', {}, p.trip_number)), h('div', { class: 'muted' }, p.route), h('div', { class: 'muted' }, p.vehicle_plate || '')),
      h('td', {}, p.driver_name, h('div', { class: 'muted' }, p.driver_phone)),
      h('td', {},
        h('div', {}, bishkek(p.recorded_at)),
        h('div', { class: 'muted' }, `получена ${bishkek(p.received_at)}`),
        p.slot_at ? null : h('div', { class: 'warn' }, 'вне срезов'),
        h('div', { class: p.accuracy_m > 100 ? 'warn' : 'muted' }, `точность ${p.accuracy_m != null ? Math.round(p.accuracy_m) + ' м' : '—'}`),
        h('div', { class: 'muted' }, `батарея ${p.battery_pct ?? '—'}%`)),
      h('td', {},
        h('div', { class: 'muted' }, p.address_auto || (p.geocode_attempts >= 5 ? 'адрес не определён' : 'адрес определяется…')),
        pending ? [sel, text] : h('div', {}, p.address_text),
        h('div', { class: 'actions' },
          h('span', { class: `status ${p.status}` }, STATUS[p.status]),
          pending && h('button', { onclick: guard(async (e) => {
            e.stopPropagation();
            await api('POST', `/api/admin/points/${p.id}/confirm`, { checkpointId: sel.value ? Number(sel.value) : null, text: text.value });
            toast('Подтверждено: местоположение видно клиенту');
            loadPoints();
          }) }, 'Подтвердить'),
          pending && h('button', { class: 'secondary', onclick: guard(async (e) => {
            e.stopPropagation();
            if (!confirm('Отклонить точку? Клиент её не увидит.')) return;
            await api('POST', `/api/admin/points/${p.id}/reject`);
            loadPoints();
          }) }, 'Отклонить'),
          p.confirmed_by && h('span', { class: 'muted' }, `${p.confirmed_by}, ${bishkek(p.confirmed_at)}`))),
    );
    if (map) {
      const m = L.circleMarker([p.lat, p.lon], { radius: 7, color: pending ? '#b45309' : '#157f3b' })
        .bindPopup(`${p.trip_number}: ${bishkek(p.recorded_at)}`)
        .on('click', () => highlight(p.id))
        .addTo(map);
      m.pointId = p.id;
      markers.push(m);
    }
    return tr;
  });
  $('#pointsTable').replaceChildren(
    h('thead', {}, h('tr', {}, h('th', {}, 'Рейс'), h('th', {}, 'Водитель'), h('th', {}, 'Время (Бишкек)'), h('th', {}, 'Местоположение'))),
    h('tbody', {}, rows.length ? rows : h('tr', {}, h('td', { colspan: 4, class: 'muted' }, 'Точек нет'))),
  );
  if (map && markers.length) map.fitBounds(L.featureGroup(markers).getBounds().pad(0.3), { maxZoom: 9 });
}
function highlight(id) {
  selectedPointId = id;
  document.querySelectorAll('#pointsTable tr').forEach((r) => r.classList.toggle('selected', r.dataset.id === String(id)));
}
function focusPoint(p) {
  highlight(p.id);
  if (map) map.setView([p.lat, p.lon], 10);
  markers.find((m) => m.pointId === p.id)?.openPopup();
}

// ---------- карта онлайн ----------
let liveMap, liveLayer, trackLayer, liveTripId = null, liveInterval = 5;
function ago(iso) {
  if (!iso) return 'нет данных';
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'только что';
  if (min < 60) return `${min} мин назад`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} ч ${min % 60} мин назад`;
  return `${Math.floor(min / 1440)} дн назад`;
}
const loadLive = guard(async () => {
  if (!liveMap && window.L) {
    liveMap = L.map('liveMap').setView([46, 62], 4);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18, attribution: '© OpenStreetMap' }).addTo(liveMap);
    liveLayer = L.layerGroup().addTo(liveMap);
    trackLayer = L.layerGroup().addTo(liveMap);
  }
  const [trips, settings] = await Promise.all([api('GET', '/api/admin/live'), api('GET', '/api/admin/settings')]);
  liveInterval = settings.trackingIntervalMinutes;
  liveLayer?.clearLayers();
  const staleMin = (t) => (t.recorded_at ? (Date.now() - new Date(t.recorded_at).getTime()) / 60000 : Infinity);
  const color = (t) => (staleMin(t) <= liveInterval * 3 ? '#157f3b' : staleMin(t) <= settings.noSignalAlertMinutes ? '#b45309' : '#c8102e');
  const withPos = trips.filter((t) => t.lat != null);
  for (const t of liveMap ? withPos : []) {
    L.circleMarker([t.lat, t.lon], { radius: 9, color: color(t), fillOpacity: 0.8 })
      .bindTooltip(`${t.number} · ${ago(t.recorded_at)}`)
      .on('click', () => showTrack(t))
      .addTo(liveLayer);
  }
  if (liveMap && withPos.length && liveTripId === null) liveMap.fitBounds(L.latLngBounds(withPos.map((t) => [t.lat, t.lon])).pad(0.3), { maxZoom: 8 });
  $('#liveTable').replaceChildren(
    h('thead', {}, h('tr', {}, ...['Рейс', 'Водитель', 'Последнее местоположение', ''].map((x) => h('th', {}, x)))),
    h('tbody', {}, trips.length ? trips.map((t) => h('tr', { 'data-trip': t.trip_id, class: liveTripId === t.trip_id ? 'selected' : '' },
      h('td', {}, h('b', {}, t.number), h('div', { class: 'muted' }, t.route), h('div', { class: 'muted' }, t.vehicle_plate)),
      h('td', {}, t.driver_name || t.driver_names || '—', h('div', { class: 'muted' }, t.driver_phone || ''),
        (t.location_permission && (t.location_permission !== 'always' || !t.location_services_enabled)) && h('div', { class: 'warn' }, 'геолокация выключена')),
      h('td', {}, h('b', { style: `color:${color(t)}` }, ago(t.recorded_at)),
        t.recorded_at && h('div', { class: 'muted' }, `${bishkek(t.recorded_at)} · ${t.speed_kmh != null ? Math.round(t.speed_kmh) + ' км/ч' : ''} · батарея ${t.battery_pct ?? '—'}%`),
        t.current_checkpoint && h('div', { class: 'muted' }, `чекпоинт: ${t.current_checkpoint}`)),
      h('td', {}, t.lat != null && h('button', { class: 'secondary', onclick: () => showTrack(t) }, 'Трек'))))
      : h('tr', {}, h('td', { colspan: 4, class: 'muted' }, 'Нет рейсов «в пути»'))),
  );
});
const showTrack = guard(async (t) => {
  liveTripId = t.trip_id;
  document.querySelectorAll('#liveTable tr').forEach((r) => r.classList.toggle('selected', r.dataset.trip === String(t.trip_id)));
  const hours = Number($('#trackPeriod').value);
  const from = new Date(Date.now() - hours * 3600e3).toISOString();
  const pts = await api('GET', `/api/admin/trips/${t.trip_id}/track?from=${encodeURIComponent(from)}`);
  if (!liveMap) return;
  trackLayer.clearLayers();
  if (!pts.length) return toast('За этот период трека нет');
  const line = L.polyline(pts.map((p) => [p.lat, p.lon]), { color: '#c8102e', weight: 3 }).addTo(trackLayer);
  pts.forEach((p) => L.circleMarker([p.lat, p.lon], { radius: 3, color: '#c8102e' }).bindTooltip(bishkek(p.recorded_at)).addTo(trackLayer));
  liveMap.fitBounds(line.getBounds().pad(0.2), { maxZoom: 12 });
});
$('#trackPeriod').addEventListener('change', () => { if (liveTripId) showTrack({ trip_id: liveTripId }); });

// ---------- настройки ----------
const loadSettings = guard(async () => {
  const st = await api('GET', '/api/admin/settings');
  const f = $('#settingsForm');
  f.trackingEnabled.checked = st.trackingEnabled;
  f.trackingIntervalMinutes.value = st.trackingIntervalMinutes;
  f.noSignalAlertMinutes.value = st.noSignalAlertMinutes;
  f.chatWaitAlertMinutes.value = st.chatWaitAlertMinutes;
  f.chatQuickReplies.value = st.chatQuickReplies.join('\n');
});
$('#settingsForm').addEventListener('submit', guard(async (e) => {
  e.preventDefault();
  const f = e.target;
  await api('PUT', '/api/admin/settings', {
    trackingEnabled: f.trackingEnabled.checked,
    trackingIntervalMinutes: Number(f.trackingIntervalMinutes.value),
    noSignalAlertMinutes: Number(f.noSignalAlertMinutes.value),
    chatWaitAlertMinutes: Number(f.chatWaitAlertMinutes.value),
    chatQuickReplies: f.chatQuickReplies.value.split('\n').map((x) => x.trim()).filter(Boolean),
  });
  toast('Настройки сохранены');
}));

// ---------- рейсы ----------
const loadTrips = guard(async () => {
  const trips = await api('GET', `/api/admin/trips?active=${$('#activeOnly').checked ? 1 : 0}`);
  $('#tripsTable').replaceChildren(
    h('thead', {}, h('tr', {}, ...['Рейс', 'Машина / выезд', 'Статус', 'Водители машины', 'Последний чекпоинт', 'Срок прибытия', ''].map((t) => h('th', {}, t)))),
    h('tbody', {}, trips.map((t) => {
      const active = t.status === 'planned' || t.status === 'in_transit';
      const st = h('select', {}, ...Object.entries(TRIP_STATUS).map(([v, l]) => h('option', { value: v }, l)));
      st.value = t.status;
      st.addEventListener('change', guard(async () => {
        if (!['planned', 'in_transit'].includes(st.value) && !confirm('Закрыть рейс? Передача координат прекратится.')) { st.value = t.status; return; }
        try {
          await api('POST', `/api/admin/trips/${t.id}/status`, { status: st.value });
        } finally { loadTrips(); }
        if (st.value === 'in_transit') toast('Рейс в пути — приложения водителей этой машины начали передачу');
      }));
      return h('tr', {},
        h('td', {}, h('b', {}, t.number), h('div', { class: 'muted' }, t.route), h('div', { class: 'muted' }, `накладных: ${t.waybill_count}`)),
        h('td', {}, h('b', {}, t.vehicle_plate), h('div', { class: 'muted' }, t.departed_at ? `выехал ${bishkek(t.departed_at)}` : `план: ${t.departure_date || '—'}`)),
        h('td', {}, st, t.status === 'planned' && h('div', {}, h('button', { class: 'link', onclick: guard(async () => {
          await api('POST', `/api/admin/trips/${t.id}/status`, { status: 'in_transit' });
          toast('Рейс в пути — приложения водителей этой машины начали передачу');
          loadTrips();
        }) }, 'Выехал'))),
        h('td', {}, t.driver_names || h('span', { class: 'warn' }, 'нет водителя с этим госномером')),
        h('td', {}, t.current_checkpoint || '—', h('div', { class: 'muted' }, `последний трек: ${bishkek(t.last_track_at)}`)),
        h('td', {},
          (t.eta_manual || t.eta_auto) ? h('div', {}, bishkek(t.eta_manual || t.eta_auto).split(' ')[0]) : '—',
          h('div', { class: 'muted' }, t.eta_manual ? `вручную${t.eta_manual_reason ? ': ' + t.eta_manual_reason : ''}` : t.eta_auto ? 'по нормативу' : ''),
          active && h('button', { class: 'link', onclick: guard(async () => {
            const cur = (t.eta_manual || t.eta_auto || '').slice(0, 10);
            const date = prompt('Срок прибытия (ГГГГ-ММ-ДД). Пусто — вернуть расчёт по нормативу.', cur);
            if (date === null) return;
            const reason = date ? prompt('Причина (увидит только логист)', t.eta_manual_reason || '') : null;
            await api('POST', `/api/admin/trips/${t.id}/eta`, { date: date || null, reason: reason || null });
            toast(date ? 'Срок изменён. Если он позже прежнего, клиенты получат уведомление о задержке.' : 'Срок снова считается по нормативу');
            loadTrips();
          }) }, 'изменить')),
        h('td', {}, h('button', { class: 'secondary', onclick: () => showTrip(t.id) }, 'Подробнее')));
    })),
  );
});
$('#activeOnly').addEventListener('change', loadTrips);

/** Накладные: по одной в строке, «номер код_клиента» (код клиента — как в приложении Red Express) */
function parseWaybills(text) {
  return String(text || '').split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean).map((line) => {
    const [number, clientId] = line.split(/\s+/);
    return { number, clientId: clientId || null };
  });
}
const waybillsText = (list) => list.map((w) => (w.client_id ? `${w.number} ${w.client_id}` : w.number)).join('\n');

function fillTripForm(trip, waybills) {
  const f = $('#tripForm');
  f.id.value = trip ? trip.id : '';
  f.number.value = trip ? trip.number : '';
  f.route.value = trip ? trip.route : 'Бишкек — Москва';
  f.departureDate.value = trip?.departure_date || '';
  f.vehiclePlate.value = trip ? trip.vehicle_plate : '';
  f.routeCode.value = trip?.route_code || 'BISHKEK-MOSCOW';
  f.waybills.value = waybills ? waybillsText(waybills) : '';
  $('#tripFormBox').open = true;
  $('#tripFormTitle').textContent = trip ? `Изменить рейс ${trip.number}` : 'Новый рейс';
  f.scrollIntoView({ behavior: 'smooth' });
}
$('#tripFormReset').addEventListener('click', () => fillTripForm(null));
$('#tripForm').addEventListener('submit', guard(async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  await api('POST', '/api/admin/trips', {
    id: f.id ? Number(f.id) : null, number: f.number, route: f.route, departureDate: f.departureDate || null,
    vehiclePlate: f.vehiclePlate, routeCode: f.routeCode.trim().toUpperCase() || null, waybills: parseWaybills(f.waybills),
  });
  fillTripForm(null);
  $('#tripFormBox').open = false;
  toast('Рейс сохранён');
  loadTrips();
}));
const showTrip = guard(async (id) => {
  const d = await api('GET', `/api/admin/trips/${id}`);
  $('#tripDetail').replaceChildren(h('div', { class: 'card' },
    h('h3', {}, `Рейс ${d.trip.number} · ${d.trip.vehicle_plate}`),
    h('p', {}, 'Накладные: ', d.waybills.map((w) => (w.client_id ? `${w.number} (клиент ${w.client_id})` : w.number)).join(', ') || '—'),
    h('p', {}, 'Выезд: ', d.trip.departed_at ? `${bishkek(d.trip.departed_at)}, отметил ${d.trip.departed_by}` : 'ещё не выехал'),
    h('p', {}, 'Водители: ', d.drivers.map((x) => `${x.full_name}${x.on_vehicle ? ' (сейчас на машине)' : ''}${x.first_point_at ? `, трек ${bishkek(x.first_point_at)} — ${bishkek(x.last_point_at)}` : ''}`).join('; ') || '—'),
    h('button', { class: 'secondary', onclick: () => fillTripForm(d.trip, d.waybills) }, 'Изменить рейс и накладные'),
    h('h4', {}, 'История точек'),
    h('table', {}, h('tbody', {}, d.points.map((p) => h('tr', {},
      h('td', {}, bishkek(p.recorded_at)), h('td', {}, p.address_text || p.address_auto || '—'), h('td', {}, h('span', { class: `status ${p.status}` }, STATUS[p.status]))))))));
});

// ---------- водители ----------
const loadDrivers = guard(async () => {
  const drivers = await api('GET', '/api/admin/drivers');
  $('#driversTable').replaceChildren(
    h('thead', {}, h('tr', {}, ...['Водитель', 'Госномер машины', 'Рейс', 'Геолокация', ''].map((t) => h('th', {}, t)))),
    h('tbody', {}, drivers.map((d) => {
      const geoOk = d.location_permission === 'always' && d.location_services_enabled === 1;
      return h('tr', {},
        h('td', {}, h('b', {}, d.full_name), h('div', { class: 'muted' }, d.phone), h('div', { class: 'muted' }, d.role === 'international' ? 'международник' : 'спринтер'), !d.active && h('div', { class: 'warn' }, 'отключён')),
        h('td', {}, d.vehicle_plate ? h('b', {}, d.vehicle_plate) : h('span', { class: 'muted' }, 'не указан'),
          h('div', {}, h('button', { class: 'link', onclick: guard(async () => {
            const plate = prompt('Госномер машины водителя. По нему приложение найдёт рейс. Пусто — водитель без машины.', d.vehicle_plate || '');
            if (plate === null) return;
            await api('PUT', `/api/admin/drivers/${d.id}`, { vehiclePlate: plate.trim() || null });
            toast(plate.trim() ? 'Госномер сохранён. Приложение водителя подхватит рейс этой машины.' : 'Водитель снят с машины');
            loadDrivers();
          }) }, 'изменить'))),
        h('td', {}, d.trip_number ? `${d.trip_number} (${TRIP_STATUS[d.trip_status] || d.trip_status})` : '—'),
        h('td', {}, d.location_status_at ? h('span', { class: geoOk ? '' : 'warn' }, geoOk ? 'включена, «Всегда»' : !d.location_services_enabled ? 'выключена на телефоне' : d.location_permission === 'when_in_use' ? 'только «При использовании»' : 'нет разрешения') : h('span', { class: 'muted' }, 'нет данных'),
          h('div', { class: 'muted' }, bishkek(d.location_status_at))),
        h('td', {}, h('div', { class: 'actions' },
          h('button', { class: 'secondary', onclick: guard(async () => {
            const pw = prompt('Новый пароль водителя (не короче 6 символов)');
            if (!pw) return;
            await api('POST', `/api/admin/drivers/${d.id}/password`, { password: pw });
            toast('Пароль изменён, водителю нужно войти заново');
          }) }, 'Сменить пароль'),
          h('button', { class: 'secondary', onclick: guard(async () => { await api('POST', `/api/admin/drivers/${d.id}/active`, { active: !d.active }); loadDrivers(); }) }, d.active ? 'Отключить' : 'Включить'))));
    })),
  );
});
$('#driverForm').addEventListener('submit', guard(async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  await api('POST', '/api/admin/drivers', { ...f, vehiclePlate: f.vehiclePlate || null });
  e.target.reset();
  toast('Водитель создан');
  loadDrivers();
}));

// ---------- чекпоинты ----------
const extraRoutes = [];
const loadCheckpoints = guard(async () => {
  checkpoints = await api('GET', '/api/admin/checkpoints');
  const KIND = { city: 'город', territory: 'территория страны', border: 'граница', destination: 'пункт назначения' };
  const row = (c) => {
    const f = {
      seq: h('input', { type: 'number', value: c.seq ?? '' }),
      code: h('input', { value: c.code ?? '' }),
      phrase: h('input', { value: c.phrase ?? '', class: 'wide' }),
      kind: h('select', {}, ...Object.entries(KIND).map(([v, l]) => h('option', { value: v }, l))),
      country: h('input', { value: c.country ?? '', placeholder: 'для типа «территория»' }),
      zones: h('input', { value: (c.zones || []).map((z) => `${z.lat},${z.lon},${z.radiusKm}`).join('; '), placeholder: 'широта,долгота,радиус км; …' }),
      days: h('input', { type: 'number', step: '0.5', value: c.days_to_next ?? '' }),
      active: h('input', { type: 'checkbox', checked: c.id ? !!c.active : true }),
    };
    f.kind.value = c.kind || 'territory';
    // Дней до пункта назначения = сумма «дней до следующего» по оставшимся чекпоинтам маршрута
    const rest = checkpoints.filter((x) => x.route_code === c.route_code && x.active && x.seq >= (c.seq ?? Infinity)).sort((a, b) => a.seq - b.seq);
    const toDest = c.id && rest.slice(0, -1).every((x) => x.days_to_next !== null) ? rest.slice(0, -1).reduce((sum, x) => sum + x.days_to_next, 0) : null;
    return h('tr', {}, h('td', {}, f.seq), h('td', {}, f.code), h('td', {}, f.phrase), h('td', {}, f.kind), h('td', {}, f.country), h('td', {}, f.zones), h('td', {}, f.days),
      h('td', { class: 'muted' }, toDest === null ? '—' : String(toDest)), h('td', {}, f.active),
      h('td', {}, h('button', { class: 'secondary', onclick: guard(async () => {
        const zones = f.zones.value.split(';').map((s) => s.trim()).filter(Boolean).map((s) => {
          const [lat, lon, radiusKm] = s.split(',').map(Number);
          return { lat, lon, radiusKm };
        });
        await api('POST', '/api/admin/checkpoints', {
          id: c.id, routeCode: c.route_code || 'BISHKEK-MOSCOW', seq: Number(f.seq.value), code: f.code.value, phrase: f.phrase.value, kind: f.kind.value,
          country: f.country.value || null, zones, daysToNext: f.days.value === '' ? null : Number(f.days.value), active: f.active.checked,
        });
        toast('Сохранено');
        loadCheckpoints();
      }) }, 'Сохранить')));
  };
  const routes = [...new Set([...checkpoints.map((c) => c.route_code), ...extraRoutes])];
  $('#checkpointsTable').replaceChildren(
    h('thead', {}, h('tr', {}, ...['№', 'Код', 'Фраза для клиента', 'Тип', 'Страна', 'Зоны', 'Дней до следующего', 'Дней до назначения', 'Акт.', ''].map((t) => h('th', {}, t)))),
    ...routes.map((r) => h('tbody', {}, h('tr', {}, h('th', { colspan: 10 }, `Маршрут ${r}`)), checkpoints.filter((c) => c.route_code === r).map(row), row({ route_code: r }))),
    h('tbody', {}, h('tr', {}, h('td', { colspan: 10 }, h('button', { class: 'secondary', onclick: () => {
      const code = (prompt('Код нового маршрута латиницей, например BISHKEK-SPB. Его нужно указать в рейсе (поле «Маршрут чекпоинтов»).') || '').trim().toUpperCase();
      if (code) { extraRoutes.push(code); loadCheckpoints(); }
    } }, '+ Новый маршрут')))),
  );
});

// ---------- уведомления ----------
const loadAlerts = guard(async () => {
  const alerts = await api('GET', `/api/admin/alerts${$('#alertsAll').checked ? '?all=1' : ''}`);
  const TYPE = { no_data: 'Нет данных', location_disabled: 'Геолокация выключена', no_signal: 'Нет связи с машиной', chat_unanswered: 'Водитель ждёт ответа' };
  $('#alertsTable').replaceChildren(
    h('thead', {}, h('tr', {}, ...['Когда', 'Что', 'Рейс / водитель', ''].map((t) => h('th', {}, t)))),
    h('tbody', {}, alerts.length ? alerts.map((a) => h('tr', {},
      h('td', {}, bishkek(a.created_at), a.slot_at && h('div', { class: 'muted' }, `срез ${bishkek(a.slot_at)}`)),
      h('td', {}, h('b', { class: a.resolved_at ? '' : 'warn' }, TYPE[a.type]), h('div', { class: 'muted' }, a.details || ''), a.resolved_at && h('div', { class: 'muted' }, `закрыто ${bishkek(a.resolved_at)}`)),
      h('td', {}, a.trip_number || '—', h('div', { class: 'muted' }, `${a.driver_name || ''} ${a.driver_phone || ''}`)),
      h('td', {}, a.type === 'chat_unanswered' && h('button', { class: 'secondary', onclick: () => window.chatUi.openDriver(a.driver_id) }, 'Открыть чат'), ' ',
        !a.resolved_at && !a.acknowledged_by && h('button', { class: 'secondary', onclick: guard(async () => { await api('POST', `/api/admin/alerts/${a.id}/ack`); loadAlerts(); refreshBadge(); }) }, 'Принято'))))
      : h('tr', {}, h('td', { colspan: 4, class: 'muted' }, 'Новых уведомлений нет'))),
  );
});
$('#alertsAll').addEventListener('change', loadAlerts);
async function refreshBadge() {
  try {
    const open = await api('GET', '/api/admin/alerts');
    const b = $('#alertBadge');
    const prev = refreshBadge.count;
    refreshBadge.count = open.length;
    b.textContent = open.length;
    b.classList.toggle('hidden', !open.length);
    if (prev !== undefined && open.length > prev) toast(`Новое уведомление: ${open[0].trip_number || ''} — ${open[0].details || ''}`);
  } catch { /* ignore */ }
}

// ---------- отчёт ----------
$('#repRun').addEventListener('click', guard(async () => {
  const from = $('#repFrom').value, to = $('#repTo').value;
  if (!from || !to) return toast('Укажите период');
  // границы периода по Бишкеку
  const iso = (d, add) => new Date(new Date(`${d}T00:00:00+06:00`).getTime() + add).toISOString();
  const rows = await api('GET', `/api/admin/reports/no-data?from=${encodeURIComponent(iso(from, 0))}&to=${encodeURIComponent(iso(to, 86400e3))}`);
  $('#reportTable').replaceChildren(
    h('thead', {}, h('tr', {}, ...['Водитель', 'Рейс', 'Пропущено срезов', 'Из них пришли позже (нет связи)', 'Срезы'].map((t) => h('th', {}, t)))),
    h('tbody', {}, rows.length ? rows.map((r) => h('tr', {}, h('td', {}, r.driver_name || '—', h('div', { class: 'muted' }, r.driver_phone || '')), h('td', {}, r.trip_number),
      h('td', {}, r.missed_slots), h('td', {}, r.arrived_late), h('td', { class: 'muted' }, String(r.slots || '').split(',').map((s) => bishkek(s)).join(', '))))
      : h('tr', {}, h('td', { colspan: 5, class: 'muted' }, 'Пропусков нет'))),
  );
}));

// ---------- старт ----------
async function start() {
  try {
    const me = await api('GET', '/api/admin/me');
    $('#whoami').textContent = me.logist.full_name;
    window.chatUi.start(me.logist);
  } catch { return logout(); }
  $('#login').classList.add('hidden');
  $('#main').classList.remove('hidden');
  const today = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
  $('#repTo').value = today;
  $('#repFrom').value = new Date(Date.now() - 30 * 86400e3).toISOString().slice(0, 10);
  checkpoints = await api('GET', '/api/admin/checkpoints').catch(() => []);
  showTab('points');
  refreshBadge();
  clearInterval(start.timer);
  start.timer = setInterval(() => { refreshBadge(); if (!$('#tab-points').classList.contains('hidden') && !document.activeElement?.closest('#pointsTable')) loadPoints(); if (!$('#tab-live').classList.contains('hidden')) loadLive(); }, 60_000);
}

if (token) start(); else logout();
