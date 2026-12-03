/**
 * Очередь исходящих сообщений чата (ТЗ, п. 12.3). Сообщение сразу сохраняется на телефоне и показывается
 * в переписке со статусом «Отправляется». Файл загружается частями: после обрыва связи загрузка
 * продолжается с места, которое подтвердил сервер. Повторная отправка не создаёт дублей (clientUuid).
 * Модуль не зависит от React Native: хранилище и сеть передаются снаружи — так его можно тестировать.
 */
import type { KeyValueStore } from './queue';

export type ChatKind = 'text' | 'voice' | 'photo' | 'video' | 'file' | 'location';

export interface LocalFile {
  uri: string;
  name: string;
  mime: string;
  size: number;
}

export interface OutgoingMessage {
  clientUuid: string;
  kind: ChatKind;
  text?: string | null;
  file?: LocalFile | null;
  /** Идентификатор загрузки файла (создаётся вместе с сообщением, не меняется при повторах) */
  uploadId?: string | null;
  durationSec?: number | null;
  lat?: number | null;
  lon?: number | null;
  /** Когда водитель нажал «Отправить» */
  sentAt: string;
  status: 'queued' | 'failed';
  /** Доля загруженного файла, 0..1 */
  progress?: number;
  error?: string | null;
  /** С какого момента не удаётся отправить: через 24 часа сообщение помечается «Не отправлено» */
  failingSince?: string | null;
}

export interface UploadState {
  uploadId: string;
  size: number;
  received: number;
  complete: boolean;
}

/** Сетевой слой. Ошибка с status 4xx (кроме 408/409/429) считается окончательной: повтор её не исправит */
export interface ChatTransport {
  startUpload(input: { uploadId: string; name: string; mime: string; size: number }): Promise<UploadState>;
  putChunk(uploadId: string, offset: number, bytes: Uint8Array<ArrayBuffer>): Promise<UploadState>;
  readChunk(file: LocalFile, offset: number, length: number): Promise<Uint8Array<ArrayBuffer>>;
  sendMessage(m: {
    clientUuid: string;
    kind: ChatKind;
    text?: string | null;
    uploadId?: string | null;
    durationSec?: number | null;
    lat?: number | null;
    lon?: number | null;
    sentAt: string;
  }): Promise<{ message: { id: number; clientUuid: string } }>;
  /** Удалить локальную копию файла после отправки */
  removeLocal?(file: LocalFile): Promise<void>;
}

export const CHAT_QUEUE_KEY = 'reDriver.chatOutbox.v1';
export const CHUNK_SIZE = 512 * 1024;
export const GIVE_UP_AFTER_MS = 24 * 3600_000;

export async function readOutbox(store: KeyValueStore): Promise<OutgoingMessage[]> {
  try {
    const raw = await store.getItem(CHAT_QUEUE_KEY);
    return raw ? (JSON.parse(raw) as OutgoingMessage[]) : [];
  } catch {
    return [];
  }
}

async function write(store: KeyValueStore, items: OutgoingMessage[]) {
  await store.setItem(CHAT_QUEUE_KEY, JSON.stringify(items));
}

async function update(store: KeyValueStore, clientUuid: string, patch: Partial<OutgoingMessage> | null) {
  const items = await readOutbox(store);
  const next = patch === null ? items.filter((x) => x.clientUuid !== clientUuid) : items.map((x) => (x.clientUuid === clientUuid ? { ...x, ...patch } : x));
  await write(store, next);
}

export async function enqueueMessage(store: KeyValueStore, m: Omit<OutgoingMessage, 'status'>): Promise<void> {
  const items = await readOutbox(store);
  if (items.some((x) => x.clientUuid === m.clientUuid)) return;
  items.push({ ...m, status: 'queued', progress: 0 });
  await write(store, items);
}

/** «Повторить» для сообщения «Не отправлено» */
export async function retryMessage(store: KeyValueStore, clientUuid: string): Promise<void> {
  await update(store, clientUuid, { status: 'queued', error: null, failingSince: null });
}

