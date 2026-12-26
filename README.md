# reserveme

A small web app for sharing bathrooms at home. See if one is free, get in line, or reserve a time.

## How it works

- Create a household to get a key and a link. The page address always includes the key (`.../#XXXX-XXXX-XXXX`), so sharing it lets someone straight in. Anyone with either can use and change everything in that household, and they can't be recovered if everyone loses them.
- **Line:** pick how long you need. If the room is free you go straight in. When it's your turn you have 2 minutes to go in, or you're skipped.
- **In use:** add time if you need it. Two minutes past your time you're signed out.
- **Reservations:** 15 minutes to 1 hour, up to 7 days ahead. Check in within 2 minutes or the time is released. If the room is still in use, the 2 minutes start when it's free.
- **Door:** Private, Knock first, or Come in, for each visit.
- **Knock:** tap to knock on a bathroom in use. If the person inside has the app open they hear it and can answer "Come in" or "Just a minute".

## Set up

1. In the Supabase SQL editor, paste all of [`supabase/setup.sql`](supabase/setup.sql) and run it. It is safe to run again after updates.
2. In this repository's settings, add two Actions **repository variables**: `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`. Both are public values. Never use an `sb_secret_` key.
3. In **Settings → Pages**, set the source to **GitHub Actions**.
4. Push to `main`. The workflow runs the tests, then deploys.

## Develop

```sh
npm install
npm run dev:local   # the app with a temporary in-memory database
npm test            # database rules and access checks
npm run build
```

To run against a real project, copy `.env.example` to `.env.local` and use `npm run dev`.

## Design

The site is static (Vite and TypeScript). All rules live in the database, in `supabase/setup.sql`:

- Tables are in a schema the web API doesn't expose. The browser can only call three functions, each of which checks the household key. Only a hash of the key is stored.
- Timeouts are worked out from timestamps whenever someone looks, so nothing needs to run in the background.
- Open pages ask for changes every 3 seconds.
