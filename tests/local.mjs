// Runs the app with an in-memory database, so no Supabase project is needed.
// Usage: npm run dev:local   (data is gone when it stops)
// POST /__pass?minutes=5 moves the database clock forward.
import { createServer } from 'vite';
import { openDb } from './db.mjs';
import { newKeys } from '../supabase/functions/alerts/index.ts';

const params = { create_household: ['p_bathroom'], household_state: ['p_key'], household_action: ['p_key', 'p_action', 'p_args'] };
const { db, asAnon } = await openDb({ fakeClock: false });
// Shows "Alert me". Nothing is sent from here, because there is no push function running.
const keys = await newKeys();
await db.query('select app.alerts_setup(null, null, $1, $2)', [keys.publicKey, keys.privateKey]);
let ahead = 0, queue = Promise.resolve();
const oneAtATime = (run) => (queue = queue.then(run, run));

process.env.VITE_SUPABASE_URL = '/';
process.env.VITE_SUPABASE_PUBLISHABLE_KEY = 'local';
const server = await createServer({
  server: { port: Number(process.env.PORT ?? 5173) },
  plugins: [{
    name: 'local-database',
    configureServer: ({ middlewares }) => { middlewares.use(async (req, res, next) => {
      const url = new URL(req.url, 'http://local');
      const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (url.pathname === '/__pass') {
        ahead += Number(url.searchParams.get('minutes'));
        await oneAtATime(() => db.exec(`create or replace function app.clock() returns timestamptz language sql volatile
          set search_path = '' as $$ select clock_timestamp() + ${ahead} * interval '1 minute' $$`));
        return reply(200, { ahead });
      }
      const fn = url.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/)?.[1];
      if (!fn) return next();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), names = params[fn];
      try {
        const rows = await oneAtATime(() => asAnon(`select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`)}) r`, names.map((n) => body[n])));
        reply(200, rows[0].r);
      } catch (e) { reply(400, { code: e.code, message: e.message }); }
    }); },
  }],
});
await server.listen();
server.printUrls();
