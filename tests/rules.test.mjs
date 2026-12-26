import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setupSql } from './db.mjs';

let d, key, bath, act;
const MIN = 60000;
before(async () => { d = await openDb(); });
beforeEach(async () => {
  await d.nextDay(); // 7:00 on a fresh day, which also clears the household creation limit
  const made = await d.rpc.create('Upstairs');
  key = made.key; bath = made.state.bathrooms[0].id;
  act = async (action, args = {}) => {
    const r = await d.rpc.act(key, action, { bathroom: bath, ...args });
    return { id: r.id, ...view(r.state) };
  };
});
const view = (state) => ({ state, b: state.bathrooms.find((x) => x.id === bath), res: state.reservations });
const look = async () => view(await d.rpc.state(key));
const names = (v) => v.b.line.map((x) => x.who);
const reserve = (person, inMin, minutes = 30, more = {}) =>
  act('reserve', { person, start: d.now() + inMin * MIN, minutes, ...more });

test('going in when free, lining up when not', async () => {
  let v = await act('need', { person: 'Ana', minutes: 5 });
  assert.equal(v.b.status, 'use');
  assert.equal(v.b.visit.who, 'Ana');
  assert.equal(v.b.visit.door, 'private');
  v = await act('need', { person: 'Ben', minutes: 2 });
  v = await act('need', { person: 'Cy', minutes: 10 });
  assert.deepEqual(names(v), ['Ben', 'Cy']);
  await assert.rejects(act('need', { person: 'ben', minutes: 2 }), /already/);
  await assert.rejects(act('need', { person: 'Ana', minutes: 2 }), /already/);
  await assert.rejects(act('need', { person: 'Di', minutes: 7 }), /bad_request/);
  v = await act('done', { visit: v.b.visit.id });
  assert.equal(v.b.status, 'turn');
  await assert.rejects(act('take_turn', { entry: v.b.line[1].id }), /changed/);
  v = await act('take_turn', { entry: v.b.line[0].id });
  assert.equal(v.b.visit.who, 'Ben');
  assert.deepEqual(names(v), ['Cy']);
});

test('a missed turn is skipped after 2 minutes, then the next person gets 2 full minutes', async () => {
  let v = await act('need', { person: 'Ana', minutes: 5 });
  await act('need', { person: 'Ben', minutes: 2 });
  await act('need', { person: 'Cy', minutes: 2 });
  await act('done', { visit: v.b.visit.id });
  await d.pass(1.9);
  assert.deepEqual(names(await look()), ['Ben', 'Cy']);
  await d.pass(0.2);
  v = await look();
  assert.deepEqual(names(v), ['Cy']);
  assert.equal(v.b.status, 'turn');
  await d.pass(1.8);
  assert.deepEqual(names(await look()), ['Cy']);
  await d.pass(0.2);
  assert.equal((await look()).b.status, 'free');
});

test('skipping someone gives the next person a full 2 minutes', async () => {
  let v = await act('need', { person: 'Ana', minutes: 5 });
  await act('need', { person: 'Ben', minutes: 2 });
  await act('need', { person: 'Cy', minutes: 2 });
  v = await act('done', { visit: v.b.visit.id });
  await d.pass(1.5);
  v = await act('leave_line', { entry: v.b.line[0].id });
  assert.equal(v.b.upAt, d.now());
});

test('joining the line does not restart the countdown for the person who is up', async () => {
  let v = await act('need', { person: 'Ana', minutes: 5 });
  await act('need', { person: 'Ben', minutes: 2 });
  v = await act('done', { visit: v.b.visit.id });
  const up = v.b.upAt;
  await d.pass(1);
  v = await act('need', { person: 'Cy', minutes: 2 });
  assert.equal(v.b.upAt, up);
});

test('signed out 2 minutes past the time, unless time was added', async () => {
  let v = await act('need', { person: 'Ana', minutes: 5 });
  await d.pass(6.5);
  v = await act('add_time', { visit: v.b.visit.id, minutes: 5 });
  assert.equal(v.b.visit.until, d.now() + 5 * MIN);
  await d.pass(6.9);
  assert.equal((await look()).b.status, 'use');
  await d.pass(0.1);
  v = await look();
  assert.equal(v.b.status, 'free');
  assert.equal(v.b.freeSince, d.now());
});

test('added time is capped', async () => {
  let v = await act('need', { person: 'Ana', minutes: 15 });
  for (let i = 0; i < 10; i++) v = await act('add_time', { visit: v.b.visit.id, minutes: 10 });
  await assert.rejects(act('add_time', { visit: v.b.visit.id, minutes: 10 }), /too_long/);
});

