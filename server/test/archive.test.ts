import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib.js';

const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
let app: FastifyInstance;
let admin = '';
const ck = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

beforeAll(async () => {
  app = await buildApp();
  admin = ck(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'froobieadmin', password: 'test-admin-pass' } }));
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('Maschine archivieren statt löschen', () => {
  it('behält Reinigungsnachweise, blendet Maschine aus und stellt sie wieder her', async () => {
    const h = { cookie: admin };
    const m = (await app.inject({ method: 'POST', url: '/api/machines', headers: h, payload: { number: 93, name: 'Archiv-Test' } })).json();
    const plan = (
      await app.inject({ method: 'POST', url: `/api/machines/${m.id}/plans`, headers: h, payload: { name: 'Täglich', weekdays: [1, 2, 3, 4, 5, 6, 7], steps: [{ textDe: 'Abwischen', textEn: 'Wipe', textEs: 'Limpiar' }] } })
    ).json();
    const rec = await app.inject({ method: 'POST', url: '/api/records', headers: h, payload: { machineId: m.id, planId: plan.id, steps: (await prisma.planStep.findMany({ where: { planId: plan.id } })).map((st: { id: number }) => ({ stepId: st.id, checked: true })), signature: SIG } });
    expect(rec.statusCode, rec.body).toBe(200);

    expect((await app.inject({ method: 'DELETE', url: `/api/machines/${m.id}`, headers: h, payload: {} })).statusCode).toBe(400);
    const del = await app.inject({ method: 'DELETE', url: `/api/machines/${m.id}`, headers: h, payload: { reason: 'Versehentlich angelegt' } });
    expect(del.statusCode).toBe(200);

    expect(await prisma.cleaningRecord.count({ where: { machineId: m.id } })).toBe(1);
    const list = (await app.inject({ method: 'GET', url: '/api/machines', headers: h })).json();
    expect(list.machines.some((x: { id: number }) => x.id === m.id)).toBe(false);
    const arch = (await app.inject({ method: 'GET', url: '/api/machines-archived', headers: h })).json();
    expect(arch.machines.some((x: { id: number }) => x.id === m.id)).toBe(true);
    const dup = await app.inject({ method: 'POST', url: '/api/machines', headers: h, payload: { number: 93, name: 'Neu' } });
    expect(dup.json().error).toBe('NUMBER_TAKEN_ARCHIVED');

    expect((await app.inject({ method: 'POST', url: `/api/machines/${m.id}/restore`, headers: h, payload: {} })).statusCode).toBe(200);
    const list2 = (await app.inject({ method: 'GET', url: '/api/machines', headers: h })).json();
    expect(list2.machines.some((x: { id: number }) => x.id === m.id)).toBe(true);
    const log = await prisma.auditLog.findMany({ where: { action: { in: ['MACHINE_ARCHIVE', 'MACHINE_RESTORE'] } } });
    expect(log.length).toBeGreaterThanOrEqual(2);
  });
});
