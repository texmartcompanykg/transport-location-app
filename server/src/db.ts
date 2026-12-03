import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = Database.Database;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS drivers (
  id INTEGER PRIMARY KEY,
  phone TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  -- признак роли (п. 4.1.1): sprinter — забор груза, international — международный рейс
  role TEXT NOT NULL DEFAULT 'international' CHECK (role IN ('sprinter','international')),
  password_hash TEXT NOT NULL,
  -- госномер машины, на которой водитель сейчас едет (задаёт логист). По нему сервер находит рейс.
  -- У сменщиков один госномер; замена водителя в пути = смена госномера в учётной записи.
  vehicle_plate TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  push_token TEXT,
  push_platform TEXT,
  location_permission TEXT,           -- always | when_in_use | denied | unknown
  location_services_enabled INTEGER,
  location_status_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS drivers_plate ON drivers(vehicle_plate);

CREATE TABLE IF NOT EXISTS logists (
  id INTEGER PRIMARY KEY,
  login TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('driver','logist')),
  subject_id INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- Справочник чекпоинтов по маршрутам. Клиенту уходит общая фраза чекпоинта, а не точный адрес.
CREATE TABLE IF NOT EXISTS checkpoints (
  id INTEGER PRIMARY KEY,
  route_code TEXT NOT NULL,
  seq INTEGER NOT NULL,               -- порядок прохождения
  code TEXT NOT NULL,                 -- код чекпоинта
  phrase TEXT NOT NULL,               -- «На границе Кыргызстана с Казахстаном»
  kind TEXT NOT NULL CHECK (kind IN ('city','territory','border','destination')),
  country TEXT,                       -- для territory: страна, как её отдаёт геокодер (Казахстан)
  zones TEXT NOT NULL DEFAULT '[]',   -- JSON [{lat,lon,radiusKm}] для border/city
  days_to_next REAL,                  -- плановое время пути до следующего чекпоинта, дней
  active INTEGER NOT NULL DEFAULT 1,
  UNIQUE (route_code, seq),
  UNIQUE (route_code, code)
);

CREATE TABLE IF NOT EXISTS trips (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  route TEXT NOT NULL,
  departure_date TEXT,                -- плановая дата выезда
  vehicle_plate TEXT NOT NULL,        -- госномер машины: по нему рейс находит приложение водителя
  route_code TEXT,                    -- шаблон маршрута с чекпоинтами, напр. BISHKEK-MOSCOW
  current_checkpoint_id INTEGER REFERENCES checkpoints(id),
  eta_auto TEXT,                      -- срок прибытия по нормативам чекпоинтов
  eta_manual TEXT,                    -- срок, установленный логистом вручную (имеет приоритет)
  eta_manual_reason TEXT,
  eta_notified TEXT,                  -- срок, который последним сообщили клиентам (для push «задержка»)
  status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','in_transit','arrived','completed','cancelled')),
  departed_at TEXT,                   -- фактический выезд: с этого момента принимаются координаты
  departed_by TEXT,
  closed_at TEXT,
  created_at TEXT NOT NULL
);
-- Одна машина — только один рейс «в пути». Запланированных рейсов на машину может быть несколько.
CREATE UNIQUE INDEX IF NOT EXISTS trips_one_in_transit_per_plate ON trips(vehicle_plate) WHERE status = 'in_transit';
CREATE INDEX IF NOT EXISTS trips_plate ON trips(vehicle_plate, status);

CREATE TABLE IF NOT EXISTS waybills (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE,
  trip_id INTEGER REFERENCES trips(id) ON DELETE SET NULL,
  client_id TEXT
);
CREATE INDEX IF NOT EXISTS waybills_trip ON waybills(trip_id);
CREATE INDEX IF NOT EXISTS waybills_client ON waybills(client_id);

CREATE TABLE IF NOT EXISTS location_points (
  id INTEGER PRIMARY KEY,
  client_uuid TEXT NOT NULL UNIQUE,   -- идемпотентность повторной отправки из офлайн-очереди
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  slot_at TEXT,                       -- плановый срез (UTC), NULL для внеплановой точки
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  accuracy_m REAL,
  recorded_at TEXT NOT NULL,          -- время фиксации точки (UTC)
  received_at TEXT NOT NULL,
  battery_pct INTEGER,
  address_auto TEXT,                  -- результат обратного геокодирования
  address_text TEXT,                  -- текст, который увидит клиент (фраза чекпоинта; логист может исправить)
  suggested_checkpoint_id INTEGER REFERENCES checkpoints(id),
  checkpoint_id INTEGER REFERENCES checkpoints(id),  -- чекпоинт, утверждённый логистом
  geocode_attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','confirmed','rejected')),
  confirmed_by TEXT,
  confirmed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS points_one_per_slot ON location_points(trip_id, slot_at) WHERE slot_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS points_status ON location_points(status, slot_at);
CREATE INDEX IF NOT EXISTS points_trip ON location_points(trip_id, recorded_at);

CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('no_data','location_disabled','no_signal','chat_unanswered')),
  trip_id INTEGER REFERENCES trips(id) ON DELETE CASCADE,
  driver_id INTEGER REFERENCES drivers(id),
  slot_at TEXT,
  details TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  acknowledged_by TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS alerts_no_data_once ON alerts(trip_id, slot_at) WHERE type = 'no_data';

-- Очередь исходящих сообщений с повторами: client_notify (push клиенту через бэкенд приложения Red Express)
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('client_notify')),
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TEXT NOT NULL,
  sent_at TEXT,
  created_at TEXT NOT NULL
);

