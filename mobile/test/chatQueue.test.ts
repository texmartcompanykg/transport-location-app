import { describe, expect, it } from 'vitest';
import { CHUNK_SIZE, enqueueMessage, flushOutbox, readOutbox, retryMessage, type ChatTransport, type LocalFile, type UploadState } from '../src/chatQueue';
import type { KeyValueStore } from '../src/queue';

class MemStore implements KeyValueStore {
  m = new Map<string, string>();
  async getItem(k: string) { return this.m.get(k) ?? null; }
  async setItem(k: string, v: string) { this.m.set(k, v); }
}

class HttpError extends Error {
  constructor(public status: number, msg = `HTTP ${status}`) { super(msg); }
}

/** Сервер в памяти с обрывами связи */
class FakeServer implements ChatTransport {
  uploads = new Map<string, { size: number; data: number[] }>();
  messages: { clientUuid: string; kind: string; uploadId?: string | null; text?: string | null }[] = [];
  online = true;
  /** Обрыв после записи части: сервер принял, клиент ответа не получил */
  loseNextChunkResponse = false;
  failChunksAfter = Infinity;
  files = new Map<string, Uint8Array>();
  removed: string[] = [];

  private net() { if (!this.online) throw new TypeError('Network request failed'); }
  private state(id: string): UploadState {
    const u = this.uploads.get(id)!;
    return { uploadId: id, size: u.size, received: u.data.length, complete: u.data.length === u.size };
  }
  async startUpload(u: { uploadId: string; size: number }) {
    this.net();
    if (!this.uploads.has(u.uploadId)) this.uploads.set(u.uploadId, { size: u.size, data: [] });
    return this.state(u.uploadId);
  }
  async putChunk(id: string, offset: number, bytes: Uint8Array<ArrayBuffer>) {
    this.net();
    if (this.failChunksAfter-- <= 0) { this.online = false; throw new TypeError('Network request failed'); }
    const u = this.uploads.get(id)!;
    if (offset !== u.data.length) throw new HttpError(409);
    for (const b of bytes) u.data.push(b);
    if (this.loseNextChunkResponse) { this.loseNextChunkResponse = false; throw new TypeError('Network request failed'); }
    return this.state(id);
  }
  async readChunk(file: LocalFile, offset: number, length: number) {
    return this.files.get(file.uri)!.slice(offset, offset + length) as Uint8Array<ArrayBuffer>;
  }
  async sendMessage(m: { clientUuid: string; kind: string; uploadId?: string | null; text?: string | null }) {
    this.net();
    if (m.kind === 'text' && !m.text) throw new HttpError(400, 'Пустое сообщение');
    if (!this.messages.some((x) => x.clientUuid === m.clientUuid)) this.messages.push(m);
    return { message: { id: this.messages.length, clientUuid: m.clientUuid } };
  }
  async removeLocal(f: LocalFile) { this.removed.push(f.uri); }
}

const base = { sentAt: '2026-12-03T10:00:00.000Z' };

describe('очередь сообщений чата', () => {
  it('без связи сообщения ждут и уходят по порядку, без дублей', async () => {
    const store = new MemStore();
    const srv = new FakeServer();
    srv.online = false;
    await enqueueMessage(store, { ...base, clientUuid: 'a', kind: 'text', text: 'Первое' });
    await enqueueMessage(store, { ...base, clientUuid: 'b', kind: 'text', text: 'Второе' });
    await enqueueMessage(store, { ...base, clientUuid: 'b', kind: 'text', text: 'Второе' });
    expect(await flushOutbox(store, srv)).toEqual({ sent: 0, failed: 0, remaining: 2 });
    srv.online = true;
    expect(await flushOutbox(store, srv)).toEqual({ sent: 2, failed: 0, remaining: 0 });
    expect(srv.messages.map((m) => m.text)).toEqual(['Первое', 'Второе']);
  });

  it('файл докачивается с места обрыва, а не заново', async () => {
    const store = new MemStore();
    const srv = new FakeServer();
    const size = CHUNK_SIZE * 3 + 100;
    const data = new Uint8Array(size).map((_, i) => i % 251);
    srv.files.set('file:///v.mp4', data);
    await enqueueMessage(store, { ...base, clientUuid: 'v', kind: 'video', uploadId: 'up-v', file: { uri: 'file:///v.mp4', name: 'v.mp4', mime: 'video/mp4', size } });

    srv.failChunksAfter = 2; // две части прошли, потом связь пропала
    await flushOutbox(store, srv);
    expect(srv.uploads.get('up-v')!.data.length).toBe(CHUNK_SIZE * 2);
    expect((await readOutbox(store))[0].progress).toBeCloseTo((CHUNK_SIZE * 2) / size);

    srv.online = true;
    srv.failChunksAfter = Infinity;
    srv.loseNextChunkResponse = true; // часть дошла, ответ потерялся
    await flushOutbox(store, srv); // остановится на потерянном ответе
    expect(await flushOutbox(store, srv)).toMatchObject({ sent: 1, remaining: 0 });
    expect(Uint8Array.from(srv.uploads.get('up-v')!.data)).toEqual(data);
    expect(srv.messages).toEqual([expect.objectContaining({ clientUuid: 'v', kind: 'video', uploadId: 'up-v' })]);
    expect(srv.removed).toEqual(['file:///v.mp4']);
  });

  it('ошибка сервера 4xx — «Не отправлено» сразу, следующие сообщения уходят; «Повторить» возвращает в очередь', async () => {
    const store = new MemStore();
    const srv = new FakeServer();
    await enqueueMessage(store, { ...base, clientUuid: 'bad', kind: 'text', text: '' });
    await enqueueMessage(store, { ...base, clientUuid: 'ok', kind: 'text', text: 'ok' });
    expect(await flushOutbox(store, srv)).toEqual({ sent: 1, failed: 1, remaining: 0 });
    const [bad] = await readOutbox(store);
    expect(bad).toMatchObject({ clientUuid: 'bad', status: 'failed', error: 'Пустое сообщение' });
    await retryMessage(store, 'bad');
    expect((await readOutbox(store))[0].status).toBe('queued');
  });

  it('без связи больше суток — «Не отправлено»', async () => {
    const store = new MemStore();
    const srv = new FakeServer();
    srv.online = false;
    await enqueueMessage(store, { ...base, clientUuid: 'x', kind: 'text', text: 'привет' });
    let t = new Date('2026-12-03T10:00:00Z');
    await flushOutbox(store, srv, { now: () => t });
    expect((await readOutbox(store))[0].status).toBe('queued');
    t = new Date('2026-12-04T11:00:00Z');
    await flushOutbox(store, srv, { now: () => t });
    expect((await readOutbox(store))[0].status).toBe('failed');
  });
});
