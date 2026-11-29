import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestPrep } from '../src/worker/prep';

// Minimal D1 stand-in: answers the two queries prep.ts makes.
function fakeDb(flagged: number, last: string | null) {
  const state: Record<string, string> = last ? { last_prep_request: last } : {};
  return {
    state,
    prepare(sql: string) {
      return {
        bind: (...args: unknown[]) => ({
          run: async () => { if (sql.includes('INSERT INTO state')) state.last_prep_request = String(args[0]); return {}; },
        }),
        first: async () => (sql.includes('COUNT(*)') ? { n: flagged } : state.last_prep_request ? { value: state.last_prep_request } : null),
      };
    },
  };
}
const env = (db: any, url = 'https://hooks.example/fire') => ({ DB: db, PREP_WEBHOOK_URL: url, PREP_WEBHOOK_TOKEN: 'tok' }) as any;

afterEach(() => vi.unstubAllGlobals());

describe('requestPrep', () => {
  it('refuses when not configured or nothing is flagged', async () => {
    expect((await requestPrep(env(fakeDb(3, null), ''))).status).toBe(503);
    expect((await requestPrep(env(fakeDb(0, null)))).status).toBe(400);
  });
  it('calls the webhook with the bearer token and records the time', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const db = fakeDb(2, null);
    const r = await requestPrep(env(db), new Date('2026-11-29T03:00:00Z'));
    expect(r.status).toBe(200);
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe('https://hooks.example/fire');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(db.state.last_prep_request).toBe('2026-11-29T03:00:00.000Z');
  });
  it('rate-limits repeat taps within 10 minutes', async () => {
    vi.stubGlobal('fetch', vi.fn());
    const r = await requestPrep(env(fakeDb(2, '2026-11-29T03:00:00.000Z')), new Date('2026-11-29T03:04:00Z'));
    expect(r.status).toBe(429);
  });
  it('reports webhook failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 401 })));
    const r = await requestPrep(env(fakeDb(1, null)));
    expect(r.status).toBe(502);
    expect(String(r.body.error)).toContain('401');
  });
});
