// Automatische Sicherung der unterschriebenen Reinigungsnachweise in Google Drive.
// Weg: ein kleines Google-Apps-Script (läuft im Google-Konto der Firma) nimmt die PDFs entgegen
// und legt sie in den Zielordner ab: <Monat>/<Kalenderwoche>/… – ohne Google-Cloud-Projekt, kostenlos.
// Jede Unterschrift → eigenes PDF (unveränderlich). Nach Ende jeder Woche zusätzlich ein Wochenbericht.
import crypto from 'node:crypto';
import { addDays, prisma, todayStr } from './lib.js';
import { cleaningReportPdf, type CleaningRow } from './pdf/reports.js';

export interface DriveCfg {
  url: string | null;
  folderId: string | null;
  secret: string;
  lastOkAt?: string | null;
  lastError?: string | null;
  lastErrorAt?: string | null;
}

const KEY = 'driveBackup';
const MONTHS = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];

export async function getCfg(): Promise<DriveCfg> {
  const row = await prisma.appSetting.findUnique({ where: { key: KEY } });
  if (row) return JSON.parse(row.value);
  const cfg: DriveCfg = { url: null, folderId: null, secret: crypto.randomBytes(24).toString('base64url') };
  await prisma.appSetting.upsert({ where: { key: KEY }, create: { key: KEY, value: JSON.stringify(cfg) }, update: {} });
  return JSON.parse((await prisma.appSetting.findUniqueOrThrow({ where: { key: KEY } })).value);
}

export async function saveCfg(patch: Partial<DriveCfg>) {
  const cfg = { ...(await getCfg()), ...patch };
  await prisma.appSetting.update({ where: { key: KEY }, data: { value: JSON.stringify(cfg) } });
  return cfg;
}

export function folderIdFrom(input: string) {
  const m = input.match(/folders\/([A-Za-z0-9_-]{10,})/) ?? input.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  if (m) return m[1];
  return /^[A-Za-z0-9_-]{10,}$/.test(input.trim()) ? input.trim() : null;
}

