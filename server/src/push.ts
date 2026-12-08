// Web Push: Benachrichtigungen direkt aufs Handy (ohne Drittanbieter-Konto, kostenlos).
// Die VAPID-Schlüssel werden beim ersten Gebrauch erzeugt und in der Datenbank gespeichert.
import webpush from 'web-push';
import { config, prisma } from './lib.js';

let keys: { publicKey: string; privateKey: string } | null = null;

export async function vapidKeys() {
  if (keys) return keys;
  const row = await prisma.appSetting.findUnique({ where: { key: 'vapid' } });
  if (row) keys = JSON.parse(row.value);
  else {
    const k = webpush.generateVAPIDKeys();
    // bei gleichzeitigem Erzeugen gewinnt der erste Eintrag
    await prisma.appSetting.upsert({ where: { key: 'vapid' }, create: { key: 'vapid', value: JSON.stringify(k) }, update: {} });
    keys = JSON.parse((await prisma.appSetting.findUniqueOrThrow({ where: { key: 'vapid' } })).value);
  }
  const subject = config.publicUrl.startsWith('https://') ? config.publicUrl : 'mailto:admin@froobie.local';
  webpush.setVapidDetails(subject, keys!.publicKey, keys!.privateKey);
  return keys!;
}

export interface PushMessage {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

/** An alle Geräte senden (optional nur bestimmte Benutzer); abgelaufene Abos werden entfernt */
export async function sendPush(msg: PushMessage, userIds?: number[]) {
  await vapidKeys();
  const subs = await prisma.pushSubscription.findMany({
    where: { ...(userIds ? { userId: { in: userIds } } : {}), user: { active: true } },
  });
  let sent = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(msg),
        { TTL: 6 * 3600, urgency: 'high' },
      );
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await prisma.pushSubscription.delete({ where: { id: s.id } }).catch(() => undefined);
    }
  }
  return { sent, devices: subs.length };
}
