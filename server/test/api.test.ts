import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib.js';

let app: FastifyInstance;
let adminCookie = '';
let workerCookie = '';
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
// PNG 1x1 válido para la foto de incidencia
const PNG = Buffer.from(SIG.split(',')[1], 'base64');

function cookieOf(res: { headers: Record<string, unknown> }) {
  const sc = res.headers['set-cookie'];
  const first = Array.isArray(sc) ? sc[0] : String(sc);
  return first.split(';')[0];
}

function multipart(fields: Record<string, string>, file?: { name: string; data: Buffer; type: string }) {
  const boundary = '----froobietest';
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  }
  if (file) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="${file.name}"\r\nContent-Type: ${file.type}\r\n\r\n`,
      ),
      file.data,
      Buffer.from('\r\n'),
    );
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('health', () => {
  it('prüft die Datenbank', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, db: true });
  });
});

describe('auth', () => {
  it('admin login', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'froobieadmin', password: 'test-admin-pass' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().role).toBe('ADMIN');
    adminCookie = cookieOf(res);
  });

  it('rejects wrong password', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'froobieadmin', password: 'nope' } });
    expect(res.statusCode).toBe(401);
  });

  it('requires a Gmail address to register', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'hans', fullName: 'Hans Müller', email: 'hans@web.de', password: 'geheim1234', language: 'de' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('registers a worker', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'hans', fullName: 'Hans Müller', email: 'Hans.Mueller@gmail.com', password: 'geheim1234', language: 'de' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ role: 'WORKER', email: 'hans.mueller@gmail.com' });
    workerCookie = cookieOf(res);
  });

  it('worker can change language', async () => {
    const res = await app.inject({ method: 'PATCH', url: '/api/auth/me', headers: { cookie: workerCookie }, payload: { language: 'es' } });
    expect(res.json().language).toBe('es');
  });

  it('worker cannot access admin routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/users', headers: { cookie: workerCookie } });
    expect(res.statusCode).toBe(403);
  });
});

describe('cleaning flow (Friday = deep cleaning)', () => {
  let machineId = 0;
  let task: { planId: number; strict: boolean; steps: { id: number; text: string; onlyStrictDays: boolean }[] };
  let incidentId = 0;

  it('resolves QR token to machine', async () => {
    const m = await prisma.machine.findUniqueOrThrow({ where: { number: 1 } });
    const res = await app.inject({ method: 'GET', url: `/api/machines/by-qr/${m.qrToken}`, headers: { cookie: workerCookie } });
    expect(res.json().id).toBe(m.id);
    machineId = m.id;
  });

  it('shows Friday task with strict steps in worker language', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/machines/${machineId}`, headers: { cookie: workerCookie } });
    const body = res.json();
    expect(body.machine.qrToken).toBeUndefined();
    task = body.tasks[0];
    expect(task.strict).toBe(true);
    expect(task.steps.length).toBe(12);
    expect(task.steps[0].text).toBe('Apagar y desconectar la máquina');
  });

  it('incident requires a photo', async () => {
    const mp = multipart({ machineId: String(machineId), description: 'Junta rota', severity: 'HIGH' });
    const res = await app.inject({ method: 'POST', url: '/api/incidents', headers: { cookie: workerCookie, ...mp.headers }, payload: mp.payload });
    expect(res.statusCode).toBe(400);
  });

  it('reports incident with photo', async () => {
    const mp = multipart({ machineId: String(machineId), description: 'Junta rota', severity: 'HIGH' }, { name: 'a.png', data: PNG, type: 'image/png' });
    const res = await app.inject({ method: 'POST', url: '/api/incidents', headers: { cookie: workerCookie, ...mp.headers }, payload: mp.payload });
    expect(res.statusCode).toBe(200);
    incidentId = res.json().id;
  });

  it('rejects record without signature', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/records',
      headers: { cookie: workerCookie },
      payload: { machineId, planId: task.planId, steps: task.steps.map((s) => ({ stepId: s.id, checked: true })), signature: '' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects unchecked steps without comment', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/records',
      headers: { cookie: workerCookie },
      payload: { machineId, planId: task.planId, steps: task.steps.map((s, i) => ({ stepId: s.id, checked: i > 0 })), signature: SIG },
    });
    expect(res.json().error).toBe('UNCHECKED_STEPS_NEED_COMMENT');
  });

  it('saves the cleaning record with incident', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/records',
      headers: { cookie: workerCookie },
      payload: {
        machineId,
        planId: task.planId,
        steps: task.steps.map((s) => ({ stepId: s.id, checked: true })),
        signature: SIG,
        comment: 'Todo limpio',
        incidentIds: [incidentId],
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('WITH_ISSUES');
  });

  it('prevents a duplicate record for the same day', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/records',
      headers: { cookie: workerCookie },
      payload: { machineId, planId: task.planId, steps: [], signature: SIG, comment: 'x' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('admin dashboard shows the task done', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: adminCookie } });
    const body = res.json();
    expect(body.today[0].tasks[0].done.by).toBe('Hans Müller');
    expect(body.openIncidents).toBe(1);
  });

  it('admin can log a repair', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/maintenance',
      headers: { cookie: adminCookie },
      payload: { machineId, type: 'REPAIR', description: 'Dichtung ersetzt', technician: 'Bertollo Service', date: '2026-11-12', cost: 120 },
    });
    expect(res.statusCode).toBe(200);
  });

  it.each(['cleaning.pdf', 'incidents.pdf', 'maintenance.pdf', 'compliance.pdf'])('generates %s', async (type) => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/reports/${type}?from=2026-11-01&to=2026-11-13&lang=de`,
      headers: { cookie: adminCookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect(res.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('exports CSV', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/reports/cleaning.csv?from=2026-11-01&to=2026-11-13', headers: { cookie: adminCookie } });
    expect(res.body).toContain('Hans Müller');
  });

  it('admin QR label PDF', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/machines/${machineId}/label.pdf`, headers: { cookie: adminCookie } });
    expect(res.statusCode).toBe(200);
  });
});

