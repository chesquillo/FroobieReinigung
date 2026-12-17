import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import { formatDateTime } from './i18n';
import { useLoad, useToast } from './components';

type Status = {
  url: string | null;
  folderId: string | null;
  lastOkAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  synced: number;
  pending: number;
};

const DEFAULT_FOLDER = 'https://drive.google.com/drive/folders/1I6raNZuX2eVSLaF1b1TdGmBBlY_1WUR8';

const TXT = {
  de: {
    title: '☁ Google-Drive-Sicherung',
    desc: 'Jede unterschriebene Reinigung wird automatisch als PDF in Google Drive abgelegt – Ordner pro Monat, darin pro Kalenderwoche (KW). Nach Abschluss jeder Woche kommt ein Wochenbericht dazu.',
    folder: '1. Zielordner (Link)',
    script: '2. Apps-Script-Code',
    showScript: 'Code anzeigen',
    copy: 'Code kopieren',
    copied: 'Code kopiert',
    url: '3. Web-App-URL (…/exec)',
    save: 'Speichern',
    test: 'Verbindung testen',
    sync: 'Jetzt sichern',
    synced: 'gesichert',
    pending: 'ausstehend',
    lastOk: 'Letzte erfolgreiche Sicherung',
    lastError: 'Letzter Fehler',
    never: 'noch nie',
    testOk: '✓ Verbindung funktioniert – Ordner:',
    syncOk: 'Sicherung abgeschlossen',
    notConfigured: 'Noch nicht eingerichtet – Web-App-URL fehlt.',
    errFolder: 'Ungültiger Ordner-Link.',
    errUrl: 'Ungültige URL. Sie muss mit https://script.google.com/macros/s/ beginnen und auf /exec enden.',
    err: 'Fehler',
    badResp: 'Google antwortet nicht wie erwartet. Prüfen: URL endet auf /exec, bereitgestellt als „Web-App“, Ausführen als „Ich“, Zugriff „Jeder“.',
  },
  en: {
    title: '☁ Google Drive backup',
    desc: 'Every signed cleaning is saved automatically as a PDF in Google Drive – one folder per month, inside one per calendar week. A weekly report is added once each week is complete.',
    folder: '1. Target folder (link)',
    script: '2. Apps Script code',
    showScript: 'Show code',
    copy: 'Copy code',
    copied: 'Code copied',
    url: '3. Web app URL (…/exec)',
    save: 'Save',
    test: 'Test connection',
    sync: 'Back up now',
    synced: 'backed up',
    pending: 'pending',
    lastOk: 'Last successful backup',
    lastError: 'Last error',
    never: 'never',
    testOk: '✓ Connection works – folder:',
    syncOk: 'Backup finished',
    notConfigured: 'Not set up yet – web app URL missing.',
    errFolder: 'Invalid folder link.',
    errUrl: 'Invalid URL. It must start with https://script.google.com/macros/s/ and end with /exec.',
    err: 'Error',
    badResp: 'Google did not answer as expected. Check: URL ends in /exec, deployed as “Web app”, execute as “Me”, access “Anyone”.',
  },
  es: {
    title: '☁ Copia en Google Drive',
    desc: 'Cada limpieza firmada se guarda automáticamente como PDF en Google Drive: una carpeta por mes y, dentro, una por semana (KW). Al terminar cada semana se añade un informe semanal.',
    folder: '1. Carpeta de destino (enlace)',
    script: '2. Código de Apps Script',
    showScript: 'Mostrar código',
    copy: 'Copiar código',
    copied: 'Código copiado',
    url: '3. URL de la aplicación web (…/exec)',
    save: 'Guardar',
    test: 'Probar conexión',
    sync: 'Copiar ahora',
    synced: 'copiados',
    pending: 'pendientes',
    lastOk: 'Última copia correcta',
    lastError: 'Último error',
    never: 'nunca',
    testOk: '✓ Conexión correcta – carpeta:',
    syncOk: 'Copia terminada',
    notConfigured: 'Sin configurar – falta la URL de la aplicación web.',
    errFolder: 'Enlace de carpeta no válido.',
    errUrl: 'URL no válida. Debe empezar por https://script.google.com/macros/s/ y terminar en /exec.',
    err: 'Error',
    badResp: 'Google no responde como se esperaba. Revisa: la URL termina en /exec, implementada como «Aplicación web», ejecutar como «Yo», acceso «Cualquier persona».',
  },
};

