import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { Service } from './service.js';
import { buildApp } from './app.js';
import { NominatimGeocoder, NoopGeocoder } from './geocoder.js';
import { ExpoDriverPusher, HttpSender } from './integrations.js';
import { Scheduler } from './scheduler.js';
import { seedDraftCheckpoints } from './checkpoints.js';
import { Chat } from './chat.js';

const cfg = loadConfig();
if (!cfg.integrationApiKey) console.warn('INTEGRATION_API_KEY не задан: API для клиентского приложения закрыт');

const db = openDb(cfg.dbPath);
seedDraftCheckpoints(db);

const geocoder = cfg.geocoder.provider === 'none' ? new NoopGeocoder() : new NominatimGeocoder(cfg.geocoder);
const svc = new Service(db, cfg, geocoder);
const pusher = new ExpoDriverPusher(cfg.expoAccessToken);
const chat = new Chat(svc, pusher, (msg, err) => console.error(msg, err));
const app = buildApp(svc, { logger: true, chat });

const scheduler = new Scheduler(
  svc,
  new HttpSender({ clientWebhookUrl: cfg.clientNotify.webhookUrl, clientWebhookKey: cfg.clientNotify.apiKey }),
  pusher,
  (msg, err) => app.log.error({ err }, msg),
  chat,
);

await app.listen({ port: cfg.port, host: '0.0.0.0' });
scheduler.start();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    scheduler.stop();
    await app.close();
    db.close();
    process.exit(0);
  });
}
