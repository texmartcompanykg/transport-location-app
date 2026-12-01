import { describe, expect, it } from 'vitest';
import { setup } from './helpers.js';
import { nextSlot, previousSlot, slotForRecordedAt, formatBishkek } from '../src/slots.js';
import { DRAFT_ROUTE_BISHKEK_MOSCOW, nextCheckpointEta, suggestCheckpoint } from '../src/checkpoints.js';
import { formatAddress } from '../src/geocoder.js';

const SLOTS = [10, 22];
let uuidN = 0;
const uuid = () => `uuid-${++uuidN}-xxxxxxxx`;

async function tripWithDriver(ctx: Awaited<ReturnType<typeof setup>>) {
  const d = await ctx.createDriver();
  const r = await ctx.integ('PUT', '/api/1c/trips/TR-001', {
    number: 'МР-001', route: 'Бишкек — Москва', departureDate: '2026-11-29', vehicle: 'Volvo 01KG123ABC',
    driverPhone: '+996 700 111 222',
    waybills: [{ number: 'WB-1', clientId: 'C1' }, { number: 'WB-2', clientId: 'C2' }],
  });
  expect(r.statusCode).toBe(200);
  return { ...d, tripId: r.json().id as number };
}

describe('срезы по Бишкеку', () => {
  it('10:00 и 22:00 по Бишкеку = 04:00 и 16:00 UTC', () => {
    expect(previousSlot(new Date('2026-11-30T05:00:00Z'), SLOTS).toISOString()).toBe('2026-11-30T04:00:00.000Z');
    expect(previousSlot(new Date('2026-11-30T03:59:00Z'), SLOTS).toISOString()).toBe('2026-11-29T16:00:00.000Z');
    expect(nextSlot(new Date('2026-11-30T16:00:00Z'), SLOTS).toISOString()).toBe('2026-12-01T04:00:00.000Z');
  });
  it('точка относится к срезу, если зафиксирована в окне 30 минут', () => {
    expect(slotForRecordedAt(new Date('2026-11-30T04:29:00Z'), SLOTS, 30)?.toISOString()).toBe('2026-11-30T04:00:00.000Z');
    expect(slotForRecordedAt(new Date('2026-11-30T03:55:00Z'), SLOTS, 30)?.toISOString()).toBe('2026-11-30T04:00:00.000Z');
    expect(slotForRecordedAt(new Date('2026-11-30T05:00:00Z'), SLOTS, 30)).toBeNull();
  });
  it('формат времени для клиента', () => {
    expect(formatBishkek(new Date('2026-11-25T04:00:00Z'))).toBe('25.11.2026, 10:00');
  });
});

describe('геокодер', () => {
  it('страна, регион, населённый пункт и трасса', () => {
    expect(formatAddress({ country: 'Казахстан', state: 'Актюбинская область', city: 'Актобе' }, 'M-32')).toBe('Казахстан, Актюбинская область, Актобе (трасса M-32)');
  });
});

describe('чекпоинты', () => {
  const list = DRAFT_ROUTE_BISHKEK_MOSCOW.map((c, i) => ({ ...c, id: i + 1, active: 1 }));
  it('подсказка по стране и по зоне города, без отката назад', () => {
    expect(suggestCheckpoint(list, { lat: 50.28, lon: 57.17, country: 'Казахстан' }, 0)?.code).toBe('KZ_TERRITORY');
    expect(suggestCheckpoint(list, { lat: 55.75, lon: 37.6, country: 'Россия' }, 0)?.code).toBe('MOSCOW');
    expect(suggestCheckpoint(list, { lat: 50.28, lon: 57.17, country: 'Казахстан' }, 50)).toBeNull();
  });
  it('ETA: с территории Казахстана до границы России 2 дня', () => {
    const kz = list.find((c) => c.code === 'KZ_TERRITORY')!;
    const eta = nextCheckpointEta(list, kz, new Date('2026-11-30T04:00:00Z'))!;
    expect(eta.checkpoint.code).toBe('KZ_RU_BORDER');
    expect(eta.expectedAt?.toISOString()).toBe('2026-12-02T04:00:00.000Z');
  });
});

