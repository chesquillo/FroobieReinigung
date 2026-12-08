import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib.js';
import { parseTemperatureCsv } from '../src/temperature.js';

describe('parseTemperatureCsv', () => {
  it('liest deutsches Format mit Kopfzeilen, Dezimalkomma und Fehlwerten', () => {
    const csv = [
      'Messpunkt;Temperatur Einbaufühler TK-Zelle froobie',
      'Seriennummer;54720325',
      '',
      'Datum;Uhrzeit;Temperatur [°C];Kanal 2',
      '13.11.2026;00:00:00;-20,3;---',
      '13.11.2026;00:15:00;-19,8;Fehler',
      '13.11.2026;00:30:00;---;',
      '"13.11.2026";"00:45";"-18,5 °C";',
    ].join('\r\n');
    const r = parseTemperatureCsv('﻿' + csv);
    expect(r.readings.map((x) => x.value)).toEqual([-20.3, -19.8, -18.5]);
    expect(r.invalidLines).toBe(1);
    expect(r.column).toBe('Temperatur [°C]');
    // 13.11. ist Winterzeit (UTC+1)
    expect(r.readings[0].measuredAt.toISOString()).toBe('2026-11-12T23:00:00.000Z');
  });

  it('liest Datum+Uhrzeit in einer Spalte, Komma-getrennt, Sommerzeit', () => {
    const r = parseTemperatureCsv('Zeit,Wert\n2026-07-01 12:00:00,-21.5\n01/07/2026 12:15,-21.0\n');
    expect(r.readings).toHaveLength(2);
    expect(r.readings[0].measuredAt.toISOString()).toBe('2026-07-01T10:00:00.000Z');
    expect(r.readings[1].value).toBe(-21);
  });

  it('liefert nichts bei fremden Dateien', () => {
    expect(parseTemperatureCsv('hallo\nwelt').readings).toHaveLength(0);
  });
});

let app: FastifyInstance;
let admin = '';
let machineId = 0;
let importId = 0;

beforeAll(async () => {
  app = await buildApp();
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'froobieadmin', password: 'test-admin-pass' } });
  admin = String(res.headers['set-cookie']).split(';')[0];
  const m = await app.inject({ method: 'POST', url: '/api/machines', headers: { cookie: admin }, payload: { number: 90, name: 'Tiefkühlzelle Test' } });
  machineId = m.json().id;
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

const csv = (rows: [string, string][]) => 'Datum;Temperatur\n' + rows.map(([t, v]) => `${t};${v}`).join('\n');

describe('Temperatur-API', () => {
  it('speichert Grenzwerte (protokolliert)', async () => {
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/machines/${machineId}/temperature-settings`,
      headers: { cookie: admin },
      payload: { tempMax: -18, tempMin: null, sensorName: 'T2_54720325' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ tempMin: null, tempMax: -18, sensorName: 'T2_54720325' });
    const log = await prisma.auditLog.findFirst({ where: { action: 'TEMP_SETTINGS_UPDATE' }, orderBy: { id: 'desc' } });
    expect(log).toBeTruthy();
  });

  it('importiert und überspringt Duplikate', async () => {
    const rows: [string, string][] = [
      ['13.11.2026 08:00', '-20,0'],
      ['13.11.2026 08:15', '-19,5'],
      ['13.11.2026 08:30', '-16,0'],
    ];
    let res = await app.inject({
      method: 'POST',
      url: `/api/machines/${machineId}/temperatures/import`,
      headers: { cookie: admin },
      payload: { fileName: 'tk.csv', content: csv(rows) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ added: 3, skipped: 0 });
    importId = res.json().id;
    res = await app.inject({
      method: 'POST',
      url: `/api/machines/${machineId}/temperatures/import`,
      headers: { cookie: admin },
      payload: { fileName: 'tk2.csv', content: csv([...rows, ['13.11.2026 12:00', '-20,1']]) },
    });
    expect(res.json()).toMatchObject({ added: 1, skipped: 3 });
  });

  it('lehnt Dateien ohne Messwerte ab', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/machines/${machineId}/temperatures/import`,
      headers: { cookie: admin },
      payload: { content: 'nichts hier' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('NO_TEMPERATURES_FOUND');
  });

  it('liefert Werte, Tageszusammenfassung, Grenzwertverletzungen und Lücken', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/machines/${machineId}/temperatures?from=2026-11-13&to=2026-11-13`, headers: { cookie: admin } });
    expect(res.statusCode).toBe(200);
    const d = res.json();
    expect(d.readings).toHaveLength(4);
    expect(d.summary[0]).toMatchObject({ date: '2026-11-13', count: 4, min: -20.1, max: -16, outOfLimit: 1 });
    expect(d.gaps).toHaveLength(1);
    expect(d.intervalMinutes).toBe(15);
  });

  it('Import löschen nur mit Begründung', async () => {
    let res = await app.inject({ method: 'DELETE', url: `/api/temperature-imports/${importId}`, headers: { cookie: admin }, payload: {} });
    expect(res.statusCode).toBe(400);
    res = await app.inject({
      method: 'DELETE',
      url: `/api/temperature-imports/${importId}`,
      headers: { cookie: admin },
      payload: { reason: 'Falsche Datei importiert' },
    });
    expect(res.json()).toEqual({ ok: true, removed: 3 });
    const log = await prisma.auditLog.findFirst({ where: { action: 'TEMP_IMPORT_DELETED' } });
    expect(log?.details).toContain('Falsche Datei');
  });

  it('importiert große Monatsexporte (1 Wert/Minute, testo-Format) und verdichtet das Diagramm', async () => {
    const rows = ['\uFEFF"Europe/Berlin CET (UTC +01:00)";"Temperatur Einbaufühler TK-Zelle froobie: Temperatura (°C)"'];
    for (let i = 0; i < 30 * 1440; i++) {
      const d = new Date(Date.UTC(2026, 8, 1) + i * 60000);
      const ts = d.toISOString().slice(0, 19).replace('T', ' ');
      rows.push(`"${ts}";${i === 5000 ? '-1,5' : '-20,4'}`);
    }
    const res = await app.inject({
      method: 'POST',
      url: `/api/machines/${machineId}/temperatures/import`,
      headers: { cookie: admin },
      payload: { fileName: 'Mediciones.csv', content: rows.join('\n') },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().added).toBe(43200);
    const g = await app.inject({ method: 'GET', url: `/api/machines/${machineId}/temperatures?from=2026-09-01&to=2026-09-30`, headers: { cookie: admin } });
    const d = g.json();
    expect(d.stats.count).toBe(43200);
    expect(d.stats.max).toBe(-1.5);
    expect(d.readings.length).toBeLessThanOrEqual(3100);
    expect(d.readings.some((r: { v: number }) => r.v === -1.5)).toBe(true);
    expect(d.intervalMinutes).toBe(1);
  }, 60000);
});
