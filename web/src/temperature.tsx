import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import { useErrorText, useLoad, useToast } from './components';

interface TempData {
  from: string;
  to: string;
  tempMin: number | null;
  tempMax: number | null;
  sensorName: string | null;
  alarmDelayMin?: number;
  noDataMin?: number;
  alarmContacts?: Contact[];
  intervalMinutes: number | null;
  stats: { count: number; min: number | null; max: number | null; avg: number | null; outOfLimit: number };
  readings: { t: string; v: number }[];
  summary: { date: string; count: number; min: number | null; max: number | null; avg: number | null; outOfLimit: number }[];
  gaps: { from: string; to: string }[];
  lastReading: { measuredAt: string; value: number } | null;
  imports: { id: number; fileName: string | null; fromAt: string; toAt: string; added: number; skipped: number; createdAt: string }[];
}

const TZ = 'Europe/Berlin';
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
function addDays(date: string, n: number) {
  const d = new Date(date + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const fmtDate = (d: string) => d.split('-').reverse().join('.');
const fmtDateTime = (iso: string) =>
  new Intl.DateTimeFormat('de-DE', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(iso));
const fmtT = (v: number | null) => (v == null ? '–' : `${v.toFixed(1).replace('.', ',')} °C`);

/** Datei lesen: UTF-8, UTF-16 (BOM) oder Windows-1252 (ältere Excel/testo-Exporte) */
async function readText(file: File): Promise<string> {
  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  const utf8 = new TextDecoder('utf-8').decode(buf);
  return utf8.includes('�') ? new TextDecoder('windows-1252').decode(buf) : utf8;
}

function TempChart({ data, from, to }: { data: TempData; from: string; to: string }) {
  const { t } = useTranslation();
  const W = 720;
  const H = 320;
  const P = { l: 62, r: 14, t: 16, b: 40 };
  const x0 = new Date(from + 'T00:00:00').getTime();
  const x1 = new Date(addDays(to, 1) + 'T00:00:00').getTime();
  const vals = data.readings.map((r) => r.v);
  const lims = [data.tempMin, data.tempMax].filter((v): v is number => v != null);
  if (!vals.length) return <p className="muted center">{t('noTemperatures')}</p>;
  let y0 = Math.floor(Math.min(...vals, ...lims) - 1);
  let y1 = Math.ceil(Math.max(...vals, ...lims) + 1);
  if (y1 - y0 < 4) {
    y0 -= 2;
    y1 += 2;
  }
  const X = (ms: number) => P.l + ((ms - x0) / (x1 - x0)) * (W - P.l - P.r);
  const Y = (v: number) => P.t + ((y1 - v) / (y1 - y0)) * (H - P.t - P.b);
  const out = (v: number) => (data.tempMax != null && v > data.tempMax) || (data.tempMin != null && v < data.tempMin);

  // Linie bei Lücken unterbrechen
  const gapStarts = new Set(data.gaps.map((g) => new Date(g.to).getTime()));
  let d = '';
  for (const r of data.readings) {
    const ms = new Date(r.t).getTime();
    d += `${d === '' || gapStarts.has(ms) ? 'M' : 'L'}${X(ms).toFixed(1)},${Y(r.v).toFixed(1)} `;
  }
  const step = y1 - y0 > 20 ? 5 : y1 - y0 > 8 ? 2 : 1;
  const yTicks: number[] = [];
  for (let v = Math.ceil(y0 / step) * step; v <= y1; v += step) yTicks.push(v);
  const days = Math.round((x1 - x0) / 86400000);
  const xTicks: { ms: number; label: string }[] = [];
  if (days <= 1) {
    for (let h = 0; h <= 24; h += 6) xTicks.push({ ms: x0 + h * 3600000, label: `${String(h).padStart(2, '0')}:00` });
  } else {
    for (let i = 0; i <= days; i++) {
      const dd = addDays(from, i);
      xTicks.push({ ms: new Date(dd + 'T00:00:00').getTime(), label: i < days - (days > 7 ? 2 : 0) && (days <= 7 || i % 5 === 0) ? fmtDate(dd).slice(0, 5) : '' });
    }
  }

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="temp-chart" role="img" aria-label={t('temperatureChart')}>
      {yTicks.map((v) => (
        <g key={v}>
          <line x1={P.l} x2={W - P.r} y1={Y(v)} y2={Y(v)} className="grid" />
          <text x={P.l - 6} y={Y(v) + 7} textAnchor="end">
            {v}°
          </text>
        </g>
      ))}
      {xTicks.map((tk) => (
        <g key={tk.ms}>
          <line x1={X(tk.ms)} x2={X(tk.ms)} y1={P.t} y2={H - P.b} className="grid" />
          <text x={X(tk.ms) + (days > 1 ? 4 : 0)} y={H - 10} textAnchor={days > 1 ? 'start' : 'middle'}>
            {tk.label}
          </text>
        </g>
      ))}
      {data.gaps.map((g, i) => (
        <rect
          key={i}
          x={X(Math.max(new Date(g.from).getTime(), x0))}
          width={Math.max(2, X(Math.min(new Date(g.to).getTime(), x1)) - X(Math.max(new Date(g.from).getTime(), x0)))}
          y={P.t}
          height={H - P.t - P.b}
          className="gap"
        />
      ))}
      {data.tempMax != null && (
        <>
          <line x1={P.l} x2={W - P.r} y1={Y(data.tempMax)} y2={Y(data.tempMax)} className="limit" />
          <text x={W - P.r - 4} y={Y(data.tempMax) - 8} textAnchor="end" className="limit-label">
            max {data.tempMax}°C
          </text>
        </>
      )}
      {data.tempMin != null && (
        <>
          <line x1={P.l} x2={W - P.r} y1={Y(data.tempMin)} y2={Y(data.tempMin)} className="limit" />
          <text x={W - P.r - 4} y={Y(data.tempMin) + 22} textAnchor="end" className="limit-label">
            min {data.tempMin}°C
          </text>
        </>
      )}
      <path d={d} className="line" />
      {data.readings.filter((r) => out(r.v)).map((r) => (
        <circle key={r.t} cx={X(new Date(r.t).getTime())} cy={Y(r.v)} r={5} className="out" />
      ))}
    </svg>
  );
}

/** Temperaturüberwachung einer Anlage (z. B. Tiefkühlzelle): Diagramm, Tageswerte, Import (Admin). */
export interface Contact {
  name: string;
  phone: string;
  email: string;
}

interface TestoStatus {
  configured: boolean;
  syncEveryMin?: number;
  lastSync: { at: string; ok: boolean; error?: string; results?: { number: number; added: number; ambiguous: boolean; channels: string[] }[] } | null;
}

/** Alarmkette: wer wird bei Temperaturalarm informiert (Anzeige mit Anruf-/Mail-Link) */
function ContactsEditor({ machineId, initial, onSaved }: { machineId: number; initial: Contact[]; onSaved: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errText = useErrorText();
  const [list, setList] = useState<Contact[] | null>(null);
  const [error, setError] = useState('');
  const rows = list ?? (initial.length ? initial : [{ name: '', phone: '', email: '' }]);
  const set = (i: number, k: keyof Contact, v: string) => setList(rows.map((c, j) => (j === i ? { ...c, [k]: v } : c)));
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await api.patch(`/machines/${machineId}/temperature-settings`, { alarmContacts: rows });
      toast(t('saved'));
      setList(null);
      onSaved();
    } catch (err) {
      setError(errText(err));
    }
  };
  return (
    <form onSubmit={save} className="mt">
      <h3>📞 {t('alarmContacts')}</h3>
      <p className="small muted">{t('alarmContactsHint')}</p>
      {error && <div className="alert error">{error}</div>}
      {rows.map((c, i) => (
        <div key={i} className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr)) auto', gap: 6, marginBottom: 6 }}>
          <input placeholder={t('contactName')} value={c.name} onChange={(e) => set(i, 'name', e.target.value)} />
          <input type="tel" placeholder="+49 …" value={c.phone} onChange={(e) => set(i, 'phone', e.target.value)} />
          <input type="email" placeholder="name@froobie.de" value={c.email} onChange={(e) => set(i, 'email', e.target.value)} />
          <button type="button" className="btn ghost small" onClick={() => setList(rows.filter((_, j) => j !== i))} aria-label="✕">
            ✕
          </button>
        </div>
      ))}
      <div className="row" style={{ gap: 6 }}>
        <button type="button" className="btn ghost small" onClick={() => setList([...rows, { name: '', phone: '', email: '' }])}>
          + {t('addContact')}
        </button>
        <button className="btn small">{t('save')}</button>
      </div>
    </form>
  );
}

