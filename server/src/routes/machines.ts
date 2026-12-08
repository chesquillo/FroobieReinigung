import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../auth.js';
import { audit, config, prisma, todayStr } from '../lib.js';
import { machineTasks, newQrToken, saveUploadedImage } from '../services.js';
import { qrLabelPdf } from '../pdf/reports.js';
import { loadSkipper } from '../calendar.js';
import { LATE_ENTRY_MAX_DAYS_WORKER } from './records.js';

const machineSchema = z.object({
  number: z.coerce.number().int().min(1),
  name: z.string().trim().min(1).max(100),
  model: z.string().trim().max(100).optional().nullable(),
  serialNumber: z.string().trim().max(100).optional().nullable(),
  manufacturer: z.string().trim().max(100).optional().nullable(),
  location: z.string().trim().max(100).optional().nullable(),
  status: z.enum(['OK', 'MAINTENANCE', 'OUT_OF_SERVICE']).default('OK'),
  tempMonitoring: z.boolean().optional(),
});
// Für PATCH: ohne Standardwerte, sonst würde z. B. der Status bei Teil-Updates auf „OK“ zurückgesetzt
const machinePatchSchema = machineSchema.extend({ status: z.enum(['OK', 'MAINTENANCE', 'OUT_OF_SERVICE']) }).partial();

const daysCsv = z
  .array(z.number().int().min(1).max(7))
  .transform((a) => [...new Set(a)].sort().join(','));

const planSchema = z.object({
  name: z.string().trim().min(1).max(100),
  weekdays: daysCsv,
  strictDays: daysCsv.default(''),
  active: z.boolean().default(true),
  steps: z
    .array(
      z.object({
        textDe: z.string().trim().min(1).max(300),
        textEn: z.string().trim().min(1).max(300),
        textEs: z.string().trim().min(1).max(300),
        onlyStrictDays: z.boolean().default(false),
      }),
    )
    .min(1),
});

const idParam = z.object({ id: z.coerce.number().int() });

export function qrUrl(token: string) {
  return `${config.publicUrl}/m/${token}`;
}

