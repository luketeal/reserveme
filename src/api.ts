export type Door = 'private' | 'knock' | 'open';
export interface Entry { id: number; who: string; minutes: number }
export type Reply = 'come_in' | 'wait';
export interface Knock { id: number; who: string; at: number; reply: Reply | null }
export interface Bathroom {
  id: number; name: string; status: 'use' | 'held' | 'turn' | 'free'; freeSince: number;
  visit: { id: number; who: string; until: number; door: Door } | null;
  upAt: number | null; line: Entry[];
  /** Missing until the database has been updated with the latest setup.sql. */
  knocks?: Knock[];
}
export interface Reservation {
  id: number; bathroom: number; who: string; start: number; end: number;
  door: Door; status: 'waiting' | 'in' | 'done' | 'lost';
}
export interface State {
  now: number;
  /** Null until someone names the household. Missing until the database has the latest setup.sql. */
  name?: string | null;
  /** Set once the alerts function is running. */
  alertKey?: string | null;
  people: { id: number; name: string }[]; bathrooms: Bathroom[]; reservations: Reservation[] }

const url = import.meta.env.VITE_SUPABASE_URL?.trim().replace(/\/+$/, '');
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY?.trim();

/** `code` is a rule the database refused on, or 'offline' if it could not be reached. */
export class ApiError extends Error {
  constructor(public code: string) { super(code); }
}

async function rpc<T>(name: string, body: object): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: publishableKey ?? '' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  } catch { throw new ApiError('offline'); }
  if (res.ok) return res.json();
  const error = await res.json().catch(() => null);
  // P0001 is a rule raised by our own functions; anything else is a server problem.
  throw new ApiError(error?.code === 'P0001' ? error.message : 'offline');
}

export const createHousehold = (bathroom: string) => rpc<{ key: string; state: State }>('create_household', { p_bathroom: bathroom });
export const householdState = (key: string) => rpc<State>('household_state', { p_key: key });
export const householdAction = (key: string, action: string, args: object) =>
  rpc<{ id: number | null; state: State }>('household_action', { p_key: key, p_action: action, p_args: args });

const messages: Record<string, string> = {
  offline: "That didn't go through. Check your connection and try again.",
  no_household: 'No household has that key. Check it and try again.',
  changed: 'Someone just changed this. Here is the latest.',
  already: "You're already in there or in line.",
  just_knocked: 'You just knocked. Give them a few seconds.',
  just_tested: 'Give it a few seconds, then try again.',
  overlap: 'Someone else has part of that time. Pick another.',
  bad_time: 'That time has passed or is too far ahead. Pick another.',
  bad_name: 'Names need 1 to 24 characters.',
  too_long: 'You can stay up to 2 hours from now.',
  too_many: "That's as many as a household can have.",
  last_bathroom: 'A household needs at least one bathroom.',
  slow_down: 'Too many new households right now. Try again in an hour.',
};
export const explain = (e: unknown) => messages[e instanceof ApiError ? e.code : ''] ?? 'Something went wrong. Try again.';