/** testo Smart Connect: Status, manueller Abruf, Verbindungsprüfung */
function TestoBox({ onSynced }: { onSynced: () => void }) {
  const { t } = useTranslation();
  const errText = useErrorText();
  const { data, reload } = useLoad<TestoStatus>('/testo/status');
  const [busy, setBusy] = useState('');
  const [out, setOut] = useState('');
  const [error, setError] = useState('');
  if (!data) return null;
  const run = async (kind: 'sync' | 'diagnose') => {
    setBusy(kind);
    setError('');
    setOut('');
    try {
      if (kind === 'sync') {
        const r = await api.post<{ results: { number: number; added: number; ambiguous: boolean; channels: string[] }[] }>('/testo/sync', {});
        setOut(
          r.results
            .map((x) => `Nr. ${x.number}: ${t('testoAdded', { n: x.added })}${x.ambiguous ? ` – ⚠ ${t('testoAmbiguous')}: ${x.channels.join(' / ')}` : ''}`)
            .join('\n'),
        );
        onSynced();
      } else {
        const r = await api.get<{ rows: number; channels: string[]; latest: { measuredAt: string; value: number } | null }>('/testo/diagnose');
        setOut(
          `✓ ${t('testoOk')}\n` +
            t('testoDiagRows', { n: r.rows }) +
            (r.latest
              ? `\n${t('lastReading')}: ${r.latest.value.toFixed(1).replace('.', ',')} °C – ${new Date(r.latest.measuredAt).toLocaleString('de-DE', { timeZone: 'Europe/Berlin' })}`
              : '') +
            `\n${t('testoChannels', { n: r.channels.length })}`,
        );
      }
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy('');
      reload();
    }
  };
  return (
    <>
      <hr />
      <h3>🔗 testo Smart Connect</h3>
      {!data.configured ? (
        <div className="alert info">{t('testoNotConfigured')}</div>
      ) : (
        <>
          <p className="small muted">{t('testoHint', { n: data.syncEveryMin ?? 10 })}</p>
          {data.lastSync && (
            <p className="small">
              {t('testoLastSync')}: {new Date(data.lastSync.at).toLocaleString()} – {data.lastSync.ok ? '✓' : `⚠ ${data.lastSync.error}`}
            </p>
          )}
          <div className="row" style={{ gap: 6 }}>
            <button className="btn small" disabled={!!busy} onClick={() => run('sync')}>
              {busy === 'sync' ? t('loading') : `⟳ ${t('testoSyncNow')}`}
            </button>
            <button className="btn small ghost" disabled={!!busy} onClick={() => run('diagnose')}>
              {busy === 'diagnose' ? t('loading') : `🩺 ${t('testoDiagnose')}`}
            </button>
          </div>
        </>
      )}
      {error && <div className="alert error mt">{error}</div>}
      {out && <div className="alert ok mt" style={{ whiteSpace: 'pre-line' }}>{out}</div>}
    </>
  );
}

