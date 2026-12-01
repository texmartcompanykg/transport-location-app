import type { DB } from './db.js';

export interface Zone {
  lat: number;
  lon: number;
  radiusKm: number;
}

export interface Checkpoint {
  id: number;
  route_code: string;
  seq: number;
  code: string;
  phrase: string;
  kind: 'city' | 'territory' | 'border' | 'destination';
  country: string | null;
  zones: Zone[];
  days_to_next: number | null;
  active: number;
}

/**
 * ЧЕРНОВИК справочника на утверждение заказчиком (маршрут Бишкек — Москва).
 * Сроки взяты со слов заказчика: до границы России 2 дня, по России до Москвы ~2 дня,
 * от Москвы до пункта назначения ~1 день. Координаты погранпереходов не заполнены:
 * их нужно указать после утверждения (без них чекпоинт «граница» выбирает логист вручную).
 */
export const DRAFT_ROUTE_BISHKEK_MOSCOW: Omit<Checkpoint, 'id' | 'active'>[] = [
  { route_code: 'BISHKEK-MOSCOW', seq: 10, code: 'KG_DEPART', phrase: 'Выехал из Бишкека', kind: 'city', country: null, zones: [{ lat: 42.8746, lon: 74.5698, radiusKm: 25 }], days_to_next: 0 },
  { route_code: 'BISHKEK-MOSCOW', seq: 20, code: 'KG_KZ_BORDER', phrase: 'На границе Кыргызстана с Казахстаном', kind: 'border', country: null, zones: [], days_to_next: 0 },
  { route_code: 'BISHKEK-MOSCOW', seq: 30, code: 'KZ_TERRITORY', phrase: 'На территории Казахстана', kind: 'territory', country: 'Казахстан', zones: [], days_to_next: 2 },
  { route_code: 'BISHKEK-MOSCOW', seq: 40, code: 'KZ_RU_BORDER', phrase: 'На границе Казахстана с Россией', kind: 'border', country: null, zones: [], days_to_next: 0 },
  { route_code: 'BISHKEK-MOSCOW', seq: 50, code: 'RU_TERRITORY', phrase: 'На территории России', kind: 'territory', country: 'Россия', zones: [], days_to_next: 2 },
  { route_code: 'BISHKEK-MOSCOW', seq: 60, code: 'MOSCOW', phrase: 'В Москве', kind: 'city', country: 'Россия', zones: [{ lat: 55.7558, lon: 37.6173, radiusKm: 40 }], days_to_next: 1 },
  { route_code: 'BISHKEK-MOSCOW', seq: 70, code: 'DESTINATION', phrase: 'В пункте назначения', kind: 'destination', country: null, zones: [], days_to_next: null },
];

export function seedDraftCheckpoints(db: DB): void {
  const exists = db.prepare('SELECT 1 FROM checkpoints LIMIT 1').get();
  if (exists) return;
  const ins = db.prepare(
    'INSERT INTO checkpoints (route_code, seq, code, phrase, kind, country, zones, days_to_next) VALUES (?,?,?,?,?,?,?,?)',
  );
  db.transaction(() => {
    for (const c of DRAFT_ROUTE_BISHKEK_MOSCOW) {
      ins.run(c.route_code, c.seq, c.code, c.phrase, c.kind, c.country, JSON.stringify(c.zones), c.days_to_next);
    }
  })();
}

function parse(row: any): Checkpoint {
  return { ...row, zones: JSON.parse(row.zones ?? '[]') };
}

export function listCheckpoints(db: DB, routeCode?: string, onlyActive = false): Checkpoint[] {
  const where: string[] = [];
  const args: unknown[] = [];
  if (routeCode) { where.push('route_code = ?'); args.push(routeCode); }
  if (onlyActive) where.push('active = 1');
  const sql = `SELECT * FROM checkpoints ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY route_code, seq`;
  return db.prepare(sql).all(...args).map(parse);
}

export function getCheckpoint(db: DB, id: number | null | undefined): Checkpoint | null {
  if (!id) return null;
  const row = db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id);
  return row ? parse(row) : null;
}

export function haversineKm(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const r = (d: number) => (d * Math.PI) / 180;
  const dLat = r(bLat - aLat);
  const dLon = r(bLon - aLon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/**
 * Подсказка логисту: какой чекпоинт прошла машина.
 * 1) точка внутри зоны чекпоинта (город, погранпереход) — он;
 * 2) иначе «территория» страны, которую вернул геокодер;
 * назад по маршруту не откатываемся (seq не меньше последнего подтверждённого).
 */
export function suggestCheckpoint(
  list: Checkpoint[],
  point: { lat: number; lon: number; country: string | null },
  currentSeq: number,
): Checkpoint | null {
  const ahead = list.filter((c) => c.active && c.seq >= currentSeq);
  const inZone = ahead.find((c) => c.zones.some((z) => haversineKm(point.lat, point.lon, z.lat, z.lon) <= z.radiusKm));
  if (inZone) return inZone;
  if (point.country) {
    const territory = ahead.find((c) => c.kind === 'territory' && c.country === point.country);
    if (territory) return territory;
  }
  return null;
}

/**
 * Следующий «узловой» чекпоинт (граница, город, пункт назначения) и плановое время его прохождения.
 * Территории пропускаем, их сроки суммируем. `enteredAt` — когда машина впервые подтверждена на текущем чекпоинте.
 */
export function nextCheckpointEta(
  list: Checkpoint[],
  current: Checkpoint,
  enteredAt: Date,
): { checkpoint: Checkpoint; expectedAt: Date | null } | null {
  const ordered = list.filter((c) => c.active).sort((a, b) => a.seq - b.seq);
  const idx = ordered.findIndex((c) => c.id === current.id);
  if (idx < 0) return null;
  let days = 0;
  let known = true;
  for (let i = idx; i < ordered.length - 1; i++) {
    const d = ordered[i].days_to_next;
    if (d === null) known = false;
    else days += d;
    const next = ordered[i + 1];
    if (next.kind !== 'territory') {
      return { checkpoint: next, expectedAt: known && days > 0 ? new Date(enteredAt.getTime() + days * 86400_000) : null };
    }
  }
  return null;
}

/**
 * Сколько дней по нормативу от текущего чекпоинта до пункта назначения: сумма «дней до следующего»
 * по всем оставшимся чекпоинтам. null, если для какого-то участка норматив не задан.
 */
export function daysToDestination(list: Checkpoint[], current: Checkpoint): number | null {
  const ordered = list.filter((c) => c.active).sort((a, b) => a.seq - b.seq);
  const idx = ordered.findIndex((c) => c.id === current.id);
  if (idx < 0) return null;
  let days = 0;
  for (let i = idx; i < ordered.length - 1; i++) {
    const d = ordered[i].days_to_next;
    if (d === null) return null;
    days += d;
  }
  return days;
}
