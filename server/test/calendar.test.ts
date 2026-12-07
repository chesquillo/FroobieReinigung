import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib.js';
import { easterSunday, holidaysBW } from '../src/calendar.js';

// FAKE_TODAY = 2026-11-13 (Freitag)
let app: FastifyInstance;
let admin = '';
let worker = '';
let machineId = 0;
const label = 'Nº91 Kalender-Testmaschine';

const ck = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];

beforeAll(async () => {
  app = await buildApp();
  admin = ck(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'froobieadmin', password: 'test-admin-pass' } }));
  worker = ck(
    await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { username: 'kalender', fullName: 'Karla Kalender', email: 'karla.kalender@gmail.com', password: 'geheim1234', language: 'de' },
    }),
  );
  const m = await app.inject({ method: 'POST', url: '/api/machines', headers: { cookie: admin }, payload: { number: 91, name: 'Kalender-Testmaschine' } });
  machineId = m.json().id;
  const plan = await app.inject({
    method: 'POST',
    url: `/api/machines/${machineId}/plans`,
    headers: { cookie: admin },
    payload: { name: 'Tägliche Reinigung', weekdays: [1, 2, 3, 4, 5, 6, 7], steps: [{ textDe: 'Abwischen', textEn: 'Wipe', textEs: 'Limpiar' }] },
  });
  // Plan existiert seit Anfang November (sonst zählt die Vergangenheit nicht)
  await prisma.cleaningPlan.update({ where: { id: plan.json().id }, data: { createdAt: new Date('2026-11-01T00:00:00Z') } });
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

const tasks = async (cookie = worker) => (await app.inject({ method: 'GET', url: `/api/machines/${machineId}`, headers: { cookie } })).json().tasks;
const missedDates = async () =>
  (await app.inject({ method: 'GET', url: '/api/dashboard', headers: { cookie: admin } })).json().week.missed
    .filter((m: { label: string }) => m.label === label)
    .map((m: { date: string }) => m.date)
    .sort();

describe('Feiertage Baden-Württemberg', () => {
  it('berechnet Ostern und bewegliche Feiertage', () => {
    expect(easterSunday(2026)).toBe('2026-04-05');
    expect(easterSunday(2027)).toBe('2027-03-28');
    const h = holidaysBW(2026);
    expect(h).toHaveLength(12);
    expect(h.find((x) => x.name === 'Fronleichnam')?.date).toBe('2026-06-04');
    expect(h.find((x) => x.name === 'Karfreitag')?.date).toBe('2026-04-03');
    expect(h.find((x) => x.name === 'Christi Himmelfahrt')?.date).toBe('2026-05-14');
  });

  it('liefert den Kalender eines Jahres', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/calendar?year=2026', headers: { cookie: worker } });
    expect(res.statusCode).toBe(200);
    expect(res.json().holidays.find((x: { date: string }) => x.date === '2026-10-03').name).toBe('Tag der Deutschen Einheit');
  });
});

