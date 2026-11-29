// The job-application inbox. Every MAIL_EVERY_MINUTES the cron reads new Gmail messages,
// classifies them with plain rules (src/shared/mail-rules.ts) and acts:
//  - rejection        → job closed out as rejected
//  - received         → job marked applied (if it wasn't yet)
//  - interview/assessment/offer → status moved forward, next step set, phone notification
//  - junk (high confidence, no application match) → archived (or trashed) and labelled
// Everything the rules can't settle is stored with review = 'pending' for Claude, and an optional
// webhook asks the Claude "mail review" routine to read just those.
import { classify, matchJob, planActions, type CandidateJob, type MailKind } from '../shared/mail-rules';
import { inQuietHours } from './alerts';
import { localNow, type Env } from './env';
import { accessToken, Gmail, mailConfigured, parseMessage } from './gmail';
import { pushAll, setPushMessage } from './push';

const PROCESSED = 'Radar-Processed';
const JUNK = 'Radar-Junk';
const PER_RUN = 5;                  // keeps each tick inside the free plan's CPU limit
const KEEP_BODY_DAYS = 30;
export const REVIEW_COOLDOWN_MINUTES = 120;

const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d);

async function getState(env: Env, key: string): Promise<string | null> {
  return (await env.DB.prepare('SELECT value FROM state WHERE key = ?').bind(key).first<{ value: string }>())?.value ?? null;
}
async function setState(env: Env, key: string, value: string): Promise<void> {
  await env.DB.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();
}

/** True when the cron should spend this tick on mail instead of a board scan. */
export async function mailDue(env: Env, now = new Date()): Promise<boolean> {
  if (!mailConfigured(env)) return false;
  const last = await getState(env, 'mail_last_check');
  return !last || now.getTime() - new Date(last).getTime() >= num(env.MAIL_EVERY_MINUTES, 5) * 60_000 - 15_000;
}

export async function mailStatus(env: Env) {
  const pending = await env.DB.prepare(`SELECT COUNT(*) AS n FROM emails WHERE review = 'pending'`).first<{ n: number }>();
  return {
    configured: mailConfigured(env),
    address: env.MAIL_ADDRESS || null,
    last_check: await getState(env, 'mail_last_check'),
    last_result: await getState(env, 'mail_last_result'),
    last_error: await getState(env, 'mail_last_error'),
    pending_review: pending?.n ?? 0,
    review_webhook: !!env.MAIL_REVIEW_WEBHOOK_URL,
  };
}

async function labelIds(env: Env, gm: Gmail): Promise<{ processed: string; junk: string }> {
  const cached = await getState(env, 'mail_label_ids');
  if (cached) return JSON.parse(cached);
  const existing = await gm.labels();
  const find = async (name: string) => existing.find((l) => l.name === name)?.id ?? (await gm.createLabel(name)).id;
  const ids = { processed: await find(PROCESSED), junk: await find(JUNK) };
  await setState(env, 'mail_label_ids', JSON.stringify(ids));
  return ids;
}

const KIND_LABEL: Record<MailKind, string> = { rejection: 'rejection', received: 'application received', interview: 'interview request',
  assessment: 'assessment', offer: 'offer', next_steps: 'recruiter email', verification: 'verification code', junk: 'junk', other: 'email' };

