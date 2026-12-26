import '@fontsource-variable/outfit';
import './style.css';
import { ApiError, createHousehold, explain, householdAction, householdState } from './api';
import * as alerts from './alerts';
import type { Bathroom, Door, Reply, Reservation, State } from './api';
import { playKnock } from './knock';
import { GRACE, MIN, deadline, lineTimes, newcomer, waiting } from './plan';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => $<HTMLInputElement>(id);
const dialog = (id: string) => $<HTMLDialogElement>(id);
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const LINE_LENGTHS = [2, 5, 10, 15];
const RESERVE_LENGTHS = [15, 30, 45, 60];
const DAYS = 8;
const PX = 1.6; // schedule pixels per minute
const DOORS: Record<Door, { choice: string; lock: string; color: string; hint: string }> = {
  private: { choice: 'Private', lock: 'In use', color: '#8c4a3f', hint: '' },
  knock: { choice: 'Knock first', lock: 'Knock', color: '#7a6a45', hint: 'Knock first if you need to come in. ' },
  open: { choice: 'Come in', lock: 'Come in', color: '#3f7076', hint: 'You can come in. ' },
};

const REPLIES: Record<Reply, string> = { come_in: 'Come in', wait: 'Just a minute' };

// ------------------------------------------------------------------ state

const saved = {
  get: (k: string) => { try { return localStorage.getItem(`reserveme.${k}`) ?? ''; } catch { return ''; } },
  set: (k: string, v: string) => { try { v ? localStorage.setItem(`reserveme.${k}`, v) : localStorage.removeItem(`reserveme.${k}`); } catch { /* private browsing */ } },
};
let key = saved.get('key');
let me = saved.get('me');
/** Alerts turned on for this phone; none means off. */
let wants = saved.get('alerts').split(' ').filter(Boolean) as alerts.Kind[];
let bathId = Number(saved.get('bath'));
let day = 0;
let state: State | null = null;
let clockOffset = 0;
let requests = 0; // increases with each request, so late replies are ignored
let shown = 0;
let busy = false;

const now = () => Date.now() + clockOffset;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isMe = (who?: string) => !!me && !!who && same(who, me);
/** Tidies a typed or linked key to XXXX-XXXX-XXXX. */
const formatKey = (raw: string) => raw.toUpperCase().replace(/[^A-Z0-9]/g, '').match(/.{1,4}/g)?.join('-') ?? '';
/** The key sits after "#", the part of an address browsers don't send to the web server. */
const linkedKey = () => formatKey(location.hash);
const houseLink = () => `${location.origin}${location.pathname}#${key}`;
const showKeyInUrl = () => history.replaceState(null, '', key ? houseLink() : location.pathname);
const bath = () => state!.bathrooms.find((b) => b.id === bathId) ?? state!.bathrooms[0]!;

function accept(next: State, request: number) {
  if (request < shown) return;
  shown = request;
  const before = state;
  state = next;
  clockOffset = next.now - Date.now();
  if (before) notice(before, next);
  draw();
}

/** Says what timeouts did since the last look. */
function notice(before: State, next: State) {
  for (const b of next.bathrooms) {
    const old = before.bathrooms.find((x) => x.id === b.id);
    if (!old) continue;
    for (const r of next.reservations) {
      const was = before.reservations.find((x) => x.id === r.id);
      if (r.bathroom === b.id && r.status === 'lost' && was?.status === 'waiting')
        return say(`${isMe(r.who) ? 'You' : r.who} didn't check in, so the ${time(r.start)} reservation was released`);
    }
    for (const k of b.knocks ?? []) {
      const was = old.knocks?.find((x) => x.id === k.id && x.at === k.at);
      if (!was && !k.reply && isMe(b.visit?.who)) { playKnock(); return say(`${k.who} is knocking on ${b.name}`); }
      if (was && k.reply && k.reply !== was.reply && isMe(k.who)) return say(`${b.visit?.who} says: ${REPLIES[k.reply]}`);
    }
    if (busy) continue; // our own tap caused it
    if (isMe(old.visit?.who) && b.visit?.id !== old.visit!.id) return say("You've been marked as done");
    const mine = old.line.find((l) => isMe(l.who));
    if (mine && !b.line.some((l) => l.id === mine.id) && !isMe(b.visit?.who)) return say("You're no longer in line");
  }
}

