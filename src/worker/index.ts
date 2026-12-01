import { requireAccess } from './access';
import { handleApi } from './api';
import type { Env } from './env';
import { tick } from './scan';

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const denied = await requireAccess(req, env);
    if (denied) return denied;
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      // Defense in depth against cross-site request forgery: a signed-in browser must not be
      // made to change data by another site. Browsers label those requests cross-site; the
      // Apps Script and routines (service token, no browser) don't send the header at all.
      if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.get('Sec-Fetch-Site') === 'cross-site') {
        return new Response(JSON.stringify({ error: 'cross-site request refused' }), { status: 403, headers: { 'Content-Type': 'application/json' } });
      }
      try {
        return await handleApi(req, env, url);
      } catch (e) {
        console.error(e);
        return new Response(JSON.stringify({ error: 'server error' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
      }
    }
    const res = await env.ASSETS.fetch(req);
    const h = new Headers(res.headers);
    h.set('X-Content-Type-Options', 'nosniff');
    h.set('Referrer-Policy', 'no-referrer');
    h.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src https://www.openstreetmap.org; frame-ancestors 'none'");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },

  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(tick(env).then((msg) => console.log(msg)).catch((e) => console.error('tick failed', e)));
  },
} satisfies ExportedHandler<Env>;
