// Live-Temperatur (Kühl-/Tiefkühlzellen) mit Alarmen und Quittierung (IFS Food 8: 4.14 / HACCP-Überwachung)
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { api } from './api';
import { Loading, useAuth, useErrorText, useLoad, useToast } from './components';
import type { Contact } from './temperature';
import { PushToggle } from './push';

interface Alarm {
  id: number;
  kind: 'HIGH' | 'LOW' | 'NO_DATA';
  startedAt: string;
  endedAt: string | null;
  peakValue: number | null;
  limitValue: number | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  correctiveAction: string | null;
}
interface LiveMachine {
  id: number;
  number: number;
  name: string;
  tempMin: number | null;
  tempMax: number | null;
  alarmDelayMin: number;
  noDataMin: number;
  contacts: Contact[];
  status: 'OK' | 'WARN' | 'ALARM' | 'NO_DATA' | 'NO_LIMITS';
  last: { t: string; v: number } | null;
  readings: { t: string; v: number }[];
  alarms: Alarm[];
}
interface LiveData {
  now: string;
  testo: boolean;
  syncEveryMin: number;
  lastSync: { at: string; ok: boolean; error: string | null } | null;
  machines: LiveMachine[];
}

const fmtT = (v: number | null | undefined) => (v == null ? '–' : `${v.toFixed(1).replace('.', ',')} °C`);
const fmtDT = (iso: string) =>
  new Date(iso).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtTime = (iso: string) => new Date(iso).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });
const COLORS: Record<LiveMachine['status'], string> = {
  OK: 'var(--green-700)',
  WARN: '#c77700',
  ALARM: 'var(--red)',
  NO_DATA: 'var(--red)',
  NO_LIMITS: '#666',
};

function useInterval(fn: () => void, ms: number) {
  useEffect(() => {
    const id = setInterval(fn, ms);
    return () => clearInterval(id);
  }, [fn, ms]);
}

