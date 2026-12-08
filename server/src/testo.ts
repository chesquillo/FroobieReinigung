// Automatischer Abruf der Temperaturen aus testo Smart Connect (Data API, kostenpflichtiges „API Addon“).
// Ablauf laut testo: POST /v2/measurements (Zeitraum in UTC) → GET /v2/measurements/{uuid} bis „Completed“
// → CSV-Dateien aus data_urls herunterladen. Der Schlüssel steht NUR in der Umgebungsvariablen TESTO_API_KEY.
import { audit, prisma } from './lib.js';
import { evaluateAlarms, notifyAlarms } from './tempalarm.js';
import { sendPush } from './push.js';

const BASE = process.env.TESTO_API_BASE || 'https://data-api.eu.smartconnect.testo.com';
const pollMs = () => Number(process.env.TESTO_POLL_MS) || 3000;
const POLL_MAX = 60; // ≈ 3 Minuten
const WINDOW_DAYS = 7; // große Zeiträume in Wochenblöcken abrufen
const FIRST_SYNC_DAYS = 31;

export function testoConfigured() {
  return !!process.env.TESTO_API_KEY;
}

async function call(method: string, url: string, body?: unknown) {
  const res = await fetch(url.startsWith('http') ? url : BASE + url, {
    method,
    headers: {
      'x-custom-api-key': process.env.TESTO_API_KEY ?? '',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* kein JSON */
  }
  return { status: res.status, json, text };
}

export class TestoError extends Error {
  constructor(
    public code: string,
    public detail?: unknown,
  ) {
    super(code);
  }
}

const pick = (o: unknown, ...keys: string[]): unknown => {
  if (!o || typeof o !== 'object') return undefined;
  for (const k of keys) if (k in (o as Record<string, unknown>)) return (o as Record<string, unknown>)[k];
  return undefined;
};

/** Fordert einen Export an, wartet auf Fertigstellung und liefert die CSV-Texte */
export async function fetchTestoCsv(from: Date, until: Date, trail: string[] = []): Promise<string[]> {
  if (!testoConfigured()) throw new TestoError('TESTO_NOT_CONFIGURED');
  const start = await call('POST', '/v2/measurements', {
    options: { result_file_format: 'CSV' },
    date_time_from: from.toISOString().replace(/\.\d{3}Z$/, 'Z'),
    date_time_until: until.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  });
  trail.push(`POST /v2/measurements → ${start.status}`);
  if (start.status === 401 || start.status === 403) throw new TestoError('TESTO_UNAUTHORIZED', start.json ?? start.text.slice(0, 300));
  if (start.status >= 300) throw new TestoError('TESTO_REQUEST_FAILED', start.json ?? start.text.slice(0, 300));
  const uuid = pick(start.json, 'request_uuid', 'uuid', 'id');
  if (typeof uuid !== 'string') throw new TestoError('TESTO_UNEXPECTED_RESPONSE', start.json ?? start.text.slice(0, 300));

  for (let i = 0; i < POLL_MAX; i++) {
    await new Promise((r) => setTimeout(r, pollMs()));
    const st = await call('GET', `/v2/measurements/${encodeURIComponent(uuid)}`);
    const status = String(pick(st.json, 'status', 'state') ?? '');
    if (i === 0 || /complet|fail|error/i.test(status)) trail.push(`GET status → ${st.status} ${status}`);
    if (st.status >= 300) throw new TestoError('TESTO_REQUEST_FAILED', st.json ?? st.text.slice(0, 300));
    if (/fail|error/i.test(status)) throw new TestoError('TESTO_EXPORT_FAILED', st.json);
    if (/complet/i.test(status)) {
      const raw = pick(st.json, 'data_urls', 'dataUrls', 'urls');
      const urls = (Array.isArray(raw) ? raw : raw ? [raw] : [])
        .map((u) => (typeof u === 'string' ? u : (pick(u, 'url', 'href') as string)))
        .filter((u): u is string => typeof u === 'string');
      trail.push(`Dateien: ${urls.length}`);
      const out: string[] = [];
      for (const u of urls) {
        // vorsignierte Download-Links: ohne API-Schlüssel abrufen
        const res = await fetch(u);
        out.push(await res.text());
      }
      return out;
    }
  }
  throw new TestoError('TESTO_TIMEOUT');
}

export interface TestoRow {
  measuredAt: Date;
  value: number;
  channel: string;
}

function splitCsvLine(line: string, sep: string) {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else q = !q;
    } else if (c === sep && !q) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/** CSV der Data API: Spalten u. a. „timestamp“ (UTC) und „measurement“; übrige Textspalten bilden den Kanal */
export function parseTestoApiCsv(text: string) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length === 0) return { columns: [] as string[], rows: [] as TestoRow[], invalid: 0 };
  const sep = [',', ';', '\t'].sort((a, b) => lines[0].split(b).length - lines[0].split(a).length)[0];
  const columns = splitCsvLine(lines[0], sep);
  const lc = columns.map((c) => c.toLowerCase());
  const tIdx = lc.findIndex((c) => c === 'timestamp' || c.includes('timestamp') || c === 'time' || c.includes('date'));
  const vIdx = lc.findIndex((c) => c === 'measurement' || c === 'value' || c.includes('measurement') || c.includes('value'));
  if (tIdx < 0 || vIdx < 0) return { columns, rows: [], invalid: lines.length - 1 };
  // Kanal-Spalten: Bezeichnungen (Messstelle, Sensor, Kanal, Einheit, Gerät …) – keine Zahlen/Zeitpunkte
  const keyIdx = lc
    .map((c, i) => ({ c, i }))
    .filter(({ c, i }) => i !== tIdx && i !== vIdx && /(name|channel|sensor|unit|device|serial|measuring|point|location|type|kanal|einheit)/.test(c))
    .map(({ i }) => i);
  const rows: TestoRow[] = [];
  let invalid = 0;
  for (const line of lines.slice(1)) {
    const cells = splitCsvLine(line, sep);
    const ts = cells[tIdx] ?? '';
    const iso = /[zZ]|[+-]\d{2}:?\d{2}$/.test(ts) ? ts : ts.replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    const v = Number(String(cells[vIdx] ?? '').replace(',', '.'));
    if (Number.isNaN(d.getTime()) || !Number.isFinite(v) || cells[vIdx] === '') {
      invalid++;
      continue;
    }
    rows.push({ measuredAt: d, value: v, channel: keyIdx.map((i) => cells[i]).filter(Boolean).join(' | ') });
  }
  return { columns, rows, invalid };
}

