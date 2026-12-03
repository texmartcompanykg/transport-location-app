import type { DB } from './db.js';

/**
 * Исходящие уведомления идут через таблицу outbox: запись создаётся в той же транзакции,
 * что и подтверждение точки, и отправляется воркером с повторами. Так уведомление не теряется,
 * если бэкенд клиентского приложения временно недоступен.
 */

/**
 * Сообщение бэкенду приложения Red Express / ЛК для отправки push клиенту (п. 4.5.3).
 * Push уходит не на каждую точку, а только по событиям:
 * checkpoint_passed — груз прошёл чекпоинт; delay — срок прибытия сдвинулся позже; arrived — груз прибыл на склад.
 * По нажатию приложение открывает экран рейса по накладной (deepLink).
 */
export interface ClientNotifyMessage {
  type: 'waybill_event';
  event: 'checkpoint_passed' | 'delay' | 'arrived';
  clientId: string;
  waybillNumber: string;
  title: string;
  body: string;
  locationText: string | null;
  eta: { date: string; daysLeft: number; manual: boolean } | null;
  deepLink: { screen: 'trip'; waybillNumber: string };
  createdAt: string;
}

export interface Sender {
  send(kind: OutboxKind, payload: unknown): Promise<void>;
}

export type OutboxKind = 'client_notify';

export function enqueue(db: DB, kind: OutboxKind, payload: unknown, now: Date): void {
  db.prepare('INSERT INTO outbox (kind, payload, next_attempt_at, created_at) VALUES (?,?,?,?)').run(
    kind, JSON.stringify(payload), now.toISOString(), now.toISOString(),
  );
}

/** HTTP-отправка в бэкенд клиентского приложения (webhook), который рассылает push. Без URL сообщение ждёт в очереди. */
export class HttpSender implements Sender {
  constructor(
    private opts: { clientWebhookUrl?: string; clientWebhookKey?: string },
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async send(_kind: OutboxKind, payload: unknown): Promise<void> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.opts.clientWebhookKey) headers['X-Api-Key'] = this.opts.clientWebhookKey;
    const url = this.opts.clientWebhookUrl;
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
    .all(now.toISOString(), limit) as { id: number; kind: OutboxKind; payload: string; attempts: number }[];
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
export interface ChatPush {
  title: string;
  body: string;
  badge: number;
  messageId: number;
}

export interface DriverPusher {
  wake(tokens: string[], slotAt: Date): Promise<void>;
  /** Видимое уведомление о новом сообщении логиста в чате (ТЗ, п. 12.4.1) */
  chatMessage(token: string, push: ChatPush): Promise<void>;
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
      await this.post(messages);
    }
  }

  async chatMessage(token: string, push: ChatPush): Promise<void> {
    await this.post([
      {
        to: token,
        title: push.title,
        body: push.body,
        badge: push.badge,
        sound: 'default',
        priority: 'high',
        channelId: 'chat',
        data: { type: 'chat_message', messageId: push.messageId },
      },
    ]);
  }

  private async post(messages: unknown[]) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;
    const res = await this.fetchImpl('https://exp.host/--/api/v2/push/send', { method: 'POST', headers, body: JSON.stringify(messages) });
    if (!res.ok) throw new Error(`Expo push HTTP ${res.status}`);
  }
}

export class NoopDriverPusher implements DriverPusher {
  async wake(): Promise<void> {}
  async chatMessage(): Promise<void> {}
}
