/** Создать учётную запись логиста: npm run create-admin -- <login> "<ФИО>" <пароль> */
import { loadConfig } from '../config.js';
import { openDb } from '../db.js';
import { hashPassword } from '../auth.js';

const [login, fullName, password] = process.argv.slice(2);
if (!login || !fullName || !password || password.length < 8) {
  console.error('Использование: npm run create-admin -- <login> "<ФИО>" <пароль не короче 8 символов>');
  process.exit(1);
}
const db = openDb(loadConfig().dbPath);
db.prepare(
  'INSERT INTO logists (login, full_name, password_hash, created_at) VALUES (?,?,?,?) ON CONFLICT(login) DO UPDATE SET full_name = excluded.full_name, password_hash = excluded.password_hash',
).run(login, fullName, hashPassword(password), new Date().toISOString());
console.log(`Логист ${login} сохранён`);
