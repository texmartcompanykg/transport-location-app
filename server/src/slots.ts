/**
 * Срезы отправки: 10:00 и 22:00 по Бишкеку (UTC+6) независимо от часового пояса машины.
 * В Кыргызстане нет перехода на летнее время, поэтому смещение постоянное.
 */
export const BISHKEK_OFFSET_HOURS = 6;
const HOUR = 3600_000;
const MIN = 60_000;

/** Срезы в UTC-часах, отсортированные */
function utcHours(slotHoursBishkek: number[]): number[] {
  return slotHoursBishkek.map((h) => (((h - BISHKEK_OFFSET_HOURS) % 24) + 24) % 24).sort((a, b) => a - b);
}

/** Последний срез, наступивший не позже `at` */
export function previousSlot(at: Date, slotHoursBishkek: number[]): Date {
  const hours = utcHours(slotHoursBishkek);
  const dayStart = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  for (let d = 0; d <= 1; d++) {
    const base = dayStart - d * 24 * HOUR;
    for (let i = hours.length - 1; i >= 0; i--) {
      const t = base + hours[i] * HOUR;
      if (t <= at.getTime()) return new Date(t);
    }
  }
  throw new Error('no slot found');
}

/** Следующий срез строго после `at` */
export function nextSlot(at: Date, slotHoursBishkek: number[]): Date {
  const hours = utcHours(slotHoursBishkek);
  const dayStart = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  for (let d = 0; d <= 1; d++) {
    const base = dayStart + d * 24 * HOUR;
    for (const h of hours) {
      const t = base + h * HOUR;
      if (t > at.getTime()) return new Date(t);
    }
  }
  throw new Error('no slot found');
}

/**
 * К какому срезу относится точка, зафиксированная в `recordedAt`.
 * Допускаем фиксацию за 10 минут до среза (часы телефона могут спешить) и в течение окна после него.
 * Возвращает null, если точка вне окна (внеплановая).
 */
export function slotForRecordedAt(recordedAt: Date, slotHoursBishkek: number[], windowMinutes: number): Date | null {
  const early = 10 * MIN;
  const candidate = previousSlot(new Date(recordedAt.getTime() + early), slotHoursBishkek);
  const diff = recordedAt.getTime() - candidate.getTime();
  return diff >= -early && diff <= windowMinutes * MIN ? candidate : null;
}

/** Форматирование времени по Бишкеку: 25.11.2026, 10:00 */
export function formatBishkek(d: Date): string {
  const b = new Date(d.getTime() + BISHKEK_OFFSET_HOURS * HOUR);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(b.getUTCDate())}.${p(b.getUTCMonth() + 1)}.${b.getUTCFullYear()}, ${p(b.getUTCHours())}:${p(b.getUTCMinutes())}`;
}
