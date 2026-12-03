import { createHmac, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { AppError, type Service } from './service.js';
import type { DriverPusher } from './integrations.js';

/**
 * Чат водителя с логистом (ТЗ, раздел 12).
 * Один диалог на водителя. Файлы (голосовые, фото, видео, документы) загружаются частями с докачкой
 * и только потом прикладываются к сообщению. Повторная отправка сообщения из офлайн-очереди дубля не создаёт.
 */

export type MessageKind = 'text' | 'voice' | 'photo' | 'video' | 'file' | 'location';
export type Party = { kind: 'driver'; id: number } | { kind: 'logist'; id: number };

const MB = 1024 * 1024;

export const CHAT_LIMITS = {
  textMax: 4000,
  /** Размер одной части при загрузке: на плохой связи маленькие части докачиваются быстрее */
  chunkMax: 2 * MB,
  maxFileSize: 50 * MB,
  bySize: { voice: 10 * MB, photo: 15 * MB, video: 50 * MB, file: 25 * MB } as Record<string, number>,
  /** Местоположение прикладывается к сообщению, если оно не старше 15 минут */
  locationMaxAgeMin: 15,
  /** Логист может удалить своё сообщение в течение 15 минут */
  deleteWindowMin: 15,
};

interface FileRow {
  id: number;
  upload_id: string;
  driver_id: number;
  uploader_kind: 'driver' | 'logist';
  uploader_id: number;
  name: string;
  mime: string;
  size: number;
  received: number;
  path: string | null;
  completed_at: string | null;
}

interface MessageRow {
  id: number;
  client_uuid: string;
  driver_id: number;
  direction: 'in' | 'out';
  logist_id: number | null;
  logist_name: string | null;
  kind: MessageKind;
  text: string | null;
  file_id: number | null;
  file_name: string | null;
  file_mime: string | null;
  file_size: number | null;
  file_path: string | null;
  duration_sec: number | null;
  lat: number | null;
  lon: number | null;
  trip_id: number | null;
  trip_number: string | null;
  sent_at: string;
  created_at: string;
  read_at: string | null;
  deleted_at: string | null;
}

export interface IncomingMessage {
  clientUuid: string;
  kind: MessageKind;
  text?: string | null;
  uploadId?: string | null;
  durationSec?: number | null;
  lat?: number | null;
  lon?: number | null;
  sentAt?: string | null;
}

const MESSAGE_SELECT = `SELECT m.*, l.full_name AS logist_name, f.name AS file_name, f.mime AS file_mime, f.size AS file_size, f.path AS file_path,
  t.number AS trip_number
  FROM chat_messages m
  LEFT JOIN logists l ON l.id = m.logist_id
  LEFT JOIN chat_files f ON f.id = m.file_id
  LEFT JOIN trips t ON t.id = m.trip_id`;

export class Chat {
  constructor(public svc: Service, public pusher: DriverPusher | null = null, private log: (msg: string, err?: unknown) => void = () => {}) {
    mkdirSync(this.dir, { recursive: true });
    // lower() в SQLite не понимает кириллицу: для поиска по ФИО и номеру рейса
    this.db.function('lower_u', { deterministic: true }, (v: unknown) => (v == null ? null : String(v).toLowerCase()));
  }

  private get db() {
    return this.svc.db;
  }

  private get dir() {
    return resolve(this.svc.cfg.chat.filesDir);
  }

  // ---------- Загрузка файлов с докачкой ----------

  /** Начать загрузку или узнать, сколько уже принято (повторный вызов с тем же uploadId продолжает ту же загрузку) */
  startUpload(driverId: number, by: Party, input: { uploadId: string; name: string; mime: string; size: number }) {
    const existing = this.fileByUploadId(input.uploadId);
    if (existing) {
      this.assertUploader(existing, driverId, by);
      return uploadState(existing);
    }
    if (input.size <= 0) throw new AppError(400, 'EMPTY_FILE', 'Пустой файл');
    if (input.size > CHAT_LIMITS.maxFileSize) throw new AppError(413, 'FILE_TOO_LARGE', `Файл больше ${CHAT_LIMITS.maxFileSize / MB} МБ`);
    const now = this.svc.now().toISOString();
    const name = safeName(input.name);
    const r = this.db
      .prepare('INSERT INTO chat_files (upload_id, driver_id, uploader_kind, uploader_id, name, mime, size, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(input.uploadId, driverId, by.kind, by.id, name, input.mime.slice(0, 100) || 'application/octet-stream', input.size, now);
    const id = Number(r.lastInsertRowid);
    const path = `${id}${extensionFor(name, input.mime)}`;
    writeFileSync(join(this.dir, path), Buffer.alloc(0));
    this.db.prepare('UPDATE chat_files SET path = ? WHERE id = ?').run(path, id);
    return uploadState(this.fileByUploadId(input.uploadId)!);
  }

  /** Принять часть файла. offset должен совпадать с уже принятым объёмом, иначе клиент переспрашивает состояние */
  appendChunk(driverId: number, by: Party, uploadId: string, offset: number, chunk: Buffer) {
    const f = this.fileByUploadId(uploadId);
    if (!f) throw new AppError(404, 'UPLOAD_NOT_FOUND', 'Загрузка не найдена');
    this.assertUploader(f, driverId, by);
    if (f.completed_at) return uploadState(f);
    if (offset !== f.received) throw new AppError(409, 'OFFSET_MISMATCH', `Ожидалась часть с позиции ${f.received}`);
    if (!chunk.length) throw new AppError(400, 'EMPTY_CHUNK', 'Пустая часть файла');
    if (f.received + chunk.length > f.size) throw new AppError(400, 'CHUNK_TOO_LARGE', 'Часть выходит за размер файла');
    const full = join(this.dir, f.path!);
    // Если прошлый ответ потерялся после записи на диск, файл длиннее, чем записано в базе: обрезаем по базе
    if (statSync(full).size !== f.received) truncateSync(full, f.received);
    appendFileSync(full, chunk);
    const received = f.received + chunk.length;
    const done = received === f.size ? this.svc.now().toISOString() : null;
    this.db.prepare('UPDATE chat_files SET received = ?, completed_at = ? WHERE id = ?').run(received, done, f.id);
    return uploadState(this.fileByUploadId(uploadId)!);
  }

  private fileByUploadId(uploadId: string) {
    return this.db.prepare('SELECT * FROM chat_files WHERE upload_id = ?').get(uploadId) as FileRow | undefined;
  }

  private assertUploader(f: FileRow, driverId: number, by: Party) {
    // Логисты работают с диалогом вместе: загрузку логиста может продолжить только он сам, как и водитель свою
    if (f.driver_id !== driverId || f.uploader_kind !== by.kind || f.uploader_id !== by.id) {
      throw new AppError(403, 'UPLOAD_FORBIDDEN', 'Загрузка принадлежит другому пользователю');
    }
  }

  // ---------- Сообщения ----------

  send(driverId: number, by: Party, input: IncomingMessage) {
    const dup = this.db.prepare(`${MESSAGE_SELECT} WHERE m.client_uuid = ?`).get(input.clientUuid) as MessageRow | undefined;
    if (dup) {
      if (dup.driver_id !== driverId) throw new AppError(409, 'UUID_CONFLICT', 'Идентификатор сообщения уже занят');
      return { message: this.view(dup), duplicate: true };
    }
    const driver = this.svc.getDriver(driverId);
    if (!driver) throw new AppError(404, 'DRIVER_NOT_FOUND', 'Водитель не найден');

    const now = this.svc.now();
    const text = input.text?.trim() || null;
    if (text && text.length > CHAT_LIMITS.textMax) throw new AppError(400, 'TEXT_TOO_LONG', `Сообщение длиннее ${CHAT_LIMITS.textMax} символов`);

    let fileId: number | null = null;
    if (input.kind === 'text') {
      if (!text) throw new AppError(400, 'EMPTY_MESSAGE', 'Пустое сообщение');
    } else if (input.kind === 'location') {
      if (input.lat == null || input.lon == null) throw new AppError(400, 'NO_LOCATION', 'Нет координат');
    } else {
      if (!input.uploadId) throw new AppError(400, 'NO_FILE', 'Не приложен файл');
      const f = this.fileByUploadId(input.uploadId);
      if (!f) throw new AppError(404, 'UPLOAD_NOT_FOUND', 'Файл не найден, загрузите заново');
      this.assertUploader(f, driverId, by);
      if (!f.completed_at) throw new AppError(409, 'UPLOAD_INCOMPLETE', 'Файл загружен не полностью');
      if (f.size > (CHAT_LIMITS.bySize[input.kind] ?? CHAT_LIMITS.maxFileSize)) {
        throw new AppError(413, 'FILE_TOO_LARGE', `Файл больше ${(CHAT_LIMITS.bySize[input.kind] ?? CHAT_LIMITS.maxFileSize) / MB} МБ`);
      }
      fileId = f.id;
    }

    // Время отправки — с телефона (сообщение могло долго ждать связи), но не из будущего
    let sentAt = input.sentAt ? new Date(input.sentAt) : now;
    if (Number.isNaN(sentAt.getTime()) || sentAt > now) sentAt = now;

    const trip = this.svc.currentTripForDriver(driverId);
    const lat = input.lat ?? null;
    const lon = input.lon ?? null;

    const id = this.db.transaction(() => {
      const r = this.db
        .prepare(`INSERT INTO chat_messages (client_uuid, driver_id, direction, logist_id, kind, text, file_id, duration_sec, lat, lon, trip_id, sent_at, created_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(input.clientUuid, driverId, by.kind === 'driver' ? 'in' : 'out', by.kind === 'logist' ? by.id : null, input.kind, text, fileId,
          input.durationSec ?? null, lat, lon, trip?.id ?? null, sentAt.toISOString(), now.toISOString());
      const id = Number(r.lastInsertRowid);
      this.db
        .prepare(`INSERT INTO chat_dialogs (driver_id, last_message_id, last_message_at) VALUES (?,?,?)
                  ON CONFLICT(driver_id) DO UPDATE SET last_message_id = excluded.last_message_id, last_message_at = excluded.last_message_at`)
        .run(driverId, id, now.toISOString());
      // Ответ логиста означает, что сообщения водителя прочитаны
      if (by.kind === 'logist') this.markReadInternal(driverId, 'in', now);
      return id;
    })();

    const message = this.view(this.row(id)!);
    if (by.kind === 'logist') void this.pushToDriver(driverId, message);
    return { message, duplicate: false };
  }

  private row(id: number) {
    return this.db.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`).get(id) as MessageRow | undefined;
  }

  /** Сообщения диалога: новые после afterId или страница истории до beforeId */
  messages(driverId: number, q: { afterId?: number; beforeId?: number; limit?: number } = {}) {
    const limit = Math.min(q.limit ?? 50, 200);
    let rows: MessageRow[];
    if (q.afterId !== undefined) {
      rows = this.db.prepare(`${MESSAGE_SELECT} WHERE m.driver_id = ? AND m.id > ? ORDER BY m.id LIMIT ?`).all(driverId, q.afterId, limit) as MessageRow[];
    } else {
      rows = (this.db
        .prepare(`${MESSAGE_SELECT} WHERE m.driver_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?`)
        .all(driverId, q.beforeId ?? Number.MAX_SAFE_INTEGER, limit) as MessageRow[]).reverse();
    }
    return rows.map((r) => this.view(r));
  }

  /** Статусы «прочитано» и удаления для уже загруженных сообщений, чтобы обновить галочки без полной перезагрузки */
  statuses(driverId: number, sinceId: number) {
    return this.db
      .prepare('SELECT id, read_at AS readAt, deleted_at IS NOT NULL AS deleted FROM chat_messages WHERE driver_id = ? AND id >= ? ORDER BY id')
      .all(driverId, sinceId) as { id: number; readAt: string | null; deleted: number }[];
  }

  /** Собеседник открыл диалог: водитель читает исходящие логистов, логист — входящие водителя */
  markRead(driverId: number, reader: 'driver' | 'logist') {
    return this.markReadInternal(driverId, reader === 'driver' ? 'out' : 'in', this.svc.now());
  }

  private markReadInternal(driverId: number, direction: 'in' | 'out', now: Date) {
    const r = this.db
      .prepare('UPDATE chat_messages SET read_at = ? WHERE driver_id = ? AND direction = ? AND read_at IS NULL')
      .run(now.toISOString(), driverId, direction);
    if (direction === 'in') {
      this.db
        .prepare("UPDATE alerts SET resolved_at = ? WHERE type = 'chat_unanswered' AND driver_id = ? AND resolved_at IS NULL")
        .run(now.toISOString(), driverId);
    }
    return { marked: r.changes };
  }

  unreadForDriver(driverId: number): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE driver_id = ? AND direction = 'out' AND read_at IS NULL AND deleted_at IS NULL").get(driverId) as { n: number }).n;
  }

  /** Логист удаляет своё сообщение в течение 15 минут */
  deleteByLogist(messageId: number, logistId: number) {
    const m = this.row(messageId);
    if (!m) throw new AppError(404, 'MESSAGE_NOT_FOUND', 'Сообщение не найдено');
    if (m.direction !== 'out' || m.logist_id !== logistId) throw new AppError(403, 'NOT_OWN_MESSAGE', 'Удалить можно только своё сообщение');
    const age = this.svc.now().getTime() - new Date(m.created_at).getTime();
    if (age > CHAT_LIMITS.deleteWindowMin * 60_000) throw new AppError(409, 'TOO_LATE', `Удалить можно в течение ${CHAT_LIMITS.deleteWindowMin} минут`);
    this.db.prepare('UPDATE chat_messages SET deleted_at = ?, text = NULL WHERE id = ?').run(this.svc.now().toISOString(), messageId);
    if (m.file_id) this.deleteFile(m.file_id);
    return this.view(this.row(messageId)!);
  }

  assign(driverId: number, logistId: number | null) {
    if (!this.svc.getDriver(driverId)) throw new AppError(404, 'DRIVER_NOT_FOUND', 'Водитель не найден');
    this.db
      .prepare(`INSERT INTO chat_dialogs (driver_id, assigned_logist_id) VALUES (?,?)
                ON CONFLICT(driver_id) DO UPDATE SET assigned_logist_id = excluded.assigned_logist_id`)
      .run(driverId, logistId);
    return this.dialog(driverId);
  }

  // ---------- Входящие логиста ----------

  /** Список диалогов: сначала с непрочитанными, затем по последнему сообщению. Водители без переписки тоже в списке (чтобы написать первым) */
  dialogs(f: { q?: string; filter?: 'all' | 'unread' | 'mine' | 'in_transit'; logistId?: number } = {}) {
    const where: string[] = ['d.active = 1', "d.role = 'international'"];
    const args: unknown[] = [];
    if (f.filter === 'unread') where.push('unread > 0');
    if (f.filter === 'mine') {
      where.push('cd.assigned_logist_id = ?');
      args.push(f.logistId);
    }
    if (f.filter === 'in_transit') where.push("t.status = 'in_transit'");
    if (f.q?.trim()) {
      const q = `%${f.q.trim().toLowerCase()}%`;
      const plate = `%${f.q.toUpperCase().replace(/[\s\-_.]/g, '')}%`;
      where.push('(lower_u(d.full_name) LIKE ? OR d.phone LIKE ? OR d.vehicle_plate LIKE ? OR lower_u(t.number) LIKE ?)');
      args.push(q, q, plate, q);
    }
    const rows = this.db
      .prepare(`SELECT d.id AS driver_id, d.full_name, d.phone, d.vehicle_plate,
                  t.id AS trip_id, t.number AS trip_number, t.status AS trip_status,
                  cd.assigned_logist_id, al.full_name AS assigned_logist_name, cd.last_message_at,
                  lm.kind AS last_kind, lm.text AS last_text, lm.direction AS last_direction, lm.deleted_at AS last_deleted,
                  (SELECT COUNT(*) FROM chat_messages m WHERE m.driver_id = d.id AND m.direction = 'in' AND m.read_at IS NULL) AS unread,
                  (SELECT MIN(created_at) FROM chat_messages m WHERE m.driver_id = d.id AND m.direction = 'in' AND m.read_at IS NULL) AS waiting_since
                FROM drivers d
                LEFT JOIN chat_dialogs cd ON cd.driver_id = d.id
                LEFT JOIN logists al ON al.id = cd.assigned_logist_id
                LEFT JOIN chat_messages lm ON lm.id = cd.last_message_id
                LEFT JOIN trips t ON t.id = (SELECT id FROM trips WHERE vehicle_plate = d.vehicle_plate AND status IN ('planned','in_transit')
                  ORDER BY status = 'in_transit' DESC, departure_date IS NULL, departure_date, id LIMIT 1)
                WHERE ${where.join(' AND ')}
                ORDER BY unread > 0 DESC, cd.last_message_at IS NULL, cd.last_message_at DESC, d.full_name
                LIMIT 500`)
      .all(...args) as any[];
    return rows.map((r) => ({
      driverId: r.driver_id,
      fullName: r.full_name,
      phone: r.phone,
      vehiclePlate: r.vehicle_plate,
      trip: r.trip_id ? { id: r.trip_id, number: r.trip_number, status: r.trip_status } : null,
      assignedLogist: r.assigned_logist_id ? { id: r.assigned_logist_id, fullName: r.assigned_logist_name } : null,
      lastMessageAt: r.last_message_at,
      lastMessage: r.last_kind ? { direction: r.last_direction, preview: preview(r.last_kind, r.last_text, !!r.last_deleted) } : null,
      unread: r.unread,
      waitingSince: r.waiting_since,
    }));
  }

  dialog(driverId: number) {
    const d = this.dialogs({}).find((x) => x.driverId === driverId);
    if (d) return d;
    if (!this.svc.getDriver(driverId)) throw new AppError(404, 'DRIVER_NOT_FOUND', 'Водитель не найден');
    // Отключённый водитель: диалог остаётся в архиве и открывается по ссылке
    const drv = this.svc.getDriver(driverId);
    return { driverId, fullName: drv.full_name, phone: drv.phone, vehiclePlate: drv.vehicle_plate, trip: null, assignedLogist: null, lastMessageAt: null, lastMessage: null, unread: 0, waitingSince: null };
  }

  /** Сводка для вкладки «Сообщения»: число непрочитанных и id последнего сообщения (админ-панель опрашивает раз в несколько секунд) */
  summary() {
    const r = this.db
      .prepare("SELECT (SELECT COUNT(*) FROM chat_messages WHERE direction = 'in' AND read_at IS NULL) AS unread, (SELECT MAX(id) FROM chat_messages) AS last_id, (SELECT MAX(read_at) FROM chat_messages) AS last_read")
      .get() as { unread: number; last_id: number | null; last_read: string | null };
    return { unread: r.unread, lastMessageId: r.last_id ?? 0, lastReadAt: r.last_read };
  }

  // ---------- Файлы: подписанные ссылки ----------

  fileUrl(fileId: number, name: string): string {
    const exp = Math.floor(this.svc.now().getTime() / 1000) + this.svc.cfg.chat.fileUrlHours * 3600;
    return `/api/chat/files/${fileId}/${encodeURIComponent(name)}?exp=${exp}&sig=${this.sign(fileId, exp)}`;
  }

  private sign(fileId: number, exp: number) {
    return createHmac('sha256', this.svc.cfg.chat.fileUrlSecret).update(`${fileId}.${exp}`).digest('base64url');
  }

  /** Проверка подписанной ссылки; возвращает путь к файлу на диске */
  resolveFile(fileId: number, exp: number, sig: string): { dir: string; path: string; name: string; mime: string } {
    const expected = Buffer.from(this.sign(fileId, exp));
    const actual = Buffer.from(sig);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) throw new AppError(403, 'BAD_SIGNATURE', 'Неверная ссылка');
    if (exp * 1000 < this.svc.now().getTime()) throw new AppError(410, 'LINK_EXPIRED', 'Ссылка устарела, обновите чат');
    const f = this.db.prepare('SELECT * FROM chat_files WHERE id = ?').get(fileId) as FileRow | undefined;
    if (!f?.path || !f.completed_at) throw new AppError(404, 'FILE_NOT_FOUND', 'Файл удалён');
    return { dir: this.dir, path: f.path, name: f.name, mime: f.mime };
  }

  private deleteFile(fileId: number) {
    const f = this.db.prepare('SELECT path FROM chat_files WHERE id = ?').get(fileId) as { path: string | null } | undefined;
    if (f?.path) rmSync(join(this.dir, f.path), { force: true });
    this.db.prepare('UPDATE chat_files SET path = NULL WHERE id = ?').run(fileId);
  }

  view(r: MessageRow) {
    const deleted = !!r.deleted_at;
    return {
      id: r.id,
      clientUuid: r.client_uuid,
      direction: r.direction,
      kind: r.kind,
      text: deleted ? null : r.text,
      durationSec: r.duration_sec,
      location: r.lat != null && r.lon != null ? { lat: r.lat, lon: r.lon } : null,
      trip: r.trip_id ? { id: r.trip_id, number: r.trip_number } : null,
      logist: r.logist_id ? { id: r.logist_id, fullName: r.logist_name } : null,
      file:
        r.file_id && !deleted
          ? { name: r.file_name!, mime: r.file_mime!, size: r.file_size!, url: r.file_path ? this.fileUrl(r.file_id, r.file_name!) : null }
          : null,
      sentAt: r.sent_at,
      createdAt: r.created_at,
      readAt: r.read_at,
      deleted,
    };
  }

  // ---------- Push водителю и фоновые задачи ----------

  private async pushToDriver(driverId: number, m: ReturnType<Chat['view']>) {
    const row = this.db.prepare('SELECT push_token FROM drivers WHERE id = ?').get(driverId) as { push_token: string | null } | undefined;
    if (!row?.push_token || !this.pusher) return;
    try {
      await this.pusher.chatMessage(row.push_token, {
        title: m.logist?.fullName ? `Логист: ${m.logist.fullName}` : 'Логист',
        body: preview(m.kind, m.text, false),
        badge: this.unreadForDriver(driverId),
        messageId: m.id,
      });
    } catch (e) {
      this.log('chat push failed', e);
    }
  }

  /** «Водитель ждёт ответа»: сообщение водителя не прочитано дольше заданного */
  markUnanswered(now: Date) {
    const minutes = this.svc.getSettings().chatWaitAlertMinutes;
    const cutoff = new Date(now.getTime() - minutes * 60_000).toISOString();
    this.db
      .prepare(`INSERT INTO alerts (type, trip_id, driver_id, details, created_at)
                SELECT 'chat_unanswered', MAX(m.trip_id), m.driver_id, 'Сообщение водителя без ответа больше ' || ? || ' мин', ?
                FROM chat_messages m
                WHERE m.direction = 'in' AND m.read_at IS NULL AND m.created_at <= ?
                AND NOT EXISTS (SELECT 1 FROM alerts a WHERE a.type = 'chat_unanswered' AND a.driver_id = m.driver_id AND a.resolved_at IS NULL)
                GROUP BY m.driver_id`)
      .run(String(minutes), now.toISOString(), cutoff);
  }

  /** Удаление файлов старше срока хранения (текст сообщений остаётся) и брошенных незавершённых загрузок */
  retention(now: Date) {
    const cutoff = new Date(now.getTime() - this.svc.cfg.chat.fileRetentionDays * 86400_000).toISOString();
    const stale = new Date(now.getTime() - 3 * 86400_000).toISOString();
    const rows = this.db
      .prepare(`SELECT id FROM chat_files WHERE path IS NOT NULL AND (created_at < ? OR (completed_at IS NULL AND created_at < ?))`)
      .all(cutoff, stale) as { id: number }[];
    for (const r of rows) this.deleteFile(r.id);
    return rows.length;
  }
}

function uploadState(f: FileRow) {
  return { uploadId: f.upload_id, size: f.size, received: f.received, complete: !!f.completed_at };
}

export function preview(kind: MessageKind, text: string | null, deleted: boolean): string {
  if (deleted) return 'Сообщение удалено';
  const label: Record<MessageKind, string> = { text: '', voice: 'Голосовое сообщение', photo: 'Фото', video: 'Видео', file: 'Файл', location: 'Местоположение' };
  if (kind === 'text') return (text ?? '').slice(0, 120);
  return text ? `${label[kind]}: ${text.slice(0, 100)}` : label[kind];
}

function safeName(name: string) {
  const cleaned = name.replace(/[\\/\u0000-\u001f]/g, '_').trim().slice(0, 150);
  return cleaned || 'file';
}

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/heic': '.heic', 'image/webp': '.webp',
  'video/mp4': '.mp4', 'video/quicktime': '.mov', 'audio/mp4': '.m4a', 'audio/m4a': '.m4a', 'audio/x-m4a': '.m4a',
  'audio/aac': '.aac', 'audio/mpeg': '.mp3', 'audio/webm': '.webm', 'audio/ogg': '.ogg', 'application/pdf': '.pdf',
};

/** Расширение файла на диске: по нему сервер отдаёт правильный Content-Type (нужно для проигрывания в браузере) */
export function extensionFor(name: string, mime: string): string {
  const byMime = MIME_EXT[mime.split(';')[0].trim().toLowerCase()];
  if (byMime) return byMime;
  const ext = extname(name).toLowerCase();
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : '.bin';
}