describe('сценарии приёмки (п. 7 ТЗ)', () => {
  it('1–3: привязка → точка в 10:00 → подтверждение → местоположение под всеми накладными', async () => {
    const ctx = await setup();
    const { driver, tripId } = await tripWithDriver(ctx);

    const me = await driver('GET', '/api/driver/me');
    expect(me.json().trip).toMatchObject({ number: 'МР-001', route: 'Бишкек — Москва', vehicle: 'Volvo 01KG123ABC', status: 'in_transit' });

    ctx.clock.t = new Date('2026-11-30T04:01:00Z');
    const sent = await driver('POST', '/api/driver/points', {
      points: [{ clientUuid: uuid(), lat: 50.2839, lon: 57.167, accuracy: 12, recordedAt: '2026-11-30T04:00:30Z', battery: 76 }],
    });
    expect(sent.json().results[0].status).toBe('accepted');
    await ctx.svc.geocodePoint(sent.json().results[0].pointId);

    const pending = (await ctx.admin('GET', '/api/admin/points?status=pending')).json();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ trip_number: 'МР-001', slot_at: '2026-11-30T04:00:00.000Z', battery_pct: 76, accuracy_m: 12, suggested_checkpoint: 'На территории Казахстана' });
    expect(pending[0].address_auto).toContain('Актобе');

    // Пока не подтверждено, клиент ничего не видит (п. 4.4.6)
    expect((await ctx.integ('GET', '/api/client/waybills/WB-1/location')).json().current).toBeNull();

    const ok = await ctx.admin('POST', `/api/admin/points/${pending[0].id}/confirm`, {});
    expect(ok.json().status).toBe('confirmed');

    for (const wb of ['WB-1', 'WB-2']) {
      const loc = (await ctx.integ('GET', `/api/client/waybills/${wb}/location`)).json();
      expect(loc.current).toEqual({ text: 'На территории Казахстана', updatedAt: '30.11.2026, 10:00', recordedAt: '2026-11-30T04:00:30.000Z' });
      expect(loc.next).toEqual({ text: 'На границе Казахстана с Россией', expectedAt: '02.12.2026' });
      expect(JSON.stringify(loc)).not.toMatch(/Иванов|996700/);
    }

    await ctx.scheduler.tick();
    // В 1С местоположение не отправляется — только push клиентам через бэкенд приложения
    expect(ctx.sender.sent.every((s) => s.kind === 'client_notify')).toBe(true);
    // KZ_TERRITORY → назначение: 2 + 0 + 2 + 1 = 5 дней от 30.11 10:00 → 05.12.2026
    expect(ctx.sender.sent[0].payload).toMatchObject({
      type: 'waybill_event', event: 'checkpoint_passed', title: 'Груз по накладной №WB-1',
      body: 'На территории Казахстана. Ожидаемое прибытие: 05.12.2026 (примерно 5 дн.).',
      eta: { date: '05.12.2026', daysLeft: 5, manual: false }, deepLink: { screen: 'trip', waybillNumber: 'WB-1' },
    });
    expect(ctx.sender.sent.filter((s) => s.kind === 'client_notify').map((s) => s.payload.clientId).sort()).toEqual(['C1', 'C2']);
    expect(tripId).toBeGreaterThan(0);
  });

  it('4: офлайн — точка приходит позже с исходным временем и снимает «Нет данных»', async () => {
    const ctx = await setup();
    const { driver } = await tripWithDriver(ctx);

    ctx.clock.t = new Date('2026-11-30T04:31:00Z');
    await ctx.scheduler.tick();
    let alerts = (await ctx.admin('GET', '/api/admin/alerts')).json();
    expect(alerts.filter((a: any) => a.type === 'no_data')).toHaveLength(1);

    ctx.clock.t = new Date('2026-11-30T09:00:00Z');
    const r = await driver('POST', '/api/driver/points', { points: [{ clientUuid: uuid(), lat: 43, lon: 75, accuracy: 30, recordedAt: '2026-11-30T04:05:00Z' }] });
    expect(r.json().results[0].status).toBe('accepted');
    const p = (await ctx.admin('GET', '/api/admin/points')).json()[0];
    expect(p.recorded_at).toBe('2026-11-30T04:05:00.000Z');
    expect(p.received_at).toBe('2026-11-30T09:00:00.000Z');
    expect(p.slot_at).toBe('2026-11-30T04:00:00.000Z');
    alerts = (await ctx.admin('GET', '/api/admin/alerts')).json();
    expect(alerts.filter((a: any) => a.type === 'no_data')).toHaveLength(0);

    // повторная отправка той же точки не создаёт дубль
    const again = await driver('POST', '/api/driver/points', { points: [{ clientUuid: 'other-uuid-123', lat: 43, lon: 75, recordedAt: '2026-11-30T04:06:00Z' }] });
    expect(again.json().results[0].status).toBe('duplicate');
  });

  it('5: выключенная геолокация → уведомление логисту, включили → снимается', async () => {
    const ctx = await setup();
    const { driver } = await tripWithDriver(ctx);
    await driver('POST', '/api/driver/location-status', { permission: 'always', servicesEnabled: false });
    let alerts = (await ctx.admin('GET', '/api/admin/alerts')).json();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ type: 'location_disabled', trip_number: 'МР-001' });
    await driver('POST', '/api/driver/location-status', { permission: 'always', servicesEnabled: true });
    alerts = (await ctx.admin('GET', '/api/admin/alerts')).json();
    expect(alerts).toHaveLength(0);
  });

  it('6: после завершения рейса передача прекращается, водитель отвязан', async () => {
    const ctx = await setup();
    const { driver } = await tripWithDriver(ctx);
    ctx.clock.t = new Date('2026-11-30T05:00:00Z');
    await ctx.integ('POST', '/api/1c/trips/TR-001/status', { status: 'arrived' });
    expect((await driver('GET', '/api/driver/me')).json().trip).toBeNull();
    ctx.clock.t = new Date('2026-11-30T16:01:00Z');
    const r = await driver('POST', '/api/driver/points', { points: [{ clientUuid: uuid(), lat: 55, lon: 37, recordedAt: '2026-11-30T16:00:00Z' }] });
    expect(r.json()).toMatchObject({ tracking: false, results: [{ status: 'rejected', error: 'NO_ACTIVE_TRIP' }] });
    ctx.clock.t = new Date('2026-11-30T16:31:00Z');
    await ctx.scheduler.tick();
    expect((await ctx.admin('GET', '/api/admin/alerts')).json()).toHaveLength(0);
  });
});

