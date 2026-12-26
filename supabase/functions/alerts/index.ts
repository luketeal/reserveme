// Reserveme alerts: sends push alerts to phones.
//
// Deploy this in Supabase as an Edge Function named "alerts", then open it and
// use Test > Send Request once. That creates the signing keys and tells the
// database where to find this function. It has no settings and no dependencies.
//
// The database calls it with a private token whenever alerts are waiting.
// Each alert is encrypted for one phone (RFC 8291) and signed (RFC 8292).

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(handler: (req: Request) => Promise<Response>): void;
};

interface Alert {
  id: number; device: number; endpoint: string; p256dh: string; auth: string;
  title: string; body: string; event: string; ttl: number;
}
type Bytes = ReturnType<typeof Uint8Array.from>;

const utf8 = (s: string) => new TextEncoder().encode(s) as Bytes;
const join = (...parts: Uint8Array[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
export const toBase64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
export const fromBase64Url = (s: string): Bytes =>
  Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));

async function hkdf(salt: Bytes, secret: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** Encrypts a message so only the phone that subscribed can read it. */
export async function encrypt(message: Bytes, p256dh: string, auth: string, salt?: Bytes, sender?: CryptoKeyPair): Promise<Bytes> {
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
  const theirRaw = fromBase64Url(p256dh);
  const theirs = await crypto.subtle.importKey('raw', theirRaw, ecdh, false, []);
  const ours = sender ?? await crypto.subtle.generateKey(ecdh, false, ['deriveBits']) as CryptoKeyPair;
  salt ??= crypto.getRandomValues(new Uint8Array(16));
  const ourRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ours.publicKey));
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirs }, ours.privateKey, 256));
  const secret = await hkdf(fromBase64Url(auth), shared, join(utf8('WebPush: info\0'), theirRaw, ourRaw), 32);
  const key = await crypto.subtle.importKey('raw', await hkdf(salt, secret, utf8('Content-Encoding: aes128gcm\0'), 16), 'AES-GCM', false, ['encrypt']);
  const iv = await hkdf(salt, secret, utf8('Content-Encoding: nonce\0'), 12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, join(message, new Uint8Array([2]))));
  const recordSize = new Uint8Array([0, 0, 16, 0]); // 4096
  return join(salt, recordSize, new Uint8Array([ourRaw.length]), ourRaw, sealed);
}

/** Proves to the push service that the alert comes from this app. */
export async function authorization(endpoint: string, publicKey: string, privateJwk: string, contact: string): Promise<string> {
  const key = await crypto.subtle.importKey('jwk', JSON.parse(privateJwk), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const part = (value: object) => toBase64Url(utf8(JSON.stringify(value)));
  const claims = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: contact,
  })}`;
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(claims)));
  return `vapid t=${claims}.${toBase64Url(signature)}, k=${publicKey}`;
}

export async function newKeys() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const { kty, crv, x, y, d } = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return {
    publicKey: toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
    privateKey: JSON.stringify({ kty, crv, x, y, d }),
  };
}

type Env = (name: string) => string | undefined;
/** Supabase provides its keys as a JSON list, or singly on older projects. */
const projectKey = (env: Env, list: string, single: string): string => {
  const keys = env(list);
  return (keys && JSON.parse(keys).default) || env(single) || '';
};

export function handler(env: Env, send: typeof fetch = fetch) {
  const url = env('SUPABASE_URL')!;
  const secret = projectKey(env, 'SUPABASE_SECRET_KEYS', 'SUPABASE_SERVICE_ROLE_KEY');
  const rpc = async (name: string, body: object) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', apikey: secret };
    if (!secret.startsWith('sb_')) headers.Authorization = `Bearer ${secret}`; // older keys are sent both ways
    const res = await send(`${url}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`${name}: ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  const reply = (status: number, message: string) => new Response(JSON.stringify({ message }), { status, headers: { 'Content-Type': 'application/json' } });

  async function deliver(alert: Alert, publicKey: string, privateKey: string): Promise<'sent' | 'gone' | 'retry' | 'dropped'> {
    try {
      const body = await encrypt(utf8(JSON.stringify({ title: alert.title, body: alert.body, tag: alert.event })), alert.p256dh, alert.auth);
      const res = await send(alert.endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Authorization: await authorization(alert.endpoint, publicKey, privateKey, url),
          'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: String(alert.ttl), Urgency: 'high',
        },
        body,
        signal: AbortSignal.timeout(8000),
      });
      const detail = res.ok ? '' : (await res.text()).slice(0, 200);
      if (res.ok) return 'sent';
      if (res.status === 404 || res.status === 410) return 'gone';
      console.error(`push service ${new URL(alert.endpoint).host} answered ${res.status} ${detail}`);
      return res.status === 429 || res.status >= 500 ? 'retry' : 'dropped';
    } catch (e) {
      console.error('could not reach the push service', String(e));
      return 'retry';
    }
  }

  return async (req: Request): Promise<Response> => {
    try {
      const token = req.headers.get('x-alert-token');
      if (!token) {
        const keys = await newKeys(); // only kept the first time
        await rpc('alerts_setup', {
          p_url: `${url}/functions/v1/alerts`,
          p_publishable: projectKey(env, 'SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY'),
          p_public: keys.publicKey, p_private: keys.privateKey,
        });
        return reply(200, 'Alerts are ready.');
      }
      const { publicKey, privateKey, alerts } = await rpc('alerts_claim', { p_token: token }) as { publicKey: string; privateKey: string; alerts: Alert[] };
      const results = await Promise.all(alerts.map((a) => deliver(a, publicKey, privateKey)));
      const pick = (...kinds: string[]) => alerts.filter((_, i) => kinds.includes(results[i]!));
      if (alerts.length) await rpc('alerts_report', {
        p_token: token,
        p_sent: pick('sent', 'dropped').map((a) => a.id),
        p_gone: pick('gone').map((a) => a.device),
        p_retry: pick('retry').map((a) => a.id),
      });
      return reply(200, `${pick('sent').length} of ${alerts.length} sent`);
    } catch (e) {
      console.error(String(e));
      return reply(500, 'Alerts are not set up. Run the latest setup.sql, then try again.');
    }
  };
}

if (typeof Deno !== 'undefined') Deno.serve(handler((name) => Deno.env.get(name)));
