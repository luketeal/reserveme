import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createDecipheriv, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { openDb, setupSql } from './db.mjs';
import { encrypt, handler } from '../supabase/functions/alerts/index.ts';

const MIN = 60000, PUSH = 'https://fcm.googleapis.com/fcm/send/';
const b64 = (b) => Buffer.from(b).toString('base64url');
let d, key, bath, calls, run, pushes, answer;

/** A stand-in phone that decrypts with Node's own crypto, not the code under test. */
function phone(name) {
  const ecdh = createECDH('prime256v1'), auth = randomBytes(16);
  ecdh.generateKeys();
  return {
    device: { endpoint: PUSH + name, p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) },
    read(body) {
      const buf = Buffer.from(body), salt = buf.subarray(0, 16), len = buf[20], sender = buf.subarray(21, 21 + len), sealed = buf.subarray(21 + len);
      const prk = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(sender), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), sender]), 32));
      const k = Buffer.from(hkdfSync('sha256', prk, salt, 'Content-Encoding: aes128gcm\0', 16)), iv = Buffer.from(hkdfSync('sha256', prk, salt, 'Content-Encoding: nonce\0', 12));
      const c = createDecipheriv('aes-128-gcm', k, iv);
      c.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([c.update(sealed.subarray(0, -16)), c.final()]);
      assert.equal(plain.at(-1), 2);
      return JSON.parse(plain.subarray(0, -1));
    },
  };
}

before(async () => {
  d = await openDb();
  // Record outgoing requests the way pg_net would make them.
  await d.db.exec(`create schema net; create table net.calls (url text, headers jsonb);
    create function net.http_post(url text, body jsonb, params jsonb, headers jsonb, timeout_milliseconds int) returns bigint
    language sql security definer as $$ insert into net.calls values (url, headers); select 1::bigint $$;`);
  const env = { SUPABASE_URL: 'https://proj.supabase.co', SUPABASE_SECRET_KEYS: '{"default":"sb_secret_test"}', SUPABASE_PUBLISHABLE_KEYS: '{"default":"sb_publishable_test"}' };
  run = handler((n) => env[n], async (url, init) => {
    const rpc = String(url).match(/^https:\/\/proj\.supabase\.co\/rest\/v1\/rpc\/(\w+)$/)?.[1];
    if (!rpc) { pushes.push({ url, ...init }); return new Response('', { status: answer }); }
    assert.equal(init.headers.apikey, 'sb_secret_test');
    const body = JSON.parse(init.body), names = Object.keys(body);
    try {
      const rows = await d.asService(`select public.${rpc}(${names.map((n, i) => `${n} => $${i + 1}`)}) r`, names.map((n) => body[n]));
      return Response.json(rows[0].r);
    } catch (e) { return Response.json({ message: e.message }, { status: 400 }); }
  });
});
beforeEach(async () => {
  await d.nextDay();
  await d.db.exec('delete from app.devices; delete from net.calls');
  pushes = []; answer = 201;
  await run(new Request('https://x/alerts', { method: 'POST' }));
  const made = await d.rpc.create('Upstairs');
  key = made.key; bath = made.state.bathrooms[0].id;
});
const act = async (action, args = {}) => (await d.rpc.act(key, action, { bathroom: bath, ...args })).state;
const ALL = ['turn', 'knock', 'reservation', 'time_up'];
const enable = async (person, wants = ALL) => { const p = phone(person); await act('save_device', { person, wants, ...p.device }); return p; };
const tick = () => d.db.query('select app.alert_tick()');
/** Does what pg_net does: delivers each recorded request to the function. */
async function deliver() {
  calls = (await d.db.query('delete from net.calls returning *')).rows;
  const from = pushes.length;
  for (const c of calls) {
    assert.equal(c.url, 'https://proj.supabase.co/functions/v1/alerts');
    assert.equal(c.headers.apikey, 'sb_publishable_test');
    assert.equal((await run(new Request('https://x/alerts', { method: 'POST', headers: c.headers }))).status, 200);
  }
  return pushes.slice(from);
}
const titles = async (p) => (await deliver()).map((x) => p.read(x.body).title);

