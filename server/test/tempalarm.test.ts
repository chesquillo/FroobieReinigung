import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib.js';
import { evaluateAlarms } from '../src/tempalarm.js';

let app: FastifyInstance;
let admin = '';
let mid = 0;
const ck = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];
const NOW = new Date('2026-12-08T12:00:00Z');
const at = (minAgo: number) => new Date(NOW.getTime() - minAgo * 60_000);

beforeAll(async () => {
  app = await buildApp();
  admin = ck(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'froobieadmin', password: 'test-admin-pass' } }));
  mid = (await app.inject({ method: 'POST', url: '/api/machines', headers: { cookie: admin }, payload: { number: 95, name: 'Alarm-Test', tempMonitoring: true } })).json().id;
  await prisma.machine.update({ where: { id: mid }, data: { tempMax: -18, alarmDelayMin: 15 } });
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

async function series(values: [number, number][]) {
  await prisma.temperatureReading.deleteMany({ where: { machineId: mid } });
  await prisma.temperatureAlarm.deleteMany({ where: { machineId: mid } });
  await prisma.temperatureReading.createMany({ data: values.map(([m, v]) => ({ machineId: mid, measuredAt: at(m), value: v })) });
}

describe('Temperaturalarme', () => {
  it('kurze Überschreitung (Tür auf, < 15 min) löst keinen Alarm aus', async () => {
    await series([...Array.from({ length: 10 }, (_, i) => [60 - i, -15] as [number, number]), [49, -20], [10, -20]]);
    await evaluateAlarms(mid, { checkNoData: true, now: NOW });
    expect(await prisma.temperatureAlarm.count({ where: { machineId: mid } })).toBe(0);
  });

  it('Überschreitung ≥ 15 min → Alarm mit Spitzenwert, endet wenn Werte wieder im Bereich', async () => {
    await series([[90, -20], ...Array.from({ length: 30 }, (_, i) => [80 - i, -12 - (i % 3)] as [number, number]), [45, -19], [5, -20]]);
    await evaluateAlarms(mid, { checkNoData: true, now: NOW });
    const a = await prisma.temperatureAlarm.findMany({ where: { machineId: mid } });
    expect(a).toHaveLength(1);
    expect(a[0].kind).toBe('HIGH');
    expect(a[0].peakValue).toBe(-12);
    expect(a[0].endedAt?.toISOString()).toBe(at(45).toISOString());
    // erneute Bewertung erzeugt keinen zweiten Alarm
    await evaluateAlarms(mid, { checkNoData: true, now: NOW });
    expect(await prisma.temperatureAlarm.count({ where: { machineId: mid } })).toBe(1);
  });

  it('laufender Alarm bleibt offen; Live-Status ALARM; Quittierung nur mit Maßnahme', async () => {
    await series([[60, -20], ...Array.from({ length: 30 }, (_, i) => [30 - i, -10] as [number, number])]);
    await evaluateAlarms(mid, { checkNoData: true, now: NOW });
    const a = await prisma.temperatureAlarm.findFirstOrThrow({ where: { machineId: mid } });
    expect(a.endedAt).toBeNull();
    const st = (await app.inject({ method: 'GET', url: '/api/temperature/alarm-status', headers: { cookie: admin } })).json();
    expect(st.active).toBeGreaterThanOrEqual(1);
    const bad = await app.inject({ method: 'POST', url: `/api/temperature-alarms/${a.id}/ack`, headers: { cookie: admin }, payload: { correctiveAction: '' } });
    expect(bad.json().error).toBe('CORRECTIVE_ACTION_REQUIRED');
    const ok = await app.inject({ method: 'POST', url: `/api/temperature-alarms/${a.id}/ack`, headers: { cookie: admin }, payload: { correctiveAction: 'Tür geschlossen, Ware geprüft' } });
    expect(ok.statusCode).toBe(200);
    const live = (await app.inject({ method: 'GET', url: '/api/temperature/live', headers: { cookie: admin } })).json();
    const m = live.machines.find((x: { id: number }) => x.id === mid);
    expect(m.alarms[0].acknowledgedBy).toBe('Froobie Admin');
  });

  it('keine Messwerte länger als 60 min → NO_DATA, schließt sich bei neuen Werten', async () => {
    await series([[120, -20], [90, -20]]);
    await evaluateAlarms(mid, { checkNoData: true, now: NOW });
    const a = await prisma.temperatureAlarm.findFirstOrThrow({ where: { machineId: mid, kind: 'NO_DATA' } });
    expect(a.endedAt).toBeNull();
    await prisma.temperatureReading.create({ data: { machineId: mid, measuredAt: at(1), value: -20 } });
    await evaluateAlarms(mid, { checkNoData: true, now: NOW });
    const b = await prisma.temperatureAlarm.findUniqueOrThrow({ where: { id: a.id } });
    expect(b.endedAt?.toISOString()).toBe(at(1).toISOString());
    await app.inject({ method: 'DELETE', url: `/api/machines/${mid}`, headers: { cookie: admin }, payload: { reason: 'Testmaschine' } });
  });
});