test('a reservation is held for 2 minutes, then released', async () => {
  await reserve('Sam', 15);
  await d.pass(14);
  assert.equal((await look()).b.status, 'free');
  await d.pass(1);
  assert.equal((await look()).b.status, 'held');
  await d.pass(1.9);
  assert.equal((await look()).b.status, 'held');
  await d.pass(0.1);
  const v = await look();
  assert.equal(v.b.status, 'free');
  assert.equal(v.res[0].status, 'lost');
  await assert.rejects(act('check_in', { reservation: v.res[0].id }), /changed/);
});

test('if the room is still in use, check-in time starts when it is free', async () => {
  const r = await reserve('Sam', 15);
  await d.pass(10);
  let v = await act('need', { person: 'Ana', minutes: 2 });
  v = await act('add_time', { visit: v.b.visit.id, minutes: 10 }); // runs to minute 22
  await d.pass(10);
  assert.equal((await look()).b.status, 'use');
  v = await act('done', { visit: v.b.visit.id });
  assert.equal(v.b.status, 'held');
  await d.pass(1.5);
  v = await act('check_in', { reservation: r.id });
  assert.equal(v.b.visit.who, 'Sam');
});

test('a reservation blocked for its whole time is released', async () => {
  await reserve('Sam', 15, 15);
  await d.pass(10);
  let v = await act('need', { person: 'Ana', minutes: 2 });
  for (const m of [10, 10, 10]) v = await act('add_time', { visit: v.b.visit.id, minutes: m });
  await d.pass(31);
  v = await act('done', { visit: v.b.visit.id });
  assert.equal(v.b.status, 'free');
  assert.equal(v.res[0].status, 'lost');
});

test('checking in early, and finishing before the start', async () => {
  const r = await reserve('Sam', 15, 30, { door: 'knock' });
  await assert.rejects(act('check_in', { reservation: r.id }), /changed/);
  await d.pass(11);
  let v = await act('check_in', { reservation: r.id });
  assert.equal(v.b.visit.door, 'knock');
  assert.equal(v.b.visit.until, r.res[0].end);
  await d.pass(2);
  v = await act('done', { visit: v.b.visit.id });
  assert.equal(v.b.status, 'free');
  assert.equal(v.res[0].status, 'done');
});

test('someone too long for the gap waits; someone short can go now', async () => {
  await reserve('Sam', 15);
  await d.pass(8); // 7 minutes left
  let v = await act('need', { person: 'Ana', minutes: 10 });
  assert.equal(v.b.status, 'free');
  assert.deepEqual(names(v), ['Ana']);
  v = await act('need', { person: 'Ben', minutes: 5 });
  assert.equal(v.b.visit.who, 'Ben');
});

test('cancelling a blocking reservation gives the next in line a full 2 minutes', async () => {
  const r = await reserve('Sam', 15);
  await d.pass(8);
  await act('need', { person: 'Ana', minutes: 10 });
  await d.pass(4);
  const v = await act('cancel', { reservation: r.id });
  assert.equal(v.b.status, 'turn');
  assert.equal(v.b.upAt, d.now());
});

test('hours of missed timeouts settle in the right order', async () => {
  // Ana 0-5 (out at 7), Ben up 7 (skipped 9), Sam's 7:15 released at 17, Cy 15 min fits then (skipped 19)
  await reserve('Sam', 15);
  await act('need', { person: 'Ana', minutes: 5 });
  await act('need', { person: 'Ben', minutes: 2 });
  await act('need', { person: 'Cy', minutes: 15 });
  const start = d.now();
  await d.pass(18);
  let v = await look();
  assert.equal(v.b.status, 'turn');
  assert.deepEqual(names(v), ['Cy']);
  assert.equal(v.b.upAt, start + 17 * MIN);
  await d.pass(180);
  v = await look();
  assert.equal(v.b.status, 'free');
  assert.equal(v.b.freeSince, start + 19 * MIN);
});

test('reservations cannot overlap, and can be changed', async () => {
  const a = await reserve('Sam', 15);
  await assert.rejects(reserve('Ana', 30), /overlap/);
  await reserve('Ana', 45);
  await assert.rejects(reserve('Sam', 15, 45, { reservation: a.id }), /overlap/);
  const v = await reserve('Sam', 0, 15, { reservation: a.id, door: 'open' });
  assert.equal(v.res[0].start, d.now());
  assert.equal(v.res[0].door, 'open');
  await assert.rejects(reserve('Ana', 5), /bad_request/);
  await assert.rejects(reserve('Ana', -30), /bad_time/);
  await assert.rejects(reserve('Ana', 9 * 24 * 60), /bad_time/);
  await assert.rejects(reserve('Ana', 120, 20), /bad_request/);
});