test('setup makes one lasting key pair and shares only the public half', async () => {
  const first = (await d.rpc.state(key)).alertKey;
  assert.equal(Buffer.from(first, 'base64url').length, 65);
  await run(new Request('https://x/alerts'));
  await d.db.exec(setupSql); await d.pass(0);
  const state = await d.rpc.state(key);
  assert.equal(state.alertKey, first);
  const { private_key, token } = (await d.db.query('select * from app.alert_config')).rows[0];
  const text = JSON.stringify(state);
  assert.ok(!text.includes(token) && !text.includes(JSON.parse(private_key).d));
});

test('knock: sent at once, readable by that phone, correctly signed', async () => {
  const ana = await enable('Ana');
  const s = await act('need', { person: 'Ana', minutes: 15 });
  await act('knock', { person: 'Ben', visit: s.bathrooms[0].visit.id });
  const [push, ...more] = await deliver();
  assert.equal(more.length, 0);
  assert.deepEqual(ana.read(push.body), { title: 'Ben is knocking', body: 'On Upstairs. Tap to answer.', tag: ana.read(push.body).tag });
  assert.equal(push.url, ana.device.endpoint);
  assert.equal(push.headers.TTL, '120');
  const [, jwt, k] = push.headers.Authorization.match(/^vapid t=(.+), k=(.+)$/);
  assert.equal(k, s.alertKey);
  const [h, c, sig] = jwt.split('.'), raw = Buffer.from(k, 'base64url');
  const pub = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64(raw.subarray(1, 33)), y: b64(raw.subarray(33)) } });
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  assert.equal(JSON.parse(Buffer.from(c, 'base64url')).aud, 'https://fcm.googleapis.com');
  await tick();
  assert.equal((await deliver()).length, 0);
});

test('your turn: at once when someone taps done, and by timer when nobody is looking', async () => {
  const ben = await enable('Ben'), cy = await enable('Cy');
  const s = await act('need', { person: 'Ana', minutes: 5 });
  await act('need', { person: 'Ben', minutes: 2 });
  await act('need', { person: 'Cy', minutes: 2 });
  assert.equal((await deliver()).length, 0);
  await act('done', { visit: s.bathrooms[0].visit.id });
  assert.deepEqual(await titles(ben), ["It's your turn"]);
  await tick(); assert.equal((await deliver()).length, 0);
  await d.pass(3); await tick();
  assert.deepEqual(await titles(cy), ["It's your turn"]);
});

test('time is up, again after adding time, and not before', async () => {
  const ana = await enable('Ana');
  let s = await act('need', { person: 'Ana', minutes: 5 });
  await d.pass(4.9); await tick(); assert.equal((await deliver()).length, 0);
  await d.pass(0.1); await tick(); await tick();
  assert.deepEqual(await titles(ana), ["Time's up in Upstairs"]);
  await act('add_time', { visit: s.bathrooms[0].visit.id, minutes: 2 });
  await d.pass(2); await tick();
  assert.deepEqual(await titles(ana), ["Time's up in Upstairs"]);
});

test('reservation: 5 minutes before, then when it is ready', async () => {
  const sam = await enable('Sam');
  await act('reserve', { person: 'Sam', start: d.now() + 15 * MIN, minutes: 30 });
  await d.pass(9.9); await tick(); assert.equal((await deliver()).length, 0);
  await d.pass(0.1); await tick();
  const [soon] = await deliver();
  assert.equal(sam.read(soon.body).body, 'Upstairs is yours in 5 minutes.');
  await d.pass(5); await tick();
  assert.deepEqual(await titles(sam), ['Upstairs is ready for you']);
});

test('reservation: "ready" waits until the room is actually free', async () => {
  const sam = await enable('Sam');
  await act('reserve', { person: 'Sam', start: d.now() + 15 * MIN, minutes: 30 });
  await d.pass(8);
  let s = await act('need', { person: 'Ana', minutes: 5 });
  s = await act('add_time', { visit: s.bathrooms[0].visit.id, minutes: 10 });
  await d.pass(5); await tick(); await deliver();
  await d.pass(4); await tick(); assert.equal((await deliver()).length, 0);
  await act('done', { visit: s.bathrooms[0].visit.id });
  assert.deepEqual(await titles(sam), ['Upstairs is ready for you']);
});

