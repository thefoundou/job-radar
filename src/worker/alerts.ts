// Two event alerts on top of the daily digest:
//  - Strong matches: new open postings scoring >= ALERT_MIN_SCORE, at most one push every
//    ALERT_EVERY_HOURS, never during quiet hours (QUIET_START..QUIET_END local).
//  - Prep finished: after Claude marks jobs ready_to_submit, one push once it has gone quiet
//    for PREP_SETTLE_MINUTES (so a 5-job run sends a single notification).
import { localNow, type Env } from './env';
import { pushAll, setPushMessage } from './push';

export const PREP_SETTLE_MINUTES = 3;

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

/** True when `hour` falls in [start, end) on a 24h clock that may wrap past midnight. */
export function inQuietHours(hour: number, start: number, end: number): boolean {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

export function strongAlertText(jobs: Array<{ company: string; title: string; score: number }>): { title: string; body: string } {
  const top = jobs[0];
  if (jobs.length === 1) return { title: `Strong match: ${top.company}`, body: `${top.title} · fit ${top.score}` };
  const others = [...new Set(jobs.slice(1).map((j) => j.company))].filter((c) => c !== top.company);
  return {
    title: `${jobs.length} strong new matches`,
    body: `${top.company}: ${top.title} (${top.score})${others.length ? ` · also ${others.slice(0, 3).join(', ')}` : ''}`,
  };
}

export function prepDoneText(jobs: Array<{ company: string }>): { title: string; body: string } {
  const names = [...new Set(jobs.map((j) => j.company))];
  return {
    title: `${jobs.length} application${jobs.length === 1 ? '' : 's'} ready to submit`,
    body: `${names.slice(0, 4).join(', ')}${names.length > 4 ? ` and ${names.length - 4} more` : ''} — open Pipeline to review.`,
  };
}

async function getState(env: Env, key: string): Promise<string | null> {
  return (await env.DB.prepare('SELECT value FROM state WHERE key = ?').bind(key).first<{ value: string }>())?.value ?? null;
}
async function setState(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();
}

export async function maybeSendStrongAlert(env: Env, now = new Date()): Promise<string | null> {
  const minScore = num(env.ALERT_MIN_SCORE, 85);
  const everyMs = num(env.ALERT_EVERY_HOURS, 2) * 3600_000;
  const { hour } = localNow(env, now);
  if (inQuietHours(hour, num(env.QUIET_START, 22), num(env.QUIET_END, 7))) return null;
  const last = await getState(env, 'last_strong_alert');
  if (last && now.getTime() - new Date(last).getTime() < everyMs) return null;

  const rs = await env.DB.prepare(
    `SELECT id, company, title, score FROM jobs
     WHERE alerted_at IS NULL AND closed = 0 AND status = 'new' AND score >= ?
     ORDER BY score DESC LIMIT 20`,
  ).bind(minScore).all<{ id: string; company: string; title: string; score: number }>();
  const jobs = rs.results;
  if (!jobs.length) return null;

  const iso = now.toISOString();
  // Mark everything pending as covered (not just the 20 shown) so the next alert is about newer jobs.
  await env.DB.prepare(`UPDATE jobs SET alerted_at = ? WHERE alerted_at IS NULL AND closed = 0 AND status = 'new' AND score >= ?`)
    .bind(iso, minScore).run();
  await setState(env, 'last_strong_alert', iso);
  await setPushMessage(env, { ...strongAlertText(jobs), url: '/#today', tag: 'strong-match' });
  return `strong alert (${jobs.length}): ${await pushAll(env)}`;
}

/** Called from PATCH when a job becomes ready_to_submit. */
export async function notePrepReady(env: Env, id: string, now = new Date()): Promise<void> {
  const raw = await getState(env, 'prep_ready_pending');
  const pending = raw ? (JSON.parse(raw) as { ids: string[] }) : { ids: [] };
  if (!pending.ids.includes(id)) pending.ids.push(id);
  await setState(env, 'prep_ready_pending', JSON.stringify({ ids: pending.ids, last_at: now.toISOString() }));
}

export async function maybeSendPrepDone(env: Env, now = new Date()): Promise<string | null> {
  const raw = await getState(env, 'prep_ready_pending');
  if (!raw) return null;
  const pending = JSON.parse(raw) as { ids: string[]; last_at: string };
  if (now.getTime() - new Date(pending.last_at).getTime() < PREP_SETTLE_MINUTES * 60_000) return null;
  await env.DB.prepare(`DELETE FROM state WHERE key = 'prep_ready_pending'`).run();
  const ids = pending.ids.slice(0, 50);
  if (!ids.length) return null;
  const rs = await env.DB.prepare(`SELECT company FROM jobs WHERE status = 'ready_to_submit' AND id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids).all<{ company: string }>();
  if (!rs.results.length) return null;
  await setPushMessage(env, { ...prepDoneText(rs.results), url: '/#pipeline', tag: 'prep-done' });
  return `prep-done alert (${rs.results.length}): ${await pushAll(env)}`;
}