/** Zeilen dem richtigen Kanal zuordnen: Sensorname der Maschine, sonst nur wenn es genau einen Temperaturkanal gibt */
export function selectChannel(rows: TestoRow[], sensorName: string | null) {
  const channels = [...new Set(rows.map((r) => r.channel))];
  if (sensorName) {
    const s = sensorName.toLowerCase();
    return { rows: rows.filter((r) => r.channel.toLowerCase().includes(s)), channels };
  }
  const temp = channels.filter((c) => !c || /°c|celsius|temp/i.test(c));
  const use = temp.length === 1 ? temp : channels.length === 1 ? channels : [];
  return { rows: rows.filter((r) => use.includes(r.channel)), channels, ambiguous: channels.length > 0 && use.length === 0 };
}

let running = false;

/** Neue Messwerte für alle Maschinen mit Temperaturüberwachung abholen */
export async function syncTesto(userId: number | null, since?: Date) {
  if (!testoConfigured()) throw new TestoError('TESTO_NOT_CONFIGURED');
  if (running) throw new TestoError('TESTO_SYNC_RUNNING');
  running = true;
  try {
    const machines = await prisma.machine.findMany({ where: { tempMonitoring: true, archivedAt: null } });
    const results = [];
    for (const m of machines) {
      const last = await prisma.temperatureReading.findFirst({ where: { machineId: m.id }, orderBy: { measuredAt: 'desc' } });
      const now = new Date();
      // testo filtert nach Verarbeitungszeit (Upload) – nachgereichte Werte aus dem Loggerspeicher kommen später;
      // daher 1 Tag Überlappung, Doppelte werden übersprungen. Mit „since“ kann die Verwaltung nachträglich abholen.
      let from = since ?? (last ? new Date(last.measuredAt.getTime() - 86400000) : new Date(now.getTime() - FIRST_SYNC_DAYS * 86400000));
      let added = 0;
      let received = 0;
      let channels: string[] = [];
      let ambiguous = false;
      const trail: string[] = [];
      while (from < now) {
        const until = new Date(Math.min(now.getTime(), from.getTime() + WINDOW_DAYS * 86400000));
        const texts = await fetchTestoCsv(from, until, trail);
        const all = texts.flatMap((t) => parseTestoApiCsv(t).rows);
        const sel = selectChannel(all, m.sensorName);
        channels = [...new Set([...channels, ...sel.channels])];
        ambiguous ||= !!sel.ambiguous;
        received += sel.rows.length;
        added += await storeReadings(m.id, sel.rows, userId, from, until);
        from = until;
      }
      if (added > 0 || ambiguous) {
        await audit(userId, 'TEMP_TESTO_SYNC', { machineId: m.id, added, received, ambiguous, channels: channels.slice(0, 20) });
      }
      await evaluateAlarms(m.id, { checkNoData: true });
      await notifyAlarms(m.id, sendPush).catch(() => undefined);
      results.push({ machineId: m.id, number: m.number, added, received, ambiguous, channels: channels.slice(0, 20), trail });
    }
    lastSync = { at: new Date(), ok: true, results };
    return results;
  } catch (e) {
    lastSync = { at: new Date(), ok: false, error: e instanceof TestoError ? e.code : String(e) };
    throw e;
  } finally {
    running = false;
  }
}