export default async function machineRoutes(app: FastifyInstance) {
  // Lista de máquinas con el estado de hoy (para trabajadores y admin)
  app.get('/machines', { preHandler: requireAuth }, async (req) => {
    const date = todayStr();
    const lang = req.currentUser!.language;
    const machines = await prisma.machine.findMany({ where: { archivedAt: null }, orderBy: { number: 'asc' } });
    const openIncidents = await prisma.incident.groupBy({
      by: ['machineId'],
      where: { resolved: false },
      _count: true,
    });
    return {
      date,
      day: (await loadSkipper(date, date)).dayInfo(date),
      machines: await Promise.all(
        machines.map(async (m) => ({
          ...m,
          qrToken: req.currentUser!.role === 'ADMIN' ? m.qrToken : undefined,
          tasks: await machineTasks(m.id, date, lang),
          openIncidents: openIncidents.find((o) => o.machineId === m.id)?._count ?? 0,
        })),
      ),
    };
  });

  // Resolver el QR escaneado → máquina
  app.get('/machines/by-qr/:token', { preHandler: requireAuth }, async (req, reply) => {
    const { token } = z.object({ token: z.string().max(64) }).parse(req.params);
    const m = await prisma.machine.findUnique({ where: { qrToken: token } });
    if (!m || m.archivedAt) return reply.code(404).send({ error: 'MACHINE_NOT_FOUND' });
    return { id: m.id };
  });

  app.get('/machines/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() }).parse(req.query);
    const m = await prisma.machine.findUnique({ where: { id } });
    if (!m || (m.archivedAt && req.currentUser!.role !== 'ADMIN')) return reply.code(404).send({ error: 'MACHINE_NOT_FOUND' });
    const today = todayStr();
    // Vergangene Tage ansehen (wer hat wann unterschrieben, was fehlt) – keine Zukunft
    const date = q.date && q.date < today ? q.date : today;
    const isAdmin = req.currentUser!.role === 'ADMIN';
    const [tasks, incidents, maintenance, recent, molds] = await Promise.all([
      machineTasks(id, date, req.currentUser!.language),
      prisma.incident.findMany({
        where: { machineId: id, resolved: false },
        include: { user: { select: { fullName: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.maintenanceLog.findMany({ where: { machineId: id }, orderBy: { date: 'desc' }, take: 10 }),
      prisma.cleaningRecord.findMany({
        where: { machineId: id },
        include: { user: { select: { fullName: true } } },
        orderBy: { completedAt: 'desc' },
        take: 10,
      }),
      prisma.moldType.findMany({ where: { machineId: id }, orderBy: [{ order: 'asc' }, { id: 'asc' }] }),
    ]);
    return {
      machine: { ...m, qrToken: isAdmin ? m.qrToken : undefined, qrUrl: isAdmin ? qrUrl(m.qrToken) : undefined },
      date,
      today,
      lateEntryMaxDays: isAdmin ? null : LATE_ENTRY_MAX_DAYS_WORKER,
      tasks,
      molds,
      openIncidents: incidents,
      maintenance,
      recentRecords: recent.map((r) => ({
        id: r.id,
        date: r.date,
        completedAt: r.completedAt,
        status: r.status,
        wasStrict: r.wasStrict,
        lateEntry: r.lateEntry,
        user: r.user.fullName,
      })),
    };
  });

  // ---------- Administración ----------
  app.post('/machines', { preHandler: requireAdmin }, async (req, reply) => {
    const data = machineSchema.parse(req.body);
    const taken = await prisma.machine.findUnique({ where: { number: data.number } });
    if (taken) return reply.code(409).send({ error: taken.archivedAt ? 'NUMBER_TAKEN_ARCHIVED' : 'NUMBER_TAKEN' });
    const m = await prisma.machine.create({ data: { ...data, qrToken: newQrToken() } });
    await audit(req.currentUser!.id, 'MACHINE_CREATE', { id: m.id, name: m.name });
    return m;
  });

  app.patch('/machines/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const data = machinePatchSchema.parse(req.body);
    if (data.number !== undefined) {
      const other = await prisma.machine.findUnique({ where: { number: data.number } });
      if (other && other.id !== id) return reply.code(409).send({ error: other.archivedAt ? 'NUMBER_TAKEN_ARCHIVED' : 'NUMBER_TAKEN' });
    }
    const m = await prisma.machine.update({ where: { id }, data });
    await audit(req.currentUser!.id, 'MACHINE_UPDATE', { id, ...data });
    return m;
  });

  // Maschinen werden nie physisch gelöscht (IFS: Reinigungsnachweise müssen erhalten bleiben),
  // sondern archiviert. Archivierte Maschinen erscheinen nicht mehr in Listen/Plänen, ihre Nachweise bleiben.
  app.delete('/machines/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { reason } = z.object({ reason: z.string().trim().max(500).default('') }).parse(req.body ?? {});
    if (reason.length < 5) return reply.code(400).send({ error: 'REASON_REQUIRED' });
    const before = await prisma.machine.findUniqueOrThrow({ where: { id } });
    const m = await prisma.machine.update({ where: { id }, data: { archivedAt: new Date(), archivedReason: reason } });
    await audit(req.currentUser!.id, 'MACHINE_ARCHIVE', { before, reason });
    return m;
  });

  app.get('/machines-archived', { preHandler: requireAdmin }, async () => {
    const machines = await prisma.machine.findMany({ where: { archivedAt: { not: null } }, orderBy: { number: 'asc' } });
    return { machines };
  });

  app.post('/machines/:id/restore', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const m = await prisma.machine.update({ where: { id }, data: { archivedAt: null, archivedReason: null } });
    await audit(req.currentUser!.id, 'MACHINE_RESTORE', { id });
    return m;
  });

  app.post('/machines/:id/photo', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { url } = await saveUploadedImage(req, `machine-${id}`);
    if (!url) return reply.code(400).send({ error: 'PHOTO_REQUIRED' });
    return prisma.machine.update({ where: { id }, data: { photoUrl: url } });
  });

  app.post('/machines/:id/regenerate-qr', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const m = await prisma.machine.update({ where: { id }, data: { qrToken: newQrToken() } });
    await audit(req.currentUser!.id, 'MACHINE_QR_REGENERATE', { id });
    return m;
  });

  app.get('/machines/:id/qr.png', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const m = await prisma.machine.findUniqueOrThrow({ where: { id } });
    const png = await QRCode.toBuffer(qrUrl(m.qrToken), { width: 600, margin: 2, errorCorrectionLevel: 'M' });
    return reply.type('image/png').send(png);
  });

  app.get('/machines/:id/label.pdf', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const m = await prisma.machine.findUniqueOrThrow({ where: { id } });
    const pdf = await qrLabelPdf(m, qrUrl(m.qrToken));
    return reply
      .type('application/pdf')
      .header('Content-Disposition', `attachment; filename="QR-Maschine-${m.number}.pdf"`)
      .send(pdf);
  });

  // ---------- Órdenes de limpieza ----------
  app.get('/machines/:id/plans', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const plans = await prisma.cleaningPlan.findMany({
      where: { machineId: id },
      include: { steps: { orderBy: { order: 'asc' } } },
      orderBy: { id: 'asc' },
    });
    return plans.map((p) => ({
      ...p,
      weekdays: p.weekdays.split(',').filter(Boolean).map(Number),
      strictDays: p.strictDays.split(',').filter(Boolean).map(Number),
    }));
  });

  app.post('/machines/:id/plans', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const data = planSchema.parse(req.body);
    const plan = await prisma.cleaningPlan.create({
      data: {
        machineId: id,
        name: data.name,
        weekdays: data.weekdays,
        strictDays: data.strictDays,
        active: data.active,
        steps: { create: data.steps.map((s, i) => ({ ...s, order: i + 1 })) },
      },
    });
    await audit(req.currentUser!.id, 'PLAN_CREATE', { machineId: id, planId: plan.id });
    return plan;
  });

  app.put('/plans/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const data = planSchema.parse(req.body);
    const plan = await prisma.$transaction(async (tx) => {
      await tx.planStep.deleteMany({ where: { planId: id } });
      return tx.cleaningPlan.update({
        where: { id },
        data: {
          name: data.name,
          weekdays: data.weekdays,
          strictDays: data.strictDays,
          active: data.active,
          steps: { create: data.steps.map((s, i) => ({ ...s, order: i + 1 })) },
        },
      });
    });
    await audit(req.currentUser!.id, 'PLAN_UPDATE', { planId: id });
    return plan;
  });

  app.delete('/plans/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    await prisma.cleaningPlan.delete({ where: { id } });
    await audit(req.currentUser!.id, 'PLAN_DELETE', { planId: id });
    return { ok: true };
  });

  // ---------- Formen (Typ, Fassungsvermögen, Anzahl, Regalplatz) ----------
  const moldSchema = z.object({
    name: z.string().trim().min(1).max(100),
    capacityMl: z.coerce.number().int().min(1).max(100000).nullable().optional(),
    quantity: z.coerce.number().int().min(0).max(100000).nullable().optional(),
    shelfLabel: z.string().trim().max(100).nullable().optional(),
    order: z.coerce.number().int().min(0).max(1000).optional(),
  });

  app.post('/machines/:id/molds', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const data = moldSchema.parse(req.body);
    const mold = await prisma.moldType.create({ data: { ...data, machineId: id } });
    await audit(req.currentUser!.id, 'MOLD_CREATE', { machineId: id, mold });
    return mold;
  });

  app.patch('/molds/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const data = moldSchema.partial().parse(req.body);
    const before = await prisma.moldType.findUniqueOrThrow({ where: { id } });
    const mold = await prisma.moldType.update({ where: { id }, data });
    await audit(req.currentUser!.id, 'MOLD_UPDATE', { before, after: mold });
    return mold;
  });

  app.delete('/molds/:id', { preHandler: requireAdmin }, async (req) => {
    const { id } = idParam.parse(req.params);
    const before = await prisma.moldType.findUniqueOrThrow({ where: { id } });
    await prisma.moldType.delete({ where: { id } });
    await audit(req.currentUser!.id, 'MOLD_DELETE', { before });
    return { ok: true };
  });

  app.post('/molds/:id/photo', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { url } = await saveUploadedImage(req, `mold-${id}`);
    if (!url) return reply.code(400).send({ error: 'PHOTO_REQUIRED' });
    return prisma.moldType.update({ where: { id }, data: { photoUrl: url } });
  });
}
