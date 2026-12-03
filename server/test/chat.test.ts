import { describe, expect, it } from 'vitest';
import { setup } from './helpers.js';

let n = 0;
const uid = (p = 'm') => `${p}-${++n}-xxxxxxxxxx`;

describe('чат водителя с логистом', () => {
  it('водитель пишет, логист видит диалог с непрочитанным, отвечает, водитель получает push', async () => {
    const ctx = await setup();
    const d = await ctx.createDriver();
    await d.driver('POST', '/api/driver/push-token', { token: 'ExponentPushToken[abc1234567]', platform: 'android' });

    const sent = await d.driver('POST', '/api/driver/chat/messages', { clientUuid: uid(), kind: 'text', text: 'Стою на границе', lat: 43.1, lon: 74.5 });
    expect(sent.statusCode).toBe(200);
    expect(sent.json().message).toMatchObject({ direction: 'in', kind: 'text', text: 'Стою на границе', location: { lat: 43.1, lon: 74.5 }, readAt: null });

    const dialogs = (await ctx.admin('GET', '/api/admin/chat/dialogs')).json();
    expect(dialogs[0]).toMatchObject({ driverId: d.id, vehiclePlate: '01KG123ABC', unread: 1, lastMessage: { direction: 'in', preview: 'Стою на границе' } });
    expect((await ctx.admin('GET', '/api/admin/chat/summary')).json().unread).toBe(1);

    const reply = await ctx.admin('POST', `/api/admin/chat/dialogs/${d.id}/messages`, { clientUuid: uid(), kind: 'text', text: 'Понял, ждите' });
    expect(reply.json().message).toMatchObject({ direction: 'out', logist: { fullName: 'Айгуль Логист' } });
    await new Promise((r) => setImmediate(r));
    expect(ctx.pusher.chats).toEqual([
      { token: 'ExponentPushToken[abc1234567]', push: expect.objectContaining({ title: 'Логист: Айгуль Логист', body: 'Понял, ждите', badge: 1 }) },
    ]);

    // Ответ логиста = сообщения водителя прочитаны
    expect((await ctx.admin('GET', '/api/admin/chat/summary')).json().unread).toBe(0);

    const chat = (await d.driver('GET', '/api/driver/chat')).json();
    expect(chat.messages.map((m: any) => m.text)).toEqual(['Стою на границе', 'Понял, ждите']);
    expect(chat.messages[0].readAt).not.toBeNull();
    expect(chat.unread).toBe(1);
    expect(chat.quickReplies).toContain('Поломка');

    await d.driver('POST', '/api/driver/chat/read');
    expect((await d.driver('GET', '/api/driver/me')).json().chat.unread).toBe(0);
    const st = (await ctx.admin('GET', `/api/admin/chat/dialogs/${d.id}/statuses?sinceId=0`)).json();
    expect(st.every((s: any) => s.readAt)).toBe(true);
  });

  it('повторная отправка из офлайн-очереди не создаёт дубль, время — с телефона', async () => {
    const ctx = await setup();
    const d = await ctx.createDriver();
    const msg = { clientUuid: uid(), kind: 'text', text: 'Без связи', sentAt: '2026-11-30T01:00:00Z' };
    const a = (await d.driver('POST', '/api/driver/chat/messages', msg)).json();
    const b = (await d.driver('POST', '/api/driver/chat/messages', msg)).json();
    expect(b.duplicate).toBe(true);
    expect(b.message.id).toBe(a.message.id);
    expect(a.message.sentAt).toBe('2026-11-30T01:00:00.000Z');
    expect((await d.driver('GET', '/api/driver/chat')).json().messages).toHaveLength(1);
    // время из будущего заменяется временем сервера
    const f = (await d.driver('POST', '/api/driver/chat/messages', { ...msg, clientUuid: uid(), sentAt: '2030-01-01T00:00:00Z' })).json();
    expect(f.message.sentAt).toBe(ctx.clock.t.toISOString());
  });

  it('голосовое: загрузка частями с докачкой после обрыва, затем сообщение и скачивание по ссылке', async () => {
    const ctx = await setup();
    const d = await ctx.createDriver();
    const data = Buffer.from('0123456789'.repeat(100)); // 1000 байт
    const uploadId = uid('up');

    const start = await d.driver('POST', '/api/driver/chat/uploads', { uploadId, name: 'voice.m4a', mime: 'audio/mp4', size: data.length });
    expect(start.json()).toEqual({ uploadId, size: 1000, received: 0, complete: false });

    expect((await d.raw('PUT', `/api/driver/chat/uploads/${uploadId}?offset=0`, data.subarray(0, 400))).json().received).toBe(400);
    // Обрыв: клиент не знает, дошла ли часть, и переспрашивает состояние
    const again = await d.driver('POST', '/api/driver/chat/uploads', { uploadId, name: 'voice.m4a', mime: 'audio/mp4', size: data.length });
    expect(again.json().received).toBe(400);
    // Неверная позиция отклоняется
    expect((await d.raw('PUT', `/api/driver/chat/uploads/${uploadId}?offset=0`, data.subarray(0, 400))).statusCode).toBe(409);

    // Сообщение с недогруженным файлом не принимается
    const early = await d.driver('POST', '/api/driver/chat/messages', { clientUuid: uid(), kind: 'voice', uploadId, durationSec: 12 });
    expect(early.json().error).toBe('UPLOAD_INCOMPLETE');

    expect((await d.raw('PUT', `/api/driver/chat/uploads/${uploadId}?offset=400`, data.subarray(400))).json()).toMatchObject({ received: 1000, complete: true });
    const m = (await d.driver('POST', '/api/driver/chat/messages', { clientUuid: uid(), kind: 'voice', uploadId, durationSec: 12 })).json().message;
    expect(m).toMatchObject({ kind: 'voice', durationSec: 12, file: { name: 'voice.m4a', mime: 'audio/mp4', size: 1000 } });

    // Ссылка работает без токена (её ставят в <audio>), отдаёт файл целиком и по частям (Range)
    const file = await ctx.app.inject({ method: 'GET', url: m.file.url });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(data)).toBe(true);
    expect(file.headers['content-type']).toContain('audio/mp4');
    const range = await ctx.app.inject({ method: 'GET', url: m.file.url, headers: { range: 'bytes=0-9' } });
    expect(range.statusCode).toBe(206);
    expect(range.body).toBe('0123456789');

    // Подделанная или устаревшая ссылка
    expect((await ctx.app.inject({ method: 'GET', url: m.file.url.replace(/sig=[^&]+/, 'sig=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA') })).statusCode).toBe(403);
    ctx.clock.t = new Date(ctx.clock.t.getTime() + 25 * 3600_000);
    expect((await ctx.app.inject({ method: 'GET', url: m.file.url })).statusCode).toBe(410);
  });

  it('чужую загрузку нельзя продолжить или приложить; лимиты размера по типу', async () => {
    const ctx = await setup();
    const a = await ctx.createDriver('+996700000001', '01KG111AAA');
    const b = await ctx.createDriver('+996700000002', '01KG222BBB');
    const uploadId = uid('up');
    await a.driver('POST', '/api/driver/chat/uploads', { uploadId, name: 'doc.pdf', mime: 'application/pdf', size: 3 });
    expect((await b.raw('PUT', `/api/driver/chat/uploads/${uploadId}?offset=0`, Buffer.from('abc'))).statusCode).toBe(403);
    await a.raw('PUT', `/api/driver/chat/uploads/${uploadId}?offset=0`, Buffer.from('abc'));
    expect((await b.driver('POST', '/api/driver/chat/messages', { clientUuid: uid(), kind: 'file', uploadId })).statusCode).toBe(403);

    const big = await a.driver('POST', '/api/driver/chat/uploads', { uploadId: uid('up'), name: 'x.mp4', mime: 'video/mp4', size: 51 * 1024 * 1024 });
    expect(big.statusCode).toBe(413);

    // Файл 30 МБ можно загрузить как видео, но не как «файл» (лимит 25 МБ)
    const vid = uid('up');
    const size = 30 * 1024 * 1024;
    ctx.db.prepare('INSERT INTO chat_files (upload_id, driver_id, uploader_kind, uploader_id, name, mime, size, received, path, completed_at, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(vid, a.id, 'driver', a.id, 'big.mp4', 'video/mp4', size, size, 'x.mp4', ctx.clock.t.toISOString(), ctx.clock.t.toISOString());
    expect((await a.driver('POST', '/api/driver/chat/messages', { clientUuid: uid(), kind: 'file', uploadId: vid })).json().error).toBe('FILE_TOO_LARGE');
    expect((await a.driver('POST', '/api/driver/chat/messages', { clientUuid: uid(), kind: 'video', uploadId: vid })).statusCode).toBe(200);
  });

  it('логист отправляет фото, удаляет своё сообщение в течение 15 минут', async () => {
    const ctx = await setup();
    const d = await ctx.createDriver();
    const uploadId = uid('up');
    await ctx.admin('POST', `/api/admin/chat/dialogs/${d.id}/uploads`, { uploadId, name: 'схема.jpg', mime: 'image/jpeg', size: 5 });
    await ctx.adminRaw('PUT', `/api/admin/chat/dialogs/${d.id}/uploads/${uploadId}?offset=0`, Buffer.from('hello'));
    const m = (await ctx.admin('POST', `/api/admin/chat/dialogs/${d.id}/messages`, { clientUuid: uid(), kind: 'photo', uploadId, text: 'Разгрузка тут' })).json().message;
    expect(m.file.url).toContain('/api/chat/files/');
    const del = await ctx.admin('DELETE', `/api/admin/chat/messages/${m.id}`);
    expect(del.json()).toMatchObject({ deleted: true, text: null, file: null });
    expect((await ctx.app.inject({ method: 'GET', url: m.file.url })).statusCode).toBe(404);

    const late = (await ctx.admin('POST', `/api/admin/chat/dialogs/${d.id}/messages`, { clientUuid: uid(), kind: 'text', text: 'ok' })).json().message;
    ctx.clock.t = new Date(ctx.clock.t.getTime() + 16 * 60_000);
    expect((await ctx.admin('DELETE', `/api/admin/chat/messages/${late.id}`)).json().error).toBe('TOO_LATE');
  });

  it('«Водитель ждёт ответа» через 15 минут, закрывается, когда логист прочитал', async () => {
    const ctx = await setup();
    const d = await ctx.createDriver();
    await d.driver('POST', '/api/driver/chat/messages', { clientUuid: uid(), kind: 'text', text: 'Поломка' });
    ctx.clock.t = new Date(ctx.clock.t.getTime() + 10 * 60_000);
    await ctx.scheduler.tick();
    expect((await ctx.admin('GET', '/api/admin/alerts')).json().filter((a: any) => a.type === 'chat_unanswered')).toHaveLength(0);
    ctx.clock.t = new Date(ctx.clock.t.getTime() + 6 * 60_000);
    await ctx.scheduler.tick();
    await ctx.scheduler.tick();
    const open = (await ctx.admin('GET', '/api/admin/alerts')).json().filter((a: any) => a.type === 'chat_unanswered');
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ driver_id: d.id, driver_name: 'Иванов Иван' });
    await ctx.admin('POST', `/api/admin/chat/dialogs/${d.id}/read`);
    expect((await ctx.admin('GET', '/api/admin/alerts')).json().filter((a: any) => a.type === 'chat_unanswered')).toHaveLength(0);
  });

  it('диалоги: поиск по госномеру и рейсу, «Мои», сообщение помнит рейс', async () => {
    const ctx = await setup();
    const a = await ctx.createDriver('+996700000001', '01KG111AAA');
    await ctx.createDriver('+996700000002', '01KG222BBB');
    await ctx.admin('POST', '/api/admin/trips', { number: 'МР-77', route: 'Бишкек — Москва', vehiclePlate: '01KG111AAA' });
    const m = (await a.driver('POST', '/api/driver/chat/messages', { clientUuid: uid(), kind: 'text', text: 'Привет' })).json().message;
    expect(m.trip).toMatchObject({ number: 'МР-77' });

    expect((await ctx.admin('GET', '/api/admin/chat/dialogs?q=01 kg 111')).json().map((x: any) => x.driverId)).toEqual([a.id]);
    expect((await ctx.admin('GET', `/api/admin/chat/dialogs?q=${encodeURIComponent('мр-77')}`)).json().map((x: any) => x.driverId)).toEqual([a.id]);
    expect((await ctx.admin('GET', '/api/admin/chat/dialogs')).json()).toHaveLength(2);

    expect((await ctx.admin('GET', '/api/admin/chat/dialogs?filter=mine')).json()).toHaveLength(0);
    await ctx.admin('POST', `/api/admin/chat/dialogs/${a.id}/assign`, { mine: true });
    const mine = (await ctx.admin('GET', '/api/admin/chat/dialogs?filter=mine')).json();
    expect(mine).toHaveLength(1);
    expect(mine[0].assignedLogist.fullName).toBe('Айгуль Логист');
  });

  it('файлы старше срока хранения удаляются, текст остаётся', async () => {
    const ctx = await setup();
    const d = await ctx.createDriver();
    const uploadId = uid('up');
    await d.driver('POST', '/api/driver/chat/uploads', { uploadId, name: 'a.jpg', mime: 'image/jpeg', size: 3 });
    await d.raw('PUT', `/api/driver/chat/uploads/${uploadId}?offset=0`, Buffer.from('abc'));
    await d.driver('POST', '/api/driver/chat/messages', { clientUuid: uid(), kind: 'photo', uploadId, text: 'пломба' });
    ctx.clock.t = new Date(ctx.clock.t.getTime() + 366 * 86400_000);
    expect(ctx.chat.retention(ctx.clock.t)).toBe(1);
    const m = ctx.chat.messages(d.id)[0];
    expect(m).toMatchObject({ text: 'пломба', file: { name: 'a.jpg', url: null } });
  });
});
