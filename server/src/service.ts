import type { DB } from './db.js';
import type { Config } from './config.js';
import type { Geocoder } from './geocoder.js';
import { enqueue, type ClientNotifyMessage } from './integrations.js';
import { daysToDestination, getCheckpoint, listCheckpoints, nextCheckpointEta, suggestCheckpoint, type Checkpoint } from './checkpoints.js';
import { formatBishkek, slotForRecordedAt } from './slots.js';
import { hashPassword } from './auth.js';

export interface Settings {
  /** Отправлять живой трек логисту */
  trackingEnabled: boolean;
  /** Интервал отправки трека, минут (по решению заказчика — 5) */
  trackingIntervalMinutes: number;
  /** Через сколько минут без трека логист получает уведомление «Нет связи с машиной» */
  noSignalAlertMinutes: number;
}

export const DEFAULT_SETTINGS: Settings = { trackingEnabled: true, trackingIntervalMinutes: 5, noSignalAlertMinutes: 60 };

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export const ACTIVE_TRIP_STATUSES = ['planned', 'in_transit'] as const;
export type TripStatus = 'planned' | 'in_transit' | 'arrived' | 'completed' | 'cancelled';

export interface TripRow {
  id: number;
  external_id: string | null;
  number: string;
  route: string;
  departure_date: string | null;
  vehicle: string | null;
  route_code: string | null;
  current_checkpoint_id: number | null;
  eta_auto: string | null;
  eta_manual: string | null;
  eta_manual_reason: string | null;
  eta_notified: string | null;
  status: TripStatus;
  driver_id: number | null;
  driver_assigned_at: string | null;
  closed_at: string | null;
  created_at: string;
}

export interface PointRow {
  id: number;
  client_uuid: string;
  trip_id: number;
  driver_id: number;
  slot_at: string | null;
  lat: number;
  lon: number;
  accuracy_m: number | null;
  recorded_at: string;
  received_at: string;
  battery_pct: number | null;
  address_auto: string | null;
  address_text: string | null;
  geocode_attempts: number;
  suggested_checkpoint_id: number | null;
  checkpoint_id: number | null;
  status: 'pending' | 'confirmed' | 'rejected';
  confirmed_by: string | null;
  confirmed_at: string | null;
}

export interface IncomingPoint {
  clientUuid: string;
  tripId?: number;
  lat: number;
  lon: number;
  accuracy?: number | null;
  recordedAt: string;
  battery?: number | null;
}

/**
 * Вся бизнес-логика: рейсы и привязка водителей, приём точек, подтверждение логистом,
 * данные для клиента (местоположение в 1С не отправляется). Время передаётся снаружи (`now`), чтобы его можно было подменить в тестах.
 */
export class Service {
  constructor(
    public db: DB,
    public cfg: Config,
    private geocoder: Geocoder,
    public now: () => Date = () => new Date(),
  ) {}

  // ---------- Водители ----------

  createDriver(input: { phone: string; fullName: string; password: string; externalId?: string | null; role?: 'sprinter' | 'international' }) {
    const phone = normalizePhone(input.phone);
    try {
      const r = this.db
        .prepare('INSERT INTO drivers (external_id, phone, full_name, role, password_hash, created_at) VALUES (?,?,?,?,?,?)')
        .run(input.externalId ?? null, phone, input.fullName, input.role ?? 'international', hashPassword(input.password), this.now().toISOString());
      return this.getDriver(Number(r.lastInsertRowid));
    } catch (e) {
      if (String(e).includes('UNIQUE')) throw new AppError(409, 'DRIVER_EXISTS', 'Водитель с таким телефоном или кодом 1С уже есть');
      throw e;
    }
  }

  getDriver(id: number) {
    return this.db
      .prepare('SELECT id, external_id, phone, full_name, role, active, location_permission, location_services_enabled, location_status_at, push_token IS NOT NULL AS has_push FROM drivers WHERE id = ?')
      .get(id) as any;
  }

  findDriver(ref: { driverId?: number; phone?: string; externalId?: string }) {
    let row: any;
    if (ref.driverId) row = this.db.prepare('SELECT id FROM drivers WHERE id = ?').get(ref.driverId);
    else if (ref.externalId) row = this.db.prepare('SELECT id FROM drivers WHERE external_id = ?').get(ref.externalId);
    else if (ref.phone) row = this.db.prepare('SELECT id FROM drivers WHERE phone = ?').get(normalizePhone(ref.phone));
    if (!row) throw new AppError(404, 'DRIVER_NOT_FOUND', 'Водитель не найден');
    return row.id as number;
  }

  listDrivers() {
    return this.db
      .prepare(`SELECT d.id, d.external_id, d.phone, d.full_name, d.role, d.active, d.location_permission, d.location_services_enabled,
                d.location_status_at, t.id AS trip_id, t.number AS trip_number
                FROM drivers d LEFT JOIN trips t ON t.driver_id = d.id AND t.status IN ('planned','in_transit')
                ORDER BY d.full_name`)
      .all();
  }

