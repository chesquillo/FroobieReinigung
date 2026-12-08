// Push-Benachrichtigungen auf diesem Gerät ein-/ausschalten
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import { useErrorText, useToast } from './components';

function b64ToUint8(b64: string) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIos = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;

export function PushToggle() {
  const { t } = useTranslation();
  const toast = useToast();
  const errText = useErrorText();
  const [sub, setSub] = useState<PushSubscription | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!supported()) return setSub(null);
    navigator.serviceWorker.ready.then((r) => r.pushManager.getSubscription()).then(setSub).catch(() => setSub(null));
  }, []);

  if (!supported()) {
    return (
      <div className="card small">
        🔔 {isIos() && !standalone() ? t('pushIosHint') : t('pushUnsupported')}
      </div>
    );
  }
  if (sub === undefined) return null;

  const enable = async () => {
    setBusy(true);
    setError('');
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') throw new Error(t('pushDenied'));
      const { publicKey } = await api.get<{ publicKey: string }>('/push/public-key');
      const reg = await navigator.serviceWorker.ready;
      const s = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToUint8(publicKey) });
      await api.post('/push/subscribe', s.toJSON());
      setSub(s);
      toast(t('pushEnabled'));
    } catch (err) {
      setError(err instanceof DOMException ? `${t('pushDenied')} (${err.message})` : err instanceof Error && !('code' in err) ? err.message : errText(err));
    } finally {
      setBusy(false);
    }
  };
  const disable = async () => {
    if (!sub) return;
    setBusy(true);
    try {
      await api.post('/push/unsubscribe', { endpoint: sub.endpoint });
      await sub.unsubscribe();
      setSub(null);
    } finally {
      setBusy(false);
    }
  };
  const test = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await api.post<{ sent: number; devices: number }>('/push/test', {});
      toast(t('pushTestSent', { n: r.sent }));
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <strong>🔔 {t('pushTitle')}</strong>
      <p className="small muted">{t('pushHint')}</p>
      {error && <div className="alert error">{error}</div>}
      {sub ? (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <span className="badge">✓ {t('pushOn')}</span>
          <button className="btn small" disabled={busy} onClick={test}>
            {t('pushTest')}
          </button>
          <button className="btn small ghost" disabled={busy} onClick={disable}>
            {t('pushOff')}
          </button>
        </div>
      ) : (
        <button className="btn" disabled={busy} onClick={enable}>
          🔔 {t('pushEnable')}
        </button>
      )}
    </div>
  );
}