test('door setting belongs to one visit', async () => {
  let v = await act('need', { person: 'Ana', minutes: 5 });
  v = await act('set_door', { visit: v.b.visit.id, door: 'open' });
  assert.equal(v.b.visit.door, 'open');
  await assert.rejects(act('set_door', { visit: v.b.visit.id, door: 'wide' }), /bad_request/);
  const old = v.b.visit.id;
  await act('done', { visit: old });
  v = await act('need', { person: 'Ben', minutes: 5 });
  assert.equal(v.b.visit.door, 'private');
  for (const a of ['done', 'set_door']) await assert.rejects(act(a, { visit: old }), /changed/);
  await assert.rejects(act('add_time', { visit: old, minutes: 5 }), /changed/);
});

test('names come from use, ignore case, and can be removed', async () => {
  assert.deepEqual((await look()).state.people, []);
  await act('need', { person: ' Ana  Lee ', minutes: 5 });
  await act('need', { person: 'Ben', minutes: 5 });
  let v = await reserve('ana lee', 60);
  assert.deepEqual(v.state.people.map((p) => p.name), ['Ana Lee', 'Ben']);
  v = await act('remove_person', { person: 'Ana Lee' });
  assert.deepEqual(v.state.people.map((p) => p.name), ['Ben']);
  assert.equal(v.res.length, 0);
  assert.equal(v.b.status, 'turn');
  await assert.rejects(act('need', { person: '  ', minutes: 5 }), /bad_name/);
  await assert.rejects(act('need', { person: 'x'.repeat(25), minutes: 5 }), /bad_name/);
});

test('bathrooms can be added, renamed and removed, but not the last one', async () => {
  await assert.rejects(act('remove_bathroom'), /last_bathroom/);
  let v = await act('add_bathroom', { name: 'Guest' });
  v = await act('rename_bathroom', { bathroom: v.id, name: 'Downstairs' });
  assert.deepEqual(v.state.bathrooms.map((b) => b.name), ['Upstairs', 'Downstairs']);
  await reserve('Sam', 15);
  v = await act('remove_bathroom');
  assert.deepEqual(v.state.bathrooms.map((b) => b.name), ['Downstairs']);
  assert.equal(v.res.length, 0);
});

test('one household cannot see or touch another', async () => {
  const mine = await reserve('Sam', 15);
  await act('need', { person: 'Ana', minutes: 5 });
  const inLine = await act('need', { person: 'Ben', minutes: 5 });
  const other = await d.rpc.create('Elsewhere');
  const bad = (action, args) => assert.rejects(d.rpc.act(other.key, action, args), /changed/, action);
  await bad('need', { bathroom: bath, person: 'Eve', minutes: 2 });
  await bad('done', { bathroom: bath, visit: inLine.b.visit.id });
  await bad('cancel', { reservation: mine.id });
  await bad('check_in', { reservation: mine.id });
  await bad('leave_line', { entry: inLine.b.line[0].id });
  await bad('remove_bathroom', { bathroom: bath });
  // naming your own bathroom beside someone else's reservation must not help
  await bad('cancel', { bathroom: other.state.bathrooms[0].id, reservation: mine.id });
  await bad('reserve', { bathroom: other.state.bathrooms[0].id, reservation: mine.id, person: 'Eve', start: d.now(), minutes: 15 });
  const s = await d.rpc.state(other.key);
  assert.equal(s.people.length + s.reservations.length, 0);
});

test('keys: format, forgiving entry, and wrong keys refused', async () => {
  assert.match(key, /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){2}$/);
  assert.ok(await d.rpc.state(key.toLowerCase().replaceAll('-', ' ')));
  for (const k of ['', null, 'AAAA-AAAA-AAAA', "' or 1=1 --"]) await assert.rejects(d.rpc.state(k), /no_household/);
  const stored = (await d.db.query('select * from app.households')).rows;
  assert.ok(!JSON.stringify(stored).includes(key));
});

