/** Прореживание точек трека: не чаще одной за интервал (минус 30 с допуска). Чистая функция, покрыта тестами. */
export interface TimedFix {
  timestamp: number;
  coords: { accuracy: number | null };
}

export function pickTrackPoints<T extends TimedFix>(fixes: T[], lastPointAt: string | null, intervalMinutes: number): T[] {
  const gap = intervalMinutes * 60_000 - 30_000;
  let last = lastPointAt ? new Date(lastPointAt).getTime() : -Infinity;
  const out: T[] = [];
  for (const f of [...fixes].sort((a, b) => a.timestamp - b.timestamp)) {
    if (f.timestamp - last >= gap) {
      out.push(f);
      last = f.timestamp;
    }
  }
  return out;
}