export let lastSync: { at: Date; ok: boolean; error?: string; results?: unknown } | null = null;

async function storeReadings(machineId: number, rows: TestoRow[], userId: number | null, fromAt: Date, toAt: Date) {
  if (rows.length === 0) return 0;
  rows.sort((a, b) => a.measuredAt.getTime() - b.measuredAt.getTime());
  const existing = await prisma.temperatureReading.findMany({
    where: { machineId, measuredAt: { gte: rows[0].measuredAt, lte: rows[rows.length - 1].measuredAt } },
    select: { measuredAt: true },
  });
  const have = new Set(existing.map((e) => e.measuredAt.getTime()));
  const seen = new Set<number>();
  const fresh = rows.filter((r) => {
    const k = r.measuredAt.getTime();
    if (have.has(k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (fresh.length === 0) return 0;
  const imp = await prisma.temperatureImport.create({
    data: { machineId, userId, source: 'TESTO_API', fileName: 'testo Smart Connect API', fromAt, toAt, added: fresh.length, skipped: rows.length - fresh.length },
  });
  try {
    for (let i = 0; i < fresh.length; i += 2000) {
      await prisma.temperatureReading.createMany({
        data: fresh.slice(i, i + 2000).map((r) => ({ machineId, measuredAt: r.measuredAt, value: r.value, importId: imp.id })),
      });
    }
  } catch (err) {
    await prisma.temperatureReading.deleteMany({ where: { importId: imp.id } });
    await prisma.temperatureImport.delete({ where: { id: imp.id } });
    throw err;
  }
  return fresh.length;
}

export const syncEveryMin = () => Math.max(5, Number(process.env.TESTO_SYNC_MINUTES) || 10);

/** Hintergrundabruf alle 10 Minuten (≈ 4.300 Anfragen/Monat, testo-Limit 10.000); erster Lauf 1 Minute nach dem Start */
export function startTestoScheduler(log: (msg: string) => void) {
  if (!testoConfigured()) return;
  const run = () =>
    syncTesto(null)
      .then((r) => {
        const added = r.reduce((n, x) => n + x.added, 0);
        if (added) log(`testo sync ok: +${added}`);
      })
      .catch(async (e) => {
        log(`testo sync error: ${e instanceof TestoError ? e.code : e}`);
        // auch ohne testo-Antwort „keine Messwerte“ erkennen
        const ms = await prisma.machine.findMany({ where: { tempMonitoring: true, archivedAt: null }, select: { id: true } });
        for (const m of ms) {
          await evaluateAlarms(m.id, { checkNoData: true }).catch(() => undefined);
          await notifyAlarms(m.id, sendPush).catch(() => undefined);
        }
      });
  setTimeout(run, 60_000);
  setInterval(run, syncEveryMin() * 60_000);
}