/** Водитель удаляет неотправленное сообщение из очереди */
export async function removeMessage(store: KeyValueStore, clientUuid: string): Promise<OutgoingMessage | null> {
  const m = (await readOutbox(store)).find((x) => x.clientUuid === clientUuid) ?? null;
  await update(store, clientUuid, null);
  return m;
}

export function isPermanent(e: unknown): boolean {
  const status = (e as { status?: number })?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && ![401, 408, 409, 429].includes(status);
}

let flushing: Promise<FlushResult> | null = null;

export interface FlushResult {
  sent: number;
  failed: number;
  remaining: number;
}

/**
 * Отправляет очередь по порядку. Первое сообщение, которое не удалось отправить из-за связи, останавливает
 * отправку, чтобы логист получил сообщения в том порядке, в котором их писал водитель.
 * Параллельные вызовы объединяются в один.
 */
export function flushOutbox(
  store: KeyValueStore,
  t: ChatTransport,
  opts: { now?: () => Date; onProgress?: (clientUuid: string, progress: number) => void } = {},
): Promise<FlushResult> {
  if (!flushing) flushing = doFlush(store, t, opts).finally(() => (flushing = null));
  return flushing;
}

async function doFlush(store: KeyValueStore, t: ChatTransport, opts: { now?: () => Date; onProgress?: (clientUuid: string, progress: number) => void }): Promise<FlushResult> {
  const now = opts.now ?? (() => new Date());
  let sent = 0;
  let failed = 0;
  for (const m of await readOutbox(store)) {
    if (m.status === 'failed') continue;
    // Пока шла отправка предыдущего, водитель мог удалить это сообщение
    if (!(await readOutbox(store)).some((x) => x.clientUuid === m.clientUuid)) continue;
    try {
      if (m.file && m.uploadId) await upload(store, t, m, opts.onProgress);
      await t.sendMessage({
        clientUuid: m.clientUuid, kind: m.kind, text: m.text ?? null, uploadId: m.file ? m.uploadId : null,
        durationSec: m.durationSec ?? null, lat: m.lat ?? null, lon: m.lon ?? null, sentAt: m.sentAt,
      });
      await update(store, m.clientUuid, null);
      if (m.file) await t.removeLocal?.(m.file).catch(() => {});
      sent++;
    } catch (e) {
      const since = m.failingSince ?? now().toISOString();
      const giveUp = isPermanent(e) || now().getTime() - new Date(since).getTime() > GIVE_UP_AFTER_MS;
      await update(store, m.clientUuid, { failingSince: since, error: (e as Error).message, status: giveUp ? 'failed' : 'queued' });
      if (giveUp) {
        failed++;
        continue;
      }
      break; // нет связи: остальное подождёт, порядок сохраняется
    }
  }
  return { sent, failed, remaining: (await readOutbox(store)).filter((x) => x.status === 'queued').length };
}

async function upload(store: KeyValueStore, t: ChatTransport, m: OutgoingMessage, onProgress?: (clientUuid: string, progress: number) => void) {
  const f = m.file!;
  let st = await t.startUpload({ uploadId: m.uploadId!, name: f.name, mime: f.mime, size: f.size });
  while (!st.complete) {
    const progress = st.received / st.size;
    onProgress?.(m.clientUuid, progress);
    await update(store, m.clientUuid, { progress });
    const bytes = await t.readChunk(f, st.received, Math.min(CHUNK_SIZE, st.size - st.received));
    try {
      st = await t.putChunk(m.uploadId!, st.received, bytes);
    } catch (e) {
      // Сервер принял часть, но ответ потерялся: узнаём, сколько у него есть, и продолжаем с этого места
      if ((e as { status?: number }).status === 409) st = await t.startUpload({ uploadId: m.uploadId!, name: f.name, mime: f.mime, size: f.size });
      else throw e;
    }
  }
  onProgress?.(m.clientUuid, 1);
}
