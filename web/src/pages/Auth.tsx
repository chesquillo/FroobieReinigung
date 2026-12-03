import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api, type User } from '../api';
import { LangSwitcher, useAuth, useErrorText } from '../components';

function useNext() {
  const [params] = useSearchParams();
  const next = params.get('next');
  return next && next.startsWith('/') && !next.startsWith('//') ? next : '/';
}

function AuthShell({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 8 }}>
          <LangSwitcher />
        </div>
        <img src="/logo.jpg" alt="Froobie – Taste the honesty" className="auth-logo" />
        <p className="center" style={{ fontWeight: 800, color: 'var(--green-700)', marginTop: 0 }}>
          {t('appTagline')}
        </p>
        <div className="card accent">{children}</div>
        <p className="center small muted mt">
          <a href="/datenschutz.html" target="_blank" rel="noreferrer">{t('privacy')}</a>
        </p>
      </div>
    </div>
  );
}


// ---------- Anmelden mit Google (nur sichtbar, wenn GOOGLE_CLIENT_ID auf dem Server gesetzt ist) ----------
type GoogleId = {
  accounts: { id: {
    initialize: (o: { client_id: string; callback: (r: { credential: string }) => void }) => void;
    renderButton: (el: HTMLElement, o: Record<string, unknown>) => void;
  } };
};
declare global {
  interface Window { google?: GoogleId }
}
let gsiPromise: Promise<void> | null = null;
function loadGsi() {
  gsiPromise ??= new Promise((resolve, reject) => {
    const sc = document.createElement('script');
    sc.src = 'https://accounts.google.com/gsi/client';
    sc.async = true;
    sc.onload = () => resolve();
    sc.onerror = () => { gsiPromise = null; reject(new Error('gsi')); };
    document.head.appendChild(sc);
  });
  return gsiPromise;
}

function GoogleButton({ onError }: { onError: (msg: string) => void }) {
  const { t, i18n } = useTranslation();
  const { setUser } = useAuth();
  const next = useNext();
  const navigate = useNavigate();
  const errText = useErrorText();
  const box = useRef<HTMLDivElement>(null);
  const [clientId, setClientId] = useState<string | null>(null);

  useEffect(() => {
    api.get<{ googleClientId: string | null }>('/auth/config').then((c) => setClientId(c.googleClientId)).catch(() => {});
  }, []);

  useEffect(() => {
    if (!clientId || !box.current) return;
    let alive = true;
    loadGsi()
      .then(() => {
        if (!alive || !box.current || !window.google) return;
        window.google.accounts.id.initialize({
          client_id: clientId,
          callback: async ({ credential }) => {
            try {
              setUser(await api.post<User>('/auth/google', { credential, language: i18n.language }));
              navigate(next, { replace: true });
            } catch (err) {
              onError(errText(err));
            }
          },
        });
        box.current.innerHTML = '';
        window.google.accounts.id.renderButton(box.current, {
          theme: 'outline', size: 'large', shape: 'pill', text: 'continue_with',
          locale: i18n.language, width: Math.min(360, box.current.clientWidth || 320),
        });
      })
      .catch(() => {});
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId, i18n.language]);

  if (!clientId) return null;
  return (
    <>
      <div className="or-divider"><span>{t('or')}</span></div>
      <div ref={box} className="google-btn" />
    </>
  );
}

export function LoginPage() {
  const { t } = useTranslation();
  const { user, setUser } = useAuth();
  const next = useNext();
  const navigate = useNavigate();
  const errText = useErrorText();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (user) return <Navigate to={next} replace />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      setUser(await api.post<User>('/auth/login', { username, password }));
      navigate(next, { replace: true });
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell>
      <h1>{t('login')}</h1>
      {next.startsWith('/m/') && <div className="alert info">📱 {t('scanHint')}</div>}
      {error && <div className="alert error">{error}</div>}
      <form onSubmit={submit}>
        <label className="field">
          <span>{t('usernameOrEmail')}</span>
          <input autoComplete="username" autoCapitalize="none" required value={username} onChange={(e) => setUsername(e.target.value)} />
        </label>
        <label className="field">
          <span>{t('password')}</span>
          <input type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button className="btn block big" disabled={busy}>
          {t('login')}
        </button>
      </form>
      <GoogleButton onError={setError} />
      <p className="center small mt">
        {t('noAccount')} <Link to={`/register?next=${encodeURIComponent(next)}`}>{t('register')}</Link>
      </p>
    </AuthShell>
  );
}

export function RegisterPage() {
  const { t, i18n } = useTranslation();
  const { user, setUser } = useAuth();
  const next = useNext();
  const navigate = useNavigate();
  const errText = useErrorText();
  const [form, setForm] = useState({ username: '', fullName: '', email: '', password: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  if (user) return <Navigate to={next} replace />;
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [k]: e.target.value });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      setUser(await api.post<User>('/auth/register', { ...form, language: i18n.language }));
      navigate(next, { replace: true });
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthShell>
      <h1>{t('createAccount')}</h1>
      {error && <div className="alert error">{error}</div>}
      <form onSubmit={submit}>
        <label className="field">
          <span>{t('fullName')}</span>
          <input autoComplete="name" required minLength={2} value={form.fullName} onChange={set('fullName')} />
        </label>
        <label className="field">
          <span>
            {t('username')} <small>· {t('usernameHint')}</small>
          </span>
          <input autoComplete="username" autoCapitalize="none" required pattern="[A-Za-z0-9._\-]{3,30}" value={form.username} onChange={set('username')} />
        </label>
        <label className="field">
          <span>{t('gmail')}</span>
          <input type="email" autoComplete="email" placeholder="name@gmail.com" required pattern=".+@(gmail|googlemail)\.com" value={form.email} onChange={set('email')} />
        </label>
        <label className="field">
          <span>
            {t('password')} <small>· {t('passwordHint')}</small>
          </span>
          <input type="password" autoComplete="new-password" required minLength={8} value={form.password} onChange={set('password')} />
        </label>
        <button className="btn block big" disabled={busy}>
          {t('register')}
        </button>
      </form>
      <GoogleButton onError={setError} />
      <p className="center small mt">
        {t('haveAccount')} <Link to={`/login?next=${encodeURIComponent(next)}`}>{t('login')}</Link>
      </p>
    </AuthShell>
  );
}
