// Turning phone alerts on and off for this device.
import { householdAction } from './api';

export type Kind = 'turn' | 'knock' | 'reservation' | 'time_up';
/** What this browser can do about alerts right now. */
export type Support = 'ready' | 'blocked' | 'install' | 'none';

const nav = navigator as Navigator & { standalone?: boolean };
/** iPads call themselves Macs, but Macs have no touch screen. */
export const isApple = /iPhone|iPad|iPod/.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
const installed = nav.standalone === true || matchMedia('(display-mode: standalone)').matches;

export function support(): Support {
  // Ask what works, not which browser this is. iPhones offer alerts only once installed.
  if ('serviceWorker' in nav && 'PushManager' in window && 'Notification' in window)
    return Notification.permission === 'denied' ? 'blocked' : 'ready';
  return isApple && !installed ? 'install' : 'none';
}

const registration = () => nav.serviceWorker.register('sw.js').then(() => nav.serviceWorker.ready);
const current = async () => support() === 'ready' && Notification.permission === 'granted'
  ? (await registration()).pushManager.getSubscription() : null;
const bytes = (s: string) => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
const sameKey = (sub: PushSubscription, key: string) => {
  const used = sub.options.applicationServerKey;
  return !used || String(new Uint8Array(used)) === String(bytes(key));
};

function save(household: string, person: string, wants: Kind[], sub: PushSubscription) {
  const { endpoint, keys } = sub.toJSON();
  return householdAction(household, 'save_device', { person, wants, endpoint, p256dh: keys!.p256dh, auth: keys!.auth });
}

/** Call from a tap: phones only show the permission question then. False if they said no. */
export async function turnOn(household: string, person: string, wants: Kind[], alertKey: string): Promise<boolean> {
  if (await Notification.requestPermission() !== 'granted') return false;
  const { pushManager } = await registration();
  let sub = await pushManager.getSubscription();
  if (sub && !sameKey(sub, alertKey)) { await sub.unsubscribe(); sub = null; }
  sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(alertKey) });
  await save(household, person, wants, sub);
  return true;
}

/** Tells the household about this phone again, in case its address or the person changed. False if alerts are off. */
export async function sync(household: string, person: string, wants: Kind[], alertKey: string): Promise<boolean> {
  if (support() !== 'ready' || Notification.permission !== 'granted') return false;
  return turnOn(household, person, wants, alertKey);
}

export async function turnOff(household: string): Promise<void> {
  const sub = await current();
  if (!sub) return;
  // Stop them on the phone first, so they end even if the server can't be reached.
  await sub.unsubscribe();
  await householdAction(household, 'remove_device', { endpoint: sub.endpoint }).catch(() => {});
}

export async function sendTest(household: string): Promise<void> {
  const sub = await current();
  if (sub) await householdAction(household, 'test_alert', { endpoint: sub.endpoint });
}