describe('Alarmkontakte', () => {
  it('speichert Kontakte und prüft Telefon/E-Mail', async () => {
    const m = (await app.inject({ method: 'POST', url: '/api/machines', headers: { cookie: admin }, payload: { number: 96, name: 'Kontakt-Test', tempMonitoring: true } })).json();
    const bad = await app.inject({ method: 'PATCH', url: `/api/machines/${m.id}/temperature-settings`, headers: { cookie: admin }, payload: { alarmContacts: [{ name: 'X', phone: 'abc', email: '' }] } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({
      method: 'PATCH',
      url: `/api/machines/${m.id}/temperature-settings`,
      headers: { cookie: admin },
      payload: { alarmContacts: [{ name: 'QM', phone: '+49 7531 123456', email: 'qm@example.com' }, { name: '', phone: '', email: '' }] },
    });
    expect(ok.json().alarmContacts).toEqual([{ name: 'QM', phone: '+49 7531 123456', email: 'qm@example.com' }]);
    const live = (await app.inject({ method: 'GET', url: '/api/temperature/live', headers: { cookie: admin } })).json();
    expect(live.machines.find((x: { id: number }) => x.id === m.id).contacts).toHaveLength(1);
    await app.inject({ method: 'DELETE', url: `/api/machines/${m.id}`, headers: { cookie: admin }, payload: { reason: 'Testmaschine' } });
  });
});

describe('Push bei Alarm', () => {
  it('sendet einmal bei Beginn und einmal bei Ende, in der Sprache des Benutzers', async () => {
    const { notifyAlarms } = await import('../src/tempalarm.js');
    const adminUser = await prisma.user.findFirstOrThrow({ where: { username: 'froobieadmin' } });
    await prisma.pushSubscription.create({ data: { userId: adminUser.id, endpoint: 'https://push.example/abc', p256dh: 'x', auth: 'y' } });
    const m = (await app.inject({ method: 'POST', url: '/api/machines', headers: { cookie: admin }, payload: { number: 97, name: 'Push-Test', tempMonitoring: true } })).json();
    await prisma.machine.update({ where: { id: m.id }, data: { tempMax: -11 } });
    const a = await prisma.temperatureAlarm.create({ data: { machineId: m.id, kind: 'HIGH', startedAt: new Date(), peakValue: -8, limitValue: -11 } });
    const sent: { title: string; body: string }[] = [];
    const send = async (msg: { title: string; body: string }, ids: number[]) => {
      expect(ids).toContain(adminUser.id);
      sent.push(msg);
    };
    await notifyAlarms(m.id, send);
    await notifyAlarms(m.id, send);
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toContain('Nr. 97');
    await prisma.temperatureAlarm.update({ where: { id: a.id }, data: { endedAt: new Date() } });
    await notifyAlarms(m.id, send);
    await notifyAlarms(m.id, send);
    expect(sent).toHaveLength(2);
    await prisma.pushSubscription.deleteMany({ where: { endpoint: 'https://push.example/abc' } });
    await app.inject({ method: 'DELETE', url: `/api/machines/${m.id}`, headers: { cookie: admin }, payload: { reason: 'Testmaschine' } });
  });

  it('Abo-Endpunkte: öffentlicher Schlüssel und Anmeldung', async () => {
    const k = (await app.inject({ method: 'GET', url: '/api/push/public-key', headers: { cookie: admin } })).json();
    expect(k.publicKey.length).toBeGreaterThan(40);
    const r = await app.inject({ method: 'POST', url: '/api/push/subscribe', headers: { cookie: admin }, payload: { endpoint: 'https://push.example/def', keys: { p256dh: 'p', auth: 'a' } } });
    expect(r.statusCode).toBe(200);
    await app.inject({ method: 'POST', url: '/api/push/unsubscribe', headers: { cookie: admin }, payload: { endpoint: 'https://push.example/def' } });
    expect(await prisma.pushSubscription.count({ where: { endpoint: 'https://push.example/def' } })).toBe(0);
  });
});
