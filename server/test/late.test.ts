import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib.js';

// FAKE_TODAY = 2026-11-13
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
let app: FastifyInstance;
let admin = '';
let worker = '';
let machineId = 0;
let planId = 0;
const ck = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

beforeAll(async () => {
  app = await buildApp();
  admin = ck(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'froobieadmin', password: 'test-admin-pass' } }));
  worker = ck(
    await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'nachtrag', fullName: 'Nora Nachtrag', email: 'nora.nachtrag@gmail.com', password: 'geheim1234', language: 'de' },
    }),
  );
  machineId = (await app.inject({ method: 'POST', url: '/api/machines', headers: { cookie: admin }, payload: { number: 92, name: 'Nachtrag-Test' } })).json().id;
  planId = (
    await app.inject({
      method: 'POST',
      url: `/api/machines/${machineId}/plans`,
      headers: { cookie: admin },
      payload: { name: 'Täglich', weekdays: [1, 2, 3, 4, 5, 6, 7], steps: [{ textDe: 'Abwischen', textEn: 'Wipe', textEs: 'Limpiar' }] },
    })
  ).json().id;
  await prisma.cleaningPlan.update({ where: { id: planId }, data: { createdAt: new Date('2026-11-01T00:00:00Z') } });
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

const day = async (date: string, cookie = worker) =>
  (await app.inject({ method: 'GET', url: `/api/machines/${machineId}?date=${date}`, headers: { cookie } })).json();
const sign = async (date: string | undefined, lateReason: string | undefined, cookie = worker) => {
  const d = await day(date ?? '2026-11-13', cookie);
  return app.inject({
    method: 'POST',
    url: '/api/records',
    headers: { cookie },
    payload: {
      machineId,
      planId,
      steps: d.tasks[0].steps.map((s: { id: number }) => ({ stepId: s.id, checked: true })),
      signature: SIG,
      ...(date ? { date } : {}),
      ...(lateReason !== undefined ? { lateReason } : {}),
    },
  });
};