describe('photos & compliance', () => {
  it('photos require a session', async () => {
    const anon = await app.inject({ method: 'GET', url: '/uploads/machine-1.png' });
    expect(anon.statusCode).toBe(401);
    const ok = await app.inject({ method: 'GET', url: '/uploads/machine-1.png', headers: { cookie: workerCookie } });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/png');
  });

  it('rejects path traversal in photo names', async () => {
    const res = await app.inject({ method: 'GET', url: '/uploads/..%2F.env', headers: { cookie: workerCookie } });
    expect(res.statusCode).toBe(404);
  });

  it('does not count days before the plan existed as missed', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: adminCookie } });
    // La orden se creó "hoy" (fecha real) y FAKE_TODAY es posterior; sólo puede haber días entre ambas fechas
    const created = new Date().toLocaleDateString('en-CA');
    // Maschinen aus anderen Testdateien (Nº91/Nº92) haben absichtlich rückdatierte Pläne
    const own = res.json().week.missed.filter((m: { label: string }) => !/^Nº9[12] /.test(m.label));
    for (const m of own) expect(m.date >= created).toBe(true);
  });
});

describe('Reinigung löschen (nur Admin, mit Grund, Audit-Trail)', () => {
  let recordId = 0;

  it('finds an existing record', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/records', headers: { cookie: adminCookie } });
    recordId = res.json()[0].id;
    expect(recordId).toBeGreaterThan(0);
  });

  it('worker cannot delete', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/api/records/${recordId}`, headers: { cookie: workerCookie }, payload: { reason: 'Testeintrag' } });
    expect(res.statusCode).toBe(403);
  });

  it('admin needs a reason', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/api/records/${recordId}`, headers: { cookie: adminCookie }, payload: { reason: '' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().issues[0].message).toBe('REASON_REQUIRED');
  });

  it('admin deletes with reason and a full copy stays in the audit log', async () => {
    const res = await app.inject({ method: 'DELETE', url: `/api/records/${recordId}`, headers: { cookie: adminCookie }, payload: { reason: 'Testeintrag aus der Probephase' } });
    expect(res.statusCode).toBe(200);
    const gone = await app.inject({ method: 'GET', url: `/api/records/${recordId}`, headers: { cookie: adminCookie } });
    expect(gone.statusCode).toBe(404);
    const log = await prisma.auditLog.findFirst({ where: { action: 'RECORD_DELETED' }, orderBy: { id: 'desc' } });
    expect(log?.userId).toBeTruthy();
    const details = JSON.parse(log!.details!);
    expect(details.reason).toBe('Testeintrag aus der Probephase');
    expect(details.record.id).toBe(recordId);
    expect(details.record.user.fullName).toBe('Hans Müller');
    expect(details.record.steps.length).toBeGreaterThan(0);
    expect(details.record.signature).toBeUndefined();
  });

  it('linked incidents are kept', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/incidents', headers: { cookie: adminCookie } });
    expect(res.json().length).toBeGreaterThan(0);
  });
});

describe('Formen (Fassungsvermögen, Regalplatz)', () => {
  let machineId = 0;
  let moldId = 0;
  it('admin creates a mold type', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/machines', headers: { cookie: adminCookie } });
    machineId = list.json().machines[0].id;
    const res = await app.inject({ method: 'POST', url: `/api/machines/${machineId}/molds`, headers: { cookie: adminCookie }, payload: { name: 'Rundform', capacityMl: 90, quantity: 12, shelfLabel: 'Regal A – Fach 1' } });
    expect(res.statusCode).toBe(200);
    moldId = res.json().id;
  });
  it('worker cannot create molds', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/machines/${machineId}/molds`, headers: { cookie: workerCookie }, payload: { name: 'X' } });
    expect(res.statusCode).toBe(403);
  });
  it('worker sees molds on the machine page', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/machines/${machineId}`, headers: { cookie: workerCookie } });
    expect(res.json().molds[0]).toMatchObject({ name: 'Rundform', capacityMl: 90, shelfLabel: 'Regal A – Fach 1' });
  });
  it('admin updates and deletes, both in the audit log', async () => {
    const up = await app.inject({ method: 'PATCH', url: `/api/molds/${moldId}`, headers: { cookie: adminCookie }, payload: { capacityMl: 100 } });
    expect(up.json().capacityMl).toBe(100);
    const del = await app.inject({ method: 'DELETE', url: `/api/molds/${moldId}`, headers: { cookie: adminCookie } });
    expect(del.statusCode).toBe(200);
    const logs = await prisma.auditLog.findMany({ where: { action: { in: ['MOLD_UPDATE', 'MOLD_DELETE'] } } });
    expect(logs.length).toBe(2);
  });
});

describe('Sprache', () => {
  it('X-Lang header wins and plan names are localized', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/machines', headers: { cookie: adminCookie } });
    const m = list.json().machines.find((x: { tasks: unknown[] }) => x.tasks.length);
    const de = await app.inject({ method: 'GET', url: `/api/machines/${m.id}`, headers: { cookie: adminCookie, 'x-lang': 'de' } });
    const es = await app.inject({ method: 'GET', url: `/api/machines/${m.id}`, headers: { cookie: adminCookie, 'x-lang': 'es' } });
    expect(de.json().tasks[0].steps[0].text).not.toBe(es.json().tasks[0].steps[0].text);
    expect(es.json().tasks[0].planName).not.toContain(' / ');
  });
});