  setDriverPassword(id: number, password: string) {
    this.db.prepare('UPDATE drivers SET password_hash = ? WHERE id = ?').run(hashPassword(password), id);
    this.db.prepare("DELETE FROM sessions WHERE kind = 'driver' AND subject_id = ?").run(id);
  }

  setDriverPushToken(driverId: number, token: string | null, platform: string | null) {
    this.db.prepare('UPDATE drivers SET push_token = ?, push_platform = ? WHERE id = ?').run(token, platform, driverId);
  }

  /** Активный рейс водителя (п. 4.1.2) */
  activeTripForDriver(driverId: number): TripRow | null {
    return (this.db.prepare("SELECT * FROM trips WHERE driver_id = ? AND status IN ('planned','in_transit')").get(driverId) as TripRow) ?? null;
  }

  /**
   * Состояние геолокации на телефоне (п. 4.1.4). Если выключена или нет разрешения «Всегда» —
   * открываем уведомление логисту; когда всё снова в порядке — закрываем его.
   */
  reportLocationStatus(driverId: number, status: { permission: 'always' | 'when_in_use' | 'denied' | 'unknown'; servicesEnabled: boolean }) {
    const now = this.now().toISOString();
    this.db
      .prepare('UPDATE drivers SET location_permission = ?, location_services_enabled = ?, location_status_at = ? WHERE id = ?')
      .run(status.permission, status.servicesEnabled ? 1 : 0, now, driverId);
    const trip = this.activeTripForDriver(driverId);
    const ok = status.servicesEnabled && status.permission === 'always';
    const open = this.db
      .prepare("SELECT id FROM alerts WHERE type = 'location_disabled' AND driver_id = ? AND resolved_at IS NULL")
      .get(driverId) as { id: number } | undefined;
    if (!ok && trip && !open) {
      const details = !status.servicesEnabled ? 'Геолокация выключена на телефоне' : status.permission === 'when_in_use' ? 'Разрешение только «При использовании», нужно «Всегда»' : 'Нет разрешения на геолокацию';
      this.db.prepare("INSERT INTO alerts (type, trip_id, driver_id, details, created_at) VALUES ('location_disabled',?,?,?,?)").run(trip.id, driverId, details, now);
    } else if (ok && open) {
      this.db.prepare('UPDATE alerts SET resolved_at = ? WHERE id = ?').run(now, open.id);
    }
    return { ok, alertOpen: !ok && !!trip };
  }

  // ---------- Рейсы ----------

  /** Создать/обновить рейс из 1С или админ-панели вместе со списком накладных */
  upsertTrip(input: {
    externalId?: string | null;
    number: string;
    route: string;
    departureDate?: string | null;
    vehicle?: string | null;
    routeCode?: string | null;
    waybills?: { number: string; clientId?: string | null }[];
  }): TripRow {
    const now = this.now().toISOString();
    return this.db.transaction(() => {
      let trip = input.externalId ? (this.db.prepare('SELECT * FROM trips WHERE external_id = ?').get(input.externalId) as TripRow | undefined) : undefined;
      if (trip) {
        this.db
          .prepare('UPDATE trips SET number = ?, route = ?, departure_date = ?, vehicle = ?, route_code = COALESCE(?, route_code) WHERE id = ?')
          .run(input.number, input.route, input.departureDate ?? null, input.vehicle ?? null, input.routeCode ?? null, trip.id);
      } else {
        const r = this.db
          .prepare('INSERT INTO trips (external_id, number, route, departure_date, vehicle, route_code, created_at) VALUES (?,?,?,?,?,?,?)')
          .run(input.externalId ?? null, input.number, input.route, input.departureDate ?? null, input.vehicle ?? null, input.routeCode ?? 'BISHKEK-MOSCOW', now);
        trip = { id: Number(r.lastInsertRowid) } as TripRow;
      }
      if (input.waybills) {
        const up = this.db.prepare(
          'INSERT INTO waybills (number, trip_id, client_id) VALUES (?,?,?) ON CONFLICT(number) DO UPDATE SET trip_id = excluded.trip_id, client_id = COALESCE(excluded.client_id, waybills.client_id)',
        );
        for (const w of input.waybills) up.run(w.number, trip.id, w.clientId ?? null);
      }
      return this.getTrip(trip.id);
    })();
  }

  getTrip(id: number): TripRow {
    const t = this.db.prepare('SELECT * FROM trips WHERE id = ?').get(id) as TripRow | undefined;
    if (!t) throw new AppError(404, 'TRIP_NOT_FOUND', 'Рейс не найден');
    return t;
  }

