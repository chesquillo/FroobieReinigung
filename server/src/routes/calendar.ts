import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requireAuth } from '../auth.js';
import { holidaysBW, loadSkipper } from '../calendar.js';
import { audit, prisma, todayStr } from '../lib.js';

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const idParam = z.object({ id: z.coerce.number().int() });
const reasonBody = z.object({ reason: z.string().trim().default('') });

export default async function calendarRoutes(app: FastifyInstance) {
  // ---------- Betriebskalender ----------
  app.get('/calendar', { preHandler: requireAuth }, async (req) => {
    const { year } = z.object({ year: z.coerce.number().int().min(2020).max(2100).optional() }).parse(req.query);
    const y = year ?? Number(todayStr().slice(0, 4));
    const entries = await prisma.calendarDay.findMany({
      where: { date: { gte: `${y}-01-01`, lte: `${y}-12-31` } },
      orderBy: { date: 'asc' },
    });
    const users = await prisma.user.findMany({
      where: { id: { in: entries.map((e) => e.createdById).filter((x): x is number => x != null) } },
      select: { id: true, fullName: true },
    });
    const byId = new Map(users.map((u) => [u.id, u.fullName]));
    return {
      year: y,
      today: todayStr(),
      holidays: holidaysBW(y).map((h) => ({ ...h, workday: entries.some((e) => e.date === h.date && e.kind === 'WORKDAY') })),
      entries: entries.map((e) => ({ ...e, createdBy: e.createdById ? byId.get(e.createdById) ?? null : null })),
    };
  });

  app.put('/calendar/days/:date', { preHandler: requireAdmin }, async (req, reply) => {
    const { date } = z.object({ date: dateStr }).parse(req.params);
    const data = z
      .object({ kind: z.enum(['NO_PRODUCTION', 'WORKDAY']), reason: z.string().trim().max(200).optional().nullable() })
      .parse(req.body);
    // Rückwirkend „kein Produktionstag“ nur mit Begründung (Audit-Trail)
    if (data.kind === 'NO_PRODUCTION' && date < todayStr() && (data.reason ?? '').length < 5) {
      return reply.code(400).send({ error: 'REASON_REQUIRED' });
    }
    const before = await prisma.calendarDay.findUnique({ where: { date } });
    const day = await prisma.calendarDay.upsert({
      where: { date },
      create: { date, kind: data.kind, reason: data.reason ?? null, createdById: req.currentUser!.id },
      update: { kind: data.kind, reason: data.reason ?? null, createdById: req.currentUser!.id },
    });
    await audit(req.currentUser!.id, 'CALENDAR_DAY_SET', { before, after: day, retroactive: date < todayStr() });
    return day;
  });

  app.delete('/calendar/days/:date', { preHandler: requireAdmin }, async (req, reply) => {
    const { date } = z.object({ date: dateStr }).parse(req.params);
    const { reason } = reasonBody.parse(req.body ?? {});
    if (reason.length < 5) return reply.code(400).send({ error: 'REASON_REQUIRED' });
    const before = await prisma.calendarDay.findUnique({ where: { date } });
    if (!before) return reply.code(404).send({ error: 'NOT_FOUND' });
    await prisma.calendarDay.delete({ where: { date } });
    await audit(req.currentUser!.id, 'CALENDAR_DAY_DELETED', { before, reason });
    return { ok: true };
  });

  // ---------- Anlage nicht in Benutzung ----------
  app.get('/machines/:id/idle', { preHandler: requireAuth }, async (req) => {
    const { id } = idParam.parse(req.params);
    const today = todayStr();
    const { skip, dayInfo } = await loadSkipper(today, today, id);
    const periods = await prisma.machineIdle.findMany({
      where: { machineId: id },
      orderBy: { from: 'desc' },
      take: 20,
    });
    const users = await prisma.user.findMany({
      where: { id: { in: periods.map((p) => p.createdById).filter((x): x is number => x != null) } },
      select: { id: true, fullName: true },
    });
    const byId = new Map(users.map((u) => [u.id, u.fullName]));
    return {
      today,
      day: dayInfo(today),
      skipToday: skip(id, today),
      periods: periods.map((p) => ({ ...p, createdBy: p.createdById ? byId.get(p.createdById) ?? null : null })),
    };
  });

  // Mitarbeiter: nur „heute nicht benutzt“. Verwaltung: beliebiger Zeitraum (auch rückwirkend – wird markiert).
  app.post('/machines/:id/idle', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const body = z
      .object({
        from: dateStr.optional(),
        to: dateStr.nullable().optional(),
        reason: z.string().trim().max(300).optional().nullable(),
      })
      .parse(req.body ?? {});
    await prisma.machine.findUniqueOrThrow({ where: { id } });
    const today = todayStr();
    const isAdmin = req.currentUser!.role === 'ADMIN';
    const from = isAdmin ? body.from ?? today : today;
    const to = isAdmin ? (body.to === undefined ? today : body.to) : today;
    if (to !== null && to < from) return reply.code(400).send({ error: 'INVALID_RANGE' });
    if (from < today && (body.reason ?? '').length < 5) return reply.code(400).send({ error: 'REASON_REQUIRED' });
    const overlap = await prisma.machineIdle.findFirst({
      where: { machineId: id, from: { lte: to ?? '9999-12-31' }, OR: [{ to: null }, { to: { gte: from } }] },
    });
    if (overlap) return reply.code(409).send({ error: 'IDLE_OVERLAP' });
    const idle = await prisma.machineIdle.create({
      data: { machineId: id, from, to, reason: body.reason || null, createdById: req.currentUser!.id },
    });
    await audit(req.currentUser!.id, 'MACHINE_IDLE_CREATE', { idle, retroactive: from < today });
    return idle;
  });

  // Zeitraum beenden („wieder in Benutzung ab heute“) – nur Verwaltung
  app.patch('/idle/:id', { preHandler: requireAdmin }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { to } = z.object({ to: dateStr.nullable() }).parse(req.body);
    const before = await prisma.machineIdle.findUnique({ where: { id } });
    if (!before) return reply.code(404).send({ error: 'NOT_FOUND' });
    if (to !== null && to < before.from) return reply.code(400).send({ error: 'INVALID_RANGE' });
    const idle = await prisma.machineIdle.update({ where: { id }, data: { to } });
    await audit(req.currentUser!.id, 'MACHINE_IDLE_UPDATE', { before, after: idle });
    return idle;
  });

  // Löschen: Verwaltung mit Begründung; Mitarbeiter nur den eigenen Eintrag von heute (Irrtum)
  app.delete('/idle/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const { reason } = reasonBody.parse(req.body ?? {});
    const before = await prisma.machineIdle.findUnique({ where: { id } });
    if (!before) return reply.code(404).send({ error: 'NOT_FOUND' });
    const u = req.currentUser!;
    const today = todayStr();
    const ownToday = before.createdById === u.id && before.from === today && before.to === today;
    if (u.role !== 'ADMIN' && !ownToday) return reply.code(403).send({ error: 'FORBIDDEN' });
    if (u.role === 'ADMIN' && !ownToday && reason.length < 5) return reply.code(400).send({ error: 'REASON_REQUIRED' });
    await prisma.machineIdle.delete({ where: { id } });
    await audit(u.id, 'MACHINE_IDLE_DELETED', { before, reason: reason || null });
    return { ok: true };
  });
}