describe('Vergangene Tage und Nachtrag', () => {
  it('zeigt einen vergangenen Tag, aber keine Zukunft', async () => {
    const d = await day('2026-11-10');
    expect(d.date).toBe('2026-11-10');
    expect(d.today).toBe('2026-11-13');
    expect(d.lateEntryMaxDays).toBe(7);
    expect(d.tasks[0].done).toBeNull();
    expect((await day('2026-12-24')).date).toBe('2026-11-13');
  });

  it('Nachtrag braucht eine Begründung', async () => {
    const res = await sign('2026-11-10', '');
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('LATE_REASON_REQUIRED');
  });

  it('Nachtrag wird gekennzeichnet und protokolliert', async () => {
    const res = await sign('2026-11-10', 'Unterschrift am Freitag vergessen');
    expect(res.statusCode).toBe(200);
    expect(res.json().lateEntry).toBe(true);
    const d = await day('2026-11-10');
    expect(d.tasks[0].done).toMatchObject({ by: 'Nora Nachtrag', lateEntry: true });
    const rec = await prisma.cleaningRecord.findUnique({ where: { id: res.json().id } });
    expect(rec).toMatchObject({ date: '2026-11-10', lateEntry: true, lateReason: 'Unterschrift am Freitag vergessen' });
    const log = await prisma.auditLog.findFirst({ where: { action: 'RECORD_LATE_ENTRY' }, orderBy: { id: 'desc' } });
    expect(log?.details).toContain('2026-11-10');
    // kein zweites Mal
    expect((await sign('2026-11-10', 'nochmal versucht')).statusCode).toBe(409);
    // zählt nicht mehr als versäumt
    const dash = (await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: admin } })).json();
    const missed = dash.week.missed.filter((m: { label: string }) => m.label === 'Nº92 Nachtrag-Test').map((m: { date: string }) => m.date);
    expect(missed).not.toContain('2026-11-10');
    expect(missed).toContain('2026-11-11');
  });

  it('Mitarbeiter max. 7 Tage zurück, Verwaltung unbegrenzt; keine Zukunft', async () => {
    const old = await sign('2026-11-02', 'Vergessen beim Schichtwechsel');
    expect(old.statusCode).toBe(403);
    expect(old.json().error).toBe('LATE_ENTRY_TOO_OLD');
    expect((await sign('2026-11-02', 'Nachgetragen durch QM', admin)).statusCode).toBe(200);
    const fut = await sign('2026-11-20', 'Zukunft geht nicht');
    expect(fut.statusCode).toBe(400);
  });

  it('heute ist kein Nachtrag', async () => {
    const res = await sign(undefined, undefined);
    expect(res.statusCode).toBe(200);
    expect(res.json().lateEntry).toBe(false);
  });

  it('Dashboard für einen vergangenen Tag', async () => {
    const dash = (await app.inject({ method: 'GET', url: '/api/dashboard?date=2026-11-10', headers: { cookie: admin } })).json();
    expect(dash.date).toBe('2026-11-10');
    const m = dash.today.find((x: { number: number }) => x.number === 92);
    expect(m.tasks[0].done.lateEntry).toBe(true);
  });

  it('CSV-Export enthält die Nachtrag-Spalten', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/reports/cleaning.csv?from=2026-11-01&to=2026-11-13', headers: { cookie: admin } });
    expect(res.body).toContain('late_entry;signed_at;late_reason');
    expect(res.body).toContain('Unterschrift am Freitag vergessen');
    const pdf = await app.inject({ method: 'GET', url: '/api/reports/cleaning.pdf?from=2026-11-01&to=2026-11-13', headers: { cookie: admin } });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers['content-type']).toContain('application/pdf');
  });

  it('Liste versäumter Reinigungen einer Maschine (nur Verwaltung)', async () => {
    expect((await app.inject({ method: 'GET', url: `/api/machines/${machineId}/missed`, headers: { cookie: worker } })).statusCode).toBe(403);
    const res = await app.inject({ method: 'GET', url: `/api/machines/${machineId}/missed?days=30`, headers: { cookie: admin } });
    const dates = res.json().missed.map((m: { date: string }) => m.date);
    expect(dates).toContain('2026-11-11');
    expect(dates).not.toContain('2026-11-10'); // nachgetragen
    expect(dates).not.toContain('2026-11-02'); // von der Verwaltung nachgetragen
    expect(dates).not.toContain('2026-11-13'); // heute noch offen
    // rückwirkend „nicht benutzt“ nur mit Begründung
    const noReason = await app.inject({ method: 'POST', url: `/api/machines/${machineId}/idle`, headers: { cookie: admin }, payload: { from: '2026-11-11', to: '2026-11-11' } });
    expect(noReason.statusCode).toBe(400);
    const ok = await app.inject({
      method: 'POST',
      url: `/api/machines/${machineId}/idle`,
      headers: { cookie: admin },
      payload: { from: '2026-11-11', to: '2026-11-11', reason: 'Linie stand still' },
    });
    expect(ok.statusCode).toBe(200);
    const after = (await app.inject({ method: 'GET', url: `/api/machines/${machineId}/missed?days=30`, headers: { cookie: admin } })).json();
    expect(after.missed.map((m: { date: string }) => m.date)).not.toContain('2026-11-11');
  });

  it('Temperaturüberwachung ist pro Maschine schaltbar', async () => {
    await app.inject({ method: 'PATCH', url: `/api/machines/${machineId}`, headers: { cookie: admin }, payload: { status: 'MAINTENANCE' } });
    const res = await app.inject({ method: 'PATCH', url: `/api/machines/${machineId}`, headers: { cookie: admin }, payload: { tempMonitoring: true } });
    expect(res.json().tempMonitoring).toBe(true);
    expect(res.json().status).toBe('MAINTENANCE'); // Teil-Update setzt den Status nicht zurück
  });
});