  tripByExternalId(externalId: string): TripRow {
    const t = this.db.prepare('SELECT * FROM trips WHERE external_id = ?').get(externalId) as TripRow | undefined;
    if (!t) throw new AppError(404, 'TRIP_NOT_FOUND', 'Рейс не найден');
    return t;
  }

  listTrips(filter: { active?: boolean } = {}) {
    const where = filter.active ? "WHERE t.status IN ('planned','in_transit')" : '';
    return this.db
      .prepare(`SELECT t.*, d.full_name AS driver_name, d.phone AS driver_phone, c.phrase AS current_checkpoint,
                (SELECT COUNT(*) FROM waybills w WHERE w.trip_id = t.id) AS waybill_count,
                (SELECT MAX(recorded_at) FROM location_points p WHERE p.trip_id = t.id) AS last_point_at
                FROM trips t LEFT JOIN drivers d ON d.id = t.driver_id LEFT JOIN checkpoints c ON c.id = t.current_checkpoint_id
                ${where} ORDER BY t.status IN ('planned','in_transit') DESC, t.departure_date DESC, t.id DESC LIMIT 500`)
      .all();
  }

  tripWaybills(tripId: number): { number: string; client_id: string | null }[] {
    return this.db.prepare('SELECT number, client_id FROM waybills WHERE trip_id = ? ORDER BY number').all(tripId) as any;
  }

  /**
   * Привязка водителя к рейсу при выезде (п. 4.2.1) и замена в пути (п. 4.2.4).
   * С момента привязки начинается передача координат.
   */
  assignDriver(tripId: number, driverId: number, by: string, reason?: string): TripRow {
    const now = this.now().toISOString();
    return this.db.transaction(() => {
      const trip = this.getTrip(tripId);
      if (!ACTIVE_TRIP_STATUSES.includes(trip.status as any)) throw new AppError(409, 'TRIP_CLOSED', 'Рейс закрыт');
      const driver = this.db.prepare('SELECT id, role, active FROM drivers WHERE id = ?').get(driverId) as any;
      if (!driver || !driver.active) throw new AppError(404, 'DRIVER_NOT_FOUND', 'Водитель не найден');
      if (driver.role !== 'international') throw new AppError(400, 'DRIVER_NOT_INTERNATIONAL', 'Водитель не отмечен как международник');
      if (trip.driver_id === driverId) return trip;
      const other = this.activeTripForDriver(driverId);
      if (other) throw new AppError(409, 'DRIVER_BUSY', `Водитель уже привязан к активному рейсу ${other.number}`);
      if (trip.driver_id) this.closeAssignment(trip.id, trip.driver_id, now, reason ?? 'Замена водителя');
      this.db
        .prepare("UPDATE trips SET driver_id = ?, driver_assigned_at = ?, status = CASE WHEN status = 'planned' THEN 'in_transit' ELSE status END WHERE id = ?")
        .run(driverId, now, tripId);
      this.db.prepare('INSERT INTO trip_driver_history (trip_id, driver_id, assigned_at, assigned_by, reason) VALUES (?,?,?,?,?)').run(tripId, driverId, now, by, reason ?? null);
      return this.getTrip(tripId);
    })();
  }

  unassignDriver(tripId: number, by: string, reason?: string): TripRow {
    const now = this.now().toISOString();
    return this.db.transaction(() => {
      const trip = this.getTrip(tripId);
      if (trip.driver_id) {
        this.closeAssignment(trip.id, trip.driver_id, now, reason ?? `Отвязан: ${by}`);
        this.db.prepare('UPDATE trips SET driver_id = NULL, driver_assigned_at = NULL WHERE id = ?').run(tripId);
      }
      return this.getTrip(tripId);
    })();
  }

  private closeAssignment(tripId: number, driverId: number, now: string, reason: string) {
    this.db
      .prepare('UPDATE trip_driver_history SET unassigned_at = ?, reason = COALESCE(reason, ?) WHERE trip_id = ? AND driver_id = ? AND unassigned_at IS NULL')
      .run(now, reason, tripId, driverId);
    this.db
      .prepare("UPDATE alerts SET resolved_at = ? WHERE type = 'location_disabled' AND driver_id = ? AND trip_id = ? AND resolved_at IS NULL")
      .run(now, driverId, tripId);
  }

  /** Статус рейса. «Прибыл» / «Завершён» / «Отменён» закрывают рейс: передача прекращается, водитель отвязывается (п. 4.2.2) */
  setTripStatus(tripId: number, status: TripStatus, by: string): TripRow {
    const now = this.now().toISOString();
    return this.db.transaction(() => {
      const trip = this.getTrip(tripId);
      const closing = !ACTIVE_TRIP_STATUSES.includes(status as any);
      if (closing && trip.driver_id) {
        this.closeAssignment(trip.id, trip.driver_id, now, `Рейс закрыт (${status})`);
      }
      this.db
        .prepare('UPDATE trips SET status = ?, closed_at = ?, driver_id = CASE WHEN ? THEN NULL ELSE driver_id END WHERE id = ?')
        .run(status, closing ? (trip.closed_at ?? now) : null, closing ? 1 : 0, tripId);
      const arrivedNow = (status === 'arrived' || status === 'completed') && trip.status !== 'arrived' && trip.status !== 'completed';
      if (arrivedNow) this.notifyClients(this.getTrip(tripId), 'arrived', null);
      return this.getTrip(tripId);
    })();
  }