describe('Maschine nicht in Benutzung', () => {
  it('ohne Eintrag ist die Reinigung heute fällig', async () => {
    const t = await tasks();
    expect(t).toHaveLength(1);
    expect(t[0].notRequired).toBeNull();
    expect(await missedDates()).toEqual(['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12']);
  });

  it('Mitarbeiter markiert „heute nicht benutzt“ (nur heute, auch wenn ein Zeitraum geschickt wird)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/machines/${machineId}/idle`,
      headers: { cookie: worker },
      payload: { from: '2026-11-01', to: null, reason: 'Keine Produktion auf dieser Linie' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ from: '2026-11-13', to: '2026-11-13' });
    const t = await tasks();
    expect(t[0].notRequired).toEqual({ kind: 'IDLE', reason: 'Keine Produktion auf dieser Linie' });
    // doppelt geht nicht
    const again = await app.inject({ method: 'POST', url: `/api/machines/${machineId}/idle`, headers: { cookie: worker }, payload: {} });
    expect(again.statusCode).toBe(409);
    // Irrtum: eigener Eintrag von heute darf ohne Begründung gelöscht werden
    const del = await app.inject({ method: 'DELETE', url: `/api/idle/${res.json().id}`, headers: { cookie: worker }, payload: {} });
    expect(del.json()).toEqual({ ok: true });
    expect((await tasks())[0].notRequired).toBeNull();
  });

  it('Verwaltung trägt einen Zeitraum ein (rückwirkend protokolliert) → keine Fehlbestände', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/machines/${machineId}/idle`,
      headers: { cookie: admin },
      payload: { from: '2026-11-09', to: '2026-11-10', reason: 'Maschine abgebaut' },
    });
    expect(res.statusCode).toBe(200);
    expect(await missedDates()).toEqual(['2026-11-07', '2026-11-08', '2026-11-11', '2026-11-12']);
    const log = await prisma.auditLog.findFirst({ where: { action: 'MACHINE_IDLE_CREATE' }, orderBy: { id: 'desc' } });
    expect(log?.details).toContain('"retroactive":true');
    // Mitarbeiter darf fremde Einträge nicht löschen
    const forbidden = await app.inject({ method: 'DELETE', url: `/api/idle/${res.json().id}`, headers: { cookie: worker }, payload: {} });
    expect(forbidden.statusCode).toBe(403);
    // Verwaltung nur mit Begründung
    const noReason = await app.inject({ method: 'DELETE', url: `/api/idle/${res.json().id}`, headers: { cookie: admin }, payload: {} });
    expect(noReason.statusCode).toBe(400);
  });
});

describe('Betriebskalender', () => {
  it('kein Produktionstag → Reinigung entfällt; nur Verwaltung', async () => {
    const w = await app.inject({ method: 'PUT', url: '/api/calendar/days/2026-11-13', headers: { cookie: worker }, payload: { kind: 'NO_PRODUCTION' } });
    expect(w.statusCode).toBe(403);
    const res = await app.inject({
      method: 'PUT',
      url: '/api/calendar/days/2026-11-13',
      headers: { cookie: admin },
      payload: { kind: 'NO_PRODUCTION', reason: 'Brückentag' },
    });
    expect(res.statusCode).toBe(200);
    expect((await tasks())[0].notRequired).toEqual({ kind: 'NO_PRODUCTION', reason: 'Brückentag' });
    const list = (await app.inject({ method: 'GET', url: '/api/machines', headers: { cookie: worker } })).json();
    expect(list.day).toEqual({ kind: 'NO_PRODUCTION', reason: 'Brückentag' });
  });

  it('Eintrag löschen nur mit Begründung', async () => {
    let res = await app.inject({ method: 'DELETE', url: '/api/calendar/days/2026-11-13', headers: { cookie: admin }, payload: {} });
    expect(res.statusCode).toBe(400);
    res = await app.inject({ method: 'DELETE', url: '/api/calendar/days/2026-11-13', headers: { cookie: admin }, payload: { reason: 'Doch Produktion' } });
    expect(res.json()).toEqual({ ok: true });
    expect((await tasks())[0].notRequired).toBeNull();
  });

  it('Produktion trotz Feiertag hebt den Feiertag auf', async () => {
    const noReason = await app.inject({ method: 'PUT', url: '/api/calendar/days/2026-11-12', headers: { cookie: admin }, payload: { kind: 'NO_PRODUCTION' } });
    expect(noReason.statusCode).toBe(400);
    await app.inject({ method: 'PUT', url: '/api/calendar/days/2026-11-12', headers: { cookie: admin }, payload: { kind: 'NO_PRODUCTION', reason: 'Inventur rückwirkend' } });
    expect(await missedDates()).toEqual(['2026-11-07', '2026-11-08', '2026-11-11']);
    await app.inject({ method: 'PUT', url: '/api/calendar/days/2026-11-12', headers: { cookie: admin }, payload: { kind: 'WORKDAY' } });
    expect(await missedDates()).toEqual(['2026-11-07', '2026-11-08', '2026-11-11', '2026-11-12']);
  });
});
