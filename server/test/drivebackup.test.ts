import vm from 'node:vm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { prisma } from '../src/lib.js';
import { folderIdFrom, getCfg, saveCfg, scriptSource, segmentOf, syncDrive } from '../src/drivebackup.js';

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
  await saveCfg({ url: null });
  await app.close();
  await prisma.$disconnect();
});

describe('Ordnerstruktur Monat / KW', () => {
  it('normale Woche', () => {
    expect(segmentOf('2026-12-17').path).toEqual(['2026-12 Dezember', 'KW51 (14.12.–20.12.)']);
  });
  it('Woche über den Monatswechsel wird geteilt', () => {
    expect(segmentOf('2026-12-01').path).toEqual(['2026-12 Dezember', 'KW49 (01.12.–06.12.)']);
    expect(segmentOf('2026-11-30').path).toEqual(['2026-11 November', 'KW49 (30.11.–30.11.)']);
  });
  it('Jahreswechsel: ISO-KW', () => {
    expect(segmentOf('2027-01-01').path[1]).toBe('KW53 (01.01.–03.01.)');
    expect(segmentOf('2027-01-04').path[1]).toBe('KW01 (04.01.–10.01.)');
  });
  it('Ordner-ID aus Link', () => {
    expect(folderIdFrom('https://drive.google.com/drive/folders/1I6raNZuX2eVSLaF1b1TdGmBBlY_1WUR8?usp=share_link')).toBe('1I6raNZuX2eVSLaF1b1TdGmBBlY_1WUR8');
    expect(folderIdFrom('kein link')).toBeNull();
  });
});

describe('Apps Script (mit simuliertem Google Drive)', () => {
  function fakeGoogle() {
    type F = { name: string; folders: F[]; files: { name: string; bytes: number }[] };
    const root: F = { name: '17 App Reinigung', folders: [], files: [] };
    const iter = <T,>(list: T[]) => {
      let i = 0;
      return { hasNext: () => i < list.length, next: () => list[i++] };
    };
    const wrap = (f: F): unknown => ({
      getName: () => f.name,
      getFoldersByName: (n: string) => iter(f.folders.filter((x) => x.name === n).map(wrap)),
      createFolder: (n: string) => {
        const c: F = { name: n, folders: [], files: [] };
        f.folders.push(c);
        return wrap(c);
      },
      getFilesByName: (n: string) => iter(f.files.filter((x) => x.name === n).map((x) => ({ getId: () => 'id-' + x.name, getUrl: () => 'u' }))),
      createFile: (b: { name: string; bytes: number }) => {
        f.files.push(b);
        return { getId: () => 'id-' + b.name, getUrl: () => 'https://drive/' + b.name };
      },
    });
    const ctx = {
      DriveApp: { getFolderById: (id: string) => (id === 'FOLDER' ? wrap(root) : (() => { throw new Error('not found'); })()) },
      Utilities: {
        base64Decode: (s: string) => Buffer.from(s, 'base64'),
        newBlob: (bytes: Buffer, _m: string, name: string) => ({ name, bytes: bytes.length }),
      },
      LockService: { getScriptLock: () => ({ waitLock: () => undefined, releaseLock: () => undefined }) },
      ContentService: { createTextOutput: (s: string) => ({ setMimeType: () => s }), MimeType: { JSON: 'json' } },
      Logger: { log: () => undefined },
    };
    return { root, ctx };
  }

  it('legt Monats-/KW-Ordner an, speichert die Datei und lehnt falschen Schlüssel ab', () => {
    const { root, ctx } = fakeGoogle();
    vm.createContext(ctx);
    vm.runInContext(scriptSource({ url: null, folderId: 'FOLDER', secret: 'S3CRET' }), ctx);
    const post = (o: object) => JSON.parse((ctx as unknown as { doPost: (e: unknown) => string }).doPost({ postData: { contents: JSON.stringify(o) } }));
    expect(post({ secret: 'falsch', action: 'ping' })).toEqual({ ok: false, error: 'FORBIDDEN' });
    expect(post({ secret: 'S3CRET', action: 'ping' })).toEqual({ ok: true, folder: '17 App Reinigung' });
    const up = { secret: 'S3CRET', action: 'upload', path: ['2026-12 Dezember', 'KW51 (14.12.–20.12.)'], name: 'a.pdf', mime: 'application/pdf', data: Buffer.from('PDF').toString('base64') };
    expect(post(up).ok).toBe(true);
    expect(post(up).existed).toBe(true); // erneuter Versuch → keine Doppelung
    post({ ...up, name: 'b.pdf' });
    expect(root.folders).toHaveLength(1);
    expect(root.folders[0].folders).toHaveLength(1);
    expect(root.folders[0].folders[0].files.map((f) => f.name)).toEqual(['a.pdf', 'b.pdf']);
  });
});

describe('Sicherung der Nachweise', () => {
  it('lädt jeden Nachweis einmal hoch und erzeugt Wochenberichte für abgeschlossene Wochen', async () => {
    const uploads: { path: string[]; name: string; size: number }[] = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body));
      expect(b.secret).toBe((await getCfg()).secret);
      if (b.action === 'upload') uploads.push({ path: b.path, name: b.name, size: Buffer.from(b.data, 'base64').length });
      return new Response(JSON.stringify({ ok: true, id: 'x' + uploads.length }), { status: 200 });
    }) as typeof fetch;
    const put = await app.inject({
      method: 'PUT',
      url: '/api/backup/drive',
      headers: { cookie: admin },
      payload: { url: 'https://script.google.com/macros/s/AKfyTEST123/exec', folder: 'https://drive.google.com/drive/folders/1I6raNZuX2eVSLaF1b1TdGmBBlY_1WUR8' },
    });
    expect(put.json().folderId).toBe('1I6raNZuX2eVSLaF1b1TdGmBBlY_1WUR8');
    const before = await prisma.cleaningRecord.count({ where: { driveSyncedAt: null } });
    expect(before).toBeGreaterThan(0);
    const r = await syncDrive();
    expect(r.uploaded).toBe(before);
    expect(r.pending).toBe(0);
    const recs = uploads.filter((u) => !u.name.startsWith('00_'));
    expect(recs[0].name).toMatch(/^\d{4}-\d{2}-\d{2}_Nr\d{2}_.*_ID\d+(_Nachtrag)?\.pdf$/);
    expect(recs[0].path[0]).toMatch(/^\d{4}-\d{2} \S+$/);
    expect(recs.every((u) => u.size > 1000)).toBe(true);
    expect(r.weekly).toBeGreaterThan(0);
    expect(uploads.some((u) => u.name.startsWith('00_Wochenbericht_KW'))).toBe(true);
    // zweiter Lauf: nichts doppelt
    const n = uploads.length;
    const r2 = await syncDrive();
    expect(r2.uploaded + r2.weekly).toBe(0);
    expect(uploads.length).toBe(n);
  });

  it('nur Verwaltung darf konfigurieren; ungültige Script-URL wird abgelehnt', async () => {
    const bad = await app.inject({ method: 'PUT', url: '/api/backup/drive', headers: { cookie: admin }, payload: { url: 'https://evil.example/x' } });
    expect(bad.json().error).toBe('DRIVE_URL_INVALID');
    const anon = await app.inject({ method: 'GET', url: '/api/backup/drive/script' });
    expect(anon.statusCode).toBe(401);
  });
});
