// Einlesen von Temperatur-Exporten (CSV/TXT, z. B. aus testo Smart Connect / Saveris).
// Bewusst tolerant: Trennzeichen ; , oder Tab, Dezimalkomma, Datum TT.MM.JJJJ / TT/MM/JJJJ / JJJJ-MM-TT,
// Uhrzeit in derselben oder der nächsten Spalte. Zeitangaben ohne Zone gelten als Ortszeit der Fabrik.
import { config } from './lib.js';

export interface ParsedReading {
  measuredAt: Date;
  value: number;
}

export interface ParseResult {
  readings: ParsedReading[];
  /** Zeilen, die wie Messzeilen aussahen, aber keinen gültigen Wert hatten (z. B. "---", "Fehler") */
  invalidLines: number;
  /** Name der Wertspalte, falls eine Kopfzeile erkannt wurde */
  column?: string;
}

const DATE_DMY = /^(\d{1,2})[./](\d{1,2})[./](\d{2,4})(?:[ T,]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const DATE_ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const TIME = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const NUM = /^[+-]?\d+(?:[.,]\d+)?$/;

const fmtCache = new Map<string, Intl.DateTimeFormat>();
const offsetCache = new Map<string, number>();

/** Offset (ms) der Zeitzone zu UTC für einen Zeitpunkt (pro Stunde gecacht – Exporte haben oft 40.000+ Zeilen) */
function tzOffset(utcMs: number, timeZone: string): number {
  const hourKey = `${timeZone}|${Math.floor(utcMs / 3600000)}`;
  const cached = offsetCache.get(hourKey);
  if (cached !== undefined) return cached;
  let fmt = fmtCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    fmtCache.set(timeZone, fmt);
  }
  const parts = fmt.formatToParts(new Date(utcMs));
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const off = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - (utcMs - (utcMs % 1000));
  if (offsetCache.size > 200000) offsetCache.clear();
  offsetCache.set(hourKey, off);
  return off;
}

/** Ortsdatum (YYYY-MM-DD) in der Fabrik-Zeitzone – schnell, für viele Messwerte */
export function localDate(d: Date, timeZone = config.timezone): string {
  const ms = d.getTime();
  return new Date(ms + tzOffset(ms, timeZone)).toISOString().slice(0, 10);
}

/** Ortszeit (Wanduhr) in der Fabrik-Zeitzone → UTC-Date */
export function localToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone = config.timezone) {
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  let utc = wall - tzOffset(wall, timeZone);
  utc = wall - tzOffset(utc, timeZone);
  return new Date(utc);
}

function splitLine(line: string, sep: string): string[] {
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

function detectSeparator(lines: string[]): string {
  const sample = lines.slice(0, 50).join('\n');
  const count = (c: string) => sample.split(c).length - 1;
  const cands: [string, number][] = [
    [';', count(';')],
    ['\t', count('\t')],
    [',', count(',')],
  ];
  // Komma nur, wenn es nicht nur als Dezimalzeichen vorkommt
  cands.sort((a, b) => b[1] - a[1]);
  return cands[0][1] > 0 ? cands[0][0] : ';';
}

function parseDateCell(cell: string, next?: string): { date: Date; usedNext: boolean } | null {
  let m = DATE_DMY.exec(cell);
  if (m) {
    let year = Number(m[3]);
    if (year < 100) year += 2000;
    let [h, mi, s] = [m[4], m[5], m[6]].map((x) => (x === undefined ? undefined : Number(x)));
    let usedNext = false;
    if (h === undefined && next) {
      const t = TIME.exec(next);
      if (t) {
        [h, mi, s] = [Number(t[1]), Number(t[2]), t[3] ? Number(t[3]) : 0];
        usedNext = true;
      }
    }
    if (h === undefined) return null;
    const day = Number(m[1]);
    const month = Number(m[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return { date: localToUtc(year, month, day, h, mi ?? 0, s ?? 0), usedNext };
  }
  m = DATE_ISO.exec(cell);
  if (m) {
    let [h, mi, s] = [m[4], m[5], m[6]].map((x) => (x === undefined ? undefined : Number(x)));
    let usedNext = false;
    if (h === undefined && next) {
      const t = TIME.exec(next);
      if (t) {
        [h, mi, s] = [Number(t[1]), Number(t[2]), t[3] ? Number(t[3]) : 0];
        usedNext = true;
      }
    }
    if (h === undefined) return null;
    if (m[7]) {
      const iso = `${m[1]}-${m[2]}-${m[3]}T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${String(s ?? 0).padStart(2, '0')}${m[7] === 'Z' ? 'Z' : m[7]}`;
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? null : { date: d, usedNext };
    }
    return { date: localToUtc(Number(m[1]), Number(m[2]), Number(m[3]), h, mi ?? 0, s ?? 0), usedNext };
  }
  return null;
}

export function parseTemperatureCsv(content: string): ParseResult {
  const text = content.replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const sep = detectSeparator(lines);
  const readings = new Map<number, ParsedReading>();
  let invalidLines = 0;
  let header: string[] | null = null;
  let column: string | undefined;

  for (const line of lines) {
    const cells = splitLine(line, sep);
    let found: { date: Date; usedNext: boolean; idx: number } | null = null;
    for (let i = 0; i < cells.length; i++) {
      const r = parseDateCell(cells[i], cells[i + 1]);
      if (r) {
        found = { ...r, idx: i };
        break;
      }
    }
    if (!found) {
      // mögliche Kopfzeile merken (die letzte vor den Daten)
      if (cells.length > 1 && readings.size === 0) header = cells;
      continue;
    }
    const start = found.idx + (found.usedNext ? 2 : 1);
    let value: number | null = null;
    for (let i = start; i < cells.length; i++) {
      const c = cells[i].replace(/\s|°C|°/g, '');
      if (NUM.test(c)) {
        const v = Number(c.replace(',', '.'));
        if (v >= -100 && v <= 150) {
          value = v;
          if (!column && header?.[i]) column = header[i];
          break;
        }
      }
    }
    if (value === null) {
      invalidLines++;
      continue;
    }
    readings.set(found.date.getTime(), { measuredAt: found.date, value });
  }
  return {
    readings: [...readings.values()].sort((a, b) => a.measuredAt.getTime() - b.measuredAt.getTime()),
    invalidLines,
    column,
  };
}