describe('привязка водителя', () => {
  it('один активный рейс на водителя и замена в пути', async () => {
    const ctx = await setup();
    const { id: driverA, tripId } = await tripWithDriver(ctx);
    const trip2 = (await ctx.integ('PUT', '/api/1c/trips/TR-002', { number: 'МР-002', route: 'Бишкек — Москва' })).json();
    const busy = await ctx.admin('POST', `/api/admin/trips/${trip2.id}/driver`, { driverId: driverA });
    expect(busy.statusCode).toBe(409);

    const b = await ctx.createDriver('+996700333444');
    ctx.clock.t = new Date('2026-12-01T00:00:00Z');
    const swap = await ctx.admin('POST', `/api/admin/trips/${tripId}/driver`, { driverId: b.id, reason: 'Замена в Актобе' });
    expect(swap.json().driver_id).toBe(b.id);
    const detail = (await ctx.admin('GET', `/api/admin/trips/${tripId}`)).json();
    expect(detail.drivers).toHaveLength(2);
    expect(detail.drivers[0].unassigned_at).toBe('2026-12-01T00:00:00.000Z');
    // Старый водитель теперь свободен
    expect((await ctx.admin('POST', `/api/admin/trips/${trip2.id}/driver`, { driverId: driverA })).statusCode).toBe(200);
  });

  it('точка, снятая до замены, но отправленная после, остаётся за старым рейсом', async () => {
    const ctx = await setup();
    const a = await tripWithDriver(ctx);
    const b = await ctx.createDriver('+996700333444');
    ctx.clock.t = new Date('2026-11-30T05:00:00Z');
    await ctx.admin('POST', `/api/admin/trips/${a.tripId}/driver`, { driverId: b.id });
    const r = await a.driver('POST', '/api/driver/points', { points: [{ clientUuid: uuid(), lat: 43, lon: 75, recordedAt: '2026-11-30T04:00:10Z' }] });
    expect(r.json().results[0].status).toBe('accepted');
  });
});

