// Temperaturalarme: Grenzwertverletzung (HIGH/LOW) länger als „alarmDelayMin“ und fehlende Messwerte (NO_DATA).
// Bewertet werden nur die letzten 48 Stunden – ältere Abweichungen werden über Berichte/Monatsansicht dokumentiert.
import { prisma } from './lib.js';

const WINDOW_MS = 48 * 3600_000;
const MAX_GAP_MS = 30 * 60_000; // Lücke, nach der eine Abweichung als neue Abweichung zählt

type Kind = 'HIGH' | 'LOW';
interface Excursion {
  kind: Kind;
  start: Date;
  last: Date;
  end: Date | null;
  peak: number;
}

export async function evaluateAlarms(machineId: number, opts: { checkNoData: boolean; now?: Date }) {
  const now = opts.now ?? new Date();
  const m = await prisma.machine.findUniqueOrThrow({ where: { id: machineId } });
  const readings = await prisma.temperatureReading.findMany({
    where: { machineId, measuredAt: { gte: new Date(now.getTime() - WINDOW_MS) } },
    orderBy: { measuredAt: 'asc' },
    select: { measuredAt: true, value: true },
  });

  if (m.tempMin != null || m.tempMax != null) {
    const kindOf = (v: number): Kind | null =>
      m.tempMax != null && v > m.tempMax ? 'HIGH' : m.tempMin != null && v < m.tempMin ? 'LOW' : null;
    const exc: Excursion[] = [];
    let cur: Excursion | null = null;
    for (const r of readings) {
      const k = kindOf(r.value);
      if (k && cur && cur.kind === k && r.measuredAt.getTime() - cur.last.getTime() <= MAX_GAP_MS) {
        cur.last = r.measuredAt;
        cur.peak = k === 'HIGH' ? Math.max(cur.peak, r.value) : Math.min(cur.peak, r.value);
        continue;
      }
      if (cur) {
        if (!k) cur.end = r.measuredAt; // erster Wert wieder im Grenzbereich
        else cur.end = cur.last;
        exc.push(cur);
      }
      cur = k ? { kind: k, start: r.measuredAt, last: r.measuredAt, end: null, peak: r.value } : null;
    }
    if (cur) exc.push(cur);

    const delayMs = m.alarmDelayMin * 60_000;
    for (const e of exc) {
      if ((e.end ?? e.last).getTime() - e.start.getTime() < delayMs) continue;
      const limitValue = e.kind === 'HIGH' ? m.tempMax : m.tempMin;
      // läuft bereits ein Alarm dieser Art (z. B. vor dem 48-h-Fenster begonnen)?
      const open = await prisma.temperatureAlarm.findFirst({
        where: { machineId, kind: e.kind, endedAt: null, startedAt: { lte: e.start } },
        orderBy: { startedAt: 'desc' },
      });
      const data = { lastOutAt: e.last, endedAt: e.end, peakValue: e.peak, limitValue };
      if (open) {
        const peak = e.kind === 'HIGH' ? Math.max(open.peakValue ?? e.peak, e.peak) : Math.min(open.peakValue ?? e.peak, e.peak);
        await prisma.temperatureAlarm.update({ where: { id: open.id }, data: { ...data, peakValue: peak } });
      } else {
        await prisma.temperatureAlarm.upsert({
          where: { machineId_kind_startedAt: { machineId, kind: e.kind, startedAt: e.start } },
          create: { machineId, kind: e.kind, startedAt: e.start, ...data },
          update: data,
        });
      }
    }
    // offene Alarme ohne aktuelle Abweichung schließen, sobald wieder Werte im Grenzbereich vorliegen
    const stillOpen = await prisma.temperatureAlarm.findMany({ where: { machineId, kind: { in: ['HIGH', 'LOW'] }, endedAt: null } });
    for (const a of stillOpen) {
      const after = readings.find((r) => r.measuredAt > (a.lastOutAt ?? a.startedAt) && kindOf(r.value) !== a.kind);
      if (after) await prisma.temperatureAlarm.update({ where: { id: a.id }, data: { endedAt: after.measuredAt } });
    }
  }

  if (opts.checkNoData) {
    const last = readings.length
      ? readings[readings.length - 1]
      : await prisma.temperatureReading.findFirst({ where: { machineId }, orderBy: { measuredAt: 'desc' } });
    const openNoData = await prisma.temperatureAlarm.findFirst({ where: { machineId, kind: 'NO_DATA', endedAt: null } });
    const silentMs = last ? now.getTime() - last.measuredAt.getTime() : Infinity;
    if (last && silentMs > m.noDataMin * 60_000) {
      if (!openNoData) {
        await prisma.temperatureAlarm.upsert({
          where: { machineId_kind_startedAt: { machineId, kind: 'NO_DATA', startedAt: last.measuredAt } },
          create: { machineId, kind: 'NO_DATA', startedAt: last.measuredAt },
          update: { endedAt: null },
        });
      }
    } else if (openNoData && last && last.measuredAt > openNoData.startedAt) {
      const first = await prisma.temperatureReading.findFirst({
        where: { machineId, measuredAt: { gt: openNoData.startedAt } },
        orderBy: { measuredAt: 'asc' },
      });
      await prisma.temperatureAlarm.update({ where: { id: openNoData.id }, data: { endedAt: first?.measuredAt ?? last.measuredAt } });
    }
  }
}

