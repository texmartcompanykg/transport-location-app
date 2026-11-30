/**
 * Расписание отправки: 10:00 и 22:00 по Бишкеку (UTC+6), независимо от часового пояса телефона.
 * Всё считается в UTC, поэтому смена часового пояса в пути ни на что не влияет.
 */
const BISHKEK_OFFSET_HOURS = 6;
const HOUR = 3600_000;
const MIN = 60_000;

export interface Schedule {
  slotHoursBishkek: number[];
  windowMinutes: number;
}

export const DEFAULT_SCHEDULE: Schedule = { slotHoursBishkek: [10, 22], windowMinutes: 30 };

function utcHours(s: Schedule): number[] {
  return s.slotHoursBishkek.map((h) => (((h - BISHKEK_OFFSET_HOURS) % 24) + 24) % 24).sort((a, b) => a - b);
}

export function previousSlot(at: Date, s: Schedule = DEFAULT_SCHEDULE): Date {
  const hours = utcHours(s);
  const dayStart = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  for (let d = 0; d <= 1; d++) {
    for (let i = hours.length - 1; i >= 0; i--) {
      const t = dayStart - d * 24 * HOUR + hours[i] * HOUR;
      if (t <= at.getTime()) return new Date(t);
    }
  }
  throw new Error('no slot');
}

export function nextSlot(at: Date, s: Schedule = DEFAULT_SCHEDULE): Date {
  const hours = utcHours(s);
  const dayStart = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  for (let d = 0; d <= 1; d++) {
    for (const h of hours) {
      const t = dayStart + d * 24 * HOUR + h * HOUR;
      if (t > at.getTime()) return new Date(t);
    }
  }
  throw new Error('no slot');
}

/**
 * Срез, для которого сейчас нужно снять точку, или null.
 * Снимаем, если мы внутри окна среза и точка по нему ещё не снята.
 * Последние 5 минут окна оставляем на получение координат.
 */
export function dueSlot(now: Date, lastCapturedSlot: string | null, s: Schedule = DEFAULT_SCHEDULE): Date | null {
  const slot = previousSlot(now, s);
  const age = now.getTime() - slot.getTime();
  if (age > Math.max(5, s.windowMinutes - 5) * MIN) return null;
  if (lastCapturedSlot && new Date(lastCapturedSlot).getTime() >= slot.getTime()) return null;
  return slot;
}

/** 25.11.2026, 10:00 — время по Бишкеку для экрана водителя */
export function formatBishkek(d: Date): string {
  const b = new Date(d.getTime() + BISHKEK_OFFSET_HOURS * HOUR);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(b.getUTCDate())}.${p(b.getUTCMonth() + 1)}.${b.getUTCFullYear()}, ${p(b.getUTCHours())}:${p(b.getUTCMinutes())}`;
}
