/**
 * Офлайн-очередь точек (п. 4.3.4). Точка сохраняется на телефоне сразу после фиксации
 * и удаляется только после ответа сервера. Время фиксации остаётся исходным.
 * Модуль не зависит от React Native, хранилище и отправка передаются снаружи — так его можно тестировать.
 */
export interface QueuedPoint {
  clientUuid: string;
  speed?: number | null;
  tripId: number;
  lat: number;
  lon: number;
  accuracy: number | null;
  recordedAt: string;
  battery: number | null;
}

export interface KeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export type PointResult = { clientUuid: string; status: 'accepted' | 'duplicate' | 'rejected'; error?: string };
export type SendPoints = (points: QueuedPoint[]) => Promise<{ results: PointResult[]; tracking: boolean; intervalMinutes?: number }>;

export interface QueueOptions {
  key: string;
  max: number;
}

/** Точки срезов 10:00/22:00: при недельном отсутствии связи это 14 точек, лимит с запасом */
export const SLOT_QUEUE: QueueOptions = { key: 'reDriver.pointQueue.v1', max: 200 };
/** Живой трек: при интервале 5 минут 3000 точек — это около 10 суток без связи */
export const TRACK_QUEUE: QueueOptions = { key: 'reDriver.trackQueue.v1', max: 3000 };

export async function readQueue(store: KeyValueStore, q: QueueOptions = SLOT_QUEUE): Promise<QueuedPoint[]> {
  try {
    const raw = await store.getItem(q.key);
    return raw ? (JSON.parse(raw) as QueuedPoint[]) : [];
  } catch {
    return [];
  }
}

export async function enqueuePoint(store: KeyValueStore, p: QueuedPoint, opts: QueueOptions = SLOT_QUEUE): Promise<void> {
  await enqueuePoints(store, [p], opts);
}

export async function enqueuePoints(store: KeyValueStore, ps: QueuedPoint[], opts: QueueOptions = SLOT_QUEUE): Promise<void> {
  const q = await readQueue(store, opts);
  const known = new Set(q.map((x) => x.clientUuid));
  for (const p of ps) if (!known.has(p.clientUuid)) q.push(p);
  await store.setItem(opts.key, JSON.stringify(q.slice(-opts.max)));
}

/**
 * Отправляет очередь пачками. Принятые, дубликаты и отклонённые сервером (например, рейс уже закрыт) удаляются.
 * При сетевой ошибке очередь остаётся как есть до следующей попытки.
 */
export async function flushQueue(
  store: KeyValueStore,
  send: SendPoints,
  opts: QueueOptions = SLOT_QUEUE,
  batchSize = 50,
): Promise<{ sent: number; rejected: PointResult[]; remaining: number; tracking: boolean | null; intervalMinutes: number | null }> {
  let queue = await readQueue(store, opts);
  let sent = 0;
  const rejected: PointResult[] = [];
  let tracking: boolean | null = null;
  let intervalMinutes: number | null = null;
  while (queue.length) {
    const batch = queue.slice(0, batchSize);
    let res;
    try {
      res = await send(batch);
    } catch {
      break;
    }
    tracking = res.tracking;
    intervalMinutes = res.intervalMinutes ?? intervalMinutes;
    const done = new Set(res.results.map((r) => r.clientUuid));
    for (const r of res.results) {
      if (r.status === 'rejected') rejected.push(r);
      else sent++;
    }
    // Свежая копия: пока шла отправка, в очередь могла добавиться новая точка
    const latest = await readQueue(store, opts);
    queue = latest.filter((p) => !done.has(p.clientUuid));
    await store.setItem(opts.key, JSON.stringify(queue));
    if (done.size === 0) break;
  }
  return { sent, rejected, remaining: queue.length, tracking, intervalMinutes };
}
