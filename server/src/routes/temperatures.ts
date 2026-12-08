import { TestoError, fetchTestoCsv, lastSync, parseTestoApiCsv, syncEveryMin, syncTesto, testoConfigured } from '../testo.js';
import { evaluateAlarms, liveStatus, notifyAlarms } from '../tempalarm.js';
import { sendPush, vapidKeys } from '../push.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../auth.js';
import { audit, prisma, todayStr } from '../lib.js';
import { localDate, localToUtc, parseTemperatureCsv } from '../temperature.js';

const idParam = z.object({ id: z.coerce.number().int() });
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

function dayStartUtc(date: string) {
  const [y, m, d] = date.split('-').map(Number);
  return localToUtc(y, m, d, 0, 0, 0);
}
function contacts(json: string | null): { name: string; phone: string; email: string }[] {
  try {
    return json ? JSON.parse(json) : [];
  } catch {
    return [];
  }
}

function addDays(date: string, n: number) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export default async function temperatureRoutes(app: FastifyInstance) {
  // Grenzwerte und Fühlername pro Anlage (z. B. Tiefkühlzelle)
  app.patch('/machines/:id/temperature-settings', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const data = z
      .object({
        tempMin: z.coerce.number().min(-100).max(150).nullable(),
        tempMax: z.coerce.number().min(-100).max(150).nullable(),
        sensorName: z.string().trim().max(150).nullable(),
        alarmDelayMin: z.coerce.number().int().min(0).max(720),
        noDataMin: z.coerce.number().int().min(15).max(2880),
        alarmContacts: z
          .array(
            z.object({
              name: z.string().trim().max(100).default(''),
              phone: z.string().trim().max(40).regex(/^[+0-9 ()/-]*$/, 'INVALID_PHONE').default(''),
              email: z.union([z.string().trim().email().max(150), z.literal('')]).default(''),
            }),
          )
          .max(10)
          .transform((l) => JSON.stringify(l.filter((c) => c.name || c.phone || c.email))),
      })
      .partial()
      .parse(req.body);
    const before = await prisma.machine.findUniqueOrThrow({
      where: { id },
      select: { tempMin: true, tempMax: true, sensorName: true, alarmDelayMin: true, noDataMin: true, alarmContacts: true },
    });
    const m = await prisma.machine.update({ where: { id }, data });
    await audit(req.currentUser!.id, 'TEMP_SETTINGS_UPDATE', { machineId: id, before, after: data });
    await evaluateAlarms(id, { checkNoData: false });
    await notifyAlarms(id, sendPush).catch(() => undefined);
    return { tempMin: m.tempMin, tempMax: m.tempMax, sensorName: m.sensorName, alarmDelayMin: m.alarmDelayMin, noDataMin: m.noDataMin, alarmContacts: contacts(m.alarmContacts) };
  });

  // Import einer Exportdatei (CSV/TXT) – doppelte Zeitpunkte werden übersprungen
  app.post(
    '/machines/:id/temperatures/import',
    { preHandler: requireAdmin, bodyLimit: 20 * 1024 * 1024 },
    async (req, reply) => {
      const { id } = idParam.parse(req.params);
      const { fileName, content } = z
        .object({ fileName: z.string().trim().max(200).optional(), content: z.string().min(1) })
        .parse(req.body);
      await prisma.machine.findUniqueOrThrow({ where: { id } });
      const parsed = parseTemperatureCsv(content);
      if (parsed.readings.length === 0) {
        return reply.code(400).send({ error: 'NO_TEMPERATURES_FOUND', invalidLines: parsed.invalidLines });
      }
      const fromAt = parsed.readings[0].measuredAt;
      const toAt = parsed.readings[parsed.readings.length - 1].measuredAt;
      const existing = await prisma.temperatureReading.findMany({
        where: { machineId: id, measuredAt: { gte: fromAt, lte: toAt } },
        select: { measuredAt: true },
      });
      const have = new Set(existing.map((e) => e.measuredAt.getTime()));
      const fresh = parsed.readings.filter((r) => !have.has(r.measuredAt.getTime()));
      // Kein langes interaktives Transaktions-Timeout (große Exporte: 40.000+ Zeilen pro Monat):
      // Importkopf anlegen, Werte in Blöcken schreiben, bei Fehler alles wieder entfernen.
      const imp = await prisma.temperatureImport.create({
        data: {
          machineId: id,
          userId: req.currentUser!.id,
          fileName: fileName ?? null,
          fromAt,
          toAt,
          added: fresh.length,
          skipped: parsed.readings.length - fresh.length,
        },
      });
      try {
        for (let i = 0; i < fresh.length; i += 2000) {
          await prisma.temperatureReading.createMany({
            data: fresh.slice(i, i + 2000).map((r) => ({ machineId: id, measuredAt: r.measuredAt, value: r.value, importId: imp.id })),
          });
        }
      } catch (err) {
        await prisma.temperatureReading.deleteMany({ where: { importId: imp.id } });
        await prisma.temperatureImport.delete({ where: { id: imp.id } });
        throw err;
      }
      await audit(req.currentUser!.id, 'TEMP_IMPORT', {
        machineId: id,
        importId: imp.id,
        fileName,
        from: fromAt,
        to: toAt,
        added: imp.added,
        skipped: imp.skipped,
        invalidLines: parsed.invalidLines,
      });
      return { ...imp, invalidLines: parsed.invalidLines, column: parsed.column ?? null };
    },
  );

  // ---------- Live-Anzeige und Alarme ----------
  app.get('/temperature/live', { preHandler: requireAuth }, async () => {
    const now = new Date();
    const machines = await prisma.machine.findMany({ where: { tempMonitoring: true, archivedAt: null }, orderBy: { number: 'asc' } });
    const out = [];
    for (const m of machines) {
      const last = await prisma.temperatureReading.findFirst({ where: { machineId: m.id }, orderBy: { measuredAt: 'desc' } });
      const recent = await prisma.temperatureReading.findMany({
        where: { machineId: m.id, measuredAt: { gte: new Date(now.getTime() - 6 * 3600_000) } },
        orderBy: { measuredAt: 'asc' },
        select: { measuredAt: true, value: true },
      });
      const alarms = await prisma.temperatureAlarm.findMany({
        where: { machineId: m.id, OR: [{ endedAt: null }, { acknowledgedAt: null }, { startedAt: { gte: new Date(now.getTime() - 30 * 86400_000) } }] },
        orderBy: { startedAt: 'desc' },
        take: 30,
        include: { acknowledgedBy: { select: { fullName: true } } },
      });
      out.push({
        id: m.id,
        number: m.number,
        name: m.name,
        tempMin: m.tempMin,
        tempMax: m.tempMax,
        alarmDelayMin: m.alarmDelayMin,
        noDataMin: m.noDataMin,
        contacts: contacts(m.alarmContacts),
        status: liveStatus(m, last, alarms, now),
        last: last ? { t: last.measuredAt, v: last.value } : null,
        readings: recent.map((r) => ({ t: r.measuredAt, v: r.value })),
        alarms: alarms.map((a) => ({ ...a, acknowledgedBy: a.acknowledgedBy?.fullName ?? null })),
      });
    }
    return { now, testo: testoConfigured(), syncEveryMin: syncEveryMin(), lastSync: lastSync && { at: lastSync.at, ok: lastSync.ok, error: lastSync.error ?? null }, machines: out };
  });

  // für das Warnbanner: offene bzw. noch nicht quittierte Alarme
  app.get('/temperature/alarm-status', { preHandler: requireAuth }, async () => {
    const alarms = await prisma.temperatureAlarm.findMany({
      where: { OR: [{ endedAt: null }, { acknowledgedAt: null }], machine: { archivedAt: null, tempMonitoring: true } },
      select: { id: true, kind: true, endedAt: true, acknowledgedAt: true, machine: { select: { number: true, name: true } } },
    });
    return { active: alarms.filter((a) => !a.endedAt).length, unacknowledged: alarms.filter((a) => !a.acknowledgedAt).length, alarms };
  });

  // Quittieren mit Korrekturmaßnahme (IFS 4.14 / HACCP: Abweichung + Maßnahme dokumentieren)
  app.post('/temperature-alarms/:id/ack', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { correctiveAction } = z.object({ correctiveAction: z.string().trim().max(2000).default('') }).parse(req.body ?? {});
    if (correctiveAction.length < 5) return reply.code(400).send({ error: 'CORRECTIVE_ACTION_REQUIRED' });
    const a = await prisma.temperatureAlarm.findUnique({ where: { id } });
    if (!a) return reply.code(404).send({ error: 'NOT_FOUND' });
    if (a.acknowledgedAt) return reply.code(409).send({ error: 'ALREADY_ACKNOWLEDGED' });
    const upd = await prisma.temperatureAlarm.update({
      where: { id },
      data: { acknowledgedAt: new Date(), acknowledgedById: req.currentUser!.id, correctiveAction },
    });
    await audit(req.currentUser!.id, 'TEMP_ALARM_ACK', { alarm: a, correctiveAction });
    return upd;
  });

  // ---------- Push-Benachrichtigungen (pro Gerät) ----------
  app.get('/push/public-key', { preHandler: requireAuth }, async (req) => {
    const k = await vapidKeys();
    const mine = await prisma.pushSubscription.count({ where: { userId: req.currentUser!.id } });
    return { publicKey: k.publicKey, devices: mine };
  });

  app.post('/push/subscribe', { preHandler: requireAuth }, async (req) => {
    const sub = z
      .object({ endpoint: z.string().url().max(1000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) })
      .parse(req.body);
    const ua = String(req.headers['user-agent'] ?? '').slice(0, 200);
    await prisma.pushSubscription.upsert({
      where: { endpoint: sub.endpoint },
      create: { userId: req.currentUser!.id, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent: ua },
      update: { userId: req.currentUser!.id, p256dh: sub.keys.p256dh, auth: sub.keys.auth, userAgent: ua },
    });
    await audit(req.currentUser!.id, 'PUSH_SUBSCRIBE', { userAgent: ua });
    return { ok: true };
  });

  app.post('/push/unsubscribe', { preHandler: requireAuth }, async (req) => {
    const { endpoint } = z.object({ endpoint: z.string().max(1000) }).parse(req.body);
    await prisma.pushSubscription.deleteMany({ where: { endpoint, userId: req.currentUser!.id } });
    return { ok: true };
  });

  app.post('/push/test', { preHandler: requireAuth }, async (req) => {
    const lang = req.currentUser!.language;
    const msg = {
      de: { title: '🔔 Testbenachrichtigung', body: 'Benachrichtigungen funktionieren auf diesem Gerät.' },
      en: { title: '🔔 Test notification', body: 'Notifications work on this device.' },
      es: { title: '🔔 Notificación de prueba', body: 'Las notificaciones funcionan en este dispositivo.' },
    }[lang as 'de'] ?? { title: '🔔 Test', body: 'OK' };
    return sendPush({ ...msg, url: '/live', tag: 'test' }, [req.currentUser!.id]);
  });

  // ---------- testo Smart Connect API ----------
  app.get('/testo/status', { preHandler: requireAdmin }, async () => ({ configured: testoConfigured(), lastSync, syncEveryMin: syncEveryMin() }));

  app.post('/testo/sync', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const { from } = z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.body ?? {});
      return { results: await syncTesto(req.currentUser!.id, from ? new Date(`${from}T00:00:00Z`) : undefined) };
    } catch (e) {
      if (e instanceof TestoError) return reply.code(400).send({ error: e.code, detail: e.detail ?? null });
      throw e;
    }
  });

  // Diagnose: letzte 3 Stunden abrufen und Aufbau der CSV zeigen (ohne zu speichern)
  app.get('/testo/diagnose', { preHandler: requireAdmin }, async (req, reply) => {
    const trail: string[] = [];
    try {
      const until = new Date();
      const texts = await fetchTestoCsv(new Date(until.getTime() - 3 * 3600_000), until, trail);
      const parsed = texts.map((t) => parseTestoApiCsv(t));
      return {
        trail,
        files: texts.length,
        sample: texts.map((t) => t.split(/\r?\n/).slice(0, 6)),
        columns: parsed.map((p) => p.columns),
        rows: parsed.reduce((n, p) => n + p.rows.length, 0),
        invalid: parsed.reduce((n, p) => n + p.invalid, 0),
        channels: [...new Set(parsed.flatMap((p) => p.rows.map((r) => r.channel)))].slice(0, 30),
        latest: parsed
          .flatMap((p) => p.rows)
          .reduce<{ measuredAt: Date; value: number } | null>((a, r) => (!a || r.measuredAt > a.measuredAt ? r : a), null),
      };
    } catch (e) {
      if (e instanceof TestoError) return reply.code(400).send({ error: e.code, detail: e.detail ?? null, trail });
      throw e;
    }
  });

  // Fehlimport rückgängig machen (nur mit Begründung, protokolliert)
  app.delete('/temperature-imports/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().default('') }).parse(req.body ?? {});
    if (reason.length < 5) return reply.code(400).send({ error: 'REASON_REQUIRED' });
    const imp = await prisma.temperatureImport.findUnique({ where: { id } });
    if (!imp) return reply.code(404).send({ error: 'NOT_FOUND' });
    const removed = await prisma.$transaction(async (tx) => {
      const r = await tx.temperatureReading.deleteMany({ where: { importId: id } });
      await tx.temperatureImport.delete({ where: { id } });
      return r.count;
    });
    await audit(req.currentUser!.id, 'TEMP_IMPORT_DELETED', { import: imp, removedReadings: removed, reason });
    return { ok: true, removed };
  });

  // Messwerte + Tageszusammenfassung für einen Zeitraum (Ortsdatum, inklusive)
  app.get('/machines/:id/temperatures', { preHandler: requireAuth }, async (req) => {
    const { id } = idParam.parse(req.params);
    const q = z.object({ from: dateStr.optional(), to: dateStr.optional() }).parse(req.query);
    const to = q.to ?? todayStr();
    const from = q.from ?? to;
    const m = await prisma.machine.findUniqueOrThrow({
      where: { id },
      select: { tempMin: true, tempMax: true, sensorName: true, alarmDelayMin: true, noDataMin: true, alarmContacts: true },
    });
    const readings = await prisma.temperatureReading.findMany({
      where: { machineId: id, measuredAt: { gte: dayStartUtc(from), lt: dayStartUtc(addDays(to, 1)) } },
      orderBy: { measuredAt: 'asc' },
      select: { measuredAt: true, value: true },
    });
    const out = (v: number) => (m.tempMax != null && v > m.tempMax) || (m.tempMin != null && v < m.tempMin);

    const days: Record<string, { date: string; count: number; min: number; max: number; avg: number; outOfLimit: number }> = {};
    for (const r of readings) {
      const d = localDate(r.measuredAt);
      const s = (days[d] ??= { date: d, count: 0, min: Infinity, max: -Infinity, avg: 0, outOfLimit: 0 });
      s.count++;
      s.min = Math.min(s.min, r.value);
      s.max = Math.max(s.max, r.value);
      s.avg += r.value;
      if (out(r.value)) s.outOfLimit++;
    }
    const summary = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const s = days[d];
      summary.push(s ? { ...s, avg: Math.round((s.avg / s.count) * 10) / 10 } : { date: d, count: 0, min: null, max: null, avg: null, outOfLimit: 0 });
      if (summary.length > 400) break;
    }

    // Lücken: Abstand > 3× üblicher Messabstand (mind. 1 h)
    const deltas = readings.slice(1).map((r, i) => r.measuredAt.getTime() - readings[i].measuredAt.getTime()).sort((a, b) => a - b);
    const typical = deltas.length ? deltas[Math.floor(deltas.length / 2)] : 0;
    const gapMs = Math.max(3 * typical, 60 * 60 * 1000);
    const gaps = [];
    for (let i = 1; i < readings.length; i++) {
      if (readings[i].measuredAt.getTime() - readings[i - 1].measuredAt.getTime() > gapMs) {
        gaps.push({ from: readings[i - 1].measuredAt, to: readings[i].measuredAt });
      }
    }
    const lastReading = await prisma.temperatureReading.findFirst({
      where: { machineId: id },
      orderBy: { measuredAt: 'desc' },
      select: { measuredAt: true, value: true },
    });
    const imports =
      req.currentUser!.role === 'ADMIN'
        ? await prisma.temperatureImport.findMany({ where: { machineId: id }, orderBy: { createdAt: 'desc' }, take: 10 })
        : [];
    // Für das Diagramm verdichten (min. und max. je Zeitfenster bleiben erhalten → Spitzen sichtbar)
    const MAX_POINTS = 1500;
    let chart = readings;
    if (readings.length > MAX_POINTS * 2) {
      const per = Math.ceil(readings.length / MAX_POINTS);
      chart = [];
      for (let i = 0; i < readings.length; i += per) {
        const b = readings.slice(i, i + per);
        let lo = b[0];
        let hi = b[0];
        for (const r of b) {
          if (r.value < lo.value) lo = r;
          if (r.value > hi.value) hi = r;
        }
        if (lo === hi) chart.push(lo);
        else chart.push(...(lo.measuredAt < hi.measuredAt ? [lo, hi] : [hi, lo]));
      }
    }
    const vals = readings.map((r) => r.value);
    const stats = vals.length
      ? {
          count: vals.length,
          min: vals.reduce((a, b) => Math.min(a, b)),
          max: vals.reduce((a, b) => Math.max(a, b)),
          avg: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10,
          outOfLimit: vals.filter(out).length,
        }
      : { count: 0, min: null, max: null, avg: null, outOfLimit: 0 };
    return {
      from,
      to,
      ...m,
      alarmContacts: contacts(m.alarmContacts),
      intervalMinutes: typical ? Math.round(typical / 60000) : null,
      stats,
      readings: chart.map((r) => ({ t: r.measuredAt, v: r.value })),
      summary,
      gaps,
      lastReading,
      imports,
    };
  });
}
