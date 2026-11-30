import { describe, expect, it } from 'vitest';
import { dueSlot, nextSlot, formatBishkek } from '../src/slots';
import { enqueuePoint, flushQueue, readQueue, type KeyValueStore, type QueuedPoint } from '../src/queue';

class MemStore implements KeyValueStore {
  m = new Map<string, string>();
  async getItem(k: string) { return this.m.get(k) ?? null; }
  async setItem(k: string, v: string) { this.m.set(k, v); }
}
const pt = (id: string, recordedAt = '2026-11-30T04:00:00.000Z'): QueuedPoint => ({ clientUuid: id, tripId: 1, lat: 43, lon: 75, accuracy: 10, recordedAt, battery: 50 });

describe('расписание', () => {
  it('срез наступает в 10:00 Бишкека в любом часовом поясе телефона', () => {
    expect(dueSlot(new Date('2026-11-30T04:03:00Z'), null)?.toISOString()).toBe('2026-11-30T04:00:00.000Z');
    expect(dueSlot(new Date('2026-11-30T03:59:00Z'), null)).toBeNull();
    expect(dueSlot(new Date('2026-11-30T04:28:00Z'), null)).toBeNull(); // поздно: окно 30 мин, 5 мин запаса
  });
  it('по одному срезу точка снимается один раз', () => {
    expect(dueSlot(new Date('2026-11-30T04:10:00Z'), '2026-11-30T04:00:00.000Z')).toBeNull();
    expect(dueSlot(new Date('2026-11-30T16:10:00Z'), '2026-11-30T04:00:00.000Z')?.toISOString()).toBe('2026-11-30T16:00:00.000Z');
  });
  it('следующая отправка и формат', () => {
    expect(formatBishkek(nextSlot(new Date('2026-11-30T10:00:00Z')))).toBe('30.11.2026, 22:00');
  });
});

describe('офлайн-очередь', () => {
  it('без связи точки копятся и уходят позже с исходным временем', async () => {
    const store = new MemStore();
    await enqueuePoint(store, pt('a', '2026-11-30T04:00:00.000Z'));
    await enqueuePoint(store, pt('b', '2026-11-30T16:00:00.000Z'));
    await enqueuePoint(store, pt('a'));
    let r = await flushQueue(store, async () => { throw new Error('Network request failed'); });
    expect(r.remaining).toBe(2);

    const sent: QueuedPoint[] = [];
    r = await flushQueue(store, async (ps) => {
      sent.push(...ps);
      return { tracking: true, results: ps.map((p) => ({ clientUuid: p.clientUuid, status: 'accepted' as const })) };
    });
    expect(r).toMatchObject({ sent: 2, remaining: 0, tracking: true });
    expect(sent.map((p) => p.recordedAt)).toEqual(['2026-11-30T04:00:00.000Z', '2026-11-30T16:00:00.000Z']);
  });
  it('отклонённые сервером точки не отправляются повторно', async () => {
    const store = new MemStore();
    await enqueuePoint(store, pt('x'));
    const r = await flushQueue(store, async (ps) => ({ tracking: false, results: ps.map((p) => ({ clientUuid: p.clientUuid, status: 'rejected' as const, error: 'NO_ACTIVE_TRIP' })) }));
    expect(r).toMatchObject({ sent: 0, remaining: 0, tracking: false });
    expect(await readQueue(store)).toEqual([]);
  });
});
