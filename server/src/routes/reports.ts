import { loadSkipper } from '../calendar.js';
import { callScript, folderIdFrom, getCfg, saveCfg, scriptSource, syncDrive } from '../drivebackup.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin } from '../auth.js';
import { addDays, audit, dateInTz, LANGS, localName, prisma, todayStr, timeInTz, type Lang } from '../lib.js';
import { isStrictOn, machineTasks, planAppliesOn } from '../services.js';
import {
  cleaningReportPdf,
  complianceReportPdf,
  incidentReportPdf,
  maintenanceReportPdf,
  type ReportMeta,
} from '../pdf/reports.js';

const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const reportQuery = z.object({
  from: z.string().regex(dateRe).optional(),
  to: z.string().regex(dateRe).optional(),
  machineId: z.coerce.number().int().optional(),
  lang: z.enum(LANGS).optional(),
});

async function compliance(from: string, to: string, machineId?: number, lang = 'de') {
  const today = todayStr();
  const end = to > today ? today : to;
  const plans = await prisma.cleaningPlan.findMany({
    where: machineId ? { machineId } : {},
    include: { machine: true },
  });
  const records = await prisma.cleaningRecord.findMany({
    where: { date: { gte: from, lte: end }, ...(machineId ? { machineId } : {}) },
    select: { planId: true, date: true },
  });
  const doneSet = new Set(records.map((r) => `${r.planId}|${r.date}`));
  const per = new Map<number, { label: string; number: number; scheduled: number; done: number; notRequired: number }>();
  const { skip } = await loadSkipper(from, end, machineId);
  const missed: { date: string; label: string; plan: string; strict: boolean }[] = [];
  let days = 0;
  for (let d = from; d <= end && days < 400; d = addDays(d, 1), days++) {
    for (const p of plans) {
      if (!planAppliesOn(p, d)) continue;
      if (d < dateInTz(p.createdAt)) continue; // la orden aún no existía
      if (p.machine.archivedAt && d >= dateInTz(p.machine.archivedAt)) continue; // Maschine archiviert
      const isDone = doneSet.has(`${p.id}|${d}`);
      if (d === today && !isDone) continue; // hoy todavía se puede hacer: no cuenta como no realizada
      const label = `Nº${p.machine.number} ${p.machine.name}`;
      const e = per.get(p.machineId) ?? { label, number: p.machine.number, scheduled: 0, done: 0, notRequired: 0 };
      if (!isDone && skip(p.machineId, d)) {
        // entfällt (Feiertag, kein Produktionstag, Anlage nicht in Benutzung): weder Soll noch Fehlbestand
        e.notRequired++;
        per.set(p.machineId, e);
        continue;
      }
      e.scheduled++;
      if (isDone) e.done++;
      else missed.push({ date: d, label, plan: localName(p.name, lang), strict: isStrictOn(p, d) });
      per.set(p.machineId, e);
    }
  }
  return {
    perMachine: [...per.values()].sort((a, b) => a.number - b.number),
    missed: missed.sort((a, b) => b.date.localeCompare(a.date)),
  };
}

