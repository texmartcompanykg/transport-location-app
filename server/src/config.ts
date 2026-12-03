import { randomBytes } from 'node:crypto';

/** Все настройки берутся из переменных окружения, см. .env.example */
const env = process.env;

const bool = (v: string | undefined, def: boolean) => (v === undefined ? def : ['1', 'true', 'yes'].includes(v.toLowerCase()));
const num = (v: string | undefined, def: number) => (v === undefined || v === '' ? def : Number(v));

export interface Config {
  port: number;
  dbPath: string;
  /** Часы отправки по Бишкеку (UTC+6), п. 4.3.1 ТЗ */
  slotHoursBishkek: number[];
  /** Окно после планового времени, после которого рейс получает отметку «Нет данных», п. 4.3.5 */
  noDataAfterMinutes: number;
  /** Ключ, которым бэкенд приложения Red Express / ЛК клиента ходит в API */
  integrationApiKey: string;
  /** Автоподтверждение неподтверждённых точек при наступлении следующего среза (открытый вопрос 8.3, по умолчанию выключено) */
  autoConfirmOnNextSlot: boolean;
  /** Отдавать клиенту координаты для карты (открытый вопрос 8.1, по умолчанию только текст) */
  clientShowMap: boolean;
  /** Сколько дней хранить точки после закрытия рейса, п. 6.6 (не менее 3 месяцев) */
  retentionDaysAfterClose: number;
  geocoder: { provider: 'nominatim' | 'none'; url: string; userAgent: string; email?: string };
  /** Бэкенд приложения Red Express / ЛК, который рассылает push клиентам */
  clientNotify: { webhookUrl?: string; apiKey?: string };
  /** Токен Expo Push (необязателен) для пробуждения приложения водителя в момент среза */
  expoAccessToken?: string;
  /** Чат водителя с логистом (ТЗ, раздел 12) */
  chat: {
    /** Каталог для фото, видео, голосовых и файлов */
    filesDir: string;
    /** Секрет для подписи ссылок на файлы. Если не задан — случайный при запуске (ссылки живут до перезапуска) */
    fileUrlSecret: string;
    /** Срок действия ссылки на файл, часов */
    fileUrlHours: number;
    /** Сколько дней хранить файлы чата; текст сообщений остаётся */
    fileRetentionDays: number;
  };
}

export function loadConfig(): Config {
  return {
    port: num(env.PORT, 3000),
    dbPath: env.DB_PATH ?? './data/re-driver.sqlite',
    slotHoursBishkek: (env.SLOT_HOURS_BISHKEK ?? '10,22').split(',').map((h) => Number(h.trim())),
    noDataAfterMinutes: num(env.NO_DATA_AFTER_MINUTES, 30),
    integrationApiKey: env.INTEGRATION_API_KEY ?? '',
    autoConfirmOnNextSlot: bool(env.AUTO_CONFIRM_ON_NEXT_SLOT, false),
    clientShowMap: bool(env.CLIENT_SHOW_MAP, false),
    retentionDaysAfterClose: Math.max(90, num(env.RETENTION_DAYS_AFTER_CLOSE, 90)),
    geocoder: {
      provider: (env.GEOCODER_PROVIDER as 'nominatim' | 'none') ?? 'nominatim',
      url: env.GEOCODER_URL ?? 'https://nominatim.openstreetmap.org',
      userAgent: env.GEOCODER_USER_AGENT ?? 're-driver-location-server/0.1',
      email: env.GEOCODER_EMAIL,
    },
    clientNotify: { webhookUrl: env.CLIENT_NOTIFY_WEBHOOK_URL, apiKey: env.CLIENT_NOTIFY_API_KEY },
    expoAccessToken: env.EXPO_ACCESS_TOKEN,
    chat: {
      filesDir: env.CHAT_FILES_DIR ?? './data/chat-files',
      fileUrlSecret: env.CHAT_FILE_URL_SECRET || randomBytes(32).toString('hex'),
      fileUrlHours: num(env.CHAT_FILE_URL_HOURS, 24),
      fileRetentionDays: num(env.CHAT_FILE_RETENTION_DAYS, 365),
    },
  };
}