test('the web role can reach nothing except the three functions', async () => {
  for (const role of ['anon', 'authenticated']) {
    const tables = (await d.db.query(`select c.relname, p.priv from pg_class c cross join unnest(array['select','insert','update','delete','truncate']) p(priv)
      where c.relnamespace = 'app'::regnamespace and c.relkind = 'r' and has_table_privilege('${role}', c.oid, p.priv)`)).rows;
    assert.deepEqual(tables, []);
    const fns = (await d.db.query(`select p.oid::regprocedure::text f from pg_proc p where pronamespace in ('app'::regnamespace, 'public'::regnamespace)
      and has_function_privilege('${role}', p.oid, 'execute') order by 1`)).rows.map((r) => r.f);
    assert.deepEqual(fns, role === 'authenticated' ? [] : [
      'app.create_household(text)', 'app.household_action(text,text,jsonb)', 'app.household_state(text)',
      'create_household(text)', 'household_action(text,text,jsonb)', 'household_state(text)']);
  }
  for (const f of ['alerts_setup(null,null,null,null)', "alerts_claim('x')", "alerts_report('x','{}','{}','{}')"])
    await assert.rejects(d.asAnon(`select public.${f}`), /permission denied/);
  await assert.rejects(d.asAnon('select * from app.reservations'), /permission denied/);
  await assert.rejects(d.asAnon('select app.end_visit(1, now())'), /permission denied/);
  const noRls = (await d.db.query(`select relname from pg_class where relnamespace = 'app'::regnamespace and relkind = 'r' and not relrowsecurity`)).rows;
  assert.deepEqual(noRls, []);
});

test('creating households is limited', async () => {
  for (let i = 0; i < 4; i++) await d.rpc.create('x');
  await assert.rejects(d.rpc.create('x'), /slow_down/);
});

test('running the setup again keeps data', async () => {
  await reserve('Sam', 15);
  await d.db.exec(setupSql);
  await d.pass(0);
  assert.equal((await look()).res.length, 1);
});

test('knocking, answering, and clearing knocks when the visit ends', async () => {
  let v = await act('need', { person: 'Ana', minutes: 5 });
  const visit = v.b.visit.id;
  v = await act('knock', { visit, person: 'Ben' });
  assert.equal(v.b.knocks[0].who, 'Ben');
  assert.equal(v.b.knocks[0].reply, null);
  await assert.rejects(act('knock', { visit, person: 'Ben' }), /just_knocked/);
  await assert.rejects(act('knock', { visit, person: 'Ana' }), /already/);
  await assert.rejects(act('answer_knock', { visit, knock: v.b.knocks[0].id, reply: 'no' }), /bad_request/);
  v = await act('answer_knock', { visit, knock: v.b.knocks[0].id, reply: 'wait' });
  assert.equal(v.b.knocks[0].reply, 'wait');
  await d.pass(1);
  v = await act('knock', { visit, person: 'Ben' });
  assert.equal(v.b.knocks.length, 1);
  assert.equal(v.b.knocks[0].reply, null);
  await d.pass(2.1);
  assert.equal((await look()).b.knocks.length, 0);
  v = await act('knock', { visit, person: 'Cy' });
  const old = v.b.knocks[0].id;
  await act('done', { visit });
  await assert.rejects(act('knock', { visit, person: 'Ben' }), /changed/);
  v = await act('need', { person: 'Dee', minutes: 5 });
  assert.equal(v.b.knocks.length, 0);
  await assert.rejects(act('answer_knock', { visit: v.b.visit.id, knock: old, reply: 'wait' }), /changed/);
});

test('every update and delete has a WHERE, because Supabase refuses ones that do not', () => {
  const sql = setupSql.replace(/--[^\n]*/g, '');
  const found = sql.match(/\b(update\s+app\.\w+[^;]*?\sset\s|delete\s+from\s)[^;]*;/g);
  assert.ok(found.length > 10);
  assert.deepEqual(found.filter((s) => !/\bwhere\b/.test(s)), []);
});

test('a household can be named, renamed and unnamed, without touching others', async () => {
  const other = await d.rpc.create('Main');
  assert.equal((await d.rpc.state(key)).name, null);
  const rename = async (name) => (await d.rpc.act(key, 'rename_household', { name })).state.name;
  assert.equal(await rename('  The   Burrow '), 'The Burrow');
  assert.equal((await d.rpc.state(key)).name, 'The Burrow');
  await assert.rejects(rename('x'.repeat(25)), /bad_name/);
  assert.equal((await d.rpc.state(key)).name, 'The Burrow');
  assert.equal(await rename('   '), null);
  assert.equal((await d.rpc.state(other.key)).name, null);
});
