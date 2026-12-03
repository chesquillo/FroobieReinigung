import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

// Google wird simuliert: "good-token-…" ist gültig, alles andere nicht
vi.mock('../src/google.js', () => ({
  GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
  verifyGoogleIdToken: async (t: string) =>
    t.startsWith('good-token-') ? { sub: t, email: `${t.slice(11)}@gmail.com`, name: 'Lena Google' } : null,
}));

const { buildApp } = await import('../src/app.js');
const { prisma } = await import('../src/lib.js');
let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('Anmeldung mit Google', () => {
  it('exposes the client id', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/config' });
    expect(res.json().googleClientId).toBe('test-client.apps.googleusercontent.com');
  });

  it('rejects an invalid token', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/google', payload: { credential: 'bad-token-xxxxxxxxxxxxxxxxxxxx' } });
    expect(res.statusCode).toBe(401);
  });

  it('creates a worker account on first login and reuses it afterwards', async () => {
    const first = await app.inject({ method: 'POST', url: '/api/auth/google', payload: { credential: 'good-token-lena.google', language: 'es' } });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ email: 'lena.google@gmail.com', role: 'WORKER', fullName: 'Lena Google', language: 'es' });
    expect(first.headers['set-cookie']).toBeTruthy();
    const again = await app.inject({ method: 'POST', url: '/api/auth/google', payload: { credential: 'good-token-lena.google' } });
    expect(again.json().id).toBe(first.json().id);
    expect(await prisma.user.count({ where: { email: 'lena.google@gmail.com' } })).toBe(1);
  });

  it('logs into an existing password account with the same e-mail', async () => {
    await prisma.user.create({ data: { username: 'max.muster', email: 'max.muster@gmail.com', fullName: 'Max Muster', passwordHash: 'x' } });
    const res = await app.inject({ method: 'POST', url: '/api/auth/google', payload: { credential: 'good-token-max.muster' } });
    expect(res.json().username).toBe('max.muster');
  });

  it('blocks disabled accounts', async () => {
    await prisma.user.update({ where: { email: 'max.muster@gmail.com' }, data: { active: false } });
    const res = await app.inject({ method: 'POST', url: '/api/auth/google', payload: { credential: 'good-token-max.muster' } });
    expect(res.statusCode).toBe(403);
  });
});
