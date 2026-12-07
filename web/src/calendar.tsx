import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import { Loading, Modal, useAuth, useErrorText, useLoad, useToast } from './components';
import { formatDate } from './i18n';

export interface Skip {
  kind: 'HOLIDAY' | 'NO_PRODUCTION' | 'IDLE';
  reason: string | null;
}

interface IdlePeriod {
  id: number;
  machineId: number;
  from: string;
  to: string | null;
  reason: string | null;
  createdById: number | null;
  createdBy: string | null;
  createdAt: string;
}

const fmt = (d: string) => d.split('-').reverse().join('.');

/** Text „Reinigung entfällt: Feiertag (Allerheiligen)“ usw. */
export function skipText(t: (k: string, o?: Record<string, unknown>) => string, s: Skip) {
  const what = t(`skip_${s.kind}`);
  return s.reason ? `${what}: ${s.reason}` : what;
}

/** Hinweis oben auf der Startseite, wenn heute kein Produktionstag ist */
export function DayBanner({ day }: { day: Skip | null | undefined }) {
  const { t } = useTranslation();
  if (!day) return null;
  return (
    <div className="alert info">
      📅 {skipText(t, day)} – {t('noCleaningRequired')}
    </div>
  );
}

/** Auf der Maschinenseite: „Heute nicht benutzt“ markieren bzw. eigenen Eintrag zurücknehmen */
export function IdleToday({ machineId, hasPending, onChange }: { machineId: number; hasPending: boolean; onChange: () => void }) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const toast = useToast();
  const errText = useErrorText();
  const { data, reload } = useLoad<{ today: string; day: Skip | null; skipToday: Skip | null; periods: IdlePeriod[] }>(`/machines/${machineId}/idle`);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  if (!data || data.day) return null; // Feiertag/kein Produktionstag: steht schon oben

  const current = data.periods.find((p) => p.from <= data.today && (p.to === null || p.to >= data.today));
  const ownToday = current && current.createdById === user?.id && current.from === data.today && current.to === data.today;

  const mark = async () => {
    setError('');
    try {
      await api.post(`/machines/${machineId}/idle`, { reason: reason.trim() || null });
      toast(t('saved'));
      setOpen(false);
      setReason('');
      reload();
      onChange();
    } catch (err) {
      setError(errText(err));
    }
  };
  const undo = async () => {
    try {
      await api.del(`/idle/${current!.id}`, {});
      toast(t('saved'));
      reload();
      onChange();
    } catch (err) {
      setError(errText(err));
    }
  };

  if (current) {
    return (
      <div className="card">
        <p style={{ margin: 0 }}>
          ⏸️ <b>{t('machineNotInUse')}</b>
          {current.to === null ? ` ${t('sinceUntilFurther', { from: fmt(current.from) })}` : current.from !== current.to ? ` ${fmt(current.from)} – ${fmt(current.to)}` : ''}
        </p>
        {current.reason && <p className="small muted" style={{ margin: '4px 0 0' }}>{current.reason}</p>}
        <p className="small muted" style={{ margin: '4px 0 0' }}>{t('markedBy', { name: current.createdBy ?? '–' })}</p>
        {ownToday && (
          <button className="btn ghost small mt" onClick={undo}>
            ↩ {t('undoNotInUse')}
          </button>
        )}
        {error && <div className="alert error">{error}</div>}
      </div>
    );
  }
  if (!hasPending) return null;
  return (
    <>
      <button className="btn secondary block" onClick={() => setOpen(true)}>
        ⏸️ {t('markNotInUseToday')}
      </button>
      {open && (
        <Modal title={t('markNotInUseToday')} onClose={() => setOpen(false)}>
          <p className="small">{t('notInUseHint')}</p>
          <label>
            {t('reasonOptional')}
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('notInUsePlaceholder')} />
          </label>
          {error && <div className="alert error">{error}</div>}
          <button className="btn block big mt" onClick={mark}>
            ✓ {t('confirm')}
          </button>
        </Modal>
      )}
    </>
  );
}

