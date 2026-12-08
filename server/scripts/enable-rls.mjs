// Supabase-Sicherheit: Row-Level Security (RLS) für alle Tabellen im Schema „public“ einschalten
// und den öffentlichen Rollen (anon/authenticated der Supabase Data API) alle Rechte entziehen.
// Die App selbst verbindet sich als Tabelleneigentümer (postgres) direkt mit der Datenbank –
// der Eigentümer umgeht RLS, die App funktioniert also unverändert. Wird bei jedem Start ausgeführt,
// damit auch neue Tabellen sofort geschützt sind. Sicherheitsnetz: sieht die App nach dem Einschalten
// weniger Zeilen als vorher, wird RLS für diese Tabelle sofort wieder ausgeschaltet.
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();
const q = (s) => `"${String(s).replace(/"/g, '""')}"`;

try {
  const [{ me }] = await prisma.$queryRawUnsafe('select current_user as me');
  const tables = await prisma.$queryRawUnsafe(`
    select c.relname as name, pg_get_userbyid(c.relowner) as owner, c.relrowsecurity as rls
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p')`);
  const roles = (await prisma.$queryRawUnsafe(`select rolname from pg_roles where rolname in ('anon', 'authenticated')`)).map((r) => r.rolname);
  let enabled = 0;
  for (const t of tables) {
    const name = `public.${q(t.name)}`;
    if (t.owner !== me) {
      console.log(`[rls] übersprungen (Eigentümer ${t.owner}, nicht ${me}): ${t.name}`);
      continue;
    }
    for (const r of roles) await prisma.$executeRawUnsafe(`revoke all on table ${name} from ${q(r)}`);
    if (t.rls) continue;
    const [{ n: before }] = await prisma.$queryRawUnsafe(`select count(*)::int as n from ${name}`);
    await prisma.$executeRawUnsafe(`alter table ${name} enable row level security`);
    const [{ n: after }] = await prisma.$queryRawUnsafe(`select count(*)::int as n from ${name}`);
    if (after < before) {
      await prisma.$executeRawUnsafe(`alter table ${name} disable row level security`);
      console.log(`[rls] ZURÜCKGENOMMEN (App sähe weniger Zeilen): ${t.name}`);
      continue;
    }
    enabled++;
  }
  console.log(`[rls] Tabellen: ${tables.length}, neu geschützt: ${enabled}, Rollen entzogen: ${roles.join(', ') || '–'}`);
} catch (e) {
  // Start der App nie blockieren
  console.error('[rls] Fehler (App startet trotzdem):', e.message);
} finally {
  await prisma.$disconnect();
}
