import type { Service } from './service.js';
import { flushOutbox, type DriverPusher, type Sender } from './integrations.js';
import { previousSlot } from './slots.js';
import type { Chat } from './chat.js';

const MIN = 60_000;

/** Водитель для уведомления по рейсу: кто последним присылал трек, иначе закреплённый за машиной */
const TRIP_DRIVER_SQL = `COALESCE((SELECT driver_id FROM track_points tp WHERE tp.trip_id = t.id ORDER BY recorded_at DESC LIMIT 1),
  (SELECT id FROM drivers d WHERE d.vehicle_plate = t.vehicle_plate AND d.active = 1 ORDER BY id LIMIT 1))`;

/**
 * Фоновые задачи сервера, запускаются раз в минуту:
 * - в момент среза будит приложения водителей push-сообщением (дополнительно к их собственному расписанию);
 * - через 30 минут после среза ставит отметку «Нет данных» рейсам без точки (п. 4.3.5);
 * - повторяет геокодирование, отправляет push-уведомления клиентам;
 * - (опционально) автоподтверждает точки прошлого среза;
 * - раз в сутки удаляет историю старше срока хранения (п. 6.6).
 */
export class Scheduler {
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private svc: Service,
    private sender: Sender,
    private pusher: DriverPusher,
    private log: (msg: string, err?: unknown) => void = () => {},
    private chat: Chat | null = null,
  ) {}

  start(intervalMs = MIN) {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.svc.now();
      await this.wakeDrivers(now);
      this.markNoData(now);
      this.markNoSignal(now);
      this.chat?.markUnanswered(now);
      if (this.svc.cfg.autoConfirmOnNextSlot) this.autoConfirm(now);
      await this.retryGeocoding();
      await flushOutbox(this.svc.db, this.sender, now);
      this.retention(now);
    } catch (e) {
      this.log('scheduler tick failed', e);
    } finally {
      this.running = false;
    }
  }

  private state(name: string): string | null {
    const r = this.svc.db.prepare('SELECT value FROM job_state WHERE name = ?').get(name) as { value: string } | undefined;
    return r?.value ?? null;
  }

  private setState(name: string, value: string) {
    this.svc.db.prepare('INSERT INTO job_state (name, value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value = excluded.value').run(name, value);
  }

  /** Push в момент среза и повтор через 15 минут тем, от кого точка ещё не пришла */
  async wakeDrivers(now: Date) {
    const slot = previousSlot(now, this.svc.cfg.slotHoursBishkek);
    const age = now.getTime() - slot.getTime();
    for (const [key, from, to] of [['wake', 0, 10], ['wake_retry', 15, 25]] as const) {
      if (age < from * MIN || age > to * MIN) continue;
      if (this.state(key) === slot.toISOString()) continue;
      this.setState(key, slot.toISOString());
      const rows = this.svc.db
        .prepare(`SELECT d.push_token FROM trips t JOIN drivers d ON d.vehicle_plate = t.vehicle_plate AND d.active = 1
                  WHERE t.status = 'in_transit' AND d.push_token IS NOT NULL
                  AND NOT EXISTS (SELECT 1 FROM location_points p WHERE p.trip_id = t.id AND p.slot_at = ?)`)
        .all(slot.toISOString()) as { push_token: string }[];
      if (rows.length) {
        try {
          await this.pusher.wake(rows.map((r) => r.push_token), slot);
        } catch (e) {
          this.log('driver wake push failed', e);
        }
      }
    }
  }

  /** «Нет данных»: проверяем два последних среза, у которых истекло окно (на случай простоя сервера) */
  markNoData(now: Date) {
    const cfg = this.svc.cfg;
    let slot = previousSlot(new Date(now.getTime() - cfg.noDataAfterMinutes * MIN), cfg.slotHoursBishkek);
    for (let i = 0; i < 2; i++) {
      const s = slot.toISOString();
      this.svc.db
        .prepare(`INSERT OR IGNORE INTO alerts (type, trip_id, driver_id, slot_at, details, created_at)
                  SELECT 'no_data', t.id, ${TRIP_DRIVER_SQL}, ?, 'Точка не получена в течение ' || ? || ' мин после планового времени', ?
                  FROM trips t
                  WHERE t.status = 'in_transit' AND t.departed_at <= ?
                  AND NOT EXISTS (SELECT 1 FROM location_points p WHERE p.trip_id = t.id AND p.slot_at = ?)`)
        .run(s, String(cfg.noDataAfterMinutes), now.toISOString(), s, s);
      slot = previousSlot(new Date(slot.getTime() - 1), cfg.slotHoursBishkek);
    }
  }

  /** «Нет связи с машиной»: живой трек не приходит дольше заданного (настройка в админ-панели) */
  markNoSignal(now: Date) {
    const st = this.svc.getSettings();
    if (!st.trackingEnabled) return;
    const cutoff = new Date(now.getTime() - st.noSignalAlertMinutes * MIN).toISOString();
    this.svc.db
      .prepare(`INSERT INTO alerts (type, trip_id, driver_id, details, created_at)
                SELECT 'no_signal', t.id, ${TRIP_DRIVER_SQL}, 'Местоположение не приходит больше ' || ? || ' мин', ?
                FROM trips t
                WHERE t.status = 'in_transit' AND t.departed_at < ?
                AND COALESCE((SELECT MAX(recorded_at) FROM track_points tp WHERE tp.trip_id = t.id), t.departed_at) < ?
                AND NOT EXISTS (SELECT 1 FROM alerts a WHERE a.type = 'no_signal' AND a.trip_id = t.id AND a.resolved_at IS NULL)`)
      .run(String(st.noSignalAlertMinutes), now.toISOString(), cutoff, cutoff);
  }

  /** Автоподтверждение точек, которые логист не подтвердил до следующего среза (выключено по умолчанию) */
  autoConfirm(now: Date) {
    const current = previousSlot(now, this.svc.cfg.slotHoursBishkek).toISOString();
    const slots = this.svc.db
      .prepare("SELECT DISTINCT slot_at FROM location_points WHERE status = 'pending' AND slot_at IS NOT NULL AND slot_at < ?")
      .all(current) as { slot_at: string }[];
    for (const { slot_at } of slots) this.svc.confirmSlot(slot_at, 'auto');
  }

  async retryGeocoding() {
    const rows = this.svc.db
      .prepare("SELECT id FROM location_points WHERE address_auto IS NULL AND status = 'pending' AND geocode_attempts < 5 ORDER BY id LIMIT 20")
      .all() as { id: number }[];
    for (const r of rows) await this.svc.geocodePoint(r.id);
  }

  retention(now: Date) {
    const today = now.toISOString().slice(0, 10);
    if (this.state('retention') === today) return;
    this.setState('retention', today);
    const cutoff = new Date(now.getTime() - this.svc.cfg.retentionDaysAfterClose * 86400_000).toISOString();
    const db = this.svc.db;
    db.prepare('DELETE FROM track_points WHERE trip_id IN (SELECT id FROM trips WHERE closed_at IS NOT NULL AND closed_at < ?)').run(cutoff);
    db.prepare('DELETE FROM location_points WHERE trip_id IN (SELECT id FROM trips WHERE closed_at IS NOT NULL AND closed_at < ?)').run(cutoff);
    db.prepare('DELETE FROM alerts WHERE trip_id IN (SELECT id FROM trips WHERE closed_at IS NOT NULL AND closed_at < ?)').run(cutoff);
    db.prepare('DELETE FROM outbox WHERE sent_at IS NOT NULL AND sent_at < ?').run(cutoff);
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now.toISOString());
    this.chat?.retention(now);
  }
}

