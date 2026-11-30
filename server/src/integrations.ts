import type { DB } from './db.js';

/**
 * Исходящие интеграции идут через таблицу outbox: запись создаётся в той же транзакции,
 * что и подтверждение точки, и отправляется воркером с повторами. Так статус не теряется,
 * если 1С или бэкенд клиентского приложения временно недоступны.
 */

/** Сообщение в 1С о пройденном чекпоинте рейса. 1С распространяет его на все накладные рейса. */
export interface OneCLocationMessage {
  type: 'trip_location_confirmed';
  pointId: number;
  tripExternalId: string | null;
  tripNumber: string;
  waybills: string[];
  checkpointCode: string | null;
  locationText: string;
  recordedAt: string;
  slotAt: string | null;
  confirmedAt: string;
  confirmedBy: string;
  next: { checkpointCode: string; phrase: string; expectedAt: string | null } | null;
}

/** Сообщение бэкенду приложения Red Express / ЛК для отправки push клиенту (п. 4.5.3) */
export interface ClientNotifyMessage {
  type: 'waybill_location_updated';
  clientId: string;
  waybillNumber: string;
  title: string;
  body: string;
  locationText: string;
  updatedAt: string;
}

export interface Sender {
  send(kind: 'onec' | 'client_notify', payload: unknown): Promise<void>;
}

export function enqueue(db: DB, kind: 'onec' | 'client_notify', payload: unknown, now: Date): void {
  db.prepare('INSERT INTO outbox (kind, payload, next_attempt_at, created_at) VALUES (?,?,?,?)').run(
    kind, JSON.stringify(payload), now.toISOString(), now.toISOString(),
  );
}

/** HTTP-отправка: в 1С (HTTP-сервис) и в бэкенд клиентского приложения (webhook). Без URL — сообщение остаётся в очереди для опроса 1С. */
export class HttpSender implements Sender {
  constructor(
    private opts: { onecUrl?: string; onecUser?: string; onecPassword?: string; clientWebhookUrl?: string; clientWebhookKey?: string },
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async send(kind: 'onec' | 'client_notify', payload: unknown): Promise<void> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    let url: string | undefined;
    if (kind === 'onec') {
      url = this.opts.onecUrl;
      if (this.opts.onecUser) {
        headers.Authorization = 'Basic ' + Buffer.from(`${this.opts.onecUser}:${this.opts.onecPassword ?? ''}`).toString('base64');
      }
    } else {
      url = this.opts.clientWebhookUrl;
      if (this.opts.clientWebhookKey) headers['X-Api-Key'] = this.opts.clientWebhookKey;
    }
    if (!url) throw new NotConfigured();
    const res = await this.fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

export class NotConfigured extends Error {
  constructor() {
    super('not configured');
  }
}

/** Отправляет накопившиеся сообщения. Повторы: 1, 2, 4 ... минут, но не реже раза в час. */
export async function flushOutbox(db: DB, sender: Sender, now: Date, limit = 50): Promise<{ sent: number; failed: number }> {
  const rows = db
    .prepare('SELECT id, kind, payload, attempts FROM outbox WHERE sent_at IS NULL AND next_attempt_at <= ? ORDER BY id LIMIT ?')
    .all(now.toISOString(), limit) as { id: number; kind: 'onec' | 'client_notify'; payload: string; attempts: number }[];
  let sent = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      await sender.send(row.kind, JSON.parse(row.payload));
      db.prepare('UPDATE outbox SET sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE id = ?').run(now.toISOString(), row.id);
      sent++;
    } catch (e) {
      const notConfigured = e instanceof NotConfigured;
      const delayMin = notConfigured ? 60 : Math.min(60, 2 ** row.attempts);
      db.prepare('UPDATE outbox SET attempts = attempts + ?, last_error = ?, next_attempt_at = ? WHERE id = ?').run(
        notConfigured ? 0 : 1, String((e as Error).message), new Date(now.getTime() + delayMin * 60_000).toISOString(), row.id,
      );
      failed++;
    }
  }
  return { sent, failed };
}

/**
 * Push водителю (data-only): будит приложение в момент среза, чтобы оно сняло координаты.
 * Используется Expo Push Service — он сам доставляет через FCM (Android) и APNs (iOS).
 */
export interface DriverPusher {
  wake(tokens: string[], slotAt: Date): Promise<void>;
}

export class ExpoDriverPusher implements DriverPusher {
  constructor(private accessToken?: string, private fetchImpl: typeof fetch = fetch) {}

  async wake(tokens: string[], slotAt: Date): Promise<void> {
    for (let i = 0; i < tokens.length; i += 100) {
      const messages = tokens.slice(i, i + 100).map((to) => ({
        to,
        data: { type: 'capture_location', slotAt: slotAt.toISOString() },
        priority: 'high',
        _contentAvailable: true,
      }));
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;
      const res = await this.fetchImpl('https://exp.host/--/api/v2/push/send', { method: 'POST', headers, body: JSON.stringify(messages) });
      if (!res.ok) throw new Error(`Expo push HTTP ${res.status}`);
    }
  }
}

export class NoopDriverPusher implements DriverPusher {
  async wake(): Promise<void> {}
}
