// Web Push without a payload: the push only wakes the app's service worker, which
// then fetches /api/digest (with the user's Access cookie) to build the notification.
// A payload-less push needs only a VAPID signature, no message encryption.
import { localNow, type Env } from './env';

const b64url = (bytes: ArrayBuffer | Uint8Array) => {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of u) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const b64urlStr = (s: string) => b64url(new TextEncoder().encode(s));

/** The browser push services' hosts (Chrome/Edge via FCM, Firefox, Safari, Windows). The Worker
 *  POSTs a signed request to every saved endpoint, so only these may be saved: anything else would
 *  let a stored URL point the cron at an arbitrary host. */
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'updates.push.services.mozilla.com'];
const PUSH_HOST_SUFFIXES = ['.push.apple.com', '.notify.windows.com'];

export function isPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 1000) return false;
  let u: URL;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
}

async function vapidAuth(env: Env, endpoint: string): Promise<string> {
  if (!env.VAPID_PRIVATE_JWK || !env.VAPID_PUBLIC_KEY) throw new Error('VAPID keys not configured');
  const jwk = JSON.parse(env.VAPID_PRIVATE_JWK);
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const header = b64urlStr(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const payload = b64urlStr(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: env.VAPID_SUBJECT || 'https://example.invalid',
  }));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${header}.${payload}`));
  return `vapid t=${header}.${payload}.${b64url(sig)}, k=${env.VAPID_PUBLIC_KEY}`;
}

/** Sends a wake-up push to every subscription. Returns a short status line. */
export async function pushAll(env: Env): Promise<string> {
  const subs = await env.DB.prepare('SELECT endpoint FROM push_subscriptions').all<{ endpoint: string }>();
  let ok = 0, gone = 0, failed = 0;
  for (const { endpoint } of subs.results) {
    if (!isPushEndpoint(endpoint)) continue; // saved before the allow-list
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: await vapidAuth(env, endpoint), TTL: '43200', Urgency: 'normal', 'Content-Length': '0' },
      });
      if (r.status === 404 || r.status === 410) {
        gone++;
        await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(endpoint).run();
      } else if (r.ok) ok++;
      else failed++;
    } catch { failed++; }
  }
  return `push: ${ok} sent, ${gone} expired, ${failed} failed`;
}

export interface PushMessage { title: string; body: string; url: string; tag: string; at?: string }

/** Pushes carry no payload, so the text is stored here and the service worker fetches it. */
export async function setPushMessage(env: Env, msg: PushMessage): Promise<void> {
  await env.DB.prepare(`INSERT INTO state (key, value) VALUES ('push_message', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify({ ...msg, at: new Date().toISOString() })).run();
}

/** The message for the most recent push; falls back to the daily digest. */
export async function currentPushMessage(env: Env): Promise<PushMessage> {
  const row = await env.DB.prepare(`SELECT value FROM state WHERE key = 'push_message'`).first<{ value: string }>();
  if (row) {
    const m = JSON.parse(row.value) as PushMessage;
    if (m.at && Date.now() - new Date(m.at).getTime() < 6 * 3600_000) return m;
  }
  const d = await digest(env);
  return { title: d.title, body: d.body, url: '/#today', tag: 'daily-digest' };
}

/** Once per local day, at NOTIFY_HOUR: notify if there is anything new or ready. */
export async function sendDailyNotification(env: Env, day: string): Promise<string | null> {
  const last = await env.DB.prepare(`SELECT value FROM state WHERE key = 'last_notified_day'`).first<{ value: string }>();
  if (last?.value === day) return null;
  await env.DB.prepare(`INSERT INTO state (key, value) VALUES ('last_notified_day', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(day).run();
  const d = await digest(env);
  if (d.newToday === 0 && d.ready === 0) return 'nothing to notify';
  await setPushMessage(env, { title: d.title, body: d.body, url: '/#today', tag: 'daily-digest' });
  return pushAll(env);
}

export async function digest(env: Env) {
  const { day } = localNow(env);
  const row = await env.DB.prepare(
    `SELECT
       SUM(first_seen = ?1 AND closed = 0) AS new_today,
       SUM(first_seen = ?1 AND closed = 0 AND score >= 70) AS strong_today,
       SUM(status = 'ready_to_submit') AS ready,
       SUM(status = 'flagged') AS flagged
     FROM jobs`,
  ).bind(day).first<{ new_today: number; strong_today: number; ready: number; flagged: number }>();
  const top = await env.DB.prepare(
    `SELECT company FROM jobs WHERE first_seen = ? AND closed = 0 ORDER BY score DESC LIMIT 3`,
  ).bind(day).all<{ company: string }>();
  const newToday = row?.new_today ?? 0;
  const strong = row?.strong_today ?? 0;
  const ready = row?.ready ?? 0;
  const names = [...new Set(top.results.map((r) => r.company))].join(', ');
  const parts = [`${newToday} new match${newToday === 1 ? '' : 'es'}`];
  if (strong) parts.push(`${strong} strong`);
  if (ready) parts.push(`${ready} ready to submit`);
  return {
    day, newToday, strong, ready, flagged: row?.flagged ?? 0,
    title: 'Job Radar',
    body: parts.join(' · ') + (names ? ` — top: ${names}` : ''),
  };
}