async function postRaw(url: string) {
  const res = await fetch('/api' + url, { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || data.error || String(res.status));
  return data;
}

export function DriveBackupCard() {
  const { i18n } = useTranslation();
  const x = TXT[(i18n.language as keyof typeof TXT) in TXT ? (i18n.language as keyof typeof TXT) : 'de'];
  const toast = useToast();
  const st = useLoad<Status>('/backup/drive');
  const [folder, setFolder] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  if (!st.data) return null;
  const s = st.data;
  const folderVal = folder ?? (s.folderId ? `https://drive.google.com/drive/folders/${s.folderId}` : DEFAULT_FOLDER);
  const urlVal = url ?? s.url ?? '';

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
    } catch (e) {
      const m = (e as Error).message;
      setMsg({ ok: false, text: m === 'DRIVE_FOLDER_INVALID' ? x.errFolder : m === 'DRIVE_URL_INVALID' ? x.errUrl : m.startsWith('DRIVE_BAD_RESPONSE') ? `${x.badResp} (${m.slice(0, 26)})` : `${x.err}: ${m}` });
    } finally {
      setBusy(false);
      st.reload();
    }
  };

  const save = () =>
    run(async () => {
      await api.put('/backup/drive', { folder: folderVal, url: urlVal });
      setFolder(null);
      setUrl(null);
      setCode(null);
      toast('✓');
    });

  const showCode = () =>
    run(async () => {
      if (folder !== null || !s.folderId) await api.put('/backup/drive', { folder: folderVal });
      const r = await fetch('/api/backup/drive/script', { credentials: 'include' });
      setCode(await r.text());
    });

  return (
    <div className="card accent">
      <h3>{x.title}</h3>
      <p className="muted small">{x.desc}</p>
      <label className="field">
        <span>{x.folder}</span>
        <input value={folderVal} onChange={(e) => setFolder(e.target.value)} />
      </label>
      <div className="field">
        <span>{x.script}</span>
        <div className="row">
          <button className="btn secondary" disabled={busy} onClick={showCode}>
            {x.showScript}
          </button>
          {code && (
            <button
              className="btn secondary"
              onClick={() => navigator.clipboard?.writeText(code).then(() => toast(x.copied))}
            >
              📋 {x.copy}
            </button>
          )}
        </div>
        {code && <textarea readOnly rows={8} value={code} style={{ fontFamily: 'monospace', fontSize: 12, width: '100%' }} />}
      </div>
      <label className="field">
        <span>{x.url}</span>
        <input value={urlVal} placeholder="https://script.google.com/macros/s/…/exec" onChange={(e) => setUrl(e.target.value)} />
      </label>
      <div className="row">
        <button className="btn" disabled={busy} onClick={save}>
          {x.save}
        </button>
        <button
          className="btn secondary"
          disabled={busy || !s.url}
          onClick={() =>
            run(async () => {
              const r = await postRaw('/backup/drive/test');
              setMsg({ ok: true, text: `${x.testOk} ${r.folder ?? ''}` });
            })
          }
        >
          {x.test}
        </button>
        <button
          className="btn secondary"
          disabled={busy || !s.url}
          onClick={() =>
            run(async () => {
              await postRaw('/backup/drive/sync');
              setMsg({ ok: true, text: x.syncOk });
            })
          }
        >
          ☁ {x.sync}
        </button>
      </div>
      {msg && <p className={msg.ok ? 'small' : 'small error'} style={{ color: msg.ok ? 'var(--ok, green)' : 'var(--danger, #c00)' }}>{msg.text}</p>}
      <p className="small">
        {!s.url && <>⚠ {x.notConfigured}<br /></>}
        <b>{s.synced}</b> {x.synced} · <b>{s.pending}</b> {x.pending}
        <br />
        {x.lastOk}: {s.lastOkAt ? formatDateTime(s.lastOkAt, i18n.language) : x.never}
        {s.lastError && (
          <>
            <br />
            <span style={{ color: 'var(--danger, #c00)' }}>
              {x.lastError} ({s.lastErrorAt ? formatDateTime(s.lastErrorAt, i18n.language) : ''}): {s.lastError}
            </span>
          </>
        )}
      </p>
    </div>
  );
}
