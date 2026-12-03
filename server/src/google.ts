/**
 * Anmeldung mit Google ("Sign in with Google").
 * Der Browser erhält von Google ein ID-Token; der Server prüft es bei Google
 * (Signatur, Ablauf, Empfänger = unsere Client-ID, bestätigte E-Mail).
 * Aktiv nur, wenn GOOGLE_CLIENT_ID gesetzt ist (Render → Environment).
 */
export const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID ?? '').trim();

export interface GoogleProfile {
  sub: string;
  email: string;
  name: string;
}

export async function verifyGoogleIdToken(idToken: string): Promise<GoogleProfile | null> {
  if (!GOOGLE_CLIENT_ID || !idToken) return null;
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(idToken)}`);
  if (!res.ok) return null;
  const t = (await res.json()) as Record<string, string>;
  const issOk = t.iss === 'accounts.google.com' || t.iss === 'https://accounts.google.com';
  const notExpired = Number(t.exp) * 1000 > Date.now();
  const verified = t.email_verified === 'true' || (t.email_verified as unknown) === true;
  if (t.aud !== GOOGLE_CLIENT_ID || !issOk || !notExpired || !verified || !t.email || !t.sub) return null;
  return { sub: t.sub, email: t.email.toLowerCase(), name: t.name || t.email.split('@')[0] };
}
