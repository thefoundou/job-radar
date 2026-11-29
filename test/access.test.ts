import { describe, expect, it } from 'vitest';
import { requireAccess } from '../src/worker/access';

const env = (over: Record<string, string> = {}) => ({ ACCESS_TEAM_DOMAIN: '', ACCESS_AUD: '', ...over }) as any;
const req = (headers: Record<string, string> = {}) => new Request('https://job-radar.example.workers.dev/api/summary', { headers });

describe('requireAccess', () => {
  it('locks the app when Access is not configured', async () => {
    expect((await requireAccess(req(), env()))?.status).toBe(503);
  });
  it('allows local dev only with DEV_ALLOW_UNAUTH', async () => {
    expect(await requireAccess(req(), env({ DEV_ALLOW_UNAUTH: 'true' }))).toBeNull();
  });
  it('rejects requests without or with a malformed Access token', async () => {
    const e = env({ ACCESS_TEAM_DOMAIN: 'myteam', ACCESS_AUD: 'aud123' });
    expect((await requireAccess(req(), e))?.status).toBe(401);
    expect((await requireAccess(req({ 'Cf-Access-Jwt-Assertion': 'not.a.jwt' }), e))?.status).toBe(401);
    const fake = [{ alg: 'RS256', kid: 'k' }, { iss: 'https://evil.example', aud: ['aud123'], exp: 9e9 }]
      .map((o) => Buffer.from(JSON.stringify(o)).toString('base64url')).join('.') + '.c2ln';
    expect((await requireAccess(req({ 'Cf-Access-Jwt-Assertion': fake }), e))?.status).toBe(401);
  });
});
