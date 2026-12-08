import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib.js';
import { parseTestoApiCsv, selectChannel } from '../src/testo.js';

let app: FastifyInstance;
let admin = '';
const ck = (res: { headers: Record<string, unknown> }) => String(res.headers['set-cookie']).split(';')[0];
const realFetch = globalThis.fetch;

beforeAll(async () => {
  app = await buildApp();
  admin = ck(await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'froobieadmin', password: 'test-admin-pass' } }));
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  delete process.env.TESTO_API_KEY;
  await app.close();
  await prisma.$disconnect();
});

const CSV = [
  'timestamp,measurement,unit,channel_name,device_serial_no',
  '2026-11-12T10:00:00Z,-19.1,°C,Temperatur Einbaufühler TK-Zelle froobie,123',
  '2026-11-12T10:01:00Z,-19.0,°C,Temperatur Einbaufühler TK-Zelle froobie,123',
  '2026-11-12T10:01:00Z,45.0,%rH,Feuchte Lager,999',
  '2026-11-12T10:02:00Z,---,°C,Temperatur Einbaufühler TK-Zelle froobie,123',
].join('\n');

describe('testo Data API', () => {
  it('liest die CSV der API und trennt die Kanäle', () => {
    const p = parseTestoApiCsv(CSV);
    expect(p.rows).toHaveLength(3);
    expect(p.invalid).toBe(1);
    expect(p.rows[0].measuredAt.toISOString()).toBe('2026-11-12T10:00:00.000Z');
    const sel = selectChannel(p.rows, null);
    expect(sel.rows).toHaveLength(2);
    expect(selectChannel([], null).ambiguous).toBe(false);
    expect(selectChannel(p.rows, 'TK-Zelle').rows.map((r) => r.value)).toEqual([-19.1, -19.0]);
  });

  it('ohne Schlüssel: verständlicher Fehler', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/testo/sync', headers: { cookie: admin } });
    expect(r.json().error).toBe('TESTO_NOT_CONFIGURED');
  });

  it('ruft Werte ab, speichert sie und überspringt Doppelte', async () => {
    process.env.TESTO_API_KEY = 'dummy';
    process.env.TESTO_POLL_MS = '1';
    const seenKeys: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      if (h['x-custom-api-key']) seenKeys.push(h['x-custom-api-key']);
      const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
      if (init?.method === 'POST') return json({ request_uuid: 'abc' });
      if (String(url).includes('/v2/measurements/abc')) return json({ status: 'Completed', data_urls: ['https://files.example/x.csv'] });
      return new Response(CSV, { status: 200 });
    }) as typeof fetch;
    const m = (await app.inject({ method: 'POST', url: '/api/machines', headers: { cookie: admin }, payload: { number: 94, name: 'TK-Test', tempMonitoring: true } })).json();
    const run = async () => {
      const r = await app.inject({ method: 'POST', url: '/api/testo/sync', headers: { cookie: admin } });
      return r.json();
    };
    const r1 = await run();
    const mine = r1.results.find((x: { machineId: number }) => x.machineId === m.id);
    expect(mine.added).toBe(2);
    expect(seenKeys.every((k) => k === 'dummy')).toBe(true);
    expect(await prisma.temperatureReading.count({ where: { machineId: m.id } })).toBe(2);
    const imp = await prisma.temperatureImport.findFirst({ where: { machineId: m.id } });
    expect(imp?.source).toBe('TESTO_API');
    // ältere Daten schon vorhanden → nichts doppelt
    const r2 = await run();
    expect(r2.results.find((x: { machineId: number }) => x.machineId === m.id).added).toBe(0);
    await app.inject({ method: 'DELETE', url: `/api/machines/${m.id}`, headers: { cookie: admin }, payload: { reason: 'Testmaschine' } });
  });
});
