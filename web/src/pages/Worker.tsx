import { TemperaturePanel } from '../temperature';
import { DayBanner, IdleToday, skipText, type Skip } from '../calendar';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api, type Incident, type Machine, type MaintenanceLog, type MoldType, type Task, type User } from '../api';
import { IncidentForm, Loading, Modal, MoldList, SignaturePad, StatusBadge, useAuth, useErrorText, useLoad, useToast } from '../components';
import { formatDate, formatDateTime, LANGUAGES } from '../i18n';

// ---------- Inicio: máquinas de hoy ----------
export function HomePage() {
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  const { data } = useLoad<{ date: string; day?: Skip | null; machines: Machine[] }>('/machines', [i18n.language]);
  if (!data) return <Loading />;
  const scheduled = data.machines.filter((m) => m.tasks!.length > 0);
  const others = data.machines.filter((m) => m.tasks!.length === 0);
  const strictToday = scheduled.some((m) => m.tasks!.some((tk) => tk.strict && !tk.done && !tk.notRequired));

  return (
    <>
      <h1>{t('hello', { name: user!.fullName.split(' ')[0] })} 👋</h1>
      <p className="muted" style={{ marginTop: -6, textTransform: 'capitalize' }}>
        {formatDate(data.date, i18n.language)}
      </p>
      <DayBanner day={data.day} />
      {strictToday && !data.day && <div className="alert info">⭐ {t('strictInfo')}</div>}
      <div className="card warn small">📱 {t('scanHint')}</div>
      <div className="grid">
        {scheduled.map((m) => (
          <MachineCard key={m.id} m={m} />
        ))}
      </div>
      {others.length > 0 && (
        <>
          <h3 className="mt muted">{t('notScheduledToday')}</h3>
          <div className="grid">
            {others.map((m) => (
              <MachineCard key={m.id} m={m} />
            ))}
          </div>
        </>
      )}
    </>
  );
}

function MachineCard({ m }: { m: Machine }) {
  const { t } = useTranslation();
  const tasks = m.tasks ?? [];
  const allDone = tasks.length > 0 && tasks.every((tk) => tk.done);
  const pending = tasks.filter((tk) => !tk.done && !tk.notRequired);
  const skipped = !allDone && pending.length === 0 ? tasks.find((tk) => tk.notRequired)?.notRequired : null;
  return (
    <Link to={`/machine/${m.id}`} className={`card machine-card ${allDone ? 'accent' : pending.length ? 'warn' : ''}`}>
      {m.photoUrl ? <img src={m.photoUrl} alt="" className="thumb" /> : <span className="thumb" />}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div className="row" style={{ gap: 6 }}>
          <span className="num-chip">{m.number}</span>
          <strong>{m.name}</strong>
        </div>
        <div className="row mt" style={{ gap: 6, marginTop: 6 }}>
          {tasks.length === 0 ? (
            <span className="badge grey">—</span>
          ) : skipped ? (
            <span className="badge grey">⏸️ {skipText(t, skipped)}</span>
          ) : allDone ? (
            <span className="badge">✓ {t('done')}</span>
          ) : (
            <span className="badge yellow">⏳ {t('pending')}</span>
          )}
          {!skipped && tasks.some((tk) => tk.strict) && <span className="badge blue">⭐ {t('strictDay')}</span>}
          {!!m.openIncidents && <span className="badge red">⚠ {m.openIncidents}</span>}
        </div>
      </div>
    </Link>
  );
}

// ---------- Escaneo QR → máquina ----------
export function ScanPage() {
  const { token } = useParams();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const [notFound, setNotFound] = useState(false);
  useEffect(() => {
    api
      .get<{ id: number }>(`/machines/by-qr/${encodeURIComponent(token!)}`)
      .then(({ id }) => navigate(`/machine/${id}`, { replace: true }))
      .catch(() => setNotFound(true));
  }, [token, navigate]);
  return (
    <div className="auth-wrap">
      <img src="/logo.jpg" alt="Froobie" className="auth-logo" />
      {notFound ? (
        <div className="card danger">
          <p>{t('machineNotFound')}</p>
          <Link to="/" className="btn block">
            {t('back')}
          </Link>
        </div>
      ) : (
        <Loading />
      )}
    </div>
  );
}

