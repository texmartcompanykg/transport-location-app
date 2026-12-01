import { openDb } from '../src/db.js';
import { Service } from '../src/service.js';
import { buildApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { seedDraftCheckpoints } from '../src/checkpoints.js';
import { hashPassword } from '../src/auth.js';
import type { Geocoder, GeocodeResult } from '../src/geocoder.js';
import type { DriverPusher, Sender } from '../src/integrations.js';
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
  async wake(tokens: string[], slotAt: Date) {
    this.calls.push({ tokens, slotAt });
  }
}

export const API_KEY = 'test-key';

export async function setup(overrides: Partial<Config> = {}) {
  const clock = { t: new Date('2026-11-30T03:00:00Z') }; // 09:00 по Бишкеку
  const cfg: Config = { ...loadConfig(), dbPath: ':memory:', integrationApiKey: API_KEY, ...overrides };
  const db = openDb(':memory:');
  seedDraftCheckpoints(db);
  const geocoder = new FakeGeocoder();
  const svc = new Service(db, cfg, geocoder, () => clock.t);
  const app = buildApp(svc);
  const sender = new FakeSender();
  const pusher = new FakePusher();
  const scheduler = new Scheduler(svc, sender, pusher);

  db.prepare('INSERT INTO logists (login, full_name, password_hash, created_at) VALUES (?,?,?,?)').run('logist', 'Айгуль Логист', hashPassword('secret123'), clock.t.toISOString());
  const adminLogin = await app.inject({ method: 'POST', url: '/api/admin/login', payload: { login: 'logist', password: 'secret123' } });
  const adminToken = adminLogin.json().token as string;

  const admin = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as any, url, payload: payload as any, headers: { authorization: `Bearer ${adminToken}` } });
  const integ = (method: string, url: string, payload?: unknown) =>
    app.inject({ method: method as any, url, payload: payload as any, headers: { 'x-api-key': API_KEY } });

  async function createDriver(phone = '+996700111222', vehiclePlate: string | null = '01KG123ABC', password = 'driverpass') {
    const r = await admin('POST', '/api/admin/drivers', { phone, fullName: 'Иванов Иван', password, vehiclePlate });
    const login = await app.inject({ method: 'POST', url: '/api/driver/login', payload: { phone, password } });
    const token = login.json().token as string;
    const driver = (method: string, url: string, payload?: unknown) =>
      app.inject({ method: method as any, url, payload: payload as any, headers: { authorization: `Bearer ${token}` } });
    return { id: r.json().id as number, driver };
  }

  return { clock, cfg, db, svc, app, sender, pusher, scheduler, geocoder, admin, integ, createDriver };
}
