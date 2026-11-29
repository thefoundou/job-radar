// "Prepare now": asks the Claude cloud routine ("Job Radar prep") to prepare flagged jobs
// immediately by calling its webhook. Rate-limited so repeated taps don't start duplicate runs.
import { localNow, type Env } from './env';
import { fetchForm } from '../shared/forms';
import { dueCompanies } from './study';
import { companyInfo } from './companies';

export const PREP_COOLDOWN_MINUTES = 10;

export async function prepStatus(env: Env) {
  const last = await env.DB.prepare(`SELECT value FROM state WHERE key = 'last_prep_request'`).first<{ value: string }>();
  return { configured: !!env.PREP_WEBHOOK_URL, last_requested_at: last?.value ?? null };
}

export async function requestPrep(env: Env, now = new Date()): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!env.PREP_WEBHOOK_URL) return { status: 503, body: { error: 'Prepare now is not set up yet (PREP_WEBHOOK_URL secret missing).' } };
  const flagged = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'flagged'`).first<{ n: number }>())?.n ?? 0;
  if (!flagged) return { status: 400, body: { error: 'Nothing is flagged. Tap Prepare on a job first.' } };

  const { last_requested_at } = await prepStatus(env);
  if (last_requested_at) {
    const waitMs = new Date(last_requested_at).getTime() + PREP_COOLDOWN_MINUTES * 60_000 - now.getTime();
    if (waitMs > 0) {
      return { status: 429, body: { error: `Claude was asked ${Math.round((PREP_COOLDOWN_MINUTES * 60_000 - waitMs) / 60_000)} min ago and is probably still working. Try again in ${Math.ceil(waitMs / 60_000)} min.`, last_requested_at } };
    }
  }

  const text = `Prepare now: ${flagged} flagged job${flagged === 1 ? '' : 's'} in Job Radar (requested ${now.toISOString()}).`;
  const err = await fireRoutine(env, text, { flagged });
  if (err) return { status: 502, body: { error: err } };
  await env.DB.prepare(`INSERT INTO state (key, value) VALUES ('last_prep_request', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(now.toISOString()).run();
  return { status: 200, body: { ok: true, flagged, requested_at: now.toISOString() } };
}

/** Calls the "Job Radar prep" routine's webhook. Returns an error message, or null on success. */
export async function fireRoutine(env: Env, text: string, extra: Record<string, unknown> = {}): Promise<string | null> {
  if (!env.PREP_WEBHOOK_URL) return 'The Claude routine webhook is not set up (PREP_WEBHOOK_URL secret missing).';
  // The routine webhook is an Anthropic API endpoint: it needs anthropic-version, and an
  // optional anthropic-beta value (PREP_WEBHOOK_BETA) if the trigger's example request shows one.
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'anthropic-version': '2023-06-01' };
  if (env.PREP_WEBHOOK_BETA) headers['anthropic-beta'] = env.PREP_WEBHOOK_BETA;
  if (env.PREP_WEBHOOK_TOKEN) headers.Authorization = `Bearer ${env.PREP_WEBHOOK_TOKEN}`;
  let r: Response;
  try {
    r = await fetch(env.PREP_WEBHOOK_URL, { method: 'POST', headers, body: JSON.stringify({ text, ...extra }) });
  } catch (e) {
    return `Couldn't reach Claude: ${(e as Error).message}`;
  }
  if (!r.ok) {
    const detail = (await r.text().catch(() => '')).slice(0, 200);
    return `Claude's webhook answered ${r.status}${detail ? `: ${detail}` : ''}`;
  }
  return null;
}

// ---- Form checks, the prep queue and the work-gated daily run ------------------------------


const FORM_RECHECK_HOURS = 24;

/** Fetches and stores one job's application-form check. Never throws. */
export async function checkJobForm(env: Env, id: string, now = new Date()): Promise<string> {
  const row = await env.DB.prepare('SELECT description FROM jobs WHERE id = ?').bind(id).first<{ description: string }>();
  if (!row) return 'not found';
  let form: unknown;
  try { form = await fetchForm(id, row.description ?? '', now); }
  catch (e) { form = { error: String((e as Error).message ?? e).slice(0, 200), checked_at: now.toISOString() }; }
  await env.DB.prepare('UPDATE jobs SET form = ?, form_checked_at = ? WHERE id = ?').bind(JSON.stringify(form), now.toISOString(), id).run();
  return (form as any).verdict ?? 'error';
}