test('only chosen alerts, only that person, and turning off works', async () => {
  const ana = await enable('Ana', ['time_up']);
  const s = await act('need', { person: 'Ana', minutes: 5 });
  await act('knock', { person: 'Ben', visit: s.bathrooms[0].visit.id });
  assert.equal((await deliver()).length, 0);
  await act('remove_device', { endpoint: ana.device.endpoint });
  await d.pass(5); await tick(); assert.equal((await deliver()).length, 0);
  // Another household can't remove or test someone's phone.
  await act('save_device', { person: 'Ana', wants: ALL, ...ana.device });
  const other = await d.rpc.create('x');
  await d.rpc.act(other.key, 'remove_device', { endpoint: ana.device.endpoint });
  assert.equal((await d.db.query('select 1 from app.devices')).rows.length, 1);
  await assert.rejects(d.rpc.act(other.key, 'test_alert', { endpoint: ana.device.endpoint }), /just_tested/);
  await act('remove_person', { person: 'Ana' });
  assert.equal((await d.db.query('select 1 from app.devices')).rows.length, 0);
});

test('failures: gone phones are forgotten, busy services retried, old alerts dropped', async () => {
  const ana = await enable('Ana');
  answer = 503;
  await act('test_alert', { endpoint: ana.device.endpoint });
  assert.equal((await deliver()).length, 1);
  answer = 201; await tick();
  assert.deepEqual(await titles(ana), ['Alerts are on']);
  await assert.rejects(act('test_alert', { endpoint: ana.device.endpoint }), /just_tested/);
  answer = 503; const s = await act('need', { person: 'Ana', minutes: 15 });
  await act('knock', { person: 'Ben', visit: s.bathrooms[0].visit.id }); await deliver();
  await d.pass(2.1); await tick(); assert.equal((await deliver()).length, 0);
  answer = 410; await act('test_alert', { endpoint: ana.device.endpoint }); await deliver();
  assert.equal((await d.db.query('select 1 from app.devices')).rows.length, 0);
});

test('refuses made-up phones and callers without the token', async () => {
  const { device } = phone('x'), save = (more) => act('save_device', { person: 'Eve', wants: ALL, ...device, ...more });
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://evil.example/x', 'https://fcm.googleapis.com.evil.example/', 'https://evil.example/?https://web.push.apple.com/', 'https://localhost/', null])
    await assert.rejects(save({ endpoint }), /bad_request/, String(endpoint));
  await assert.rejects(save({ p256dh: 'short' }), /bad_request/);
  await assert.rejects(save({ wants: ['nothing'] }), /bad_request/);
  for (const host of ['web.push.apple.com', 'updates.push.services.mozilla.com', 'wns2-by3p.notify.windows.com']) await save({ endpoint: `https://${host}/abc` });
  const res = await run(new Request('https://x/alerts', { method: 'POST', headers: { 'x-alert-token': 'guess' } }));
  assert.equal(res.status, 500);
});

test('a problem sending never blocks the app', async () => {
  await enable('Ana');
  await d.db.exec('alter table net.calls rename to broken');
  try {
    const s = await act('need', { person: 'Ana', minutes: 5 });
    const k = await act('knock', { person: 'Ben', visit: s.bathrooms[0].visit.id });
    assert.equal(k.bathrooms[0].knocks.length, 1);
  } finally { await d.db.exec('alter table net.broken rename to calls'); }
});

test('encryption matches the published example (RFC 8291, appendix A)', async () => {
  const pub = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8', raw = Buffer.from(pub, 'base64url');
  const jwk = { kty: 'EC', crv: 'P-256', x: b64(raw.subarray(1, 33)), y: b64(raw.subarray(33)) }, alg = { name: 'ECDH', namedCurve: 'P-256' };
  const sender = {
    publicKey: await crypto.subtle.importKey('jwk', jwk, alg, true, []),
    privateKey: await crypto.subtle.importKey('jwk', { ...jwk, d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw' }, alg, false, ['deriveBits']),
  };
  const out = await encrypt(new TextEncoder().encode('When I grow up, I want to be a watermelon'),
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', 'BTBZMqHH6r4Tts7J_aSIgg',
    new Uint8Array(Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url')), sender);
  assert.equal(b64(out), 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
});
