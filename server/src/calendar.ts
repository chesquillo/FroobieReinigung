// Betriebskalender: gesetzliche Feiertage Baden-Württemberg (Konstanz), Tage ohne Produktion,
// Anlagen außer Benutzung. Bestimmt, an welchen Tagen eine Reinigung entfällt.
import { prisma } from './lib.js';

export type SkipKind = 'HOLIDAY' | 'NO_PRODUCTION' | 'IDLE';
export interface Skip {
  kind: SkipKind;
  reason: string | null;
}

function iso(y: number, m: number, d: number) {
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function addDays(date: string, n: number) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Ostersonntag (gregorianisch, Algorithmus nach Meeus/Jones/Butcher) */
export function easterSunday(y: number): string {
  const a = y % 19;
  const b = Math.floor(y / 100);
  const c = y % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return iso(y, month, day);
}

/** Gesetzliche Feiertage Baden-Württemberg */
export function holidaysBW(y: number): { date: string; name: string }[] {
  const e = easterSunday(y);
  return [
    { date: iso(y, 1, 1), name: 'Neujahr' },
    { date: iso(y, 1, 6), name: 'Heilige Drei Könige' },
    { date: addDays(e, -2), name: 'Karfreitag' },
    { date: addDays(e, 1), name: 'Ostermontag' },
    { date: iso(y, 5, 1), name: 'Tag der Arbeit' },
    { date: addDays(e, 39), name: 'Christi Himmelfahrt' },
    { date: addDays(e, 50), name: 'Pfingstmontag' },
    { date: addDays(e, 60), name: 'Fronleichnam' },
    { date: iso(y, 10, 3), name: 'Tag der Deutschen Einheit' },
    { date: iso(y, 11, 1), name: 'Allerheiligen' },
    { date: iso(y, 12, 25), name: '1. Weihnachtstag' },
    { date: iso(y, 12, 26), name: '2. Weihnachtstag' },
  ].sort((a, b) => a.date.localeCompare(b.date));
}

export function holidayName(date: string): string | null {
  return holidaysBW(Number(date.slice(0, 4))).find((h) => h.date === date)?.name ?? null;
}

/**
 * Lädt Kalender und Stillstände für einen Zeitraum einmal und liefert eine schnelle Abfrage
 * skip(machineId, date) → Grund, warum die Reinigung entfällt (oder null).
 */
export async function loadSkipper(from: string, to: string, machineId?: number) {
  const [days, idles] = await Promise.all([
    prisma.calendarDay.findMany({ where: { date: { gte: from, lte: to } } }),
    prisma.machineIdle.findMany({
      where: {
        ...(machineId ? { machineId } : {}),
        from: { lte: to },
        OR: [{ to: null }, { to: { gte: from } }],
      },
    }),
  ]);
  const dayMap = new Map(days.map((d) => [d.date, d]));
  const dayInfo = (date: string): Skip | null => {
    const entry = dayMap.get(date);
    if (entry?.kind === 'NO_PRODUCTION') return { kind: 'NO_PRODUCTION', reason: entry.reason };
    if (entry?.kind === 'WORKDAY') return null;
    const h = holidayName(date);
    return h ? { kind: 'HOLIDAY', reason: h } : null;
  };
  const skip = (mid: number, date: string): Skip | null => {
    const d = dayInfo(date);
    if (d) return d;
    const idle = idles.find((i) => i.machineId === mid && i.from <= date && (i.to === null || i.to >= date));
    return idle ? { kind: 'IDLE', reason: idle.reason } : null;
  };
  return { dayInfo, skip };
}