/** Verwaltung: Zeiträume „nicht in Benutzung“ einer Maschine */
export function IdleEditor({ machineId }: { machineId: number }) {
  const { t } = useTranslation();
  const toast = useToast();
  const errText = useErrorText();
  const { data, reload } = useLoad<{ today: string; periods: IdlePeriod[] }>(`/machines/${machineId}/idle`);
  const [form, setForm] = useState({ from: '', to: '', open: false, reason: '' });
  const [error, setError] = useState('');
  if (!data) return null;

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await api.post(`/machines/${machineId}/idle`, {
        from: form.from || data.today,
        to: form.open ? null : form.to || form.from || data.today,
        reason: form.reason.trim() || null,
      });
      toast(t('saved'));
      setForm({ from: '', to: '', open: false, reason: '' });
      reload();
    } catch (err) {
      setError(errText(err));
    }
  };
  const endNow = async (p: IdlePeriod) => {
    try {
      await api.patch(`/idle/${p.id}`, { to: data.today });
      toast(t('saved'));
      reload();
    } catch (err) {
      setError(errText(err));
    }
  };
  const remove = async (p: IdlePeriod) => {
    const reason = window.prompt(t('deleteReasonPrompt'));
    if (reason === null) return;
    try {
      await api.del(`/idle/${p.id}`, { reason });
      toast(t('saved'));
      reload();
    } catch (err) {
      setError(errText(err));
    }
  };

  return (
    <div className="card">
      <h2 style={{ marginTop: 0 }}>⏸️ {t('notInUsePeriods')}</h2>
      <p className="small muted">{t('notInUseAdminHint')}</p>
      {data.periods.length > 0 && (
        <ul className="small">
          {data.periods.map((p) => {
            const active = p.from <= data.today && (p.to === null || p.to >= data.today);
            return (
              <li key={p.id} style={{ marginBottom: 6 }}>
                <b>{fmt(p.from)} – {p.to ? fmt(p.to) : t('untilFurther')}</b> {active && <span className="badge yellow">{t('active')}</span>}
                {p.reason && <> · {p.reason}</>}
                <br />
                <span className="muted">
                  {t('markedBy', { name: p.createdBy ?? '–' })} · {new Date(p.createdAt).toLocaleDateString('de-DE')}
                  {p.from < p.createdAt.slice(0, 10) && <> · ⚠ {t('retroactive')}</>}
                </span>{' '}
                {active && (p.to === null || p.to > data.today) && (
                  <button className="btn ghost small" onClick={() => endNow(p)}>▶ {t('backInUse')}</button>
                )}
                <button className="btn ghost small" onClick={() => remove(p)}>🗑</button>
              </li>
            );
          })}
        </ul>
      )}
      <form onSubmit={add} className="grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 }}>
        <label>
          {t('from')}
          <input type="date" value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value })} />
        </label>
        <label>
          {t('to')}
          <input type="date" value={form.to} disabled={form.open} onChange={(e) => setForm({ ...form, to: e.target.value })} />
        </label>
        <label className="row" style={{ alignSelf: 'end', gap: 6 }}>
          <input type="checkbox" checked={form.open} onChange={(e) => setForm({ ...form, open: e.target.checked })} style={{ width: 'auto' }} />
          {t('untilFurther')}
        </label>
        <label style={{ gridColumn: '1 / -1' }}>
          {t('reasonOptional')}
          <input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder={t('notInUsePlaceholder')} />
        </label>
        <button className="btn">+ {t('addNotInUse')}</button>
      </form>
      {error && <div className="alert error">{error}</div>}
    </div>
  );
}