export async function checkMail(env: Env, now = new Date()): Promise<string> {
  const iso = now.toISOString();
  await setState(env, 'mail_last_check', iso);
  try {
    const gm = new Gmail(await accessToken(env));
    const labels = await labelIds(env, gm);
    const ids = await gm.list(`in:inbox -label:${PROCESSED} newer_than:30d`, PER_RUN);
    if (!ids.length) {
      await setState(env, 'mail_last_result', 'no new mail');
      await env.DB.prepare(`DELETE FROM state WHERE key = 'mail_last_error'`).run();
      return 'mail: none new';
    }

    const known = new Set((await env.DB.prepare(`SELECT id FROM emails WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all<{ id: string }>())
      .results.map((r) => r.id));
    const jobs = (await env.DB.prepare(
      `SELECT id, company, title, status FROM jobs WHERE status NOT IN ('new', 'skipped')`,
    ).all<CandidateJob>()).results;

    const done: string[] = [];
    const junk: string[] = [];
    const counts: Record<string, number> = {};
    const alerts: string[] = [];
    const trash = (env.MAIL_JUNK_ACTION || 'archive') === 'trash';

    for (const id of ids) {
      if (known.has(id)) { done.push(id); continue; }
      const mail = parseMessage(await gm.get(id));
      const c = classify(mail);
      const match = matchJob(mail, jobs);
      const job = match.jobId ? jobs.find((j) => j.id === match.jobId) ?? null : null;
      const plan = planActions(c, match, job);
      const actions: string[] = [];
      const stmts: D1PreparedStatement[] = [];

      if (job && (plan.status || plan.nextStep)) {
        const day = localNow(env, now).day;
        const note = `[${day}] Email (${KIND_LABEL[c.kind]}): ${mail.subject.slice(0, 140)}`;
        stmts.push(env.DB.prepare(
          `UPDATE jobs SET status = COALESCE(?1, status),
             applied_on = CASE WHEN ?1 = 'applied' THEN COALESCE(applied_on, ?2) ELSE applied_on END,
             next_step = CASE WHEN ?1 = 'rejected' THEN '' ELSE COALESCE(?3, next_step) END,
             notes = CASE WHEN notes = '' THEN ?4 ELSE notes || char(10) || ?4 END,
             updated_at = ?5
           WHERE id = ?6`,
        ).bind(plan.status, day, plan.nextStep, note, iso, job.id));
        if (plan.status) { actions.push(`status ${job.status} → ${plan.status}`); job.status = plan.status; }
        if (plan.nextStep) actions.push('next step set');
      }
      if (plan.junk) { junk.push(id); actions.push(trash ? 'moved to trash' : 'archived as junk'); }
      if (plan.notify) {
        actions.push('notified');
        alerts.push(`${match.company || mail.fromName || mail.fromAddr}: ${KIND_LABEL[c.kind]}`);
      }
      if (plan.review === 'pending') actions.push('queued for review');

      stmts.push(env.DB.prepare(
        `INSERT INTO emails (id, thread_id, received_at, from_addr, from_name, subject, snippet, body, kind, confidence, signals, links,
           company, job_id, action, review, review_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      ).bind(mail.id, mail.threadId, mail.receivedAt, mail.fromAddr.slice(0, 200), mail.fromName.slice(0, 200), mail.subject.slice(0, 300),
        mail.snippet, plan.junk ? '' : mail.body, c.kind, c.confidence, JSON.stringify(c.signals.slice(0, 6)), JSON.stringify(c.links),
        match.company, job?.id ?? null, actions.join('; '), plan.review, plan.reviewReason.slice(0, 300), iso));
      await env.DB.batch(stmts);
      counts[c.kind] = (counts[c.kind] || 0) + 1;
      if (!plan.junk) done.push(id);
    }

    if (done.length) await gm.batchModify(done, [labels.processed]);
    if (junk.length) {
      if (trash) { await gm.batchModify(junk, [labels.processed, labels.junk]); for (const id of junk) await gm.trash(id); }
      else await gm.batchModify(junk, [labels.processed, labels.junk], ['INBOX', 'UNREAD']);
    }
    if (alerts.length) await queueMailAlerts(env, alerts);

    const summary = `mail: ${Object.entries(counts).map(([k, n]) => `${n} ${k}`).join(', ') || `${done.length} already seen`}`;
    await setState(env, 'mail_last_result', summary);
    await env.DB.prepare(`DELETE FROM state WHERE key = 'mail_last_error'`).run();
    // Bodies of settled emails aren't needed after a while.
    await env.DB.prepare(`UPDATE emails SET body = '' WHERE review <> 'pending' AND body <> '' AND received_at < ?`)
      .bind(new Date(now.getTime() - KEEP_BODY_DAYS * 86400_000).toISOString()).run();
    return summary;
  } catch (e) {
    const msg = String((e as Error).message ?? e).slice(0, 300);
    await setState(env, 'mail_last_error', `${iso} ${msg}`);
    if (/invalid_grant|labels/.test(msg)) await env.DB.prepare(`DELETE FROM state WHERE key = 'mail_label_ids'`).run();
    return `mail failed: ${msg}`;
  }
}

async function queueMailAlerts(env: Env, lines: string[]): Promise<void> {
  const raw = await getState(env, 'mail_alert_pending');
  const list: string[] = raw ? JSON.parse(raw) : [];
  await setState(env, 'mail_alert_pending', JSON.stringify([...list, ...lines].slice(-20)));
}

export function mailAlertText(lines: string[]): { title: string; body: string } {
  if (lines.length === 1) {
    const [who, what] = lines[0].split(/: (?=[^:]*$)/);
    return { title: `${who}: ${what}`, body: 'Open Job Radar → Inbox for the details and next step.' };
  }
  return { title: `${lines.length} application emails need you`, body: lines.slice(0, 3).join(' · ') + (lines.length > 3 ? ` and ${lines.length - 3} more` : '') };
}

/** Interview / assessment / offer emails: one push, held during quiet hours. */
export async function maybeSendMailAlert(env: Env, now = new Date()): Promise<string | null> {
  const raw = await getState(env, 'mail_alert_pending');
  if (!raw) return null;
  if (inQuietHours(localNow(env, now).hour, num(env.QUIET_START, 22), num(env.QUIET_END, 7))) return null;
  await env.DB.prepare(`DELETE FROM state WHERE key = 'mail_alert_pending'`).run();
  const lines: string[] = JSON.parse(raw);
  if (!lines.length) return null;
  await setPushMessage(env, { ...mailAlertText(lines), url: '/#inbox', tag: 'mail' });
  return `mail alert (${lines.length}): ${await pushAll(env)}`;
}

/**
 * Asks the Claude "mail review" routine to read the pending emails, at most once per
 * REVIEW_COOLDOWN_MINUTES and only when something is waiting (and not during quiet hours).
 */
export async function maybeRequestMailReview(env: Env, now = new Date(), force = false): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!env.MAIL_REVIEW_WEBHOOK_URL) return { status: 503, body: { error: 'Mail review webhook is not set up (MAIL_REVIEW_WEBHOOK_URL).' } };
  const pending = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM emails WHERE review = 'pending'`).first<{ n: number }>())?.n ?? 0;
  if (!pending) return { status: 400, body: { error: 'No emails are waiting for review.' } };
  if (!force && inQuietHours(localNow(env, now).hour, num(env.QUIET_START, 22), num(env.QUIET_END, 7))) return { status: 429, body: { error: 'quiet hours' } };
  const last = await getState(env, 'last_mail_review_request');
  const cooldown = (force ? 10 : REVIEW_COOLDOWN_MINUTES) * 60_000;
  if (last && now.getTime() - new Date(last).getTime() < cooldown) {
    return { status: 429, body: { error: `Claude was asked at ${last}; try again later.`, last_requested_at: last } };
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' };
  if (env.PREP_WEBHOOK_BETA) headers['anthropic-beta'] = env.PREP_WEBHOOK_BETA;
  if (env.MAIL_REVIEW_WEBHOOK_TOKEN) headers.Authorization = `Bearer ${env.MAIL_REVIEW_WEBHOOK_TOKEN}`;
  const text = `Mail review: ${pending} application email${pending === 1 ? '' : 's'} in Job Radar need reading (requested ${now.toISOString()}).`;
  let r: Response;
  try { r = await fetch(env.MAIL_REVIEW_WEBHOOK_URL, { method: 'POST', headers, body: JSON.stringify({ text, pending }) }); }
  catch (e) { return { status: 502, body: { error: `Couldn't reach Claude: ${(e as Error).message}` } }; }
  if (!r.ok) return { status: 502, body: { error: `Claude's webhook answered ${r.status}` } };
  await setState(env, 'last_mail_review_request', now.toISOString());
  return { status: 200, body: { ok: true, pending, requested_at: now.toISOString() } };
}