async function refresh() {
  if (!key || busy) return;
  const k = key, request = ++requests;
  try {
    const next = await householdState(k);
    if (k !== key) return;
    $('offline').hidden = true;
    accept(next, request);
  } catch (e) {
    if (k !== key) return;
    if (e instanceof ApiError && e.code === 'no_household') { leave(); fail('login-error', e); }
    else $('offline').hidden = false;
  }
}

/** Runs an action. Resolves to its result, or null after telling the person why not. */
async function act(action: string, args: object, done?: string | ((r: { id: number | null; state: State }) => void)) {
  if (busy) return null;
  busy = true;
  document.body.classList.add('pending');
  const request = ++requests, k = key;
  try {
    const result = await householdAction(k, action, args);
    if (k !== key) return null;
    $('offline').hidden = true;
    accept(result.state, request);
    if (typeof done === 'string') say(done); else done?.(result);
    return result;
  } catch (e) {
    say(explain(e));
    return null;
  } finally {
    busy = false;
    document.body.classList.remove('pending');
    if (state) void refresh();
  }
}

let toastTimer = 0;
function say(text: string, undo?: () => void) {
  const toast = $('toast'), button = toast.querySelector('button')!;
  toast.querySelector('span')!.textContent = text;
  button.hidden = !undo;
  button.onclick = () => { toast.hidePopover(); undo?.(); };
  if (toast.matches(':popover-open')) toast.hidePopover();
  toast.showPopover(); // in the top layer, so it shows over dialogs
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.hidePopover(), 7000);
}

function fail(id: string, e: unknown) { $(id).textContent = explain(e); $(id).hidden = false; }

// ------------------------------------------------------------------- time