-- Push клиентам (п. 4.5.3)
CREATE TABLE IF NOT EXISTS client_push_settings (
  client_id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1
);

-- Живой трек для логиста: приложение шлёт автоматически раз в N минут (по умолчанию 5).
-- Клиенту не показывается; клиент видит только подтверждённые точки срезов.
CREATE TABLE IF NOT EXISTS track_points (
  id INTEGER PRIMARY KEY,
  client_uuid TEXT NOT NULL UNIQUE,
  trip_id INTEGER NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  accuracy_m REAL,
  speed_kmh REAL,
  recorded_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  battery_pct INTEGER
);
CREATE INDEX IF NOT EXISTS track_trip_time ON track_points(trip_id, recorded_at);

-- Настройки, которые логист меняет в админ-панели
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Чат водителя с логистом (ТЗ, раздел 12). Один диалог на водителя.
CREATE TABLE IF NOT EXISTS chat_dialogs (
  driver_id INTEGER PRIMARY KEY REFERENCES drivers(id),
  assigned_logist_id INTEGER REFERENCES logists(id),  -- «Ответственный» логист
  last_message_id INTEGER,
  last_message_at TEXT
);

-- Файлы чата: загружаются частями с докачкой, затем прикладываются к сообщению
CREATE TABLE IF NOT EXISTS chat_files (
  id INTEGER PRIMARY KEY,
  upload_id TEXT NOT NULL UNIQUE,     -- идентификатор с телефона/браузера: повторная загрузка продолжает ту же
  driver_id INTEGER NOT NULL REFERENCES drivers(id),  -- диалог, к которому относится файл
  uploader_kind TEXT NOT NULL CHECK (uploader_kind IN ('driver','logist')),
  uploader_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  received INTEGER NOT NULL DEFAULT 0,
  path TEXT,                          -- имя файла в каталоге чата; NULL — удалён по сроку хранения
  completed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY,
  client_uuid TEXT NOT NULL UNIQUE,   -- идемпотентность отправки из офлайн-очереди
  driver_id INTEGER NOT NULL REFERENCES drivers(id),
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),  -- in — от водителя, out — от логиста
  logist_id INTEGER REFERENCES logists(id),
  kind TEXT NOT NULL CHECK (kind IN ('text','voice','photo','video','file','location')),
  text TEXT,
  file_id INTEGER REFERENCES chat_files(id),
  duration_sec REAL,                  -- длительность голосового или видео
  lat REAL,                           -- местоположение водителя в момент отправки (если свежее)
  lon REAL,
  trip_id INTEGER REFERENCES trips(id) ON DELETE SET NULL,
  sent_at TEXT NOT NULL,              -- когда нажали «Отправить» (время телефона/браузера)
  created_at TEXT NOT NULL,           -- когда принял сервер
  read_at TEXT,                       -- когда прочитал собеседник
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS chat_messages_dialog ON chat_messages(driver_id, id);
CREATE INDEX IF NOT EXISTS chat_messages_unread ON chat_messages(direction, read_at) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS chat_messages_trip ON chat_messages(trip_id);

CREATE TABLE IF NOT EXISTS job_state (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  db.exec(SCHEMA);
  return db;
}

/** Изменения схемы для баз, созданных прежними версиями */
function migrate(db: DB) {
  const alerts = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'alerts'").get() as { sql: string } | undefined;
  if (alerts && !alerts.sql.includes('chat_unanswered')) {
    // В SQLite нельзя изменить CHECK: пересоздаём таблицу уведомлений с новым типом «Водитель ждёт ответа»
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      db.exec('ALTER TABLE alerts RENAME TO alerts_old');
      db.exec(alerts.sql.replace("'no_signal')", "'no_signal','chat_unanswered')"));
      db.exec('INSERT INTO alerts SELECT * FROM alerts_old; DROP TABLE alerts_old;');
    })();
    db.pragma('foreign_keys = ON');
  }
}