// ---------- Ordnerstruktur: Monat / KW ----------
function isoWeek(date: string) {
  const d = new Date(date + 'T12:00:00Z');
  const day = (d.getUTCDay() + 6) % 7; // Mo=0
  const thursday = new Date(d);
  thursday.setUTCDate(d.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(thursday.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((thursday.getTime() - firstThursday.getTime()) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  const monday = addDays(date, -day);
  return { week, monday, sunday: addDays(monday, 6) };
}

const dm = (d: string) => `${d.slice(8, 10)}.${d.slice(5, 7)}.`;

/** Abschnitt (Woche innerhalb des Monats) eines Tages – Wochen über den Monatswechsel werden geteilt */
export function segmentOf(date: string) {
  const { week, monday, sunday } = isoWeek(date);
  const month = date.slice(0, 7);
  const from = monday.slice(0, 7) === month ? monday : `${month}-01`;
  const lastDay = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
  const to = sunday.slice(0, 7) === month ? sunday : `${month}-${String(lastDay).padStart(2, '0')}`;
  const monthFolder = `${month} ${MONTHS[Number(month.slice(5, 7)) - 1]}`;
  const weekFolder = `KW${String(week).padStart(2, '0')} (${dm(from)}–${dm(to)})`;
  return { from, to, path: [monthFolder, weekFolder], key: `${month}|KW${week}` };
}

const safe = (s: string) =>
  s
    .replace(/[\\/:*?"<>|#%]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);

// ---------- Aufruf des Apps Script ----------
export async function callScript(cfg: DriveCfg, body: Record<string, unknown>) {
  if (!cfg.url) throw new Error('DRIVE_NOT_CONFIGURED');
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: { 'content-type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ ...body, secret: cfg.secret }),
    redirect: 'follow',
  });
  const text = await res.text();
  let json: { ok?: boolean; error?: string; [k: string]: unknown };
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`DRIVE_BAD_RESPONSE (${res.status}): ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160)}`);
  }
  if (!json.ok) throw new Error(`DRIVE_SCRIPT_ERROR: ${json.error ?? 'unbekannt'}`);
  return json;
}

const recordInclude = {
  machine: { select: { number: true, name: true } },
  user: { select: { fullName: true } },
  plan: { select: { name: true } },
  steps: { include: { step: true }, orderBy: { id: 'asc' as const } },
  incidents: { select: { description: true, severity: true } },
};

type Rec = Awaited<ReturnType<typeof loadRecords>>[number];
function loadRecords(where: object) {
  return prisma.cleaningRecord.findMany({ where, include: recordInclude, orderBy: [{ date: 'asc' }, { completedAt: 'asc' }] });
}

const deName = (n: string) => n.split(' / ')[0].trim();
function toRow(r: Rec): CleaningRow {
  return {
    date: r.date,
    completedAt: r.completedAt,
    machine: r.machine,
    user: r.user,
    planName: r.plan ? deName(r.plan.name) : '—',
    wasStrict: r.wasStrict,
    status: r.status,
    comment: r.comment,
    signature: r.signature,
    lateEntry: r.lateEntry,
    lateReason: r.lateReason,
    steps: r.steps.map((s) => ({ text: s.step ? s.step.textDe : s.text, checked: s.checked })),
    incidents: r.incidents,
  };
}

let running = false;

/** Noch nicht gesicherte Nachweise hochladen und abgeschlossene Wochen zusammenfassen */
export async function syncDrive(opts: { max?: number } = {}) {
  const cfg = await getCfg();
  if (!cfg.url) return { configured: false, uploaded: 0, weekly: 0, pending: 0 };
  if (running) return { configured: true, busy: true, uploaded: 0, weekly: 0, pending: -1 };
  running = true;
  let uploaded = 0;
  let weekly = 0;
  try {
    const pending = await loadRecords({ driveSyncedAt: null });
    for (const r of pending.slice(0, opts.max ?? 200)) {
      const seg = segmentOf(r.date);
      const name =
        safe(`${r.date}_Nr${String(r.machine.number).padStart(2, '0')}_${r.machine.name}_${r.plan ? deName(r.plan.name) : ''}`) +
        `_ID${r.id}${r.lateEntry ? '_Nachtrag' : ''}.pdf`;
      const pdf = await cleaningReportPdf([toRow(r)], {
        lang: 'de',
        from: r.date,
        to: r.date,
        machineLabel: `Nº${r.machine.number} ${r.machine.name}`,
        generatedBy: 'Automatische Sicherung',
      });
      const res = await callScript(cfg, { action: 'upload', path: seg.path, name, mime: 'application/pdf', data: pdf.toString('base64') });
      await prisma.cleaningRecord.update({ where: { id: r.id }, data: { driveSyncedAt: new Date(), driveFileId: String(res.id ?? '') } });
      uploaded++;
    }

    // Wochenberichte für abgeschlossene Abschnitte (einmalig)
    const first = await prisma.cleaningRecord.findFirst({ orderBy: { date: 'asc' }, select: { date: true } });
    const today = todayStr();
    if (first) {
      const done = new Set(
        (await prisma.appSetting.findMany({ where: { key: { startsWith: 'driveWeek|' } }, select: { key: true } })).map((k) => k.key.slice(10)),
      );
      for (let d = first.date; d < today; ) {
        const seg = segmentOf(d);
        if (seg.to < today && !done.has(seg.key)) {
          const rows = await loadRecords({ date: { gte: seg.from, lte: seg.to } });
          const pdf = await cleaningReportPdf(rows.map(toRow), {
            lang: 'de',
            from: seg.from,
            to: seg.to,
            machineLabel: null,
            generatedBy: 'Automatische Sicherung',
          });
          const kw = seg.path[1].split(' ')[0];
          await callScript(cfg, {
            action: 'upload',
            path: seg.path,
            name: `00_Wochenbericht_${kw}_${seg.from}_bis_${seg.to}.pdf`,
            mime: 'application/pdf',
            data: pdf.toString('base64'),
          });
          await prisma.appSetting.create({ data: { key: `driveWeek|${seg.key}`, value: new Date().toISOString() } });
          weekly++;
        }
        d = addDays(seg.to, 1);
      }
    }
    await saveCfg({ lastOkAt: new Date().toISOString(), lastError: null });
  } catch (e) {
    await saveCfg({ lastError: String((e as Error).message ?? e).slice(0, 300), lastErrorAt: new Date().toISOString() });
    throw e;
  } finally {
    running = false;
  }
  const pending = await prisma.cleaningRecord.count({ where: { driveSyncedAt: null } });
  return { configured: true, uploaded, weekly, pending };
}

/** Nach jeder Unterschrift im Hintergrund sichern (Fehler → späterer Versuch durch den Zeitplan) */
export function syncDriveSoon() {
  setTimeout(() => syncDrive({ max: 20 }).catch(() => undefined), 2000);
}

export function startDriveScheduler(log: (m: string) => void) {
  const run = () =>
    syncDrive()
      .then((r) => {
        if (r.uploaded || r.weekly) log(`drive backup: +${r.uploaded} Nachweise, +${r.weekly} Wochenberichte`);
      })
      .catch((e) => log(`drive backup error: ${(e as Error).message}`));
  setTimeout(run, 90_000);
  setInterval(run, 30 * 60_000);
}

/** Apps-Script-Code mit eingesetztem Schlüssel und Ordner (zum Kopieren in script.google.com) */
export function scriptSource(cfg: DriveCfg) {
  return `// Froobie – Sicherung der Reinigungsnachweise in Google Drive
// Bereitstellen als Web-App: Ausführen als „Ich“, Zugriff „Jeder“.
const SECRET = '${cfg.secret}';
const FOLDER_ID = '${cfg.folderId ?? 'HIER_ORDNER_ID'}';

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    const req = JSON.parse(e.postData.contents);
    if (req.secret !== SECRET) return out({ ok: false, error: 'FORBIDDEN' });
    const root = DriveApp.getFolderById(FOLDER_ID);
    if (req.action === 'ping') return out({ ok: true, folder: root.getName() });
    if (req.action !== 'upload') return out({ ok: false, error: 'UNKNOWN_ACTION' });
    lock.waitLock(30000);
    let folder = root;
    for (const name of req.path || []) folder = child(folder, name);
    const existing = folder.getFilesByName(req.name);
    if (existing.hasNext()) {
      const f = existing.next();
      return out({ ok: true, id: f.getId(), url: f.getUrl(), existed: true });
    }
    const blob = Utilities.newBlob(Utilities.base64Decode(req.data), req.mime || 'application/pdf', req.name);
    const file = folder.createFile(blob);
    return out({ ok: true, id: file.getId(), url: file.getUrl() });
  } catch (err) {
    return out({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}

function child(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function out(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// Einmal manuell ausführen, um den Zugriff auf Google Drive zu erlauben:
function autorisieren() {
  Logger.log(DriveApp.getFolderById(FOLDER_ID).getName());
}
`;
}