function csvCell(v: unknown) {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export default async function reportRoutes(app: FastifyInstance) {
  // ---------- Google-Drive-Sicherung ----------
  const driveStatus = async () => {
    const cfg = await getCfg();
    const [synced, pending] = await Promise.all([
      prisma.cleaningRecord.count({ where: { driveSyncedAt: { not: null } } }),
      prisma.cleaningRecord.count({ where: { driveSyncedAt: null } }),
    ]);
    return { url: cfg.url, folderId: cfg.folderId, lastOkAt: cfg.lastOkAt ?? null, lastError: cfg.lastError ?? null, lastErrorAt: cfg.lastErrorAt ?? null, synced, pending };
  };
  app.get('/backup/drive', { preHandler: requireAdmin }, driveStatus);
  app.get('/backup/drive/script', { preHandler: requireAdmin }, async (_req, reply) =>
    reply.type('text/plain; charset=utf-8').send(scriptSource(await getCfg())),
  );
  app.put('/backup/drive', { preHandler: requireAdmin }, async (req, reply) => {
    const body = z.object({ url: z.string().trim().max(500).optional(), folder: z.string().trim().max(500).optional() }).parse(req.body);
    const patch: Record<string, string | null> = {};
    if (body.folder !== undefined) {
      const id = folderIdFrom(body.folder);
      if (!id) return reply.code(400).send({ error: 'DRIVE_FOLDER_INVALID' });
      patch.folderId = id;
    }
    if (body.url !== undefined) {
      if (body.url && !/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(body.url)) return reply.code(400).send({ error: 'DRIVE_URL_INVALID' });
      patch.url = body.url || null;
    }
    await saveCfg(patch);
    await audit(req.currentUser!.id, 'DRIVE_BACKUP_CONFIG', patch);
    return driveStatus();
  });
  app.post('/backup/drive/test', { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      const r = await callScript(await getCfg(), { action: 'ping' });
      return { ok: true, folder: r.folder };
    } catch (e) {
      return reply.code(400).send({ error: 'DRIVE_TEST_FAILED', detail: (e as Error).message });
    }
  });
  app.post('/backup/drive/sync', { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      return await syncDrive();
    } catch (e) {
      return reply.code(400).send({ error: 'DRIVE_SYNC_FAILED', detail: (e as Error).message });
    }
  });


  // Versäumte Reinigungen einer Maschine (für Nachtrag / „kein Produktionstag“ / „nicht benutzt“)
  app.get('/machines/:id/missed', { preHandler: requireAdmin }, async (req) => {
    const { id } = z.object({ id: z.coerce.number().int() }).parse(req.params);
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(400).default(90) }).parse(req.query);
    const today = todayStr();
    const c = await compliance(addDays(today, -days), today, id, req.currentUser!.language);
    return { today, days, missed: c.missed };
  });

  app.get('/dashboard', { preHandler: requireAdmin }, async (req) => {
    const realToday = todayStr();
    const qd = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query).date;
    const date = qd && qd < realToday ? qd : realToday;
    const machines = await prisma.machine.findMany({ where: { archivedAt: null }, orderBy: { number: 'asc' } });
    const today = await Promise.all(
      machines.map(async (m) => ({
        id: m.id,
        number: m.number,
        name: m.name,
        status: m.status,
        photoUrl: m.photoUrl,
        tasks: await machineTasks(m.id, date, req.currentUser!.language),
      })),
    );
    const week = await compliance(addDays(realToday, -6), realToday, undefined, req.currentUser!.language);
    const [openIncidents, workers, recent] = await Promise.all([
      prisma.incident.count({ where: { resolved: false } }),
      prisma.user.count({ where: { active: true, role: 'WORKER' } }),
      prisma.cleaningRecord.findMany({
        include: { machine: { select: { number: true, name: true } }, user: { select: { fullName: true } } },
        orderBy: { completedAt: 'desc' },
        take: 8,
      }),
    ]);
    const sched = week.perMachine.reduce((a, m) => a + m.scheduled, 0);
    const done = week.perMachine.reduce((a, m) => a + m.done, 0);
    return {
      date,
      realToday,
      today,
      openIncidents,
      workers,
      week: { scheduled: sched, done, missed: week.missed.slice(0, 10) },
      recent: recent.map((r) => ({
        id: r.id,
        date: r.date,
        time: timeInTz(r.completedAt),
        machine: `Nº${r.machine.number} ${r.machine.name}`,
        user: r.user.fullName,
        status: r.status,
        wasStrict: r.wasStrict,
      })),
    };
  });

  app.get('/reports/:type', { preHandler: requireAdmin }, async (req, reply) => {
    const { type } = z
      .object({ type: z.enum(['cleaning.pdf', 'incidents.pdf', 'maintenance.pdf', 'compliance.pdf', 'cleaning.csv']) })
      .parse(req.params);
    const q = reportQuery.parse(req.query);
    const to = q.to ?? todayStr();
    const from = q.from ?? addDays(to, -30);
    const lang = (q.lang ?? req.currentUser!.language) as Lang;
    const machine = q.machineId ? await prisma.machine.findUnique({ where: { id: q.machineId } }) : null;
    const meta: ReportMeta = {
      lang,
      from,
      to,
      machineLabel: machine ? `Nº${machine.number} ${machine.name}` : null,
      generatedBy: req.currentUser!.fullName,
    };
    const mFilter = q.machineId ? { machineId: q.machineId } : {};
    const fileBase = `Froobie-${type.split('.')[0]}-${from}_${to}`;

    if (type === 'cleaning.pdf' || type === 'cleaning.csv') {
      const rows = await prisma.cleaningRecord.findMany({
        where: { ...mFilter, date: { gte: from, lte: to } },
        include: {
          machine: { select: { number: true, name: true } },
          user: { select: { fullName: true } },
          plan: { select: { name: true } },
          steps: { include: { step: true }, orderBy: { id: 'asc' } },
          incidents: { select: { description: true, severity: true } },
        },
        orderBy: [{ date: 'asc' }, { completedAt: 'asc' }],
      });
      const stepTxt = (s: (typeof rows)[number]['steps'][number]) =>
        s.step ? (lang === 'en' ? s.step.textEn : lang === 'es' ? s.step.textEs : s.step.textDe) : s.text;

      if (type === 'cleaning.csv') {
        const head = ['date', 'time', 'machine_no', 'machine', 'worker', 'plan', 'deep_cleaning', 'status', 'steps_ok', 'steps_total', 'incidents', 'comment', 'late_entry', 'signed_at', 'late_reason'];
        const lines = rows.map((r) =>
          [
            r.date,
            timeInTz(r.completedAt),
            r.machine.number,
            r.machine.name,
            r.user.fullName,
            r.plan ? localName(r.plan.name, lang) : '',
            r.wasStrict ? 'yes' : 'no',
            r.status,
            r.steps.filter((s) => s.checked).length,
            r.steps.length,
            r.incidents.length,
            r.comment ?? '',
            r.lateEntry ? 'yes' : 'no',
            `${dateInTz(r.completedAt)} ${timeInTz(r.completedAt)}`,
            r.lateReason ?? '',
          ]
            .map(csvCell)
            .join(';'),
        );
        return reply
          .type('text/csv; charset=utf-8')
          .header('Content-Disposition', `attachment; filename="${fileBase}.csv"`)
          .send('﻿' + [head.join(';'), ...lines].join('\n'));
      }

      const pdf = await cleaningReportPdf(
        rows.map((r) => ({
          date: r.date,
          completedAt: r.completedAt,
          machine: r.machine,
          user: r.user,
          planName: r.plan ? localName(r.plan.name, lang) : '—',
          wasStrict: r.wasStrict,
          status: r.status,
          comment: r.comment,
          signature: r.signature,
          lateEntry: r.lateEntry,
          lateReason: r.lateReason,
          steps: r.steps.map((s) => ({ text: stepTxt(s), checked: s.checked })),
          incidents: r.incidents,
        })),
        meta,
      );
      return sendPdf(reply, pdf, fileBase);
    }

    if (type === 'incidents.pdf') {
      const rows = await prisma.incident.findMany({
        where: {
          ...mFilter,
          createdAt: { gte: new Date(from + 'T00:00:00Z'), lte: new Date(addDays(to, 1) + 'T00:00:00Z') },
        },
        include: { machine: { select: { number: true, name: true } }, user: { select: { fullName: true } } },
        orderBy: { createdAt: 'asc' },
      });
      return sendPdf(reply, await incidentReportPdf(rows, meta), fileBase);
    }

    if (type === 'maintenance.pdf') {
      const rows = await prisma.maintenanceLog.findMany({
        where: { ...mFilter, date: { gte: from, lte: to } },
        include: { machine: { select: { number: true, name: true } } },
        orderBy: { date: 'asc' },
      });
      return sendPdf(reply, await maintenanceReportPdf(rows, meta), fileBase);
    }

    const data = await compliance(from, to, q.machineId, lang);
    return sendPdf(reply, await complianceReportPdf(data, meta), fileBase);
  });
}

function sendPdf(reply: import('fastify').FastifyReply, pdf: Buffer, name: string) {
  return reply
    .type('application/pdf')
    .header('Content-Disposition', `attachment; filename="${name}.pdf"`)
    .send(pdf);
}