  driverHistory(tripId: number) {
    return this.db
      .prepare('SELECT h.*, d.full_name, d.phone FROM trip_driver_history h JOIN drivers d ON d.id = h.driver_id WHERE h.trip_id = ? ORDER BY h.assigned_at')
      .all(tripId);
  }

  // ---------- Приём точек ----------

  /**
   * Приём точки от приложения водителя (п. 4.3). Точка из офлайн-очереди приходит позже,
   * но с исходным временем фиксации; относится к тому рейсу, к которому водитель был привязан в момент фиксации.
   */
  ingestPoint(driverId: number, p: IncomingPoint): { point: PointRow; duplicate: boolean } {
    const now = this.now();
    const recordedAt = new Date(p.recordedAt);
    if (Number.isNaN(recordedAt.getTime())) throw new AppError(400, 'BAD_TIME', 'Неверное время фиксации');
    if (recordedAt.getTime() > now.getTime() + 5 * 60_000) throw new AppError(400, 'TIME_IN_FUTURE', 'Время фиксации в будущем');

    const existing = this.db.prepare('SELECT * FROM location_points WHERE client_uuid = ?').get(p.clientUuid) as PointRow | undefined;
    if (existing) return { point: existing, duplicate: true };

    const tripId = this.tripForRecordedAt(driverId, recordedAt, p.tripId);
    if (!tripId) throw new AppError(409, 'NO_ACTIVE_TRIP', 'Водитель не привязан к рейсу — координаты не принимаются');

    const slot = slotForRecordedAt(recordedAt, this.cfg.slotHoursBishkek, this.cfg.noDataAfterMinutes);
    if (slot) {
      const same = this.db.prepare('SELECT * FROM location_points WHERE trip_id = ? AND slot_at = ?').get(tripId, slot.toISOString()) as PointRow | undefined;
      if (same) return { point: same, duplicate: true };
    }

    const r = this.db
      .prepare(`INSERT INTO location_points (client_uuid, trip_id, driver_id, slot_at, lat, lon, accuracy_m, recorded_at, received_at, battery_pct)
                VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(p.clientUuid, tripId, driverId, slot?.toISOString() ?? null, p.lat, p.lon, p.accuracy ?? null, recordedAt.toISOString(), now.toISOString(), p.battery ?? null);
    if (slot) {
      // Точка пришла (возможно, с опозданием из-за отсутствия связи) — снимаем отметку «Нет данных»
      this.db.prepare("UPDATE alerts SET resolved_at = ? WHERE type = 'no_data' AND trip_id = ? AND slot_at = ? AND resolved_at IS NULL").run(now.toISOString(), tripId, slot.toISOString());
    }
    return { point: this.getPoint(Number(r.lastInsertRowid)), duplicate: false };
  }

  private tripForRecordedAt(driverId: number, recordedAt: Date, hintTripId?: number): number | null {
    const at = recordedAt.toISOString();
    const rows = this.db
      .prepare(`SELECT h.trip_id FROM trip_driver_history h JOIN trips t ON t.id = h.trip_id
                WHERE h.driver_id = ? AND h.assigned_at <= ? AND (h.unassigned_at IS NULL OR h.unassigned_at >= ?)
                ORDER BY h.assigned_at DESC`)
      .all(driverId, at, at) as { trip_id: number }[];
    if (hintTripId) return rows.some((r) => r.trip_id === hintTripId) ? hintTripId : null;
    return rows[0]?.trip_id ?? null;
  }

  getPoint(id: number): PointRow {
    const p = this.db.prepare('SELECT * FROM location_points WHERE id = ?').get(id) as PointRow | undefined;
    if (!p) throw new AppError(404, 'POINT_NOT_FOUND', 'Точка не найдена');
    return p;
  }

  /** Геокодирование и подсказка чекпоинта. Вызывается сразу после приёма и повторяется воркером при сбое. */
  async geocodePoint(id: number): Promise<void> {
    const p = this.getPoint(id);
    if (p.address_auto) return;
    this.db.prepare('UPDATE location_points SET geocode_attempts = geocode_attempts + 1 WHERE id = ?').run(id);
    let geo: Awaited<ReturnType<Geocoder['reverse']>> = null;
    try {
      geo = await this.geocoder.reverse(p.lat, p.lon);
    } catch {
      geo = null;
    }
    const trip = this.getTrip(p.trip_id);
    const list = listCheckpoints(this.db, trip.route_code ?? undefined, true);
    const currentSeq = getCheckpoint(this.db, trip.current_checkpoint_id)?.seq ?? 0;
    const suggested = suggestCheckpoint(list, { lat: p.lat, lon: p.lon, country: geo?.country ?? null }, currentSeq);
    this.db
      .prepare(`UPDATE location_points SET address_auto = COALESCE(?, address_auto), suggested_checkpoint_id = COALESCE(?, suggested_checkpoint_id),
                address_text = COALESCE(address_text, ?) WHERE id = ? AND status = 'pending'`)
      .run(geo?.text ?? null, suggested?.id ?? null, suggested?.phrase ?? null, id);
  }

  // ---------- Живой трек для логиста ----------

  getSettings(): Settings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
    const m = Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
    return { ...DEFAULT_SETTINGS, ...m };
  }

  updateSettings(patch: Partial<Settings>): Settings {
    const up = this.db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    this.db.transaction(() => {
      for (const [k, v] of Object.entries(patch)) if (k in DEFAULT_SETTINGS && v !== undefined) up.run(k, JSON.stringify(v));
    })();
    return this.getSettings();
  }

  /**
   * Приём точек трека (каждые N минут, автоматически). Точка трека, попавшая в окно среза 10:00/22:00,
   * сама становится точкой среза, если отдельная ещё не пришла, — так срез не теряется.
   * Возвращает id созданных точек срезов, чтобы их геокодировать.
   */
  ingestTrack(driverId: number, points: (IncomingPoint & { speed?: number | null })[]): { results: { clientUuid: string; status: 'accepted' | 'duplicate' | 'rejected'; error?: string }[]; slotPointIds: number[] } {
    const now = this.now();
    const results: { clientUuid: string; status: 'accepted' | 'duplicate' | 'rejected'; error?: string }[] = [];
    const slotPointIds: number[] = [];
    const insert = this.db.prepare(`INSERT OR IGNORE INTO track_points (client_uuid, trip_id, driver_id, lat, lon, accuracy_m, speed_kmh, recorded_at, received_at, battery_pct)
                                    VALUES (?,?,?,?,?,?,?,?,?,?)`);
    this.db.transaction(() => {
      for (const p of points) {
        const recordedAt = new Date(p.recordedAt);
        if (Number.isNaN(recordedAt.getTime()) || recordedAt.getTime() > now.getTime() + 5 * 60_000) {
          results.push({ clientUuid: p.clientUuid, status: 'rejected', error: 'BAD_TIME' });
          continue;
        }
        const tripId = this.tripForRecordedAt(driverId, recordedAt, p.tripId);
        if (!tripId) {
          results.push({ clientUuid: p.clientUuid, status: 'rejected', error: 'NO_ACTIVE_TRIP' });
          continue;
        }
        const r = insert.run(p.clientUuid, tripId, driverId, p.lat, p.lon, p.accuracy ?? null, p.speed ?? null, recordedAt.toISOString(), now.toISOString(), p.battery ?? null);
        results.push({ clientUuid: p.clientUuid, status: r.changes ? 'accepted' : 'duplicate' });
        if (!r.changes) continue;
        this.db.prepare("UPDATE alerts SET resolved_at = ? WHERE type = 'no_signal' AND trip_id = ? AND resolved_at IS NULL").run(now.toISOString(), tripId);
        const slot = slotForRecordedAt(recordedAt, this.cfg.slotHoursBishkek, this.cfg.noDataAfterMinutes);
        if (slot) {
          try {
            const res = this.ingestPoint(driverId, { ...p, clientUuid: `track:${p.clientUuid}`, tripId });
            if (!res.duplicate) slotPointIds.push(res.point.id);
          } catch {
            /* точка среза необязательна */
          }
        }
      }
    })();
    return { results, slotPointIds };
  }

  /** Машины онлайн: активные рейсы с последней точкой трека */
  liveTrips() {
    return this.db
      .prepare(`SELECT t.id AS trip_id, t.number, t.route, t.vehicle, d.id AS driver_id, d.full_name AS driver_name, d.phone AS driver_phone,
                d.location_permission, d.location_services_enabled, c.phrase AS current_checkpoint,
                tp.lat, tp.lon, tp.accuracy_m, tp.speed_kmh, tp.recorded_at, tp.battery_pct
                FROM trips t JOIN drivers d ON d.id = t.driver_id
                LEFT JOIN checkpoints c ON c.id = t.current_checkpoint_id
                LEFT JOIN track_points tp ON tp.id = (SELECT id FROM track_points WHERE trip_id = t.id ORDER BY recorded_at DESC LIMIT 1)
                WHERE t.status IN ('planned','in_transit')
                ORDER BY t.number`)
      .all();
  }

  tripTrack(tripId: number, from?: string, to?: string) {
    return this.db
      .prepare(`SELECT lat, lon, accuracy_m, speed_kmh, recorded_at, battery_pct FROM track_points
                WHERE trip_id = ? AND recorded_at >= ? AND recorded_at <= ? ORDER BY recorded_at LIMIT 20000`)
      .all(tripId, from ?? '0000', to ?? '9999');
  }

  // ---------- Подтверждение логистом ----------

  listPoints(f: { status?: string; slotAt?: string; tripId?: number; limit?: number }) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (f.status) { where.push('p.status = ?'); args.push(f.status); }
    if (f.slotAt) { where.push('p.slot_at = ?'); args.push(f.slotAt); }
    if (f.tripId) { where.push('p.trip_id = ?'); args.push(f.tripId); }
    return this.db
      .prepare(`SELECT p.*, t.number AS trip_number, t.route, t.vehicle, t.route_code, d.full_name AS driver_name, d.phone AS driver_phone,
                sc.phrase AS suggested_checkpoint, c.phrase AS checkpoint
                FROM location_points p JOIN trips t ON t.id = p.trip_id JOIN drivers d ON d.id = p.driver_id
                LEFT JOIN checkpoints sc ON sc.id = p.suggested_checkpoint_id LEFT JOIN checkpoints c ON c.id = p.checkpoint_id
                ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                ORDER BY p.recorded_at DESC LIMIT ?`)
      .all(...args, Math.min(f.limit ?? 200, 1000));
  }

  /**
   * Подтверждение точки (п. 4.4). Логист выбирает чекпоинт (по умолчанию — подсказка) и может поправить текст.
   * После подтверждения местоположение сразу видно клиенту под всеми накладными рейса, клиенты получают push.
   */
  confirmPoint(id: number, by: string, edit: { checkpointId?: number | null; text?: string | null } = {}): PointRow {
    const now = this.now();
    return this.db.transaction(() => {
      const p = this.getPoint(id);
      if (p.status === 'confirmed') return p;
      if (p.status === 'rejected') throw new AppError(409, 'POINT_REJECTED', 'Точка отклонена');
      const trip = this.getTrip(p.trip_id);
      const checkpointId = edit.checkpointId === undefined ? p.suggested_checkpoint_id : edit.checkpointId;
      const cp = getCheckpoint(this.db, checkpointId);
      if (checkpointId && (!cp || (trip.route_code && cp.route_code !== trip.route_code))) {
        throw new AppError(400, 'BAD_CHECKPOINT', 'Чекпоинт не относится к маршруту рейса');
      }
      // Приоритет текста: ручная правка логиста → фраза выбранного чекпоинта → подсказка → адрес геокодера
      const text =
        (edit.text ?? '').trim() || (edit.checkpointId !== undefined ? cp?.phrase : p.address_text) || cp?.phrase || p.address_auto;
      if (!text) throw new AppError(400, 'TEXT_REQUIRED', 'Укажите чекпоинт или текст местоположения');

      this.db
        .prepare("UPDATE location_points SET status = 'confirmed', checkpoint_id = ?, address_text = ?, confirmed_by = ?, confirmed_at = ? WHERE id = ?")
        .run(cp?.id ?? null, text, by, now.toISOString(), id);

      const current = getCheckpoint(this.db, trip.current_checkpoint_id);
      const advanced = !!cp && (!current || cp.seq > current.seq);
      if (cp && (!current || cp.seq >= current.seq)) {
        this.db.prepare('UPDATE trips SET current_checkpoint_id = ? WHERE id = ?').run(cp.id, trip.id);
      }
      const point = this.getPoint(id);
      // Push клиенту — только когда груз прошёл новый чекпоинт, а не на каждую точку
      if (advanced) {
        this.recalcEta(trip.id);
        const updated = this.getTrip(trip.id);
        this.notifyClients(updated, this.isDelayed(updated) ? 'delay' : 'checkpoint_passed', point.address_text);
      }
      return point;
    })();
  }

  /** Массовое подтверждение среза 10:00 или 22:00 (п. 4.4.4). Точки без чекпоинта и текста пропускаются. */
  confirmSlot(slotAt: string, by: string): { confirmed: number; skipped: number[] } {
    const pending = this.db.prepare("SELECT id FROM location_points WHERE status = 'pending' AND slot_at = ?").all(slotAt) as { id: number }[];
    let confirmed = 0;
    const skipped: number[] = [];
    for (const { id } of pending) {
      try {
        this.confirmPoint(id, by);
        confirmed++;
      } catch (e) {
        if (e instanceof AppError) skipped.push(id);
        else throw e;
      }
    }
    return { confirmed, skipped };
  }

  rejectPoint(id: number, by: string): PointRow {
    const p = this.getPoint(id);
    if (p.status !== 'pending') throw new AppError(409, 'NOT_PENDING', 'Точка уже обработана');
    this.db.prepare("UPDATE location_points SET status = 'rejected', confirmed_by = ?, confirmed_at = ? WHERE id = ?").run(by, this.now().toISOString(), id);
    return this.getPoint(id);
  }

  /** Время, когда рейс впервые подтверждён на чекпоинте — от него считаем плановые сроки */
  private checkpointEnteredAt(tripId: number, checkpointId: number): Date | null {
    const r = this.db
      .prepare("SELECT MIN(recorded_at) AS t FROM location_points WHERE trip_id = ? AND checkpoint_id = ? AND status = 'confirmed'")
      .get(tripId, checkpointId) as { t: string | null };
    return r.t ? new Date(r.t) : null;
  }

  private nextFor(trip: TripRow): { checkpoint: Checkpoint; expectedAt: Date | null } | null {
    const cur = getCheckpoint(this.db, trip.current_checkpoint_id);
    if (!cur) return null;
    const entered = this.checkpointEnteredAt(trip.id, cur.id);
    return entered ? nextCheckpointEta(listCheckpoints(this.db, cur.route_code, true), cur, entered) : null;
  }

  // ---------- Срок прибытия ----------

  /** Срок по нормативам: дата прохождения текущего чекпоинта + «дней до пункта назначения» */
  private recalcEta(tripId: number) {
    const trip = this.getTrip(tripId);
    const cur = getCheckpoint(this.db, trip.current_checkpoint_id);
    if (!cur) return;
    const entered = this.checkpointEnteredAt(trip.id, cur.id);
    const days = daysToDestination(listCheckpoints(this.db, cur.route_code, true), cur);
    const eta = entered && days !== null ? new Date(entered.getTime() + days * 86400_000).toISOString() : null;
    this.db.prepare('UPDATE trips SET eta_auto = ? WHERE id = ?').run(eta, tripId);
  }

  /** Действующий срок прибытия: ручной от логиста важнее расчётного */
  etaFor(trip: TripRow): { at: Date; manual: boolean; reason: string | null } | null {
    if (trip.eta_manual) return { at: new Date(trip.eta_manual), manual: true, reason: trip.eta_manual_reason };
    if (trip.eta_auto) return { at: new Date(trip.eta_auto), manual: false, reason: null };
    return null;
  }

  /** Задержка: новый срок позже ранее сообщённого клиенту больше чем на 12 часов */
  private isDelayed(trip: TripRow): boolean {
    const eta = this.etaFor(trip);
    return !!eta && !!trip.eta_notified && eta.at.getTime() - new Date(trip.eta_notified).getTime() > 12 * 3600_000;
  }

  /** Логист вручную задаёт срок прибытия рейса (null — вернуть расчётный) */
  setManualEta(tripId: number, date: string | null, reason: string | null, by: string): TripRow {
    return this.db.transaction(() => {
      this.getTrip(tripId);
      // Дата без времени — считаем прибытие к концу рабочего дня по Бишкеку (18:00 = 12:00 UTC)
      const at = date ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(date) ? `${date}T12:00:00Z` : date) : null;
      if (at && Number.isNaN(at.getTime())) throw new AppError(400, 'BAD_DATE', 'Неверная дата');
      this.db.prepare('UPDATE trips SET eta_manual = ?, eta_manual_reason = ? WHERE id = ?').run(at?.toISOString() ?? null, at ? (reason ?? `Изменено: ${by}`) : null, tripId);
      const trip = this.getTrip(tripId);
      if (this.isDelayed(trip)) this.notifyClients(trip, 'delay', null);
      return trip;
    })();
  }

  private etaView(trip: TripRow) {
    const eta = this.etaFor(trip);
    if (!eta) return null;
    const daysLeft = Math.max(0, Math.ceil((eta.at.getTime() - this.now().getTime()) / 86400_000));
    return { date: formatBishkek(eta.at).split(',')[0], daysLeft, manual: eta.manual };
  }

  /** Push клиентам всех накладных рейса (через бэкенд приложения Red Express) */
  private notifyClients(trip: TripRow, event: ClientNotifyMessage['event'], locationText: string | null) {
    const now = this.now();
    const eta = event === 'arrived' ? null : this.etaView(trip);
    const etaText = eta ? `Ожидаемое прибытие: ${eta.date} (примерно ${eta.daysLeft} дн.).` : '';
    const disabled = new Set(
      (this.db.prepare('SELECT client_id FROM client_push_settings WHERE enabled = 0').all() as { client_id: string }[]).map((r) => r.client_id),
    );
    for (const w of this.tripWaybills(trip.id)) {
      if (!w.client_id || disabled.has(w.client_id)) continue;
      const title = { checkpoint_passed: `Груз по накладной №${w.number}`, delay: `Задержка: накладная №${w.number}`, arrived: `Груз по накладной №${w.number} прибыл` }[event];
      const body = {
        checkpoint_passed: `${locationText}. ${etaText}`.trim(),
        delay: `Срок прибытия перенесён. ${etaText}`.trim(),
        arrived: 'Груз прибыл на склад.',
      }[event];
      const n: ClientNotifyMessage = {
        type: 'waybill_event', event, clientId: w.client_id, waybillNumber: w.number, title, body,
        locationText, eta, deepLink: { screen: 'trip', waybillNumber: w.number }, createdAt: now.toISOString(),
      };
      enqueue(this.db, 'client_notify', n, now);
    }
    if (event !== 'arrived') {
      const e = this.etaFor(trip);
      if (e) this.db.prepare('UPDATE trips SET eta_notified = ? WHERE id = ?').run(e.at.toISOString(), trip.id);
    }
  }

  // ---------- Для клиента ----------

  /**
   * Блок «Текущее местоположение» под накладной (п. 4.5). Только подтверждённые точки,
   * без данных водителя (п. 6.5). Координаты — только если включена настройка карты.
   */
  waybillLocation(waybillNumber: string) {
    const w = this.db.prepare('SELECT number, trip_id FROM waybills WHERE number = ?').get(waybillNumber) as { number: string; trip_id: number | null } | undefined;
    if (!w) throw new AppError(404, 'WAYBILL_NOT_FOUND', 'Накладная не найдена');
    if (!w.trip_id) return { waybill: w.number, trip: null, current: null, next: null, eta: null, history: [] };
    const trip = this.getTrip(w.trip_id);
    const points = this.db
      .prepare("SELECT address_text, recorded_at, slot_at, lat, lon, checkpoint_id FROM location_points WHERE trip_id = ? AND status = 'confirmed' ORDER BY recorded_at DESC")
      .all(trip.id) as { address_text: string; recorded_at: string; slot_at: string | null; lat: number; lon: number }[];
    const item = (p: (typeof points)[number]) => ({
      text: p.address_text,
      updatedAt: formatBishkek(new Date(p.slot_at ?? p.recorded_at)),
      recordedAt: p.recorded_at,
      ...(this.cfg.clientShowMap ? { lat: p.lat, lon: p.lon } : {}),
    });
    const next = this.nextFor(trip);
    return {
      waybill: w.number,
      trip: { number: trip.number, route: trip.route, status: trip.status },
      current: points[0] ? item(points[0]) : null,
      next: next ? { text: next.checkpoint.phrase, expectedAt: next.expectedAt ? formatBishkek(next.expectedAt).split(',')[0] : null } : null,
      eta: trip.status === 'arrived' || trip.status === 'completed' ? null : this.etaView(trip),
      history: points.map(item),
    };
  }

  setClientPush(clientId: string, enabled: boolean) {
    this.db
      .prepare('INSERT INTO client_push_settings (client_id, enabled) VALUES (?,?) ON CONFLICT(client_id) DO UPDATE SET enabled = excluded.enabled')
      .run(clientId, enabled ? 1 : 0);
  }

  getClientPush(clientId: string): boolean {
    const r = this.db.prepare('SELECT enabled FROM client_push_settings WHERE client_id = ?').get(clientId) as { enabled: number } | undefined;
    return r ? !!r.enabled : true;
  }

  // ---------- Уведомления и отчёты ----------

  listAlerts(onlyOpen: boolean) {
    return this.db
      .prepare(`SELECT a.*, t.number AS trip_number, d.full_name AS driver_name, d.phone AS driver_phone
                FROM alerts a LEFT JOIN trips t ON t.id = a.trip_id LEFT JOIN drivers d ON d.id = a.driver_id
                ${onlyOpen ? 'WHERE a.resolved_at IS NULL AND a.acknowledged_by IS NULL' : ''}
                ORDER BY a.created_at DESC LIMIT 500`)
      .all();
  }

  acknowledgeAlert(id: number, by: string) {
    this.db.prepare('UPDATE alerts SET acknowledged_by = ? WHERE id = ?').run(by, id);
  }

  /** Отчёт по рейсам без данных для контроля дисциплины водителей (открытый вопрос 8.4) */
  noDataReport(from: string, to: string) {
    return this.db
      .prepare(`SELECT d.id AS driver_id, d.full_name AS driver_name, d.phone AS driver_phone, t.number AS trip_number,
                COUNT(*) AS missed_slots, SUM(CASE WHEN a.resolved_at IS NOT NULL THEN 1 ELSE 0 END) AS arrived_late,
                GROUP_CONCAT(a.slot_at) AS slots
                FROM alerts a JOIN trips t ON t.id = a.trip_id LEFT JOIN drivers d ON d.id = a.driver_id
                WHERE a.type = 'no_data' AND a.slot_at >= ? AND a.slot_at < ?
                GROUP BY d.id, t.id ORDER BY missed_slots DESC`)
      .all(from, to);
  }
}

export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return digits ? `+${digits}` : phone;
}
