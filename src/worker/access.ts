// Verifies the Cloudflare Access JWT on every request (defense in depth: Access
// already blocks unauthenticated visitors at the edge once it is configured).
import type { Env } from './env';

const b64urlToBytes = (s: string): Uint8Array => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const b64urlJSON = (s: string) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

let certCache: { url: string; at: number; keys: any[] } | null = null;

async function certs(teamUrl: string): Promise<any[]> {
  if (certCache && certCache.url === teamUrl && Date.now() - certCache.at < 3600_000) return certCache.keys;
  const r = await fetch(`${teamUrl}/cdn-cgi/access/certs`);
  if (!r.ok) throw new Error(`Access certs ${r.status}`);
  const keys = ((await r.json()) as any).keys ?? [];
  certCache = { url: teamUrl, at: Date.now(), keys };
  return keys;
}

export function teamUrl(env: Env): string {
  const d = env.ACCESS_TEAM_DOMAIN.trim().replace(/^https?:\/\//, '').replace(/\/$/, '');
  return `https://${d.includes('.') ? d : `${d}.cloudflareaccess.com`}`;
}

/** Returns null when the request is allowed, or a Response to send instead. */
export async function requireAccess(req: Request, env: Env): Promise<Response | null> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    if (env.DEV_ALLOW_UNAUTH === 'true') return null;
    return new Response('Job Radar is locked: set ACCESS_TEAM_DOMAIN and ACCESS_AUD (see README).', { status: 503 });
  }
  const token = req.headers.get('Cf-Access-Jwt-Assertion')
    ?? req.headers.get('Cookie')?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1];
  if (!token) return new Response('Sign-in required', { status: 401 });
  try {
    const [h, p, sig] = token.split('.');
    const header = b64urlJSON(h);
    const payload = b64urlJSON(p);
    const iss = teamUrl(env);
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    const now = Date.now();
    if (header.alg !== 'RS256') throw new Error('alg');
    if (payload.iss !== iss || !aud.includes(env.ACCESS_AUD) || !(payload.exp * 1000 > now)) throw new Error('claims');
    if (typeof payload.nbf === 'number' && payload.nbf * 1000 > now + 60_000) throw new Error('nbf'); // 60s clock skew
    const jwk = (await certs(iss)).find((k) => k.kid === header.kid);
    if (!jwk) throw new Error('kid');
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(sig), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) throw new Error('sig');
    return null;
  } catch {
    return new Response('Sign-in required', { status: 401 });
  }
}
