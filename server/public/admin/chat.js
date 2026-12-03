'use strict';
/* Вкладка «Сообщения»: переписка логистов с водителями (ТЗ, раздел 12). Использует h, api, guard, toast, bishkek из app.js. */

window.chatUi = (() => {
  const POLL_MS = 5000;
  const CHUNK = 1024 * 1024;
  const KIND_LABEL = { voice: 'Голосовое', photo: 'Фото', video: 'Видео', file: 'Файл', location: 'Местоположение' };
  const LIMITS = { photo: 15, video: 50, file: 25, voice: 10 };

  let dialogs = [];
  let current = null; // driverId открытого диалога
  let messages = [];
  let lastSummary = null;
  let me = null;
  let recorder = null;

  const list = $('#chatDialogs');
  const pane = $('#chatPane');
  const visible = () => !$('#tab-messages').classList.contains('hidden');

  // ---------- список диалогов ----------
  async function loadDialogs() {
    const q = new URLSearchParams();
    if ($('#chatSearch').value.trim()) q.set('q', $('#chatSearch').value.trim());
    q.set('filter', $('#chatFilter').value);
    dialogs = await api('GET', `/api/admin/chat/dialogs?${q}`);
    renderDialogs();
  }

  function renderDialogs() {
    list.replaceChildren(...(dialogs.length ? dialogs.map((d) => h('button', {
      class: `dialog${d.driverId === current ? ' selected' : ''}${d.unread ? ' unread' : ''}`,
      onclick: () => openDialog(d.driverId),
    },
      h('div', { class: 'dialog-top' }, h('b', {}, d.fullName), d.unread ? h('span', { class: 'badge' }, d.unread) : h('span', { class: 'muted' }, d.lastMessageAt ? bishkek(d.lastMessageAt) : '')),
      h('div', { class: 'muted' }, [d.vehiclePlate || 'без госномера', d.trip && `рейс ${d.trip.number}${d.trip.status === 'in_transit' ? ' · в пути' : ''}`].filter(Boolean).join(' · ')),
      d.lastMessage && h('div', { class: 'dialog-preview' }, d.lastMessage.direction === 'out' ? 'Вы: ' : '', d.lastMessage.preview),
      d.waitingSince && h('div', { class: 'warn muted' }, `ждёт ответа с ${bishkek(d.waitingSince, false)}`),
      d.assignedLogist && h('div', { class: 'muted' }, `ведёт: ${d.assignedLogist.fullName}`),
    )) : [h('p', { class: 'muted', style: 'padding:12px' }, 'Диалогов нет')]));
  }

  $('#chatSearch').addEventListener('input', () => { clearTimeout(loadDialogs.t); loadDialogs.t = setTimeout(guard(loadDialogs), 300); });
  $('#chatFilter').addEventListener('change', guard(loadDialogs));

  // ---------- диалог ----------
  const openDialog = guard(async (driverId) => {
    current = driverId;
    const r = await api('GET', `/api/admin/chat/dialogs/${driverId}`);
    messages = r.messages;
    renderPane(r.dialog);
    renderDialogs();
    await markRead();
  });

  async function markRead() {
    if (!current || !visible() || document.hidden) return;
    if (!messages.some((m) => m.direction === 'in' && !m.readAt)) return;
    await api('POST', `/api/admin/chat/dialogs/${current}/read`);
    messages.forEach((m) => { if (m.direction === 'in' && !m.readAt) m.readAt = new Date().toISOString(); });
    const d = dialogs.find((x) => x.driverId === current);
    if (d) { d.unread = 0; d.waitingSince = null; renderDialogs(); }
    refreshSummary();
  }

  function renderPane(d) {
    const mine = d.assignedLogist && me && d.assignedLogist.id === me.id;
    pane.replaceChildren(
      h('div', { class: 'chat-head' },
        h('div', {},
          h('b', {}, d.fullName), ' ', h('span', { class: 'muted' }, d.phone),
          h('div', { class: 'muted' }, [d.vehiclePlate || 'без госномера', d.trip ? `рейс ${d.trip.number} · ${TRIP_STATUS[d.trip.status] || d.trip.status}` : 'рейса нет'].join(' · ')),
          d.assignedLogist && h('div', { class: 'muted' }, `Ответственный: ${d.assignedLogist.fullName}`)),
        h('div', { class: 'actions' },
          d.trip?.status === 'in_transit' && h('button', { class: 'secondary', onclick: () => { showTab('live'); showTrack({ trip_id: d.trip.id }); } }, 'Трек на карте'),
          h('button', { class: 'secondary', onclick: guard(async () => { await api('POST', `/api/admin/chat/dialogs/${d.driverId}/assign`, { mine: !mine }); await loadDialogs(); openDialog(d.driverId); }) },
            mine ? 'Снять с себя' : 'Взять на себя'))),
      h('div', { id: 'chatMessages', class: 'chat-messages' }),
      composer(),
    );
    renderMessages(true);
  }

  function renderMessages(scrollToEnd) {
    const box = $('#chatMessages');
    if (!box) return;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    const items = [];
    if (messages.length >= 50) items.push(h('button', { class: 'link more', onclick: guard(loadOlder) }, 'Показать раньше'));
    let day = '';
    for (const m of messages) {
      const dDay = bishkek(m.sentAt).slice(0, 10);
      if (dDay !== day) { day = dDay; items.push(h('div', { class: 'chat-day' }, dDay)); }
      items.push(bubble(m));
    }
    if (!messages.length) items.push(h('p', { class: 'muted' }, 'Сообщений пока нет. Напишите водителю первым.'));
    box.replaceChildren(...items);
    if (scrollToEnd || atBottom) box.scrollTop = box.scrollHeight;
  }

  async function loadOlder() {
    const older = await api('GET', `/api/admin/chat/dialogs/${current}/messages?beforeId=${messages[0].id}`);
    if (!older.length) return toast('Старых сообщений нет');
    messages = [...older, ...messages];
    const box = $('#chatMessages');
    const fromBottom = box.scrollHeight - box.scrollTop;
    renderMessages(false);
    box.scrollTop = box.scrollHeight - fromBottom;
  }

  function bubble(m) {
    const out = m.direction === 'out';
    const body = [];
    if (m.deleted) body.push(h('i', { class: 'muted' }, 'Сообщение удалено'));
    else {
      if (m.file && !m.file.url) body.push(h('div', { class: 'muted' }, `${KIND_LABEL[m.kind] || 'Файл'} удалён по сроку хранения`));
      else if (m.kind === 'photo') body.push(h('a', { href: m.file.url, target: '_blank', rel: 'noopener' }, h('img', { src: m.file.url, class: 'chat-photo', alt: 'Фото', loading: 'lazy' })));
      else if (m.kind === 'video') body.push(h('video', { src: m.file.url, controls: true, preload: 'metadata', class: 'chat-video' }));
      else if (m.kind === 'voice') body.push(h('div', {}, h('audio', { src: m.file.url, controls: true, preload: 'metadata' }), m.durationSec && h('span', { class: 'muted' }, ` ${duration(m.durationSec)}`)));
      else if (m.kind === 'file') body.push(h('a', { href: m.file.url, target: '_blank', rel: 'noopener', class: 'chat-file' }, `📄 ${m.file.name}`, h('span', { class: 'muted' }, ` ${size(m.file.size)}`)));
      else if (m.kind === 'location') body.push(h('a', { href: osm(m.location), target: '_blank', rel: 'noopener' }, '📍 Местоположение водителя'));
      if (m.text) body.push(h('div', { class: 'chat-text' }, m.text));
    }
    const canDelete = out && !m.deleted && me && m.logist?.id === me.id && Date.now() - new Date(m.createdAt).getTime() < 15 * 60e3;
    return h('div', { class: `msg ${out ? 'out' : 'in'}` },
      out && m.logist && h('div', { class: 'muted' }, m.logist.fullName),
      ...body,
      h('div', { class: 'msg-meta' },
        m.kind !== 'location' && m.location && !out && h('a', { href: osm(m.location), target: '_blank', rel: 'noopener', title: 'Где был водитель при отправке' }, '📍'),
        m.trip && h('span', {}, m.trip.number),
        h('span', { title: m.sentAt !== m.createdAt ? `доставлено ${bishkek(m.createdAt)}` : '' }, bishkek(m.sentAt, false)),
        out && h('span', { class: m.readAt ? 'read' : '' , title: m.readAt ? `прочитано ${bishkek(m.readAt)}` : 'не прочитано' }, m.readAt ? '✓✓' : '✓'),
        canDelete && h('button', { class: 'link', onclick: guard(async () => {
          if (!confirm('Удалить сообщение у водителя?')) return;
          const r = await api('DELETE', `/api/admin/chat/messages/${m.id}`);
          Object.assign(m, r);
          renderMessages(false);
        }) }, 'удалить')));
  }

  // ---------- отправка ----------
  function composer() {
    const text = h('textarea', { rows: 2, placeholder: 'Сообщение водителю… (Enter — отправить, Shift+Enter — новая строка)', maxlength: 4000 });
    const fileInput = h('input', { type: 'file', multiple: true, class: 'hidden' });
    const status = h('span', { class: 'muted' });
    const send = guard(async () => {
      const t = text.value.trim();
      if (!t) return;
      text.value = '';
      await sendMessage({ kind: 'text', text: t });
    });
    text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
    fileInput.addEventListener('change', guard(async () => {
      const files = [...fileInput.files];
      fileInput.value = '';
      const caption = text.value.trim();
      text.value = '';
      for (const [i, f] of files.entries()) {
        const kind = f.type.startsWith('image/') ? 'photo' : f.type.startsWith('video/') ? 'video' : 'file';
        if (f.size > LIMITS[kind] * 1024 * 1024) { toast(`${f.name}: больше ${LIMITS[kind]} МБ`); continue; }
        await uploadAndSend(f, f.name, kind, { text: i === 0 ? caption : null }, status);
      }
    }));
    const mic = h('button', { class: 'secondary', title: 'Удерживайте не нужно: нажмите, чтобы начать, и ещё раз, чтобы отправить' }, '🎤 Голосовое');
    mic.addEventListener('click', guard(async () => {
      if (recorder) return recorder.stop();
      await startRecording(mic, status);
    }));
    return h('div', { class: 'chat-compose' },
      text,
      h('div', { class: 'actions' },
        h('button', { onclick: send }, 'Отправить'),
        h('button', { class: 'secondary', onclick: () => fileInput.click() }, '📎 Файл, фото, видео'),
        mic, fileInput, status));
  }

  async function sendMessage(body) {
    const driverId = current;
    const r = await api('POST', `/api/admin/chat/dialogs/${driverId}/messages`, { clientUuid: uuid(), sentAt: new Date().toISOString(), ...body });
    if (driverId !== current) return;
    if (!messages.some((m) => m.id === r.message.id)) messages.push(r.message);
    messages.forEach((m) => { if (m.direction === 'in' && !m.readAt) m.readAt = r.message.createdAt; });
    renderMessages(true);
    loadDialogs();
  }

  /** Загрузка частями по 1 МБ: при обрыве продолжается с принятого места */
  async function uploadAndSend(blob, name, kind, extra, status) {
    const driverId = current;
    const uploadId = uuid();
    const mime = blob.type || 'application/octet-stream';
    let st = await api('POST', `/api/admin/chat/dialogs/${driverId}/uploads`, { uploadId, name, mime, size: blob.size });
    let attempts = 0;
    while (!st.complete) {
      status.textContent = `${name}: ${Math.floor((st.received / blob.size) * 100)}%`;
      try {
        const res = await fetch(`/api/admin/chat/dialogs/${driverId}/uploads/${uploadId}?offset=${st.received}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream', Authorization: `Bearer ${token}` },
          body: blob.slice(st.received, st.received + CHUNK),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) { st = data; attempts = 0; continue; }
        if (res.status !== 409) throw new Error(data.message || `Ошибка ${res.status}`);
      } catch (e) {
        if (++attempts > 5) { status.textContent = ''; throw new Error(`${name}: не удалось загрузить (${e.message})`); }
        await new Promise((r) => setTimeout(r, 1000 * attempts));
      }
      st = await api('POST', `/api/admin/chat/dialogs/${driverId}/uploads`, { uploadId, name, mime, size: blob.size });
    }
    status.textContent = '';
    await sendMessage({ kind, uploadId, ...extra });
  }

  async function startRecording(btn, status) {
    if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Браузер не умеет записывать звук');
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // mp4/AAC проигрывается и на Android, и на iPhone; webm/opus — запасной вариант
    const type = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
    const rec = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined);
    const chunks = [];
    const started = Date.now();
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    const tick = setInterval(() => { status.textContent = `Запись ${duration((Date.now() - started) / 1000)} — нажмите ещё раз, чтобы отправить`; if (Date.now() - started > 5 * 60e3) rec.stop(); }, 250);
    rec.onstop = guard(async () => {
      clearInterval(tick);
      stream.getTracks().forEach((t) => t.stop());
      recorder = null;
      btn.textContent = '🎤 Голосовое';
      status.textContent = '';
      const secs = (Date.now() - started) / 1000;
      if (secs < 1) return toast('Слишком короткая запись');
      const mime = (rec.mimeType || type || 'audio/webm').split(';')[0];
      const blob = new Blob(chunks, { type: mime });
      await uploadAndSend(blob, `voice-${Date.now()}.${mime.includes('mp4') ? 'm4a' : 'webm'}`, 'voice', { durationSec: Math.round(secs) }, status);
    });
    rec.start(1000);
    recorder = rec;
    btn.textContent = '⏹ Остановить и отправить';
  }

  // ---------- опрос и уведомления ----------
  async function refreshSummary() {
    try {
      const s = await api('GET', '/api/admin/chat/summary');
      const b = $('#chatBadge');
      b.textContent = s.unread;
      b.classList.toggle('hidden', !s.unread);
      const changed = !lastSummary || s.lastMessageId !== lastSummary.lastMessageId || s.lastReadAt !== lastSummary.lastReadAt;
      if (lastSummary && s.lastMessageId > lastSummary.lastMessageId && s.unread > lastSummary.unread) notifyNew(s.unread);
      lastSummary = s;
      document.title = s.unread ? `(${s.unread}) RE Driver — логист` : 'RE Driver — логист';
      if (changed && visible()) await refreshOpen();
    } catch { /* нет связи с сервером: попробуем при следующем опросе */ }
  }

  async function refreshOpen() {
    await loadDialogs();
    if (!current) return;
    const last = messages.length ? messages[messages.length - 1].id : 0;
    const fresh = await api('GET', `/api/admin/chat/dialogs/${current}/messages?afterId=${last}`);
    if (messages.length) {
      const st = await api('GET', `/api/admin/chat/dialogs/${current}/statuses?sinceId=${messages[0].id}`);
      const byId = new Map(st.map((x) => [x.id, x]));
      for (const m of messages) { const x = byId.get(m.id); if (x) { m.readAt = x.readAt; if (x.deleted && !m.deleted) { m.deleted = true; m.text = null; } } }
    }
    for (const m of fresh) if (!messages.some((x) => x.id === m.id)) messages.push(m);
    renderMessages(false);
    await markRead();
  }

  function notifyNew(unread) {
    beep();
    if (window.Notification?.permission === 'granted' && (document.hidden || !visible())) {
      const n = new Notification('Новое сообщение от водителя', { body: `Непрочитанных: ${unread}`, tag: 're-driver-chat' });
      n.onclick = () => { window.focus(); showTab('messages'); n.close(); };
    } else if (!visible()) toast('Новое сообщение от водителя');
  }

  function beep() {
    try {
      const ctx = beep.ctx || (beep.ctx = new AudioContext());
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = 880; g.gain.value = 0.08;
      o.connect(g).connect(ctx.destination);
      o.start(); o.stop(ctx.currentTime + 0.15);
    } catch { /* звук недоступен */ }
  }

  document.addEventListener('visibilitychange', () => { if (!document.hidden) guard(markRead)(); });

  // ---------- утилиты ----------
  function uuid() { return crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`; }
  function size(b) { return b > 1048576 ? `${(b / 1048576).toFixed(1)} МБ` : `${Math.max(1, Math.round(b / 1024))} КБ`; }
  function duration(s) { s = Math.round(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }
  function osm(l) { return `https://www.openstreetmap.org/?mlat=${l.lat}&mlon=${l.lon}#map=12/${l.lat}/${l.lon}`; }

  return {
    async start(logist) {
      me = logist;
      clearInterval(this.timer);
      this.timer = setInterval(refreshSummary, POLL_MS);
      await refreshSummary();
    },
    open: guard(async () => {
      if (window.Notification?.permission === 'default') Notification.requestPermission().catch(() => {});
      await loadDialogs();
      if (current) await refreshOpen();
    }),
    openDriver: (driverId) => { showTab('messages'); openDialog(driverId); },
  };
})();
