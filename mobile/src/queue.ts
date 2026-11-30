/**
 * Офлайн-очередь точек (п. 4.3.4). Точка сохраняется на телефоне сразу после фиксации
 * и удаляется только после ответа сервера. Время фиксации остаётся исходным.
 * Модуль не зависит от React Native, хранилище и отправка передаются снаружи — так его можно тестировать.
 */
export interface QueuedPoint {
  clientUuid: string;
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
export type SendPoints = (points: QueuedPoint[]) => Promise<{ results: PointResult[]; tracking: boolean }>;

const KEY = 'reDriver.pointQueue.v1';
/** Не храним бесконечно: при недельном отсутствии связи это 14 точек, лимит с запасом */
const MAX_QUEUE = 200;

export async function readQueue(store: KeyValueStore): Promise<QueuedPoint[]> {
  try {
    const raw = await store.getItem(KEY);
    return raw ? (JSON.parse(raw) as QueuedPoint[]) : [];
  } catch {
    return [];
  }
}

export async function enqueuePoint(store: KeyValueStore, p: QueuedPoint): Promise<void> {
  const q = await readQueue(store);
  if (q.some((x) => x.clientUuid === p.clientUuid)) return;
  q.push(p);
  await store.setItem(KEY, JSON.stringify(q.slice(-MAX_QUEUE)));
}

/**
 * Отправляет очередь пачками. Принятые, дубликаты и отклонённые сервером (например, рейс уже закрыт) удаляются.
 * При сетевой ошибке очередь остаётся как есть до следующей попытки.
 */
export async function flushQueue(store: KeyValueStore, send: SendPoints): Promise<{ sent: number; rejected: PointResult[]; remaining: number; tracking: boolean | null }> {
  let queue = await readQueue(store);
  let sent = 0;
  const rejected: PointResult[] = [];
  let tracking: boolean | null = null;
  while (queue.length) {
    const batch = queue.slice(0, 50);
    let res;
    try {
      res = await send(batch);
    } catch {
      break;
    }
    tracking = res.tracking;
    const done = new Set(res.results.map((r) => r.clientUuid));
    for (const r of res.results) {
      if (r.status === 'rejected') rejected.push(r);
      else sent++;
    }
    // Свежая копия: пока шла отправка, в очередь могла добавиться новая точка
    const latest = await readQueue(store);
    queue = latest.filter((p) => !done.has(p.clientUuid));
    await store.setItem(KEY, JSON.stringify(queue));
    if (done.size === 0) break;
  }
  return { sent, rejected, remaining: queue.length, tracking };
}
