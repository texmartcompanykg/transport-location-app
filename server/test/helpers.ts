import { openDb } from '../src/db.js';
import { Service } from '../src/service.js';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { seedDraftCheckpoints } from '../src/checkpoints.js';
import { hashPassword } from '../src/auth.js';
import type { Geocoder, GeocodeResult } from '../src/geocoder.js';
import type { ChatPush, DriverPusher, Sender } from '../src/integrations.js';
import { Chat } from '../src/chat.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Scheduler } from '../src/scheduler.js';

export class FakeGeocoder implements Geocoder {
  result: GeocodeResult | null = { text: 'Казахстан, Актюбинская область, Актобе (трасса M-32)', country: 'Казахстан' };
  async reverse() {
    return this.result;
  }
}

export class FakeSender implements Sender {
  sent: { kind: string; payload: any }[] = [];
  fail = false;
  async send(kind: 'client_notify', payload: unknown) {
    if (this.fail) throw new Error('down');
    this.sent.push({ kind, payload });
  }
}

export class FakePusher implements DriverPusher {
  calls: { tokens: string[]; slotAt: Date }[] = [];
  chats: { token: string; push: ChatPush }[] = [];
  async wake(tokens: string[], slotAt: Date) {
    this.calls.push({ tokens, slotAt });
  }
  async chatMessage(token: string, push: ChatPush) {
    this.chats.push({ token, push });
  }
}

export const API_KEY = 'test-key';

export async function setup(overrides: Partial<Config> = {}) {
  const clock = { t: new Date('2026-11-30T03:00:00Z') }; // 09:00 по Бишкеку
  const base = loadConfig();
  const cfg: Config = {
    ...base,
    dbPath: ':memory:',
    integrationApiKey: API_KEY,
    chat: { ...base.chat, filesDir: mkdtempSync(join(tmpdir(), 'chat-files-')), fileUrlSecret: 'test-secret' },
    ...overrides,
  };
  const db = openDb(':memory:');
  seedDraftCheckpoints(db);
  const geocoder = new FakeGeocoder();
  const svc = new Service(db, cfg, geocoder, () => clock.t);
  const sender = new FakeSender();
  const pusher = new FakePusher();
  const chat = new Chat(svc, pusher);
  const app = buildApp(svc, { chat });
  const scheduler = new Scheduler(svc, sender, pusher, () => {}, chat);

  db.prepare('INSERT INTO logists (login, full_name, password_hash, created_at) VALUES (?,?,?,?)').run('logist', 'Айгуль Логист', hashPassword('secret123'), clock.t.toISOString());
  const adminLogin = await app.inject({ method: 'POST', url: '/api/admin/login', payload: { login: 'logist', password: 'secret123' } });
  const adminToken = adminLogin.json().token as string;

  const admin = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as any, url, payload: payload as any, headers: { authorization: `Bearer ${adminToken}` } });
  const adminRaw = (method: string, url: string, body: Buffer) =>
    app.inject({ method: method as any, url, payload: body, headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/octet-stream' } });
  const integ = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as any, url, payload: payload as any, headers: { 'x-api-key': API_KEY } });

  async function createDriver(phone = '+996700111222', vehiclePlate: string | null = '01KG123ABC', password = 'driverpass') {
    const r = await admin('POST', '/api/admin/drivers', { phone, fullName: 'Иванов Иван', password, vehiclePlate });
    const login = await app.inject({ method: 'POST', url: '/api/driver/login', payload: { phone, password } });
    const token = login.json().token as string;
    const driver = (method: string, url: string, payload?: unknown) =>
      app.inject({ method: method as any, url, payload: payload as any, headers: { authorization: `Bearer ${token}` } });
    const raw = (method: string, url: string, body: Buffer) =>
      app.inject({ method: method as any, url, payload: body, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' } });
    return { id: r.json().id as number, driver, raw, token };
  }

  return { clock, cfg, db, svc, app, chat, sender, pusher, scheduler, geocoder, admin, adminRaw, integ, createDriver };
}
