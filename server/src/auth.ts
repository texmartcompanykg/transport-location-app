import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { DB } from './db.js';

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return ['scrypt', salt.toString('hex'), hash.toString('hex')].join(':');
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split(':');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(expected, actual);
}

const SESSION_DAYS = { driver: 180, logist: 7 } as const;

export function createSession(db: DB, kind: 'driver' | 'logist', subjectId: number, now: Date): string {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(now.getTime() + SESSION_DAYS[kind] * 86400_000);
  db.prepare('INSERT INTO sessions (token, kind, subject_id, created_at, expires_at) VALUES (?,?,?,?,?)').run(
    token, kind, subjectId, now.toISOString(), expires.toISOString(),
  );
  return token;
}

export function resolveSession(db: DB, token: string | undefined, kind: 'driver' | 'logist', now: Date): number | null {
  if (!token) return null;
  const row = db.prepare('SELECT subject_id, expires_at FROM sessions WHERE token = ? AND kind = ?').get(token, kind) as
    | { subject_id: number; expires_at: string }
    | undefined;
  if (!row || row.expires_at < now.toISOString()) return null;
  return row.subject_id;
}

export function deleteSession(db: DB, token: string): void {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

export function bearer(header: string | undefined): string | undefined {
  return header?.startsWith('Bearer ') ? header.slice(7) : undefined;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
