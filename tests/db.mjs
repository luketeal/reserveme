// Runs supabase/setup.sql in an in-process Postgres with Supabase's web roles.
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';

export const setupSql = readFileSync(new URL('../supabase/setup.sql', import.meta.url), 'utf8');

export async function openDb({ fakeClock = true } = {}) {
  const db = await PGlite.create({ extensions: { btree_gist } });
  // Supabase projects may grant web roles everything by default; start from that worst case.
  await db.exec(`
    create role anon nologin; create role authenticated nologin; create role service_role nologin;
    grant usage on schema public to anon, authenticated;
    alter default privileges in schema public grant all on tables to anon, authenticated;
    alter default privileges in schema public grant execute on functions to anon, authenticated;`);
  await db.exec(setupSql);
  let now = Date.UTC(2026, 0, 5, 7, 0);
  const setClock = () => db.exec(`create or replace function app.clock() returns timestamptz
    language sql volatile set search_path = '' as $$ select to_timestamp(${now / 1000}) $$`);
  if (fakeClock) await setClock();

  const asAnon = async (sql, params) => {
    await db.exec('set role anon');
    try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
  };
  return {
    db, asAnon,
    asService: async (sql, params) => {
      await db.exec('set role service_role');
      try { return (await db.query(sql, params)).rows; } finally { await db.exec('reset role'); }
    },
    now: () => now,
    async pass(minutes) { now += minutes * 60000; await setClock(); },
    async nextDay() { now = Math.floor(now / 864e5) * 864e5 + 2 * 864e5 + 7 * 36e5; await setClock(); },
    rpc: {
      create: async (name) => (await asAnon('select public.create_household($1) r', [name]))[0].r,
      state: async (key) => (await asAnon('select public.household_state($1) r', [key]))[0].r,
      act: async (key, action, args) =>
        (await asAnon('select public.household_action($1, $2, $3) r', [key, action, args]))[0].r,
    },
  };
}