const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const countdown = (ms: number) => { const s = Math.max(0, Math.ceil(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
/** Local wall-clock time on a day counted from today; `minute` is minutes after midnight. */
const at = (d: number, minute = 0) => { const t = new Date(now()); return new Date(t.getFullYear(), t.getMonth(), t.getDate() + d, 0, minute).getTime(); };
const minuteOf = (ms: number) => { const t = new Date(ms); return t.getHours() * 60 + t.getMinutes(); };
const dayName = (d: number) => d === 0 ? 'today' : new Date(at(d)).toLocaleDateString([], { weekday: 'long' });
const lengthName = (m: number) => m === 2 ? '<2 min' : `${m} min`;

/** Quarter hours on a day that still lie ahead. */
const starts = (d: number) => [...new Set(Array.from({ length: 96 }, (_, i) => at(d, i * 15)))].filter((s) => s >= now());
const onDay = (b: Bathroom, d: number) => state!.reservations.filter((r) => r.bathroom === b.id && r.start >= at(d) && r.start < at(d + 1));
const fits = (b: Bathroom, start: number, minutes: number, except?: number) =>
  start + minutes * MIN <= new Date(start).setHours(24, 0, 0, 0) &&
  !state!.reservations.some((r) => r.bathroom === b.id && r.id !== except && (r.status === 'waiting' || r.status === 'in')
    && start < r.end && r.start < start + minutes * MIN);

// ---------------------------------------------------------------- drawing

const drawn = new Map<string, string>();
/** Only touches the page when something changed, so taps and focus survive the clock. */
function html(id: string, markup: string) { if (drawn.get(id) !== markup) { drawn.set(id, markup); $(id).innerHTML = markup; } }
function text(id: string, value: string) { if ($(id).textContent !== value) $(id).textContent = value; }
const doorButtons = (chosen: Door) => (Object.keys(DOORS) as Door[])
  .map((d) => `<button type="button" data-door="${d}" aria-pressed="${d === chosen}">${DOORS[d].choice}</button>`).join('');

function draw() {
  $('hello').hidden = !!key;
  $('app').hidden = !state;
  document.title = state?.name ? `${state.name} · Reserveme` : 'Reserveme';
  if (!state) return;
  const b = bath(), t = now(), all = state.reservations, visit = b.visit;
  const reserved = waiting(b, all), held = b.status === 'held' ? reserved[0] : undefined;
  const next = reserved.find((r) => r.start > t && r.start < at(1));
  const who = visit?.who ?? held?.who ?? (b.status === 'turn' ? b.line[0]!.who : '');
  const mine = isMe(who), left = visit ? visit.until - t : 0, limit = countdown(deadline(b, all) - t);

  text('banner', state.name ?? '');
  $('banner').hidden = !state.name;
  text('house-title', state.name || 'Your household');
  text('open-names', me ? `I'm ${me}` : 'Who are you?');
  $('open-alerts').hidden = !state.alertKey;
  text('open-alerts', wants.length ? 'Alerts on' : 'Alert me');
  $('tabs').hidden = state.bathrooms.length < 2;
  html('tabs', state.bathrooms.map((x) => {
    const label = x.visit ? DOORS[x.visit.door].lock : { held: 'Held', turn: 'Next person up', free: 'Vacant', use: 'In use' }[x.status];
    return `<button data-bath="${x.id}" aria-pressed="${x === b}">${esc(x.name)}<small>${label}${x.line.length ? `, ${x.line.length} in line` : ''}</small></button>`;
  }).join(''));

  $('hero').classList.toggle('busy', b.status !== 'free');
  if (b.status !== 'free') {
    text('lock-text', visit ? DOORS[visit.door].lock : 'Held');
    $('lock-color').setAttribute('fill', visit ? DOORS[visit.door].color : '#7a6a45');
  }
  text('headline', {
    free: "It's free",
    use: mine ? "You're in" : `${who} is in there`,
    held: mine ? 'Your reservation is ready' : `Held for ${who}`,
    turn: mine ? "It's your turn" : `It's ${who}'s turn`,
  }[b.status]);
  text('detail', {
    free: next ? `${isMe(next.who) ? 'You have' : `${next.who} has`} it reserved at ${time(next.start)}.` : 'Nothing else reserved today.',
    use: (visit && !mine ? DOORS[visit.door].hint : '') + (left > 0 ? `About ${Math.ceil(left / MIN)} min left.`
      : mine ? `Time's up. Add time or you'll be signed out in ${limit}.` : `Time is up. Signing out in ${limit}.`),
    held: `Check in within ${limit} or the reservation is released.`,
    turn: mine ? `Go in within ${limit} or you lose your turn.` : `They have ${limit} to go in before being skipped.`,
  }[b.status]);

  const times = lineTimes(b, all, t), place = b.line.findIndex((l) => isMe(l.who));
  let acts = '';
  if (visit) {
    if (mine) for (const k of b.knocks ?? []) if (!k.reply)
      acts += `<div class="knock"><p class="label">${esc(k.who)} is knocking</p><div class="row">${(Object.keys(REPLIES) as Reply[]).map((r) => `<button class="main" data-reply="${r}" data-id="${k.id}">${REPLIES[r]}</button>`).join('')}</div></div>`;
    const sent = b.knocks?.find((k) => isMe(k.who));
    if (!mine && b.knocks && visit.door !== 'open') {
      const wait = sent && t - sent.at < 10_000;
      acts += `<div class="row"><button class="quiet" data-act="knock" ${wait ? 'disabled' : ''}>${sent ? 'Knock again' : 'Knock'}</button>${sent ? `<span aria-live="polite">${sent.reply ? `${esc(who)} says: ${REPLIES[sent.reply]}` : 'You knocked. No answer yet.'}</span>` : ''}</div>`;
    }
    acts += `<button class="${mine ? 'main' : 'quiet'}" data-act="done">${mine ? "I'm done" : `Mark ${esc(who)} as done`}</button>`;
    if (mine) acts += `<div><p class="label">Need longer?</p><div class="chips three">${[2, 5, 10].map((m) => `<button data-more="${m}">+${m} min</button>`).join('')}</div></div>
      <div><p class="label">Can others come in?</p><div class="chips three">${doorButtons(visit.door)}</div></div>`;
  }
  if (held) acts += `<button class="main" data-act="check-in" data-id="${held.id}">${mine ? "I'm in" : `Check ${esc(who)} in`}</button>`;
  if (b.status === 'turn') acts += `<div class="row"><button class="main" data-act="take-turn">${mine ? "I'm in" : `Mark ${esc(who)} as in`}</button><button class="quiet" data-act="skip">Skip ${mine ? 'my turn' : esc(who)}</button></div>`;
  if (b.status === 'free' && next && isMe(next.who) && next.start - t <= 5 * MIN)
    acts += `<button class="main" data-act="check-in" data-id="${next.id}">Check in early for ${time(next.start)}</button>`;
  if (place >= 0 && !(b.status === 'turn' && mine)) acts += `<p class="label">You're number ${place + 1} in line, up around ${time(times[place]!)}.</p>`;
  else if (place < 0 && !(visit && mine)) {
    const options = LINE_LENGTHS.map((m) => ({ m, ...newcomer(b, all, t, m) }));
    acts += `<div><p class="label">${options.some((o) => o.go) ? 'Need to go? Pick how long' : 'Get in line. How long do you need?'}</p><div class="lens">${
      options.map((o) => `<button data-need="${o.m}">${esc(lengthName(o.m))}<small>${o.go ? 'Go now' : `~${time(o.at)}`}</small></button>`).join('')}</div></div>`;
  }
  html('acts', acts);

  html('line', b.line.map((l, i) => `<li><b>${esc(l.who)}</b><span class="sub">${esc(lengthName(l.minutes))}, ${!i && b.status === 'turn' ? 'up now' : `around ${time(times[i]!)}`}</span><button class="x" data-leave="${l.id}" aria-label="Remove ${esc(l.who)} from the line">×</button></li>`).join('')
    || '<li class="sub empty">No one is waiting.</li>');

  html('days', Array.from({ length: DAYS }, (_, i) => {
    const n = onDay(b, i).filter((r) => r.status === 'waiting' || r.status === 'in').length;
    return `<button data-day="${i}" aria-pressed="${i === day}">${i ? new Date(at(i)).toLocaleDateString([], { weekday: 'short', day: 'numeric' }) : 'Today'}<small>${n ? `${n} booked` : 'Open'}</small></button>`;
  }).join(''));

  const minute = minuteOf(t), list = onDay(b, day);
  let grid = day ? '' : `<div class="past" style="height:${minute * PX}px"></div><div class="now" style="top:${minute * PX}px"><b>${time(t)}</b></div>`;
  for (let h = 0; h < 24; h++) grid += `<i style="top:${h * 60 * PX}px">${new Date(2026, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' })}</i>`;
  for (const r of list) {
    // A released time that someone else has since taken would sit under the new one.
    if (r.status === 'lost' && list.some((o) => o.status !== 'lost' && o.start < r.end && r.start < o.end)) continue;
    const detail = r.status === 'lost' ? 'released, no check-in'
      : `${time(r.start)} to ${time(r.end)}${r.door === 'private' ? '' : `, ${DOORS[r.door].choice.toLowerCase()}`}`;
    grid += `<button class="bk ${r.status}" data-reservation="${r.id}" ${r.status === 'waiting' ? '' : 'disabled'} style="top:${minuteOf(r.start) * PX + 1}px;height:${Math.max(20, (r.end - r.start) / MIN * PX - 2)}px"><b>${esc(r.who)}</b><span>${detail}</span></button>`;
  }
  html('grid', grid);
}

function showSchedule(minute?: number) {
  const first = day && state ? onDay(bath(), day)[0] : undefined;
  $('scroll').scrollTop = ((minute ?? (day ? (first ? minuteOf(first.start) : 465) : minuteOf(now()))) - 45) * PX;
}

// ---------------------------------------------------------------- getting in

function enter(newKey: string, next: State, request: number) {
  if (newKey !== key) { stopAlerts(); me = ''; saved.set('me', ''); } // names and alerts belong to a household
  key = newKey;
  saved.set('key', key);
  showKeyInUrl();
  drawn.clear();
  state = null;
  bathId = next.bathrooms[0]!.id;
  day = 0;
  accept(next, request);
  syncAlerts();
  showSchedule();
  scrollTo(0, 0);
}
function leave() {
  stopAlerts();
  key = me = '';
  state = null;
  shown = ++requests;
  for (const k of ['key', 'me', 'bath']) saved.set(k, '');
  showKeyInUrl();
  drawn.clear();
  closeDialogs();
  draw();
}
const closeDialogs = () => document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach((d) => d.close());

/** Opens the household in a shared link. */
async function openLink(linked: string) {
  const request = ++requests;
  try {
    const next = await householdState(linked);
    closeDialogs();
    enter(linked, next, request);
  } catch (e) {
    showKeyInUrl();
    if (key) { say(e instanceof ApiError && e.code === 'no_household' ? "That household link doesn't work" : explain(e)); void refresh(); return; }
    draw();
    input('key').value = linked;
    fail('login-error', e);
  }
}
async function submit(form: HTMLElement, errorId: string, run: () => Promise<void>) {
  const button = form.querySelector<HTMLButtonElement>('.main')!;
  $(errorId).hidden = true;
  button.disabled = true;
  try { await run(); } catch (e) { fail(errorId, e); } finally { button.disabled = false; }
}
$('create').onsubmit = (e) => {
  e.preventDefault();
  void submit($('create'), 'create-error', async () => {
    const request = ++requests, made = await createHousehold(input('first-bath').value);
    const name = input('first-name').value.trim();
    // The household exists by now, so if naming it fails, carry on. They can add it on the next screen.
    const named = name ? await householdAction(made.key, 'rename_household', { name }).catch(() => null) : null;
    enter(made.key, named?.state ?? made.state, request);
    input('first-name').value = '';
    openHouse();
  });
};
$('login').onsubmit = (e) => {
  e.preventDefault();
  void submit($('login'), 'login-error', async () => {
    // Accept a pasted link as well as a key.
    const typed = formatKey(input('key').value.split('#').at(-1)!);
    const request = ++requests;
    enter(typed, await householdState(typed), request);
    input('key').value = '';
  });
};

// -------------------------------------------------------------------- names

let afterName: (() => void) | null = null;
function withName(run: () => void) { if (me) run(); else openNames(run); }
function openNames(then: (() => void) | null = null) {
  afterName = then;
  input('new-name').value = '';
  drawNames();
  dialog('names').showModal();
}
function drawNames() {
  $('known').hidden = !state!.people.length;
  html('name-list', state!.people.map((p, i) => `<span><button type="button" data-pick="${i}">${esc(p.name)}</button><button type="button" class="x" data-remove="${i}" aria-label="Remove ${esc(p.name)}">×</button></span>`).join(''));
}
function be(name: string) {
  me = name.trim().replace(/\s+/g, ' ');
  me = state!.people.find((p) => same(p.name, me))?.name ?? me;
  saved.set('me', me);
  dialog('names').close();
  draw();
  syncAlerts();
  const then = afterName;
  afterName = null;
  // Save a new name straight away. An action that was waiting for it saves it too.
  if (then) then();
  else if (!state!.people.some((p) => same(p.name, me))) void act('add_person', { person: me }, `${me} added`);
}
$('names').onsubmit = (e) => { e.preventDefault(); if (input('new-name').value.trim()) be(input('new-name').value); else input('new-name').focus(); };
$('name-list').onclick = (e) => {
  const { pick, remove } = (e.target as HTMLElement).dataset;
  if (pick) be(state!.people[Number(pick)]!.name);
  if (remove) {
    const { name } = state!.people[Number(remove)]!;
    ask(`Remove ${name}?`, 'This also cancels their reservations and takes them out of line.', 'Remove', async () => {
      if (!await act('remove_person', { person: name }, `${name} removed`)) return;
      if (isMe(name)) { stopAlerts(); me = ''; saved.set('me', ''); draw(); }
      drawNames();
    });
  }
};
function ask(question: string, detail: string, yes: string, run: () => void) {
  $('confirm-text').textContent = question;
  $('confirm-detail').textContent = detail;
  $('confirm-yes').textContent = yes;
  $('confirm-yes').onclick = () => { dialog('confirm').close(); run(); };
  dialog('confirm').showModal();
}

// ------------------------------------------------------------------- alerts

function setWants(kinds: alerts.Kind[]) { wants = kinds; saved.set('alerts', kinds.join(' ')); if (state) draw(); }
/** Turns alerts off for this phone, for when the household or person goes away. */
function stopAlerts() {
  if (!wants.length) return;
  setWants([]);
  void alerts.turnOff(key).catch(() => {});
}
/** Keeps the saved phone up to date with who is using it. */
function syncAlerts() {
  if (!wants.length || !me || !state?.alertKey) return;
  // If they were switched off in the phone's settings, say so by showing "Alert me" again.
  alerts.sync(key, me, wants, state.alertKey).then((on) => { if (!on) setWants([]); }, () => {});
}
const kindBoxes = () => [...$('alert-kinds').querySelectorAll('input')];
function openAlerts() {
  const can = alerts.support(), on = wants.length > 0;
  $('alerts-title').textContent = can === 'install' ? 'Get alerts on your iPhone or iPad' : on ? 'Alerts are on' : 'Alert me';
  $('alerts-intro').textContent = `Alerts reach this phone even when it's locked. They're for ${me}.`;
  $('alerts-key').textContent = key;
  $('alerts-blocked').textContent = can === 'blocked'
    ? `Alerts are blocked on this phone. ${alerts.isApple ? 'Open Settings, then Notifications, then Reserveme, and allow them.' : "Open your browser's settings for this site and allow notifications."} Then come back here.`
    : alerts.isApple ? "This version can't show alerts. Update your iPhone or iPad, then try again." : "This browser can't show alerts. Try Chrome, Edge or Firefox.";
  $('alerts-ready').hidden = can !== 'ready';
  $('alerts-install').hidden = can !== 'install';
  $('alerts-blocked').hidden = can === 'ready' || can === 'install';
  $('alerts-on').hidden = can !== 'ready';
  $('alerts-on').textContent = on ? 'Save' : 'Turn on alerts';
  $('alerts-test').hidden = $('alerts-off').hidden = !on || can !== 'ready';
  $('alerts-error').hidden = true;
  if (on) for (const box of kindBoxes()) box.checked = wants.includes(box.value as alerts.Kind);
  if (!dialog('alerts').open) dialog('alerts').showModal();
}
async function alertStep(button: string, run: () => Promise<void>) {
  const b = $<HTMLButtonElement>(button);
  b.disabled = true;
  $('alerts-error').hidden = true;
  try { await run(); } catch (e) { fail('alerts-error', e); } finally { b.disabled = false; }
}
$('open-alerts').onclick = () => alerts.support() === 'ready' ? withName(openAlerts) : openAlerts();
$('alerts-on').onclick = () => alertStep('alerts-on', async () => {
  const kinds = kindBoxes().filter((b) => b.checked).map((b) => b.value as alerts.Kind);
  if (!kinds.length) { $('alerts-error').textContent = 'Pick at least one.'; $('alerts-error').hidden = false; return; }
  const was = wants.length;
  if (!await alerts.turnOn(key, me, kinds, state!.alertKey!)) {
    if (alerts.support() === 'blocked') return openAlerts();
    $('alerts-error').textContent = 'Alerts need your permission. Tap again and choose Allow.';
    $('alerts-error').hidden = false;
    return;
  }
  setWants(kinds);
  if (was) dialog('alerts').close(); else openAlerts();
  say(was ? 'Alerts saved' : 'Alerts are on. Send a test to check');
});
$('alerts-test').onclick = () => alertStep('alerts-test', async () => { await alerts.sendTest(key); say('Test sent. It should arrive in a few seconds'); });
$('alerts-off').onclick = () => { stopAlerts(); dialog('alerts').close(); say('Alerts are off for this phone'); };

// ---------------------------------------------------------------- household

function openHouse() {
  $('house-key').textContent = key;
  $('house-naming').hidden = state!.name === undefined;
  input('house-name').value = state!.name ?? '';
  $('copy-key').textContent = 'Copy key';
  $('copy-link').textContent = 'Copy link';
  drawBaths();
  dialog('house').showModal();
}
function drawBaths() {
  drawn.delete('bath-list'); // always redraw, to drop unsaved typing
  html('bath-list', state!.bathrooms.map((b) => `<div class="pair"><input data-rename="${b.id}" maxlength="24" value="${esc(b.name)}" aria-label="Bathroom name" autocomplete="off">${state!.bathrooms.length > 1 ? `<button class="x" data-remove="${b.id}" aria-label="Remove ${esc(b.name)}">×</button>` : ''}</div>`).join(''));
}
$('open-house').onclick = openHouse;
$('open-names').onclick = () => openNames();
async function copy(id: string, value: string) {
  try { await navigator.clipboard.writeText(value); $(id).textContent = 'Copied'; }
  catch { $(id).textContent = "Couldn't copy. Use the key above"; }
}
$('copy-key').onclick = () => copy('copy-key', key);
$('copy-link').onclick = () => copy('copy-link', houseLink());
$('house-name').onchange = async () => {
  const name = input('house-name').value.trim();
  await act('rename_household', { name }, name ? 'Name saved' : 'Name removed');
  input('house-name').value = state?.name ?? '';
};
$('bath-list').onchange = async (e) => {
  const field = e.target as HTMLInputElement;
  await act('rename_bathroom', { bathroom: Number(field.dataset.rename), name: field.value }, 'Name saved');
  drawBaths();
};
$('bath-list').onclick = (e) => {
  const id = Number((e.target as HTMLElement).dataset.remove), b = state!.bathrooms.find((x) => x.id === id);
  if (b) ask(`Remove ${b.name}?`, 'This also cancels its reservations and clears its line.', 'Remove', async () => {
    await act('remove_bathroom', { bathroom: id }, `${b.name} removed`);
    drawBaths();
  });
};
$('add-bath').onsubmit = async (e) => {
  e.preventDefault();
  const name = input('new-bath').value.trim();
  if (name && await act('add_bathroom', { name })) { input('new-bath').value = ''; drawBaths(); }
};
$('logout').onclick = () => ask('Log out?', "You'll need the household link or key to get back in. Copy one first if you haven't saved it.", 'Log out', leave);

// ------------------------------------------------------------- the main page

$('tabs').onclick = (e) => {
  const id = (e.target as HTMLElement).closest<HTMLElement>('[data-bath]')?.dataset.bath;
  if (id) { bathId = Number(id); saved.set('bath', id); draw(); showSchedule(); }
};
$('days').onclick = (e) => {
  const d = (e.target as HTMLElement).closest<HTMLElement>('[data-day]')?.dataset.day;
  if (d) { day = Number(d); draw(); showSchedule(); }
};
$('acts').onclick = (e) => {
  const button = (e.target as HTMLElement).closest('button');
  if (!button) return;
  const b = bath(), { need, more, door, act: action, id, reply } = button.dataset;
  const visit = { bathroom: b.id, visit: b.visit?.id };
  if (need) withName(() => void act('need', { bathroom: b.id, person: me, minutes: Number(need) }, (r) =>
    r.id ? say("You're in line", () => void act('leave_line', { entry: r.id })) : say("You're in")));
  if (more) void act('add_time', { ...visit, minutes: Number(more) }, `Added ${more} min`);
  if (door) void act('set_door', { ...visit, door }, `Door set to ${DOORS[door as Door].choice.toLowerCase()}`);
  if (reply) void act('answer_knock', { ...visit, knock: Number(id), reply }, 'Answered');
  if (action === 'knock') withName(() => void act('knock', { ...visit, person: me }, 'You knocked'));
  if (action === 'done') void act('done', visit, 'Marked as done');
  if (action === 'check-in') void act('check_in', { reservation: Number(id) }, 'Checked in');
  if (action === 'take-turn') void act('take_turn', { entry: b.line[0]?.id }, isMe(b.line[0]?.who) ? "You're in" : `${b.line[0]?.who} is in`);
  if (action === 'skip') void act('leave_line', { entry: b.line[0]?.id }, `${b.line[0]?.who} left the line`);
};
$('line').onclick = (e) => {
  const id = (e.target as HTMLElement).dataset.leave;
  if (id) void act('leave_line', { entry: Number(id) }, 'Removed from the line');
};

// ------------------------------------------------------------- reservations

let draft: { id?: number; bathroom: number; day: number; start: number; minutes: number; door: Door };
function openReserve(d: number, start: number, r?: Reservation) {
  const b = bath();
  draft = r ? { id: r.id, bathroom: b.id, day: d, start: r.start, minutes: (r.end - r.start) / MIN, door: r.door }
    : { bathroom: b.id, day: d, start, minutes: fits(b, start, 30) ? 30 : 15, door: 'private' };
  input('reserve-name').value = r?.who ?? me;
  $('people').innerHTML = state!.people.map((p) => `<option value="${esc(p.name)}">`).join('');
  drawReserve();
  dialog('reserve').showModal();
}
function drawReserve() {
  const b = bath(), { id, start, minutes, door } = draft;
  $('reserve-title').textContent = `${id ? 'Change' : 'Reserve'} ${b.name}, ${dayName(draft.day)}`;
  const options = starts(draft.day).filter((s) => fits(b, s, 15, id));
  if (!options.includes(start)) options.unshift(start);
  $('reserve-start').innerHTML = options.map((s) => `<option value="${s}">${time(s)}</option>`).join('');
  $<HTMLSelectElement>('reserve-start').value = String(start);
  $('reserve-length').innerHTML = RESERVE_LENGTHS.map((m) => `<button type="button" data-minutes="${m}" aria-pressed="${m === minutes}" ${fits(b, start, m, id) ? '' : 'disabled'}>${m === 60 ? '1 hour' : `${m} min`}</button>`).join('');
  $('reserve-door').innerHTML = doorButtons(door);
  const ok = fits(b, start, minutes, id);
  $('reserve-note').textContent = ok ? `${time(start)} to ${time(start + minutes * MIN)}. Check in by ${time(start + GRACE)} to keep it.` : 'That runs into another reservation. Pick a shorter time.';
  $('reserve-note').className = ok ? '' : 'bad';
  $<HTMLButtonElement>('reserve-save').disabled = !ok;
  $('reserve-save').textContent = id ? 'Save changes' : 'Reserve it';
  $('reserve-cancel').hidden = !id;
}
$('new-reservation').onclick = () => {
  for (let d = day; d < DAYS; d++) {
    const free = starts(d).filter((s) => fits(bath(), s, 15));
    const pick = d ? free.find((s) => minuteOf(s) >= 480) ?? free[0] : free[0];
    if (pick) return openReserve(d, pick);
  }
  say('Every time in the next 7 days is taken');
};
$('grid').onclick = (e) => {
  const id = (e.target as HTMLElement).closest<HTMLElement>('.bk')?.dataset.reservation;
  if (id) { const r = state!.reservations.find((x) => x.id === Number(id)); if (r?.status === 'waiting') openReserve(day, r.start, r); return; }
  const start = at(day, Math.floor((e.clientY - $('grid').getBoundingClientRect().top) / PX / 15) * 15);
  if (start >= now() && fits(bath(), start, 15)) openReserve(day, start);
};
$('reserve-start').onchange = (e) => { draft.start = Number((e.target as HTMLSelectElement).value); drawReserve(); };
$('reserve-length').onclick = (e) => { const m = (e.target as HTMLElement).dataset.minutes; if (m) { draft.minutes = Number(m); drawReserve(); } };
$('reserve-door').onclick = (e) => { const d = (e.target as HTMLElement).dataset.door; if (d) { draft.door = d as Door; drawReserve(); } };
$('reserve').onsubmit = async (e) => {
  e.preventDefault();
  const person = input('reserve-name').value.trim();
  if (!person) return;
  const { id, start, minutes, door, bathroom } = draft;
  const result = await act('reserve', { bathroom, reservation: id, person, start, minutes, door }, (r) =>
    id ? say('Reservation changed') : say(`Reserved for ${time(start)}`, () => void act('cancel', { reservation: r.id })));
  if (!result) return;
  if (!me) { me = state!.people.find((p) => same(p.name, person))?.name ?? person; saved.set('me', me); }
  dialog('reserve').close();
  day = draft.day;
  draw();
  showSchedule(minuteOf(start));
};
$('reserve-cancel').onclick = async () => {
  const r = state!.reservations.find((x) => x.id === draft.id);
  if (!r) return dialog('reserve').close();
  const again = { bathroom: r.bathroom, person: r.who, start: r.start, minutes: (r.end - r.start) / MIN, door: r.door };
  if (await act('cancel', { reservation: r.id }, () => say('Reservation cancelled', () => void act('reserve', again)))) dialog('reserve').close();
};

// ------------------------------------------------------------------ running

document.querySelectorAll<HTMLElement>('[data-close]').forEach((b) => { b.onclick = () => b.closest('dialog')!.close(); });
let lastRefresh = 0;
setInterval(() => {
  if (document.hidden || !key) return;
  if (state) draw();
  // Check every 3 seconds, and straight away when a countdown runs out.
  const expired = state?.bathrooms.some((b) => deadline(b, state!.reservations) <= now()
    || (b.status === 'free' && waiting(b, state!.reservations).some((r) => r.start <= now())));
  if (Date.now() - lastRefresh >= (expired ? 900 : 3000)) { lastRefresh = Date.now(); void refresh(); }
}, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
window.addEventListener('hashchange', () => {
  const linked = linkedKey();
  if (linked && linked !== key) void openLink(linked); else showKeyInUrl();
});
const linked = linkedKey();
if (linked && linked !== key) void openLink(linked);
else {
  showKeyInUrl();
  draw();
  void refresh().then(() => { if (state) { showSchedule(); syncAlerts(); } });
}