/** Spare cron ticks: check forms of flagged jobs that haven't been checked in the last day. */
export async function checkFlaggedForms(env: Env, now = new Date(), limit = 3): Promise<number> {
  const cutoff = new Date(now.getTime() - FORM_RECHECK_HOURS * 3600_000).toISOString();
  const rs = await env.DB.prepare(
    `SELECT id FROM jobs WHERE status = 'flagged' AND (form_checked_at IS NULL OR form_checked_at < ?) ORDER BY score DESC LIMIT ?`,
  ).bind(cutoff, limit).all<{ id: string }>();
  for (const r of rs.results) await checkJobForm(env, r.id, now);
  return rs.results.length;
}

export const parseForm = (s: string | null | undefined) => { if (!s) return null; try { return JSON.parse(s); } catch { return null; } };

/** Everything the prep routine needs in one call: top flagged jobs with description, form check and company profile. */
export async function prepQueue(env: Env, limit = 5, now = new Date()) {
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'flagged'`).first<{ n: number }>())?.n ?? 0;
  const rs = await env.DB.prepare(
    `SELECT id, company, title, location, url, comp_text, comp_min, comp_max, score, score_reasons, notes, description, form, form_checked_at
     FROM jobs WHERE status = 'flagged' ORDER BY score DESC LIMIT ?`,
  ).bind(limit).all<any>();
  const jobs = [];
  for (const r of rs.results) {
    if (!r.form_checked_at) { await checkJobForm(env, r.id, now); r.form = (await env.DB.prepare('SELECT form FROM jobs WHERE id = ?').bind(r.id).first<{ form: string }>())?.form; }
    const { form_checked_at: _f, ...rest } = r;
    jobs.push({ ...rest, score_reasons: JSON.parse(r.score_reasons || '[]'), form: parseForm(r.form), company_info: await companyInfo(env, r.company, r.location) });
  }
  const study = await dueCompanies(env, now, 2);
  return { flagged_total: total, jobs, study_due: study.total, study_companies: study.companies.map((c) => c.company) };
}

/**
 * Daily run at PREP_DAILY_HOUR (local; default 6): calls the prep routine only when something is
 * flagged or interview research is due, so an empty day costs no Claude run. Replaces the routine's
 * own daily schedule (turn that off in claude.ai).
 */
export async function maybeDailyPrep(env: Env, now = new Date()): Promise<string | null> {
  if (!env.PREP_WEBHOOK_URL || env.PREP_DAILY_HOUR === 'off') return null;
  const { day, hour } = localNow(env, now);
  if (hour !== parseInt(env.PREP_DAILY_HOUR || '6', 10)) return null;
  const done = await env.DB.prepare(`SELECT value FROM state WHERE key = 'last_daily_prep'`).first<{ value: string }>();
  if (done?.value === day) return null;
  await env.DB.prepare(`INSERT INTO state (key, value) VALUES ('last_daily_prep', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(day).run();
  const flagged = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE status = 'flagged'`).first<{ n: number }>())?.n ?? 0;
  const study = (await dueCompanies(env, now, 1)).total;
  if (!flagged && !study) return 'daily prep: nothing to do, routine not called';
  const { last_requested_at } = await prepStatus(env);
  if (last_requested_at && now.getTime() - new Date(last_requested_at).getTime() < 3 * 3600_000) return 'daily prep: a run was requested in the last 3 h, skipped';
  const err = await fireRoutine(env, `Daily prep: ${flagged} flagged job(s), ${study} company(ies) due for interview research (${now.toISOString()}).`, { flagged, study });
  if (err) return `daily prep failed: ${err}`;
  await env.DB.prepare(`INSERT INTO state (key, value) VALUES ('last_prep_request', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(now.toISOString()).run();
  return `daily prep: routine called (${flagged} flagged, ${study} research)`;
}