/** Zustand für die Live-Anzeige */
export function liveStatus(
  m: { tempMin: number | null; tempMax: number | null; noDataMin: number },
  last: { measuredAt: Date; value: number } | null,
  openAlarms: { kind: string; endedAt: Date | null }[],
  now = new Date(),
) {
  if (!last) return 'NO_DATA';
  if (now.getTime() - last.measuredAt.getTime() > m.noDataMin * 60_000) return 'NO_DATA';
  if (m.tempMin == null && m.tempMax == null) return 'NO_LIMITS';
  if (openAlarms.some((a) => a.endedAt == null && a.kind !== 'NO_DATA')) return 'ALARM';
  const out = (m.tempMax != null && last.value > m.tempMax) || (m.tempMin != null && last.value < m.tempMin);
  return out ? 'WARN' : 'OK';
}

const T = {
  de: {
    HIGH: 'Temperatur zu hoch',
    LOW: 'Temperatur zu niedrig',
    NO_DATA: 'Keine Messwerte',
    since: 'seit',
    limit: 'Grenze',
    now: 'aktuell',
    peak: 'Spitze',
    ended: 'Alarm beendet',
    back: 'Wieder im Grenzbereich',
    data: 'Messwerte kommen wieder',
    ack: 'Bitte in der App die Korrekturmaßnahme eintragen.',
  },
  en: {
    HIGH: 'Temperature too high',
    LOW: 'Temperature too low',
    NO_DATA: 'No readings',
    since: 'since',
    limit: 'limit',
    now: 'now',
    peak: 'peak',
    ended: 'Alarm ended',
    back: 'Back within limits',
    data: 'Readings are arriving again',
    ack: 'Please enter the corrective action in the app.',
  },
  es: {
    HIGH: 'Temperatura demasiado alta',
    LOW: 'Temperatura demasiado baja',
    NO_DATA: 'Sin mediciones',
    since: 'desde',
    limit: 'límite',
    now: 'ahora',
    peak: 'pico',
    ended: 'Alarma terminada',
    back: 'De nuevo dentro del límite',
    data: 'Vuelven a llegar mediciones',
    ack: 'Registra la acción correctiva en la app.',
  },
} as const;

const fmtC = (v: number | null | undefined) => (v == null ? '–' : `${v.toFixed(1).replace('.', ',')} °C`);
const hhmm = (d: Date) => d.toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });

/** Push für neue (laufende) und beendete Alarme – je Benutzer in seiner Sprache */
export async function notifyAlarms(machineId: number, send: (msg: { title: string; body: string; url: string; tag: string }, userIds: number[]) => Promise<unknown>) {
  const m = await prisma.machine.findUniqueOrThrow({ where: { id: machineId } });
  const todo = await prisma.temperatureAlarm.findMany({
    where: { machineId, OR: [{ endedAt: null, notifiedAt: null }, { endedAt: { not: null }, notifiedAt: { not: null }, endNotifiedAt: null }] },
  });
  if (todo.length === 0) return;
  const users = await prisma.user.findMany({ where: { active: true, pushSubscriptions: { some: {} } }, select: { id: true, language: true } });
  const last = await prisma.temperatureReading.findFirst({ where: { machineId }, orderBy: { measuredAt: 'desc' } });
  for (const a of todo) {
    const starting = a.endedAt == null;
    for (const lang of ['de', 'en', 'es'] as const) {
      const ids = users.filter((u) => (T[u.language as 'de'] ? u.language : 'de') === lang).map((u) => u.id);
      if (ids.length === 0) continue;
      const t = T[lang];
      const kind = t[a.kind as 'HIGH'];
      const title = starting ? `🚨 ${kind} – Nr. ${m.number} ${m.name}` : `✅ ${t.ended} – Nr. ${m.number} ${m.name}`;
      const body = starting
        ? a.kind === 'NO_DATA'
          ? `${t.since} ${hhmm(a.startedAt)}. ${t.ack}`
          : `${t.since} ${hhmm(a.startedAt)} · ${t.limit} ${fmtC(a.limitValue)} · ${t.now} ${fmtC(last?.value)} · ${t.peak} ${fmtC(a.peakValue)}. ${t.ack}`
        : `${a.kind === 'NO_DATA' ? t.data : t.back} (${hhmm(a.endedAt!)}) · ${t.now} ${fmtC(last?.value)}`;
      await send({ title, body, url: '/live', tag: `alarm-${a.id}` }, ids).catch(() => undefined);
    }
    await prisma.temperatureAlarm.update({
      where: { id: a.id },
      data: starting ? { notifiedAt: new Date() } : { endNotifiedAt: new Date() },
    });
  }
}
