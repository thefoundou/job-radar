// "Prepare now": asks the Claude cloud routine ("Job Radar prep") to prepare flagged jobs
// immediately by calling its webhook. Rate-limited so repeated taps don't start duplicate runs.
import type { Env } from './env';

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