function Spark({ m }: { m: LiveMachine }) {
  const W = 600;
  const H = 140;
  const P = 6;
  if (m.readings.length < 2) return null;
  const ts = m.readings.map((r) => new Date(r.t).getTime());
  const vs = m.readings.map((r) => r.v);
  const lims = [m.tempMin, m.tempMax].filter((x): x is number => x != null);
  const lo = Math.min(...vs, ...lims) - 1;
  const hi = Math.max(...vs, ...lims) + 1;
  const t0 = ts[0];
  const t1 = ts[ts.length - 1];
  const x = (t: number) => P + ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * P);
  const y = (v: number) => P + (1 - (v - lo) / (hi - lo)) * (H - 2 * P);
  const path = m.readings.map((r, i) => `${i ? 'L' : 'M'}${x(ts[i]).toFixed(1)},${y(r.v).toFixed(1)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto', background: 'var(--bg, #fafafa)', borderRadius: 8 }} role="img">
      {lims.map((l) => (
        <g key={l}>
          <line x1={P} x2={W - P} y1={y(l)} y2={y(l)} stroke="var(--red)" strokeDasharray="6 4" strokeWidth={1.5} />
          <text x={W - P - 4} y={y(l) - 4} textAnchor="end" fontSize={12} fill="var(--red)">
            {fmtT(l)}
          </text>
        </g>
      ))}
      <path d={path} fill="none" stroke={COLORS[m.status]} strokeWidth={2} />
      <text x={P + 2} y={H - 4} fontSize={11} fill="#666">
        {fmtTime(m.readings[0].t)}
      </text>
      <text x={W - P - 2} y={H - 4} fontSize={11} fill="#666" textAnchor="end">
        {fmtTime(m.readings[m.readings.length - 1].t)}
      </text>
    </svg>
  );
}

function AlarmItem({ a, canAck, onDone }: { a: Alarm; canAck: boolean; onDone: () => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errText = useErrorText();
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const ack = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await api.post(`/temperature-alarms/${a.id}/ack`, { correctiveAction: text.trim() });
      toast(t('saved'));
      onDone();
    } catch (err) {
      setError(errText(err));
    }
  };
  const mins = Math.round(((a.endedAt ? new Date(a.endedAt) : new Date()).getTime() - new Date(a.startedAt).getTime()) / 60000);
  return (
    <div className={`card ${!a.endedAt || !a.acknowledgedAt ? 'danger' : ''}`} style={{ marginBottom: 8 }}>
      <div className="row between">
        <strong>
          {a.kind === 'NO_DATA' ? '📡' : '🌡'} {t(`alarm_${a.kind}`)}
        </strong>
        <span className={`badge ${a.endedAt ? 'grey' : 'red'}`}>{a.endedAt ? t('alarmEnded') : t('alarmActive')}</span>
      </div>
      <div className="small">
        {fmtDT(a.startedAt)} – {a.endedAt ? fmtDT(a.endedAt) : t('now')} ({mins} min)
        {a.peakValue != null && (
          <>
            {' '}
            · {t('peak')}: <b>{fmtT(a.peakValue)}</b> ({t('limit')} {fmtT(a.limitValue)})
          </>
        )}
      </div>
      {a.acknowledgedAt ? (
        <div className="small mt">
          ✓ {t('acknowledgedBy', { name: a.acknowledgedBy ?? '–', at: fmtDT(a.acknowledgedAt) })}
          <br />
          {t('correctiveAction')}: {a.correctiveAction}
        </div>
      ) : canAck ? (
        <form onSubmit={ack} className="mt">
          {error && <div className="alert error">{error}</div>}
          <textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={t('correctiveActionPlaceholder')} />
          <button className="btn small">✓ {t('acknowledge')}</button>
        </form>
      ) : (
        <p className="small muted mt">{t('alarmInformSupervisor')}</p>
      )}
    </div>
  );
}

export function LivePage() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const admin = user?.role === 'ADMIN';
  const { data, reload } = useLoad<LiveData>('/temperature/live');
  useInterval(reload, 60_000);
  if (!data) return <Loading />;
  return (
    <>
      <h1>🌡 {t('liveTemperature')}</h1>
      <p className="small muted">
        {t('liveHint', { n: data.syncEveryMin })}
        {data.lastSync && (
          <>
            {' '}
            · {t('testoLastSync')}: {fmtDT(data.lastSync.at)} {data.lastSync.ok ? '✓' : `⚠ ${data.lastSync.error}`}
          </>
        )}
      </p>
      <PushToggle />
      {!data.testo && <div className="alert info">{t('testoNotConfigured')}</div>}
      {data.machines.length === 0 && <div className="alert info">{t('noTempMachines')}</div>}
      {data.machines.map((m) => {
        const age = m.last ? Math.round((new Date(data.now).getTime() - new Date(m.last.t).getTime()) / 60000) : null;
        const open = m.alarms.filter((a) => !a.endedAt || !a.acknowledgedAt);
        const history = m.alarms.filter((a) => a.endedAt && a.acknowledgedAt);
        return (
          <div key={m.id} className="card" style={{ borderTop: `6px solid ${COLORS[m.status]}` }}>
            <div className="row between">
              <div className="row" style={{ gap: 6 }}>
                <span className="num-chip">{m.number}</span>
                <strong>{m.name}</strong>
              </div>
              <span className="badge" style={{ background: COLORS[m.status], color: '#fff' }}>
                {t(`live_${m.status}`)}
              </span>
            </div>
            <div className="row mt" style={{ alignItems: 'baseline', gap: 12 }}>
              <span style={{ fontSize: 48, fontWeight: 700, color: COLORS[m.status], lineHeight: 1 }}>{fmtT(m.last?.v)}</span>
              <span className="small muted">{age != null ? t('minutesAgo', { n: age }) : t('noData')}</span>
            </div>
            <p className="small muted">
              {m.tempMax != null && `${t('tempMax')}: ${fmtT(m.tempMax)} `}
              {m.tempMin != null && `· ${t('tempMin')}: ${fmtT(m.tempMin)} `}
              · {t('alarmAfter', { n: m.alarmDelayMin })}
            </p>
            {m.status === 'NO_LIMITS' && (
              <div className="alert info">
                {t('setLimitsFirst')}{' '}
                {admin && (
                  <Link to={`/admin/machines/${m.id}?tab=temp`} className="btn small">
                    {t('setLimits')}
                  </Link>
                )}
              </div>
            )}
            <Spark m={m} />
            <p className="small muted" style={{ marginTop: 2 }}>
              {t('last6h')}
            </p>
            {open.length > 0 && <h3>⚠ {t('openAlarms')}</h3>}
            {open.some((a) => !a.endedAt) && m.contacts.length > 0 && (
              <div className="card danger">
                <strong>📞 {t('alarmContacts')}</strong>
                {m.contacts.map((c, i) => (
                  <div key={i} className="row mt" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <span>{c.name}</span>
                    {c.phone && (
                      <a className="btn small" href={`tel:${c.phone.replace(/[^+0-9]/g, '')}`}>
                        📞 {c.phone}
                      </a>
                    )}
                    {c.email && (
                      <a className="btn small secondary" href={`mailto:${c.email}?subject=${encodeURIComponent(`Temperaturalarm Nr. ${m.number} ${m.name}`)}`}>
                        ✉ {c.email}
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}
            {open.map((a) => (
              <AlarmItem key={a.id} a={a} canAck={admin} onDone={reload} />
            ))}
            {history.length > 0 && (
              <details>
                <summary className="small">
                  {t('alarmHistory')} ({history.length})
                </summary>
                {history.map((a) => (
                  <AlarmItem key={a.id} a={a} canAck={false} onDone={reload} />
                ))}
              </details>
            )}
          </div>
        );
      })}
    </>
  );
}

/** Warnbanner oben in jeder Seite, solange ein Alarm läuft oder nicht quittiert ist */
export function AlarmBanner() {
  const { t } = useTranslation();
  const { data, reload } = useLoad<{ active: number; unacknowledged: number; alarms: { machine: { number: number; name: string } }[] }>(
    '/temperature/alarm-status',
  );
  useInterval(reload, 120_000);
  if (!data || (data.active === 0 && data.unacknowledged === 0)) return null;
  const names = [...new Set(data.alarms.map((a) => `Nr. ${a.machine.number} ${a.machine.name}`))].join(', ');
  return (
    <Link to="/live" className="alert error" style={{ display: 'block', textDecoration: 'none' }}>
      🚨 <b>{data.active > 0 ? t('alarmBannerActive', { n: data.active }) : t('alarmBannerUnack', { n: data.unacknowledged })}</b> – {names} →
    </Link>
  );
}
