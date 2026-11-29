#!/usr/bin/env node
// One-time Gmail sign-in for the application inbox.
//   npm run gmail:auth -- /path/to/client_secret_....json
// Reads the OAuth client file you downloaded from Google Cloud (type "Desktop app"), opens the
// Google consent page, catches the redirect on 127.0.0.1, and stores GMAIL_CLIENT_ID,
// GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN as Worker secrets. Nothing secret is printed.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';

const SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const file = process.argv[2];
if (!file) { console.error('Usage: npm run gmail:auth -- /path/to/client_secret.json'); process.exit(1); }
const raw = JSON.parse(readFileSync(file, 'utf8'));
const c = raw.installed || raw.web;
if (!c?.client_id || !c?.client_secret) { console.error('That file has no client_id / client_secret.'); process.exit(1); }

const b64u = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const verifier = b64u(randomBytes(32));
const challenge = b64u(createHash('sha256').update(verifier).digest());
const stateTok = b64u(randomBytes(16));

const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
  if (u.searchParams.get('state') !== stateTok) { res.writeHead(400).end('State mismatch'); return; }
  const code = u.searchParams.get('code');
  if (!code) { res.writeHead(400).end(`Google said: ${u.searchParams.get('error') || 'no code'}`); finish(1); return; }
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: c.client_id, client_secret: c.client_secret, redirect_uri: redirect,
        grant_type: 'authorization_code', code_verifier: verifier }),
    });
    const t = await r.json();
    if (!t.refresh_token) throw new Error(t.error_description || t.error || 'no refresh token returned');
    const who = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: { Authorization: `Bearer ${t.access_token}` } }).then((x) => x.json());
    for (const [name, value] of [['GMAIL_CLIENT_ID', c.client_id], ['GMAIL_CLIENT_SECRET', c.client_secret], ['GMAIL_REFRESH_TOKEN', t.refresh_token]]) {
      const p = spawnSync('npx', ['wrangler', 'secret', 'put', name], { input: value, stdio: ['pipe', 'inherit', 'inherit'] });
      if (p.status !== 0) throw new Error(`wrangler secret put ${name} failed`);
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`Job Radar can now read ${who.emailAddress}. You can close this tab.`);
    console.log(`\nConnected ${who.emailAddress}. Secrets stored; the Worker reads mail on its next 5-minute tick.`);
    finish(0);
  } catch (e) {
    res.writeHead(500).end(String(e.message));
    console.error(e.message); finish(1);
  }
});
let redirect;
const finish = (code) => setTimeout(() => { server.close(); process.exit(code); }, 300);

server.listen(0, '127.0.0.1', () => {
  redirect = `http://127.0.0.1:${server.address().port}/callback`;
  const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: c.client_id, redirect_uri: redirect, response_type: 'code', scope: SCOPE, access_type: 'offline',
    prompt: 'consent', code_challenge: challenge, code_challenge_method: 'S256', state: stateTok })}`;
  console.log(`Sign in with the job-application Gmail account:\n\n${url}\n`);
  if (process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore', detached: true }).unref();
});
setTimeout(() => { console.error('Timed out waiting for Google (10 min).'); process.exit(1); }, 600_000).unref();