describe('админ-панель', () => {
  it('исправление текста перед подтверждением и массовое подтверждение среза', async () => {
    const ctx = await setup();
    const a = await tripWithDriver(ctx);
    const b = await ctx.createDriver('+996700333444');
    const t2 = (await ctx.integ('PUT', '/api/1c/trips/TR-002', { number: 'МР-002', route: 'Бишкек — Москва', driverPhone: '+996700333444', waybills: [{ number: 'WB-3', clientId: 'C1' }] })).json();
    ctx.clock.t = new Date('2026-11-30T16:05:00Z');
    for (const d of [a.driver, b.driver]) {
      const r = await d('POST', '/api/driver/points', { points: [{ clientUuid: uuid(), lat: 50, lon: 57, recordedAt: '2026-11-30T16:00:00Z' }] });
      await ctx.svc.geocodePoint(r.json().results[0].pointId);
    }
    const points = (await ctx.admin('GET', '/api/admin/points?status=pending')).json();
    const first = points.find((p: any) => p.trip_id === a.tripId);
    await ctx.admin('POST', `/api/admin/points/${first.id}/confirm`, { text: 'На территории Казахстана, около Актобе' });
    const bulk = (await ctx.admin('POST', '/api/admin/points/confirm-slot', { slotAt: '2026-11-30T16:00:00.000Z' })).json();
    expect(bulk).toEqual({ confirmed: 1, skipped: [] });
    expect((await ctx.integ('GET', '/api/client/waybills/WB-1/location')).json().current.text).toBe('На территории Казахстана, около Актобе');
    expect((await ctx.integ('GET', '/api/client/waybills/WB-3/location')).json().current.updatedAt).toBe('30.11.2026, 22:00');
    expect(t2.driver_id).toBe(b.id);
  });

  it('push клиенту можно выключить; карта клиенту только по настройке', async () => {
    const ctx = await setup({ clientShowMap: true });
    const { driver } = await tripWithDriver(ctx);
    await ctx.integ('PUT', '/api/client/clients/C2/push', { enabled: false });
    ctx.clock.t = new Date('2026-11-30T04:01:00Z');
    const r = await driver('POST', '/api/driver/points', { points: [{ clientUuid: uuid(), lat: 50, lon: 57, recordedAt: '2026-11-30T04:00:00Z' }] });
    await ctx.svc.geocodePoint(r.json().results[0].pointId);
    await ctx.admin('POST', `/api/admin/points/${r.json().results[0].pointId}/confirm`, {});
    await ctx.scheduler.tick();
    expect(ctx.sender.sent.filter((s) => s.kind === 'client_notify').map((s) => s.payload.clientId)).toEqual(['C1']);
    expect((await ctx.integ('GET', '/api/client/waybills/WB-1/location')).json().current).toMatchObject({ lat: 50, lon: 57 });
  });

  it('в момент среза приложения водителей будятся push-сообщением', async () => {
    const ctx = await setup();
    const { driver } = await tripWithDriver(ctx);
    await driver('POST', '/api/driver/push-token', { token: 'ExponentPushToken[abcdefghijk]', platform: 'android' });
    ctx.clock.t = new Date('2026-11-30T04:00:30Z');
    await ctx.scheduler.tick();
    await ctx.scheduler.tick();
    expect(ctx.pusher.calls).toHaveLength(1);
    expect(ctx.pusher.calls[0].tokens).toEqual(['ExponentPushToken[abcdefghijk]']);
  });

  it('API интеграции закрыт без ключа, админка без входа', async () => {
    const ctx = await setup();
    expect((await ctx.app.inject({ method: 'GET', url: '/api/client/waybills/WB-1/location' })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/admin/points' })).statusCode).toBe(401);
  });

  it('водитель-спринтер не может войти в приложение международника', async () => {
    const ctx = await setup();
    await ctx.admin('POST', '/api/admin/drivers', { phone: '+996555000000', fullName: 'Спринтер', password: 'sprinter1', role: 'sprinter' });
    const r = await ctx.app.inject({ method: 'POST', url: '/api/driver/login', payload: { phone: '+996555000000', password: 'sprinter1' } });
    expect(r.statusCode).toBe(403);
  });
});

describe('живой трек для логиста', () => {
  it('приложение шлёт трек каждые 5 минут, логист видит последнюю позицию и трек; клиент — нет', async () => {
    const ctx = await setup();
    const { driver, tripId } = await tripWithDriver(ctx);
    const me = (await driver('GET', '/api/driver/me')).json();
    expect(me.tracking).toEqual({ enabled: true, intervalMinutes: 5 });

    ctx.clock.t = new Date('2026-11-30T03:20:00Z');
    const pts = [0, 5, 10].map((m) => ({ clientUuid: uuid(), lat: 43 + m / 100, lon: 75, accuracy: 20, speed: 80, recordedAt: new Date(Date.parse('2026-11-30T03:05:00Z') + m * 60_000).toISOString(), battery: 70 }));
    const r = (await driver('POST', '/api/driver/track', { points: pts })).json();
    expect(r.results.map((x: any) => x.status)).toEqual(['accepted', 'accepted', 'accepted']);
    expect(r).toMatchObject({ tracking: true, intervalMinutes: 5 });

    const live = (await ctx.admin('GET', '/api/admin/live')).json();
    expect(live[0]).toMatchObject({ number: 'МР-001', lat: 43.1, recorded_at: '2026-11-30T03:15:00.000Z', speed_kmh: 80 });
    expect((await ctx.admin('GET', `/api/admin/trips/${tripId}/track`)).json()).toHaveLength(3);
    expect(JSON.stringify((await ctx.integ('GET', '/api/client/waybills/WB-1/location')).json())).not.toContain('43.1');
  });

  it('точка трека в окне 10:00 становится точкой среза', async () => {
    const ctx = await setup();
    const { driver } = await tripWithDriver(ctx);
    ctx.clock.t = new Date('2026-11-30T04:06:00Z');
    await driver('POST', '/api/driver/track', { points: [{ clientUuid: uuid(), lat: 50, lon: 57, recordedAt: '2026-11-30T04:04:00Z' }] });
    const pending = (await ctx.admin('GET', '/api/admin/points?status=pending')).json();
    expect(pending).toHaveLength(1);
    expect(pending[0].slot_at).toBe('2026-11-30T04:00:00.000Z');
    // следующая точка трека в том же окне дубль не создаёт
    await driver('POST', '/api/driver/track', { points: [{ clientUuid: uuid(), lat: 50.01, lon: 57, recordedAt: '2026-11-30T04:09:00Z' }] });
    expect((await ctx.admin('GET', '/api/admin/points?status=pending')).json()).toHaveLength(1);
  });

  it('интервал настраивается в админ-панели; «Нет связи» при долгом отсутствии трека', async () => {
    const ctx = await setup();
    const { driver } = await tripWithDriver(ctx);
    const st = (await ctx.admin('PUT', '/api/admin/settings', { trackingIntervalMinutes: 10, noSignalAlertMinutes: 30 })).json();
    expect(st).toMatchObject({ trackingIntervalMinutes: 10, noSignalAlertMinutes: 30, trackingEnabled: true });
    expect((await driver('GET', '/api/driver/me')).json().tracking.intervalMinutes).toBe(10);

    ctx.clock.t = new Date('2026-11-30T03:31:00Z');
    await ctx.scheduler.tick();
    await ctx.scheduler.tick();
    let alerts = (await ctx.admin('GET', '/api/admin/alerts')).json().filter((a: any) => a.type === 'no_signal');
    expect(alerts).toHaveLength(1);
    await driver('POST', '/api/driver/track', { points: [{ clientUuid: uuid(), lat: 43, lon: 75, recordedAt: '2026-11-30T03:30:00Z' }] });
    alerts = (await ctx.admin('GET', '/api/admin/alerts')).json().filter((a: any) => a.type === 'no_signal');
    expect(alerts).toHaveLength(0);
  });
});

describe('push клиенту и срок прибытия', () => {
  async function confirmAt(ctx: Awaited<ReturnType<typeof setup>>, driver: any, recordedAt: string, country: string) {
    ctx.clock.t = new Date(Date.parse(recordedAt) + 60_000);
    ctx.geocoder.result = { text: country, country };
    const r = await driver('POST', '/api/driver/points', { points: [{ clientUuid: uuid(), lat: 50, lon: 57, recordedAt }] });
    const id = r.json().results[0].pointId;
    await ctx.svc.geocodePoint(id);
    await ctx.admin('POST', `/api/admin/points/${id}/confirm`, {});
    await ctx.scheduler.tick();
  }
  const events = (ctx: Awaited<ReturnType<typeof setup>>) => ctx.sender.sent.filter((s) => s.payload.waybillNumber === 'WB-1').map((s) => s.payload.event);

  it('push только при прохождении нового чекпоинта, не на каждую точку', async () => {
    const ctx = await setup();
    const { driver } = await tripWithDriver(ctx);
    await confirmAt(ctx, driver, '2026-11-30T04:00:00Z', 'Казахстан');
    await confirmAt(ctx, driver, '2026-11-30T16:00:00Z', 'Казахстан'); // тот же чекпоинт
    expect(events(ctx)).toEqual(['checkpoint_passed']);
    await confirmAt(ctx, driver, '2026-12-02T04:00:00Z', 'Россия');
    expect(events(ctx)).toEqual(['checkpoint_passed', 'checkpoint_passed']);
    const loc = (await ctx.integ('GET', '/api/client/waybills/WB-1/location')).json();
    expect(loc.eta).toMatchObject({ date: '05.12.2026', manual: false }); // 02.12 + 2 + 1 дня
  });

  it('груз отстаёт от норматива → push «задержка»', async () => {
    const ctx = await setup();
    const { driver } = await tripWithDriver(ctx);
    await confirmAt(ctx, driver, '2026-11-30T04:00:00Z', 'Казахстан'); // прибытие 05.12
    await confirmAt(ctx, driver, '2026-12-03T04:00:00Z', 'Россия'); // на сутки позже → прибытие 06.12
    expect(events(ctx)).toEqual(['checkpoint_passed', 'delay']);
    expect(ctx.sender.sent.filter((s) => s.payload.waybillNumber === 'WB-1').at(-1)!.payload.body).toBe('Срок прибытия перенесён. Ожидаемое прибытие: 06.12.2026 (примерно 3 дн.).');
  });

  it('логист вручную меняет срок; более поздний срок → push «задержка»; прибытие → push «прибыл»', async () => {
    const ctx = await setup();
    const { driver, tripId } = await tripWithDriver(ctx);
    await confirmAt(ctx, driver, '2026-11-30T04:00:00Z', 'Казахстан');
    const t = (await ctx.admin('POST', `/api/admin/trips/${tripId}/eta`, { date: '2026-12-08', reason: 'Очередь на границе' })).json();
    expect(t.eta_manual).toBe('2026-12-08T12:00:00.000Z');
    await ctx.scheduler.tick();
    expect((await ctx.integ('GET', '/api/client/waybills/WB-1/location')).json().eta).toMatchObject({ date: '08.12.2026', manual: true });
    await ctx.admin('POST', `/api/admin/trips/${tripId}/eta`, { date: '2026-12-07' }); // раньше — без push
    await ctx.integ('POST', '/api/1c/trips/TR-001/status', { status: 'arrived' });
    await ctx.scheduler.tick();
    expect(events(ctx)).toEqual(['checkpoint_passed', 'delay', 'arrived']);
    expect(ctx.sender.sent.filter((s) => s.payload.waybillNumber === 'WB-1').at(-1)!.payload).toMatchObject({ title: 'Груз по накладной №WB-1 прибыл', body: 'Груз прибыл на склад.' });
  });
});