// ---------- Ficha de máquina + limpieza ----------
interface MachineDetail {
  machine: Machine;
  date: string;
  today: string;
  lateEntryMaxDays: number | null;
  tasks: Task[];
  molds: MoldType[];
  openIncidents: Incident[];
  maintenance: MaintenanceLog[];
  recentRecords: { id: number; date: string; completedAt: string; status: string; wasStrict: boolean; user: string; lateEntry?: boolean }[];
}

export function MachinePage() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const { user } = useAuth();
  // ?date=YYYY-MM-DD: vergangenen Tag ansehen / nachtragen
  const [params, setParams] = useSearchParams();
  const qDate = params.get('date');
  const { data, error, reload } = useLoad<MachineDetail>(`/machines/${id}${qDate ? `?date=${qDate}` : ''}`, [i18n.language]);
  // Nur die Plan-ID merken: so kommen die Schritte nach einem Sprachwechsel neu vom Server
  const [activePlanId, setActivePlanId] = useState<number | null>(null);

  if (error) return <div className="alert error">{t('machineNotFound')}</div>;
  if (!data) return <Loading />;
  const m = data.machine;

  const active = activePlanId != null ? data.tasks.find((tk) => tk.planId === activePlanId) ?? null : null;
  const isPast = data.date < data.today;
  const setDate = (d: string) => setParams(d && d < data.today ? { date: d } : {}, { replace: true });
  const shiftDay = (n: number) => {
    const d = new Date(data.date + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    setDate(d.toISOString().slice(0, 10));
  };
  const daysBack = Math.round((Date.parse(data.today) - Date.parse(data.date)) / 86400000);
  const canLate = !isPast || data.lateEntryMaxDays === null || daysBack <= data.lateEntryMaxDays;

  if (active) {
    return (
      <CleaningFlow
        machine={m}
        task={active}
        lateDate={isPast ? data.date : null}
        onCancel={() => setActivePlanId(null)}
        onDone={() => {
          setActivePlanId(null);
          reload();
        }}
      />
    );
  }

  return (
    <>
      <Link to="/" className="btn ghost small">
        ← {t('back')}
      </Link>
      <div className="card">
        {m.photoUrl && <img src={m.photoUrl} alt={m.name} className="machine-hero" />}
        <div className="row between mt">
          <div className="row">
            <span className="num-chip">{m.number}</span>
            <h1 style={{ margin: 0 }}>{m.name}</h1>
          </div>
          <StatusBadge status={m.status} />
        </div>
        <dl className="specs mt">
          {m.model && (
            <>
              <dt>{t('model')}</dt>
              <dd>{m.model}</dd>
            </>
          )}
          {m.serialNumber && (
            <>
              <dt>{t('serialNumber')}</dt>
              <dd>{m.serialNumber}</dd>
            </>
          )}
          {m.manufacturer && (
            <>
              <dt>{t('manufacturer')}</dt>
              <dd>{m.manufacturer}</dd>
            </>
          )}
          {m.location && (
            <>
              <dt>{t('location')}</dt>
              <dd>{m.location}</dd>
            </>
          )}
        </dl>
        {user?.role === 'ADMIN' && (
          <Link to={`/admin/machines/${m.id}`} className="btn secondary small mt">
            ⚙ {t('edit')}
          </Link>
        )}
      </div>

      <div className="row between" style={{ marginTop: 18 }}>
        <h2 style={{ margin: 0 }}>
          {isPast ? t('pastDay') : t('today')} · <span style={{ textTransform: 'capitalize' }}>{formatDate(data.date, i18n.language)}</span>
        </h2>
      </div>
      <div className="row" style={{ gap: 6, margin: '8px 0 12px' }}>
        <button className="btn ghost small" onClick={() => shiftDay(-1)} aria-label="‹">‹</button>
        <input type="date" value={data.date} max={data.today} onChange={(e) => setDate(e.target.value)} style={{ width: 'auto' }} />
        <button className="btn ghost small" onClick={() => shiftDay(1)} disabled={!isPast} aria-label="›">›</button>
        {isPast && (
          <button className="btn secondary small" onClick={() => setDate('')}>
            {t('backToToday')}
          </button>
        )}
      </div>
      {data.tasks.length === 0 && <div className="card muted">{t('notScheduledToday')}</div>}
      {data.tasks.map((tk) => (
        <div key={tk.planId} className={`card ${tk.done ? 'accent' : tk.notRequired ? '' : 'warn'}`}>
          <div className="row between">
            <strong>{tk.planName}</strong>
            {tk.strict && <span className="badge blue">⭐ {t('strictDay')}</span>}
          </div>
          <p className="muted small">{t('stepsDone', { done: tk.done ? tk.steps.length : 0, total: tk.steps.length })}</p>
          {tk.done ? (
            <div className="row between">
              <span>
                <span className="badge">✓ {tk.done.lateEntry ? tk.done.by : t('doneBy', { name: tk.done.by, time: tk.done.time })}</span>{' '}
                {tk.done.lateEntry && (
                  <span className="badge yellow">
                    ✍ {t('lateEntry')} {tk.done.signedAt ? formatDateTime(tk.done.signedAt, i18n.language) : ''}
                  </span>
                )}
              </span>
              {(user?.role === 'ADMIN' || tk.done.userId === user?.id) && (
                <Link to={`/record/${tk.done.recordId}`} className="small">
                  →
                </Link>
              )}
            </div>
          ) : isPast && !tk.notRequired ? (
            <>
              <span className="badge red">✕ {t('notDone')}</span>
              {canLate ? (
                <button className="btn secondary block mt" onClick={() => setActivePlanId(tk.planId)}>
                  ✍ {t('signLater')}
                </button>
              ) : (
                <p className="small muted">{t('lateTooOld', { days: data.lateEntryMaxDays })}</p>
              )}
            </>
          ) : tk.notRequired ? (
            <div className="row between">
              <span className="badge grey">⏸️ {skipText(t, tk.notRequired)} – {t('noCleaningRequired')}</span>
              <button className="btn ghost small" onClick={() => setActivePlanId(tk.planId)}>
                🧽 {t('cleanAnyway')}
              </button>
            </div>
          ) : (
            <button className="btn block big" onClick={() => setActivePlanId(tk.planId)}>
              🧽 {t('startCleaning')}
            </button>
          )}
        </div>
      ))}
      {data.tasks.length > 0 && !isPast && (
        <IdleToday machineId={m.id} hasPending={data.tasks.some((tk) => !tk.done && !tk.notRequired)} onChange={reload} />
      )}

      <MoldList molds={data.molds ?? []} />
      {m.tempMonitoring && <TemperaturePanel machineId={data.machine.id} />}

      {data.openIncidents.length > 0 && (
        <>
          <h2 className="mt">⚠ {t('openIncidents')}</h2>
          {data.openIncidents.map((inc) => (
            <div key={inc.id} className="card danger row" style={{ alignItems: 'flex-start' }}>
              <a href={inc.photoUrl} target="_blank" rel="noreferrer">
                <img src={inc.photoUrl} alt="" style={{ width: 70, height: 70, objectFit: 'cover', borderRadius: 8 }} />
              </a>
              <div style={{ flex: 1 }}>
                <span className={`badge ${inc.severity === 'HIGH' ? 'red' : 'yellow'}`}>{t(inc.severity)}</span>
                <p style={{ margin: '6px 0' }}>{inc.description}</p>
                <span className="muted small">
                  {inc.user?.fullName} · {formatDateTime(inc.createdAt, i18n.language)}
                </span>
              </div>
            </div>
          ))}
        </>
      )}

      <h2 className="mt">{t('recentCleanings')}</h2>
      {data.recentRecords.length === 0 ? (
        <p className="muted">{t('noRecords')}</p>
      ) : (
        <div className="card table-wrap">
          <table>
            <tbody>
              {data.recentRecords.map((r) => (
                <tr key={r.id}>
                  <td>{r.lateEntry ? formatDate(r.date, i18n.language) : formatDateTime(r.completedAt, i18n.language)}</td>
                  <td>{r.user}</td>
                  <td>
                    <StatusBadge status={r.status} /> {r.wasStrict && '⭐'} {r.lateEntry && <span className="badge yellow">✍ {t('lateEntry')}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {data.maintenance.length > 0 && (
        <>
          <h2 className="mt">{t('maintenanceHistory')}</h2>
          <div className="card table-wrap">
            <table>
              <tbody>
                {data.maintenance.map((l) => (
                  <tr key={l.id}>
                    <td>{formatDate(l.date, i18n.language)}</td>
                    <td>
                      <span className="badge yellow">{t(l.type)}</span>
                    </td>
                    <td>{l.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}

function CleaningFlow({
  machine,
  task,
  lateDate,
  onCancel,
  onDone,
}: {
  machine: Machine;
  task: Task;
  lateDate: string | null;
  onCancel: () => void;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const errText = useErrorText();
  const [startedAt] = useState(() => new Date().toISOString());
  const [checked, setChecked] = useState<Record<number, boolean>>({});
  const [comment, setComment] = useState('');
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [showIncident, setShowIncident] = useState(false);
  const [signature, setSignature] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [lateReason, setLateReason] = useState('');
  const { i18n } = useTranslation();

  const doneCount = task.steps.filter((s) => checked[s.id]).length;
  const allChecked = doneCount === task.steps.length;

  const submit = async () => {
    setError('');
    if (!allChecked && !comment.trim() && incidents.length === 0) return setError(t('needCommentForUnchecked'));
    if (lateDate && lateReason.trim().length < 5) return setError(t('errors.LATE_REASON_REQUIRED'));
    if (!signature) return setError(t('errors.SIGNATURE_REQUIRED'));
    setBusy(true);
    try {
      await api.post('/records', {
        machineId: machine.id,
        planId: task.planId,
        startedAt,
        steps: task.steps.map((s) => ({ stepId: s.id, checked: !!checked[s.id] })),
        comment,
        signature,
        incidentIds: incidents.map((i) => i.id),
        ...(lateDate ? { date: lateDate, lateReason: lateReason.trim() } : {}),
      });
      toast('✅ ' + t('cleaningSaved'));
      onDone();
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button className="btn ghost small" onClick={onCancel}>
        ← {t('cancel')}
      </button>
      <div className="row" style={{ margin: '6px 0 10px' }}>
        <span className="num-chip">{machine.number}</span>
        <h1 style={{ margin: 0 }}>{machine.name}</h1>
      </div>
      {lateDate && (
        <div className="alert error">
          ✍ {t('lateEntryBanner', { date: formatDate(lateDate, i18n.language) })}
        </div>
      )}
      {task.strict && <div className="alert info">⭐ {t('strictInfo')}</div>}

      <div className="row between">
        <h2 style={{ margin: 0 }}>{t('checklist')}</h2>
        <span className="muted small">{t('stepsDone', { done: doneCount, total: task.steps.length })}</span>
      </div>
      <div className="progress" style={{ margin: '8px 0 12px' }}>
        <div style={{ width: `${(doneCount / task.steps.length) * 100}%` }} />
      </div>
      {task.steps.map((s, i) => (
        <div
          key={s.id}
          role="checkbox"
          aria-checked={!!checked[s.id]}
          tabIndex={0}
          className={`step ${checked[s.id] ? 'checked' : ''} ${s.onlyStrictDays ? 'strict' : ''}`}
          onClick={() => setChecked({ ...checked, [s.id]: !checked[s.id] })}
          onKeyDown={(e) => e.key === ' ' && (e.preventDefault(), setChecked({ ...checked, [s.id]: !checked[s.id] }))}
        >
          <span className="box">{checked[s.id] ? '✓' : ''}</span>
          <div style={{ flex: 1 }}>
            <span className="muted small">{i + 1}. </span>
            {s.text}
            {s.onlyStrictDays && (
              <>
                {' '}
                <span className="badge blue">⭐ {t('extraStep')}</span>
              </>
            )}
          </div>
        </div>
      ))}

      <h2 className="mt">{t('incidents')}</h2>
      {incidents.map((inc) => (
        <div key={inc.id} className="card danger row">
          <img src={inc.photoUrl} alt="" style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 8 }} />
          <div>
            <span className="badge red">{t(inc.severity)}</span> {inc.description}
          </div>
        </div>
      ))}
      <button className="btn yellow block" onClick={() => setShowIncident(true)}>
        ⚠ {t('reportIncident')}
      </button>

      <label className="field mt">
        <span>{t('comment')}</span>
        <textarea placeholder={t('commentPlaceholder')} value={comment} onChange={(e) => setComment(e.target.value)} />
      </label>

      {lateDate && (
        <label className="field">
          <span>{t('lateReasonLabel')} *</span>
          <textarea value={lateReason} onChange={(e) => setLateReason(e.target.value)} placeholder={t('lateReasonPlaceholder')} />
        </label>
      )}

      <h2>✍ {t('signature')}</h2>
      <SignaturePad onChange={setSignature} />

      {error && <div className="alert error mt">{error}</div>}
      <button className="btn block big mt" onClick={submit} disabled={busy}>
        ✅ {t('submit')}
      </button>

      {showIncident && (
        <Modal title={t('reportIncident')} onClose={() => setShowIncident(false)}>
          <IncidentForm
            machineId={machine.id}
            onCancel={() => setShowIncident(false)}
            onSaved={(inc) => {
              setIncidents([...incidents, inc]);
              setShowIncident(false);
              toast(t('incidentAdded'));
            }}
          />
        </Modal>
      )}
    </>
  );
}

// ---------- Mis limpiezas ----------
interface RecordRow {
  id: number;
  date: string;
  completedAt: string;
  status: string;
  wasStrict: boolean;
  machine: { number: number; name: string };
  _count: { incidents: number };
}

export function MyRecordsPage() {
  const { t, i18n } = useTranslation();
  const { data } = useLoad<RecordRow[]>('/records/mine');
  if (!data) return <Loading />;
  return (
    <>
      <h1>{t('myCleanings')}</h1>
      {data.length === 0 && <p className="muted">{t('noRecords')}</p>}
      {data.map((r) => (
        <Link key={r.id} to={`/record/${r.id}`} className="card machine-card">
          <span className="num-chip">{r.machine.number}</span>
          <div style={{ flex: 1 }}>
            <strong>{r.machine.name}</strong>
            <div className="muted small">{formatDateTime(r.completedAt, i18n.language)}</div>
          </div>
          <div className="row" style={{ gap: 4 }}>
            {r.wasStrict && <span className="badge blue">⭐</span>}
            {r._count.incidents > 0 && <span className="badge red">⚠ {r._count.incidents}</span>}
            <StatusBadge status={r.status} />
          </div>
        </Link>
      ))}
    </>
  );
}

interface RecordDetail {
  id: number;
  date: string;
  completedAt: string;
  status: string;
  wasStrict: boolean;
  comment: string | null;
  signature: string;
  machine: Machine;
  user: { fullName: string };
  plan: { name: string } | null;
  steps: { id: number; text: string; checked: boolean }[];
  incidents: Incident[];
  lateEntry?: boolean;
  lateReason?: string | null;
}

export function RecordPage() {
  const { id } = useParams();
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { data } = useLoad<RecordDetail>(`/records/${id}`, [i18n.language]);
  const { user } = useAuth();
  const toast = useToast();
  const errText = useErrorText();
  const [reason, setReason] = useState('');
  const [delError, setDelError] = useState('');
  const [deleting, setDeleting] = useState(false);
  if (!data) return <Loading />;

  const deleteRecord = async () => {
    setDelError('');
    if (reason.trim().length < 5) return setDelError(t('errors.REASON_REQUIRED'));
    if (!confirm(t('confirmDeleteRecord'))) return;
    setDeleting(true);
    try {
      await api.del(`/records/${data.id}`, { reason: reason.trim() });
      toast(t('recordDeleted'));
      navigate(-1);
    } catch (err) {
      setDelError(errText(err));
      setDeleting(false);
    }
  };
  return (
    <>
      <button className="btn ghost small" onClick={() => navigate(-1)}>
        ← {t('back')}
      </button>
      <div className="card accent">
        <div className="row between">
          <div className="row">
            <span className="num-chip">{data.machine.number}</span>
            <h1 style={{ margin: 0 }}>{data.machine.name}</h1>
          </div>
          <StatusBadge status={data.status} />
        </div>
        {data.lateEntry && (
          <div className="alert error mt small">
            ✍ {t('lateEntry')}: {t('lateEntryInfo', { signed: formatDateTime(data.completedAt, i18n.language) })}
            <br />
            {t('lateReasonLabel')}: {data.lateReason}
          </div>
        )}
        <dl className="specs mt">
          <dt>{t('cleaningDay')}</dt>
          <dd style={{ textTransform: 'capitalize' }}>{formatDate(data.date, i18n.language)}</dd>
          <dt>{t('signedAt')}</dt>
          <dd>{formatDateTime(data.completedAt, i18n.language)}</dd>
          <dt>{t('worker')}</dt>
          <dd>{data.user.fullName}</dd>
          <dt>{t('plan')}</dt>
          <dd>
            {data.plan?.name ?? '—'} {data.wasStrict && <span className="badge blue">⭐ {t('strictDay')}</span>}
          </dd>
        </dl>
      </div>
      <h2>{t('checklist')}</h2>
      {data.steps.map((s) => (
        <div key={s.id} className={`step ${s.checked ? 'checked' : ''}`} style={{ cursor: 'default' }}>
          <span className="box" style={s.checked ? undefined : { borderColor: 'var(--red)', color: 'var(--red)' }}>
            {s.checked ? '✓' : '✕'}
          </span>
          <div>{s.text}</div>
        </div>
      ))}
      {data.comment && (
        <div className="card">
          <strong>{t('comment')}:</strong> {data.comment}
        </div>
      )}
      {data.incidents.map((inc) => (
        <div key={inc.id} className="card danger row">
          <img src={inc.photoUrl} alt="" style={{ width: 70, height: 70, objectFit: 'cover', borderRadius: 8 }} />
          <div>
            <span className="badge red">{t(inc.severity)}</span> {inc.description}
          </div>
        </div>
      ))}
      <div className="card">
        <strong>{t('signature')}</strong>
        <img src={data.signature} alt={t('signature')} style={{ display: 'block', maxWidth: 300, marginTop: 6 }} />
      </div>
      {user?.role === 'ADMIN' && (
        <div className="card danger">
          <strong>{t('deleteRecord')}</strong>
          <p className="small">{t('deleteRecordHint')}</p>
          <label>
            {t('deleteReason')}
            <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={500} />
          </label>
          {delError && <div className="alert error">{delError}</div>}
          <button className="btn danger mt" disabled={deleting} onClick={deleteRecord}>
            🗑 {t('deleteRecord')}
          </button>
        </div>
      )}
    </>
  );
}

// ---------- Perfil ----------
export function ProfilePage() {
  const { t, i18n } = useTranslation();
  const { user, setUser, logout } = useAuth();
  const toast = useToast();
  const errText = useErrorText();
  const navigate = useNavigate();
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '' });
  const [error, setError] = useState('');

  const changeLang = async (language: string) => {
    i18n.changeLanguage(language);
    setUser(await api.patch<User>('/auth/me', { language }));
  };

  const changePw = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    try {
      await api.patch('/auth/me', pw);
      setPw({ currentPassword: '', newPassword: '' });
      toast(t('saved'));
    } catch (err) {
      setError(errText(err));
    }
  };

  return (
    <>
      <h1>{t('profile')}</h1>
      <div className="card accent">
        <dl className="specs">
          <dt>{t('fullName')}</dt>
          <dd>{user!.fullName}</dd>
          <dt>{t('username')}</dt>
          <dd>{user!.username}</dd>
          <dt>{t('gmail')}</dt>
          <dd>{user!.email}</dd>
          <dt>{t('role')}</dt>
          <dd>{t(user!.role)}</dd>
        </dl>
      </div>
      <div className="card">
        <h3>{t('language')}</h3>
        <div className="grid2">
          {LANGUAGES.map((l) => (
            <button key={l.code} className={`btn ${i18n.language === l.code ? '' : 'secondary'}`} onClick={() => changeLang(l.code)}>
              {l.flag} {l.label}
            </button>
          ))}
        </div>
      </div>
      <form className="card" onSubmit={changePw}>
        <h3>{t('changePassword')}</h3>
        {error && <div className="alert error">{error}</div>}
        <label className="field">
          <span>{t('currentPassword')}</span>
          <input type="password" autoComplete="current-password" required value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} />
        </label>
        <label className="field">
          <span>
            {t('newPassword')} <small>· {t('passwordHint')}</small>
          </span>
          <input type="password" autoComplete="new-password" required minLength={8} value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} />
        </label>
        <button className="btn">{t('save')}</button>
      </form>
      <button
        className="btn danger block"
        onClick={async () => {
          await logout();
          navigate('/login');
        }}
      >
        {t('logout')}
      </button>
    </>
  );
}