export function TemperaturePanel({ machineId, admin = false }: { machineId: number; admin?: boolean }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const errText = useErrorText();
  // Auswahl nur nach Monat (Januar, Februar, …) und Jahr
  const [month, setMonth] = useState(today().slice(0, 7));
  const [year, mon] = month.split('-').map(Number);
  const from = `${month}-01`;
  const lastDay = addDays(`${mon === 12 ? year + 1 : year}-${String(mon === 12 ? 1 : mon + 1).padStart(2, '0')}-01`, -1);
  const to = lastDay < today() ? lastDay : today();
  const setYM = (y: number, m: number) => setMonth(`${y}-${String(m).padStart(2, '0')}`);
  const shift = (n: number) => {
    const idx = year * 12 + (mon - 1) + n;
    setYM(Math.floor(idx / 12), (idx % 12) + 1);
  };
  const thisMonth = today().slice(0, 7);
  const thisYear = Number(thisMonth.slice(0, 4));
  const monthNames = Array.from({ length: 12 }, (_, i) =>
    new Intl.DateTimeFormat(i18n.language, { month: 'long' }).format(new Date(Date.UTC(2026, i, 15))),
  );
  const years = Array.from({ length: thisYear - 2024 }, (_, i) => 2025 + i);
  const { data, reload } = useLoad<TempData>(`/machines/${machineId}/temperatures?from=${from}&to=${to}`);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const [limits, setLimits] = useState<{ tempMin: string; tempMax: string; sensorName: string; alarmDelayMin: string; noDataMin: string } | null>(null);

  if (!data) return null;
  if (!admin && data.readings.length === 0 && !data.lastReading) return null;

  const stale = data.lastReading && Date.now() - new Date(data.lastReading.measuredAt).getTime() > 24 * 3600000;
  const outTotal = data.summary.reduce((s, d) => s + d.outOfLimit, 0);
  const { min: mMin, max: mMax, avg: mAvg, count: mCount } = data.stats;
  const daysNoData = data.summary.filter((d) => d.count === 0).length;
  const lim = limits ?? {
    tempMin: data.tempMin?.toString() ?? '',
    tempMax: data.tempMax?.toString() ?? '',
    sensorName: data.sensorName ?? '',
    alarmDelayMin: String(data.alarmDelayMin ?? 15),
    noDataMin: String(data.noDataMin ?? 60),
  };

  const importFile = async (input: HTMLInputElement) => {
    const f = input.files?.[0];
    input.value = '';
    if (!f) return;
    setBusy(true);
    setError('');
    setMsg('');
    try {
      const content = await readText(f);
      const r = await api.post<{ added: number; skipped: number; invalidLines: number; fromAt: string; toAt: string }>(
        `/machines/${machineId}/temperatures/import`,
        { fileName: f.name, content },
      );
      setMsg(t('tempImported', { added: r.added, skipped: r.skipped, from: fmtDateTime(r.fromAt), to: fmtDateTime(r.toAt) }));
      reload();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const saveLimits = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const num = (s: string) => (s.trim() === '' ? null : Number(s.replace(',', '.')));
    try {
      await api.patch(`/machines/${machineId}/temperature-settings`, {
        tempMin: num(lim.tempMin),
        tempMax: num(lim.tempMax),
        sensorName: lim.sensorName.trim() || null,
        alarmDelayMin: Number(lim.alarmDelayMin) || 0,
        noDataMin: Number(lim.noDataMin) || 60,
      });
      toast(t('saved'));
      setLimits(null);
      reload();
    } catch (err) {
      setError(errText(err));
    }
  };

  const deleteImport = async (id: number) => {
    const reason = window.prompt(t('deleteImportReason'));
    if (reason === null) return;
    try {
      await api.del(`/temperature-imports/${id}`, { reason });
      toast(t('saved'));
      reload();
    } catch (err) {
      setError(errText(err));
    }
  };

  return (
    <div className="card">
      <h2 style={{ marginTop: 0 }}>🌡 {t('temperatureMonitoring')}</h2>
      {data.sensorName && <p className="small muted">{t('sensor')}: {data.sensorName}</p>}

      {data.lastReading ? (
        <p className={stale ? 'alert error small' : 'small'}>
          {t('lastReading')}: <b>{fmtT(data.lastReading.value)}</b> · {fmtDateTime(data.lastReading.measuredAt)}
          {stale && <><br />⚠ {t('tempStale')}</>}
        </p>
      ) : (
        <p className="small muted">{t('noTemperatures')}</p>
      )}

      <div className="row" style={{ gap: 6, margin: '8px 0' }}>
        <button className="btn ghost small" onClick={() => shift(-1)} aria-label="‹">‹</button>
        <select value={mon} onChange={(e) => setYM(year, Number(e.target.value))} style={{ width: 'auto' }}>
          {monthNames.map((n, i) => (
            <option key={i} value={i + 1} disabled={`${year}-${String(i + 1).padStart(2, '0')}` > thisMonth}>
              {n}
            </option>
          ))}
        </select>
        <select value={year} onChange={(e) => setYM(Number(e.target.value), Number(e.target.value) === thisYear ? Math.min(mon, Number(thisMonth.slice(5))) : mon)} style={{ width: 'auto' }}>
          {years.map((y) => (
            <option key={y} value={y}>{y}</option>
          ))}
        </select>
        <button className="btn ghost small" onClick={() => shift(1)} disabled={month >= thisMonth} aria-label="›">›</button>
      </div>

      {data.from !== from ? <p className="muted center">{t('loading')}</p> : <TempChart data={data} from={from} to={lastDay} />}

      <div className="temp-stats">
        <span>{t('min')}: <b>{fmtT(mMin)}</b></span>
        <span>{t('max')}: <b>{fmtT(mMax)}</b></span>
        <span>Ø <b>{fmtT(mAvg)}</b></span>
        <span>{t('readings')}: <b>{mCount}</b></span>
        <span className={outTotal ? 'badge red' : 'badge'}>{t('outOfLimit')}: {outTotal}</span>
        {daysNoData > 0 && <span className="badge red">{t('daysWithoutData')}: {daysNoData}</span>}
      </div>

      <div className="table-wrap">
        <table className="table small">
          <thead>
            <tr>
              <th>{t('date')}</th><th>{t('min')}</th><th>{t('max')}</th><th>Ø</th><th>{t('readings')}</th><th>{t('outOfLimit')}</th>
            </tr>
          </thead>
          <tbody>
            {data.summary.map((s) => (
              <tr key={s.date} className={s.outOfLimit || s.count === 0 ? 'bad' : ''}>
                <td>{fmtDate(s.date)}</td><td>{fmtT(s.min)}</td><td>{fmtT(s.max)}</td><td>{fmtT(s.avg)}</td><td>{s.count}</td><td>{s.outOfLimit}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {data.gaps.length > 0 && (
        <p className="small" style={{ color: 'var(--red)' }}>
          ⚠ {t('tempGaps')}: {data.gaps.map((g) => `${fmtDateTime(g.from)} → ${fmtDateTime(g.to)}`).join(' · ')}
        </p>
      )}

      {admin && <TestoBox onSynced={reload} />}
      {admin && (
        <>
          <hr />
          <h3>{t('tempImport')}</h3>
          <p className="small muted">{t('tempImportHint')}</p>
          <label className={`btn ${busy ? 'ghost' : ''}`}>
            {busy ? t('loading') : `📄 ${t('chooseFile')}`}
            <input type="file" accept=".csv,.txt,text/csv,text/plain" hidden disabled={busy} onChange={(e) => importFile(e.currentTarget)} />
          </label>
          {msg && <p className="small" style={{ color: 'var(--green-700)' }}>✓ {msg}</p>}
          {error && <div className="alert error">{error}</div>}

          <form onSubmit={saveLimits} className="grid mt" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 }}>
            <label>
              {t('tempMax')}
              <input inputMode="decimal" value={lim.tempMax} onChange={(e) => setLimits({ ...lim, tempMax: e.target.value })} placeholder="-18" />
            </label>
            <label>
              {t('tempMin')}
              <input inputMode="decimal" value={lim.tempMin} onChange={(e) => setLimits({ ...lim, tempMin: e.target.value })} />
            </label>
            <label>
              {t('sensor')}
              <input value={lim.sensorName} onChange={(e) => setLimits({ ...lim, sensorName: e.target.value })} />
            </label>
            <label>
              {t('alarmDelayMin')}
              <input inputMode="numeric" value={lim.alarmDelayMin} onChange={(e) => setLimits({ ...lim, alarmDelayMin: e.target.value })} />
            </label>
            <label>
              {t('noDataMin')}
              <input inputMode="numeric" value={lim.noDataMin} onChange={(e) => setLimits({ ...lim, noDataMin: e.target.value })} />
            </label>
            <button className="btn" style={{ alignSelf: 'end' }}>{t('save')}</button>
          </form>
          <p className="small muted">{t('tempLimitHint')}</p>
          <ContactsEditor machineId={machineId} initial={data.alarmContacts ?? []} onSaved={reload} />

          {data.imports.length > 0 && (
            <>
              <h3>{t('tempImports')}</h3>
              <ul className="small">
                {data.imports.map((i) => (
                  <li key={i.id}>
                    {fmtDateTime(i.createdAt)} · {i.fileName ?? '–'} · +{i.added} ({fmtDateTime(i.fromAt)} → {fmtDateTime(i.toAt)}){' '}
                    <button className="btn ghost small" onClick={() => deleteImport(i.id)}>🗑</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
