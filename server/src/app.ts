import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import fastifyStatic from '@fastify/static';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { z, ZodError } from 'zod';
import { AppError, Service, normalizePhone as normalize } from './service.js';
import { bearer, createSession, deleteSession, resolveSession, safeEqual, verifyPassword } from './auth.js';
import { listCheckpoints } from './checkpoints.js';
import { nextSlot, previousSlot } from './slots.js';

const here = dirname(fileURLToPath(import.meta.url));

declare module 'fastify' {
  interface FastifyRequest {
    driverId?: number;
    logist?: { id: number; login: string; full_name: string };
  }
}

const tripStatus = z.enum(['planned', 'in_transit', 'arrived', 'completed', 'cancelled']);

export function buildApp(svc: Service, opts: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, trustProxy: true });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) return reply.status(err.status).send({ error: err.code, message: err.message });
    if (err instanceof ZodError) return reply.status(400).send({ error: 'VALIDATION', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if ((err as any).statusCode && (err as any).statusCode < 500) return reply.status((err as any).statusCode).send({ error: 'BAD_REQUEST', message: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: 'INTERNAL', message: 'Внутренняя ошибка' });
  });

  app.get('/health', async () => ({ ok: true }));

  // ================= Приложение водителя =================
  const driverAuth = async (req: FastifyRequest) => {
    const id = resolveSession(svc.db, bearer(req.headers.authorization), 'driver', svc.now());
    if (!id) throw new AppError(401, 'UNAUTHORIZED', 'Требуется вход');
    const d = svc.getDriver(id);
    if (!d?.active) throw new AppError(401, 'UNAUTHORIZED', 'Учётная запись отключена');
    if (d.role !== 'international') throw new AppError(403, 'NOT_INTERNATIONAL', 'Приложение доступно только водителям международных рейсов');
    req.driverId = id;
  };

  app.post('/api/driver/login', async (req) => {
    const body = z.object({ phone: z.string().min(5), password: z.string().min(1) }).parse(req.body);
    const row = svc.db.prepare('SELECT id, password_hash, active, role FROM drivers WHERE phone = ?').get(normalize(body.phone)) as any;
    if (!row || !row.active || !verifyPassword(body.password, row.password_hash)) throw new AppError(401, 'BAD_CREDENTIALS', 'Неверный телефон или пароль');
    if (row.role !== 'international') throw new AppError(403, 'NOT_INTERNATIONAL', 'Приложение доступно только водителям международных рейсов');
    return { token: createSession(svc.db, 'driver', row.id, svc.now()), driver: publicDriver(svc.getDriver(row.id)) };
  });

  app.register(async (r) => {
    r.addHook('preHandler', driverAuth);

    r.post('/api/driver/logout', async (req) => {
      deleteSession(svc.db, bearer(req.headers.authorization)!);
      svc.setDriverPushToken(req.driverId!, null, null);
      return { ok: true };
    });

    /** Текущий рейс и расписание срезов. Если рейса нет — приложение ничего не передаёт. */
    r.get('/api/driver/me', async (req) => {
      const trip = svc.activeTripForDriver(req.driverId!);
      const now = svc.now();
      return {
        driver: publicDriver(svc.getDriver(req.driverId!)),
        trip: trip && { id: trip.id, number: trip.number, route: trip.route, departureDate: trip.departure_date, vehicle: trip.vehicle, status: trip.status },
        tracking: (() => {
          const st = svc.getSettings();
          return { enabled: st.trackingEnabled, intervalMinutes: st.trackingIntervalMinutes };
        })(),
        schedule: {
          slotHoursBishkek: svc.cfg.slotHoursBishkek,
          windowMinutes: svc.cfg.noDataAfterMinutes,
          previousSlot: previousSlot(now, svc.cfg.slotHoursBishkek).toISOString(),
          nextSlot: nextSlot(now, svc.cfg.slotHoursBishkek).toISOString(),
        },
        serverTime: now.toISOString(),
      };
    });

    /** Живой трек: приложение отправляет автоматически раз в N минут, пачкой из офлайн-очереди */
    r.post('/api/driver/track', async (req) => {
      const point = z.object({
        clientUuid: z.string().min(8).max(64),
        tripId: z.number().int().positive().optional(),
        lat: z.number().min(-90).max(90),
        lon: z.number().min(-180).max(180),
        accuracy: z.number().nonnegative().nullable().optional(),
        speed: z.number().nonnegative().nullable().optional(),
        recordedAt: z.string().datetime({ offset: true }),
        battery: z.number().int().min(0).max(100).nullable().optional(),
      });
      const body = z.object({ points: z.array(point).min(1).max(500) }).parse(req.body);
      const { results, slotPointIds } = svc.ingestTrack(req.driverId!, body.points);
      for (const id of slotPointIds) void svc.geocodePoint(id).catch((e) => app.log.warn(e));
      const st = svc.getSettings();
      return { results, tracking: !!svc.activeTripForDriver(req.driverId!) && st.trackingEnabled, intervalMinutes: st.trackingIntervalMinutes };
    });

    r.post('/api/driver/push-token', async (req) => {
      const body = z.object({ token: z.string().min(10).max(500), platform: z.enum(['android', 'ios']) }).parse(req.body);
      svc.setDriverPushToken(req.driverId!, body.token, body.platform);
      return { ok: true };
    });

    r.post('/api/driver/location-status', async (req) => {
      const body = z.object({ permission: z.enum(['always', 'when_in_use', 'denied', 'unknown']), servicesEnabled: z.boolean() }).parse(req.body);
      return svc.reportLocationStatus(req.driverId!, body);
    });

    /** Пакет точек (офлайн-очередь отправляет всё накопленное разом) */
    r.post('/api/driver/points', async (req) => {
      const point = z.object({
        clientUuid: z.string().min(8).max(64),
        tripId: z.number().int().positive().optional(),
        lat: z.number().min(-90).max(90),
        lon: z.number().min(-180).max(180),
        accuracy: z.number().nonnegative().nullable().optional(),
        recordedAt: z.string().datetime({ offset: true }),
        battery: z.number().int().min(0).max(100).nullable().optional(),
      });
      const body = z.object({ points: z.array(point).min(1).max(100) }).parse(req.body);
      const results = [];
      for (const p of body.points) {
        try {
          const { point: saved, duplicate } = svc.ingestPoint(req.driverId!, p);
          results.push({ clientUuid: p.clientUuid, status: duplicate ? 'duplicate' : 'accepted', pointId: saved.id });
          if (!duplicate) void svc.geocodePoint(saved.id).catch((e) => app.log.warn(e));
        } catch (e) {
          if (!(e instanceof AppError)) throw e;
          // Отклонённая точка не вернётся в очередь: повтор её не исправит
          results.push({ clientUuid: p.clientUuid, status: 'rejected', error: e.code, message: e.message });
        }
      }
      const trip = svc.activeTripForDriver(req.driverId!);
      return { results, tracking: !!trip };
    });
  });

  // ================= Админ-панель логиста =================
  const logistAuth = async (req: FastifyRequest) => {
    const token = bearer(req.headers.authorization);
    const id = resolveSession(svc.db, token, 'logist', svc.now());
    if (!id) throw new AppError(401, 'UNAUTHORIZED', 'Требуется вход');
    req.logist = svc.db.prepare('SELECT id, login, full_name FROM logists WHERE id = ?').get(id) as any;
  };
  const by = (req: FastifyRequest) => `${req.logist!.full_name} (${req.logist!.login})`;

  app.post('/api/admin/login', async (req) => {
    const body = z.object({ login: z.string(), password: z.string() }).parse(req.body);
    const row = svc.db.prepare('SELECT * FROM logists WHERE login = ?').get(body.login) as any;
    if (!row || !verifyPassword(body.password, row.password_hash)) throw new AppError(401, 'BAD_CREDENTIALS', 'Неверный логин или пароль');
    return { token: createSession(svc.db, 'logist', row.id, svc.now()), logist: { login: row.login, fullName: row.full_name } };
  });

  app.register(async (r) => {
    r.addHook('preHandler', logistAuth);
    const id = (req: FastifyRequest) => z.coerce.number().int().positive().parse((req.params as any).id);

    r.post('/api/admin/logout', async (req) => {
      deleteSession(svc.db, bearer(req.headers.authorization)!);
      return { ok: true };
    });
    r.get('/api/admin/me', async (req) => ({ logist: req.logist, config: { slotHoursBishkek: svc.cfg.slotHoursBishkek, autoConfirm: svc.cfg.autoConfirmOnNextSlot } }));

    // Водители
    r.get('/api/admin/drivers', async () => svc.listDrivers());
    r.post('/api/admin/drivers', async (req) => {
      const b = z
        .object({ phone: z.string().min(5), fullName: z.string().min(2), password: z.string().min(6), externalId: z.string().nullish(), role: z.enum(['sprinter', 'international']).optional() })
        .parse(req.body);
      return svc.createDriver(b);
    });
    r.post('/api/admin/drivers/:id/password', async (req) => {
      svc.setDriverPassword(id(req), z.object({ password: z.string().min(6) }).parse(req.body).password);
      return { ok: true };
    });
    r.post('/api/admin/drivers/:id/active', async (req) => {
      const { active } = z.object({ active: z.boolean() }).parse(req.body);
      svc.db.prepare('UPDATE drivers SET active = ? WHERE id = ?').run(active ? 1 : 0, id(req));
      return { ok: true };
    });

    // Рейсы
    r.get('/api/admin/trips', async (req) => svc.listTrips({ active: (req.query as any).active === '1' }));
    r.post('/api/admin/trips', async (req) => {
      const b = z
        .object({
          externalId: z.string().nullish(), number: z.string().min(1), route: z.string().min(1), departureDate: z.string().nullish(),
          vehicle: z.string().nullish(), routeCode: z.string().nullish(), waybills: z.array(z.object({ number: z.string(), clientId: z.string().nullish() })).optional(),
        })
        .parse(req.body);
      return svc.upsertTrip(b);
    });
    r.get('/api/admin/trips/:id', async (req) => {
      const t = svc.getTrip(id(req));
      return { trip: t, waybills: svc.tripWaybills(t.id), drivers: svc.driverHistory(t.id), points: svc.listPoints({ tripId: t.id }) };
    });
    r.post('/api/admin/trips/:id/driver', async (req) => {
      const b = z.object({ driverId: z.number().int().positive().nullable(), reason: z.string().optional() }).parse(req.body);
      return b.driverId ? svc.assignDriver(id(req), b.driverId, by(req), b.reason) : svc.unassignDriver(id(req), by(req), b.reason);
    });
    r.post('/api/admin/trips/:id/status', async (req) => svc.setTripStatus(id(req), z.object({ status: tripStatus }).parse(req.body).status, by(req)));

    // Точки
    r.get('/api/admin/points', async (req) => {
      const q = z.object({ status: z.enum(['pending', 'confirmed', 'rejected']).optional(), slotAt: z.string().optional(), tripId: z.coerce.number().optional() }).parse(req.query);
      return svc.listPoints(q);
    });
    r.get('/api/admin/slots', async () => {
      return svc.db
        .prepare(`SELECT slot_at, COUNT(*) AS total, SUM(status = 'pending') AS pending FROM location_points
                  WHERE slot_at IS NOT NULL GROUP BY slot_at ORDER BY slot_at DESC LIMIT 30`)
        .all();
    });
    r.post('/api/admin/points/:id/confirm', async (req) => {
      const b = z.object({ checkpointId: z.number().int().positive().nullable().optional(), text: z.string().max(300).nullable().optional() }).parse(req.body ?? {});
      return svc.confirmPoint(id(req), by(req), b);
    });
    r.post('/api/admin/points/:id/reject', async (req) => svc.rejectPoint(id(req), by(req)));
    r.post('/api/admin/points/confirm-slot', async (req) => svc.confirmSlot(z.object({ slotAt: z.string().datetime() }).parse(req.body).slotAt, by(req)));

    // Чекпоинты
    r.get('/api/admin/checkpoints', async (req) => listCheckpoints(svc.db, (req.query as any).route));
    r.post('/api/admin/checkpoints', async (req) => {
      const b = z
        .object({
          id: z.number().int().positive().optional(), routeCode: z.string().min(1), seq: z.number().int(), code: z.string().min(1), phrase: z.string().min(1),
          kind: z.enum(['city', 'territory', 'border', 'destination']), country: z.string().nullish(),
          zones: z.array(z.object({ lat: z.number(), lon: z.number(), radiusKm: z.number().positive() })).default([]),
          daysToNext: z.number().nonnegative().nullish(), active: z.boolean().default(true),
        })
        .parse(req.body);
      const args = [b.routeCode, b.seq, b.code, b.phrase, b.kind, b.country ?? null, JSON.stringify(b.zones), b.daysToNext ?? null, b.active ? 1 : 0];
      if (b.id) svc.db.prepare('UPDATE checkpoints SET route_code=?, seq=?, code=?, phrase=?, kind=?, country=?, zones=?, days_to_next=?, active=? WHERE id=?').run(...args, b.id);
      else svc.db.prepare('INSERT INTO checkpoints (route_code, seq, code, phrase, kind, country, zones, days_to_next, active) VALUES (?,?,?,?,?,?,?,?,?)').run(...args);
      return listCheckpoints(svc.db, b.routeCode);
    });

    // Живой трек и настройки
    r.get('/api/admin/live', async () => svc.liveTrips());
    r.get('/api/admin/trips/:id/track', async (req) => {
      const q = z.object({ from: z.string().optional(), to: z.string().optional() }).parse(req.query);
      return svc.tripTrack(id(req), q.from, q.to);
    });
    r.get('/api/admin/settings', async () => svc.getSettings());
    r.put('/api/admin/settings', async (req) => {
      const b = z
        .object({
          trackingEnabled: z.boolean().optional(),
          trackingIntervalMinutes: z.number().int().min(1).max(60).optional(),
          noSignalAlertMinutes: z.number().int().min(10).max(24 * 60).optional(),
        })
        .parse(req.body);
      return svc.updateSettings(b);
    });

    // Уведомления и отчёты
    r.get('/api/admin/alerts', async (req) => svc.listAlerts((req.query as any).all !== '1'));
    r.post('/api/admin/alerts/:id/ack', async (req) => {
      svc.acknowledgeAlert(id(req), by(req));
      return { ok: true };
    });
    r.get('/api/admin/reports/no-data', async (req) => {
      const q = z.object({ from: z.string(), to: z.string() }).parse(req.query);
      return svc.noDataReport(q.from, q.to);
    });
    r.get('/api/admin/outbox', async () =>
      svc.db.prepare('SELECT id, kind, attempts, last_error, next_attempt_at, sent_at, created_at FROM outbox ORDER BY id DESC LIMIT 100').all(),
    );
  });

  // ================= Интеграции: 1С и бэкенд приложения Red Express / ЛК =================
  const integrationAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const key = req.headers['x-api-key'];
    if (!svc.cfg.integrationApiKey || typeof key !== 'string' || !safeEqual(key, svc.cfg.integrationApiKey)) {
      return reply.status(401).send({ error: 'UNAUTHORIZED', message: 'Неверный X-Api-Key' });
    }
  };

  app.register(async (r) => {
    r.addHook('preHandler', integrationAuth);
    const ext = (req: FastifyRequest) => z.string().min(1).parse((req.params as any).externalId);
    const driverRef = z.object({ driverExternalId: z.string().optional(), driverPhone: z.string().optional() });

    /** 1С создаёт/обновляет рейс с накладными; можно сразу передать водителя и статус */
    r.put('/api/1c/trips/:externalId', async (req) => {
      const b = z
        .object({
          number: z.string().min(1), route: z.string().min(1), departureDate: z.string().nullish(), vehicle: z.string().nullish(), routeCode: z.string().nullish(),
          status: tripStatus.optional(), waybills: z.array(z.object({ number: z.string(), clientId: z.string().nullish() })).optional(),
        })
        .merge(driverRef)
        .parse(req.body);
      let trip = svc.upsertTrip({ ...b, externalId: ext(req) });
      if (b.driverExternalId || b.driverPhone) {
        trip = svc.assignDriver(trip.id, svc.findDriver({ externalId: b.driverExternalId, phone: b.driverPhone }), '1С');
      }
      if (b.status && b.status !== trip.status) trip = svc.setTripStatus(trip.id, b.status, '1С');
      return trip;
    });
    r.post('/api/1c/trips/:externalId/driver', async (req) => {
      const b = driverRef.extend({ reason: z.string().optional() }).parse(req.body);
      const trip = svc.tripByExternalId(ext(req));
      if (!b.driverExternalId && !b.driverPhone) return svc.unassignDriver(trip.id, '1С', b.reason);
      return svc.assignDriver(trip.id, svc.findDriver({ externalId: b.driverExternalId, phone: b.driverPhone }), '1С', b.reason);
    });
    r.post('/api/1c/trips/:externalId/status', async (req) => {
      return svc.setTripStatus(svc.tripByExternalId(ext(req)).id, z.object({ status: tripStatus }).parse(req.body).status, '1С');
    });
    /** Режим опроса: 1С забирает подтверждённые местоположения после последнего полученного id */
    r.get('/api/1c/location-updates', async (req) => {
      const q = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(500).default(200) }).parse(req.query);
      return svc.confirmedUpdatesSince(q.after, q.limit);
    });

    /** Для приложения Red Express и личного кабинета: блок местоположения под накладной */
    r.get('/api/client/waybills/:number/location', async (req) => svc.waybillLocation(z.string().parse((req.params as any).number)));
    r.get('/api/client/clients/:clientId/push', async (req) => ({ enabled: svc.getClientPush((req.params as any).clientId) }));
    r.put('/api/client/clients/:clientId/push', async (req) => {
      const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
      svc.setClientPush((req.params as any).clientId, enabled);
      return { enabled };
    });
  });

  // Статика админ-панели
  app.register(fastifyStatic, { root: join(here, '..', 'public'), prefix: '/' });
  app.get('/', async (_req, reply) => reply.redirect('/admin/'));

  return app;
}

function publicDriver(d: any) {
  return d && { id: d.id, fullName: d.full_name, phone: d.phone };
}