/** Verwaltung: Betriebskalender (Feiertage BW + Tage ohne Produktion) */
export function CalendarPage() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const errText = useErrorText();
  const [year, setYear] = useState(new Date().getFullYear());
  const { data, reload } = useLoad<{
    year: number;
    today: string;
    holidays: { date: string; name: string; workday: boolean }[];
    entries: { id: number; date: string; kind: string; reason: string | null; createdBy: string | null; createdAt: string }[];
  }>(`/calendar?year=${year}`);
  const [form, setForm] = useState({ date: '', reason: '' });
  const [error, setError] = useState('');
  if (!data) return <Loading />;

  const put = async (date: string, kind: 'NO_PRODUCTION' | 'WORKDAY', reason: string | null) => {
    setError('');
    try {
      await api.put(`/calendar/days/${date}`, { kind, reason });
      toast(t('saved'));
      reload();
    } catch (err) {
      setError(errText(err));
    }
  };
  const remove = async (date: string) => {
    const reason = window.prompt(t('deleteReasonPrompt'));
    if (reason === null) return;
    try {
      await api.del(`/calendar/days/${date}`, { reason });
      toast(t('saved'));
      reload();
    } catch (err) {
      setError(errText(err));
    }
  };
  const noProd = data.entries.filter((e) => e.kind === 'NO_PRODUCTION');

  return (
    <>
      <div className="row between">
        <h1 style={{ margin: 0 }}>📅 {t('calendar')}</h1>
        <div className="row" style={{ gap: 6 }}>
          <button className="btn ghost small" onClick={() => setYear(year - 1)}>‹</button>
          <strong>{year}</strong>
          <button className="btn ghost small" onClick={() => setYear(year + 1)}>›</button>
        </div>
      </div>
      <p className="small muted">{t('calendarHint')}</p>
      {error && <div className="alert error">{error}</div>}

      <div className="card">
        <h2 style={{ marginTop: 0 }}>{t('noProductionDays')}</h2>
        <form
          className="grid"
          style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (!form.date) return;
            put(form.date, 'NO_PRODUCTION', form.reason.trim() || null).then(() => setForm({ date: '', reason: '' }));
          }}
        >
          <label>
            {t('date')}
            <input type="date" required value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          </label>
          <label>
            {t('reasonOptional')}
            <input value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder={t('noProductionPlaceholder')} />
          </label>
          <button className="btn" style={{ alignSelf: 'end' }}>+ {t('addNoProductionDay')}</button>
        </form>
        {noProd.length === 0 ? (
          <p className="muted small">—</p>
        ) : (
          <ul className="small mt">
            {noProd.map((e) => (
              <li key={e.id} style={{ marginBottom: 4 }}>
                <b style={{ textTransform: 'capitalize' }}>{formatDate(e.date, i18n.language)}</b>
                {e.reason && <> · {e.reason}</>}
                <span className="muted"> · {t('markedBy', { name: e.createdBy ?? '–' })}</span>{' '}
                <button className="btn ghost small" onClick={() => remove(e.date)}>🗑</button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="card">
        <h2 style={{ marginTop: 0 }}>{t('holidaysBW')}</h2>
        <div className="table-wrap">
          <table>
            <tbody>
              {data.holidays.map((h) => (
                <tr key={h.date} className={h.date < data.today ? 'muted' : ''}>
                  <td style={{ textTransform: 'capitalize' }}>{formatDate(h.date, i18n.language)}</td>
                  <td>
                    <b>{h.name}</b>
                  </td>
                  <td>
                    {h.workday ? (
                      <>
                        <span className="badge yellow">{t('productionAnyway')}</span>{' '}
                        <button className="btn ghost small" onClick={() => remove(h.date)}>↩</button>
                      </>
                    ) : (
                      <button className="btn ghost small" onClick={() => put(h.date, 'WORKDAY', null)}>
                        {t('setProductionAnyway')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}

/** Verwaltung: versäumte Reinigungen einer Maschine – direkt nachtragen, „nicht benutzt“ oder „kein Produktionstag“ */
export function MissedTab({ machineId, onChange }: { machineId: number; onChange?: () => void }) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const errText = useErrorText();
  const [days, setDays] = useState(90);
  const { data, reload } = useLoad<{ today: string; missed: { date: string; plan: string; strict: boolean }[] }>(
    `/machines/${machineId}/missed?days=${days}`,
  );
  const [error, setError] = useState('');
  if (!data) return <Loading />;
  const byDate = new Map<string, { plan: string; strict: boolean }[]>();
  for (const m of data.missed) byDate.set(m.date, [...(byDate.get(m.date) ?? []), m]);

  const done = () => {
    toast(t('saved'));
    reload();
    onChange?.();
  };
  const notUsed = async (date: string) => {
    const reason = window.prompt(t('reasonPromptRequired'));
    if (reason === null) return;
    setError('');
    try {
      await api.post(`/machines/${machineId}/idle`, { from: date, to: date, reason: reason.trim() });
      done();
    } catch (err) {
      setError(errText(err));
    }
  };
  const noProduction = async (date: string) => {
    if (!window.confirm(t('noProductionAllMachines'))) return;
    const reason = window.prompt(t('reasonPromptRequired'));
    if (reason === null) return;
    setError('');
    try {
      await api.put(`/calendar/days/${date}`, { kind: 'NO_PRODUCTION', reason: reason.trim() });
      done();
    } catch (err) {
      setError(errText(err));
    }
  };

  return (
    <div className="card">
      <div className="row between">
        <h2 style={{ margin: 0 }}>{t('missedCleanings')}</h2>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ width: 'auto' }}>
          {[30, 90, 180, 365].map((d) => (
            <option key={d} value={d}>
              {t('lastNDays', { n: d })}
            </option>
          ))}
        </select>
      </div>
      <p className="small muted">{t('missedTabHint')}</p>
      {error && <div className="alert error">{error}</div>}
      {byDate.size === 0 ? (
        <div className="alert ok">✓ {t('noMissedCleanings')}</div>
      ) : (
        [...byDate.entries()].map(([date, items]) => (
          <div key={date} className="card danger" style={{ marginBottom: 10 }}>
            <strong style={{ textTransform: 'capitalize' }}>{formatDate(date, i18n.language)}</strong>
            <div className="small muted">
              {items.map((i) => i.plan + (i.strict ? ' ⭐' : '')).join(' · ')}
            </div>
            <div className="row mt" style={{ gap: 6 }}>
              <a className="btn small" href={`/machine/${machineId}?date=${date}`}>
                ✍ {t('signLaterShort')}
              </a>
              <button className="btn secondary small" onClick={() => notUsed(date)}>
                ⏸️ {t('machineNotUsedThatDay')}
              </button>
              <button className="btn ghost small" onClick={() => noProduction(date)}>
                📅 {t('skip_NO_PRODUCTION')}
              </button>
            </div>
          </div>
        ))
      )}
    </div>
  );
}
