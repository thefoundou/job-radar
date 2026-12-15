// Scheduled work (cron every minute): read the application inbox every few minutes, read new
// Hacker News "Who is hiring?" posts every so often, otherwise scan the boards that are due;
// send the daily notification at NOTIFY_HOUR.
//
// A few hundred boards fit the Workers free plan (10 ms CPU and 50 D1 queries per invocation)
// because each tick scans a batch of boards sized by what they returned last time, fetched in
// parallel (waiting on the network costs no CPU), and only postings that pass the title and
// location filter AND changed since the last scan are converted, scored and written.
// Boards with matching postings are rescanned about hourly (very large ones every 3 hours),
// boards with none every 6 hours, failing boards back off, and a board that answers 404 for
// about two days is switched off.
import { boardUrl, fetchJSON, finishPosting, HttpError, listPostings, normalizeGreenhouseDetail, postingSig, prefixFor,
  type Ats, type RawPosting } from '../shared/boards';
import { ANALYSIS_VERSION, isRelevant, scoreJob } from '../shared/score';
import { localNow, type Env } from './env';
import { maybeSendPrepDone, maybeSendStrongAlert } from './alerts';
import { sendDailyNotification } from './push';
import { checkMail, mailDue, maybeRequestMailReview, maybeSendMailAlert } from './mail';
import { maybeSendStudyReady } from './study';
import { checkFlaggedForms, maybeDailyPrep } from './prep';
import { hnDue, runHn } from './hn';

export const HOT_RESCAN_MINUTES = 55;      // boards whose last scan had matching postings
export const BIG_RESCAN_MINUTES = 180;     // ...when the board is very large (OpenAI, Harvey…)
export const COLD_RESCAN_MINUTES = 360;    // boards with no matching postings
export const BIG_BOARD_KB = 3000;
export const MAX_BOARDS_PER_TICK = 6;
export const TICK_BUDGET_KB = 2500;        // JSON to parse per tick, estimated from last_count
export const DISABLE_AFTER_404S = 6;       // consecutive 404s (backoff spaces them ~2 days apart in total)
const BACKFILL_PER_TICK = 3;               // Greenhouse descriptions fetched alongside a board batch
const BACKFILL_SPARE_TICK = 8;             // ...or on a tick with no board due
const REANALYZE_PER_TICK = 25;
const KEEP_SCAN_LOG_DAYS = 30;

export interface BoardRow {
  slug: string; ats: Ats; company: string; startup: number;
  last_count: number | null; last_matched: number | null; fail_count: number;
}

/** Rough size of a board's JSON in KB: Ashby and Lever lists carry full descriptions, Greenhouse lists don't. */
export const estimateKb = (b: Pick<BoardRow, 'ats' | 'last_count'>): number =>
  b.last_count === null || b.last_count === undefined ? 300 : b.last_count * (b.ats === 'greenhouse' ? 1.5 : b.ats === 'lever' ? 12 : 18);

/** Due boards, most overdue first. `next_scan_at` is '' for boards never scanned, which sorts first. */
export async function dueBoards(env: Env, now = new Date(), limit = 12): Promise<BoardRow[]> {
  const rs = await env.DB.prepare(
    `SELECT slug, ats, company, startup, last_count, last_matched, fail_count FROM boards
     WHERE enabled = 1 AND next_scan_at <= ? ORDER BY next_scan_at LIMIT ?`,
  ).bind(now.toISOString(), limit).all<BoardRow>();
  return rs.results;
}

/** The boards to scan this tick: the most overdue one always, then more while they fit the budget. */
export function pickBatch(due: BoardRow[], budgetKb = TICK_BUDGET_KB, max = MAX_BOARDS_PER_TICK): BoardRow[] {
  const out: BoardRow[] = [];
  let kb = 0;
  for (const b of due) {
    const est = estimateKb(b);
    if (out.length && (out.length >= max || kb + est > budgetKb)) continue;
    out.push(b);
    kb += est;
  }
  return out;
}

/** When a board is next due after a scan. */
export function nextScanAt(now: Date, outcome: { ok: true; matched: number; count: number; ats: Ats } | { ok: false; failCount: number }): string {
  let minutes: number;
  if (outcome.ok) {
    if (!outcome.matched) minutes = COLD_RESCAN_MINUTES;
    else minutes = estimateKb({ ats: outcome.ats, last_count: outcome.count }) > BIG_BOARD_KB ? BIG_RESCAN_MINUTES : HOT_RESCAN_MINUTES;
  } else minutes = Math.min(24 * 60, 60 * 2 ** Math.max(0, outcome.failCount - 1)); // 1h, 2h, 4h … capped at a day
  return new Date(now.getTime() + minutes * 60_000).toISOString();
}

export async function tick(env: Env, now = new Date()): Promise<string> {
  const { day, hour } = localNow(env, now);
  const notifyHour = parseInt(env.NOTIFY_HOUR || '7', 10);

  // Every MAIL_EVERY_MINUTES (default 5, Gmail API mode only) the tick reads the inbox instead
  // of scanning; a Hacker News step runs every 30 minutes to 3 hours; other ticks scan boards.
  let did: string;
  if (await mailDue(env, now)) {
    did = await checkMail(env, now);
    const review = await maybeRequestMailReview(env, now).catch(() => null);
    if (review?.status === 200) did += '; asked Claude to review mail';
  } else if (await hnDue(env, now)) {
    did = await runHn(env, day, now).catch((e) => `hn failed: ${(e as Error).message}`);
  } else {
    const scanned = await scanDue(env, day, now);
    if (scanned) {
      did = scanned;
      const filled = await backfillDescriptions(env, now, BACKFILL_PER_TICK).catch(() => 0);
      if (filled) did += `; backfilled ${filled} descriptions`;
    } else {
      const forms = await checkFlaggedForms(env, now).catch(() => 0);
      did = forms ? `checked ${forms} application forms` : `backfilled ${await backfillDescriptions(env, now, BACKFILL_SPARE_TICK)} descriptions`;
    }
  }

  // Stale breakdowns are caught up a small batch at a time on every tick (a no-op query once
  // everything is on ANALYSIS_VERSION).
  const redone = await reanalyze(env).catch((e) => { console.error('reanalyze failed', e); return 0; });
  if (redone) did += `; re-analyzed ${redone} postings`;

  const daily = await maybeDailyPrep(env, now).catch((e) => `daily prep failed: ${(e as Error).message}`);
  if (daily) did += `; ${daily}`;

  // Event alerts (each is a no-op unless something is pending). At most one per tick: pushes
  // carry no payload and share one stored message, so a second alert waits for the next minute.
  for (const alert of [maybeSendMailAlert, maybeSendPrepDone, maybeSendStudyReady, maybeSendStrongAlert]) {
    try {
      const sent = await alert(env, now);
      if (sent) { did += `; ${sent}`; break; }
    } catch (e) { console.error('alert failed', e); }
  }

  if (hour === notifyHour && !/alert \(/.test(did)) {
    const sent = await sendDailyNotification(env, day);
    if (sent) {
      did += `; ${sent}`;
      const cutoff = new Date(now.getTime() - KEEP_SCAN_LOG_DAYS * 86400_000).toISOString();
      await env.DB.batch([
        env.DB.prepare('DELETE FROM scans WHERE day < ?').bind(cutoff.slice(0, 10)),       // uses the scans_day index
        env.DB.prepare('DELETE FROM scan_days WHERE day < ?').bind(cutoff.slice(0, 10)),
      ]);
    }
  }
  return did;
}

/** Scans this tick's batch of due boards. Null when nothing is due. */
export async function scanDue(env: Env, day: string, now = new Date()): Promise<string | null> {
  const batch = pickBatch(await dueBoards(env, now));
  if (!batch.length) return null;
  await leaseBoards(env, batch, now);
  return (await scanBoards(env, batch, day, now)).join('; ');
}

export const UNFINISHED_SCAN = 'The last scan did not finish: the board may be too large for the free plan’s CPU limit.';

/**
 * Marks the batch as failed and backed off BEFORE scanning; a finished scan overwrites this. If the
 * run is cut off (a very large board over the free plan's 10 ms CPU limit ends the whole
 * invocation), these boards come back after the usual failure backoff and show as failing,
 * instead of staying most overdue and blocking every tick after.
 */
async function leaseBoards(env: Env, batch: BoardRow[], now: Date) {
  await env.DB.batch(batch.map((b) => env.DB.prepare(
    'UPDATE boards SET next_scan_at = ?, fail_count = fail_count + 1, last_error = ? WHERE ats = ? AND slug = ?',
  ).bind(nextScanAt(now, { ok: false, failCount: (b.fail_count ?? 0) + 1 }), UNFINISHED_SCAN, b.ats, b.slug)));
}

interface Existing { id: string; sig: string | null; last_seen: string; closed: number }

/** Scans several boards: fetches in parallel, then compares, scores and writes in shared batches. */
export async function scanBoards(env: Env, boards: BoardRow[], day: string, now = new Date()): Promise<string[]> {
  const iso = now.toISOString();
  const fetched = await Promise.allSettled(boards.map((b) => fetchJSON(boardUrl(b.ats, b.slug))));
  const stmts: D1PreparedStatement[] = [];
  const results: string[] = [];

  const listed: Array<{ b: BoardRow; total: number; matches: RawPosting[] }> = [];
  fetched.forEach((f, i) => {
    const b = boards[i];
    const label = `${b.ats}:${b.slug}`;
    if (f.status === 'rejected') {
      const err = f.reason;
      const msg = String(err?.message ?? err).slice(0, 300);
      const fails = (b.fail_count ?? 0) + 1;
      const gone = err instanceof HttpError && (err.status === 404 || err.status === 410);
      const disable = gone && fails >= DISABLE_AFTER_404S;
      stmts.push(env.DB.prepare(
        `UPDATE boards SET last_scanned_at = ?, last_error = ?, fail_count = ?, next_scan_at = ?, enabled = ?, note = COALESCE(?, note)
         WHERE ats = ? AND slug = ?`,
      ).bind(iso, msg, fails, nextScanAt(now, { ok: false, failCount: fails }), disable ? 0 : 1,
        disable ? `Switched off ${day}: the board answered ${err.status} ${fails} times in a row (removed or renamed).` : null, b.ats, b.slug));
      stmts.push(env.DB.prepare('INSERT INTO scans (ran_at, day, board, ok, error) VALUES (?, ?, ?, 0, ?)').bind(iso, day, label, msg));
      results.push(`${label} failed${disable ? ' (switched off)' : ''}: ${msg}`);
      return;
    }
    const postings = listPostings(b.ats, b.slug, f.value);
    listed.push({ b, total: postings.length, matches: postings.filter((p) => isRelevant(p.title, p.location)) });
  });

  // One lookup for every matched posting in the batch (D1 allows 100 bound parameters).
  const ids = listed.flatMap((l) => l.matches.map((m) => m.id));
  const existing = new Map<string, Existing>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const rs = await env.DB.prepare(`SELECT id, sig, last_seen, closed FROM jobs WHERE id IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk).all<Existing>();
    rs.results.forEach((r) => existing.set(r.id, r));
  }

  let newTotal = 0;
  for (const { b, total, matches } of listed) {
    const label = `${b.ats}:${b.slug}`;
    let fresh = 0;
    let changed = 0;
    for (const raw of matches) {
      const sig = postingSig(raw);
      const old = existing.get(raw.id);
      if (old && old.sig === sig) {
        // Unchanged: only keep last_seen current (once a day) and reopen if it had closed.
        if (old.last_seen !== day || old.closed) {
          stmts.push(env.DB.prepare('UPDATE jobs SET last_seen = ?, closed = 0 WHERE id = ?').bind(day, raw.id));
        }
        continue;
      }
      const p = finishPosting(raw);
      if (!old) {
        fresh++;
        const { score, reasons, analysis } = scoreJob({ title: p.title, location: p.location, description: p.description,
          compMin: p.compMin, compMax: p.compMax, startup: !!b.startup });
        stmts.push(env.DB.prepare(
          `INSERT INTO jobs (id, company, title, location, url, comp_text, comp_min, comp_max, description, posted_at,
             first_seen, last_seen, score, score_reasons, analysis, analysis_v, sig, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
        ).bind(p.id, b.company, p.title, p.location, p.url, p.compText, p.compMin, p.compMax, p.description, p.postedAt,
          day, day, score, JSON.stringify(reasons), JSON.stringify(analysis), ANALYSIS_VERSION, sig, iso));
        continue;
      }
      changed++;
      if (p.description) {
        // Ashby / Lever: the list carries the description, so rescore now.
        const { score, reasons, analysis } = scoreJob({ title: p.title, location: p.location, description: p.description,
          compMin: p.compMin, compMax: p.compMax, startup: !!b.startup });
        stmts.push(env.DB.prepare(
          `UPDATE jobs SET title = ?1, location = ?2, url = ?3, last_seen = ?4, closed = 0,
             comp_text = CASE WHEN ?5 <> '' THEN ?5 ELSE comp_text END,
             comp_min = COALESCE(?6, comp_min), comp_max = COALESCE(?7, comp_max),
             description = ?8, score = ?9, score_reasons = ?10, analysis = ?12, analysis_v = ?13, sig = ?14
           WHERE id = ?11`,
        ).bind(p.title, p.location, p.url, day, p.compText, p.compMin, p.compMax, p.description, score, JSON.stringify(reasons), p.id,
          JSON.stringify(analysis), ANALYSIS_VERSION, sig));
      } else {
        // Greenhouse: the description comes from backfillDescriptions, which rescores.
        stmts.push(env.DB.prepare('UPDATE jobs SET title = ?, location = ?, url = ?, last_seen = ?, closed = 0, sig = ? WHERE id = ?')
          .bind(p.title, p.location, p.url, day, sig, p.id));
      }
    }
    // Postings that disappeared from this board are marked closed. A primary-key range (not LIKE)
    // so only this board's rows are read: ';' is the character after ':'.
    const prefix = `${prefixFor(b.ats)}:${b.slug}:`;
    stmts.push(env.DB.prepare(`UPDATE jobs SET closed = 1 WHERE id >= ? AND id < ? AND last_seen < ? AND closed = 0`)
      .bind(prefix, `${prefix.slice(0, -1)};`, day));
    stmts.push(env.DB.prepare(
      `UPDATE boards SET last_scanned_at = ?, last_error = NULL, last_count = ?, last_matched = ?, fail_count = 0, next_scan_at = ?
       WHERE ats = ? AND slug = ?`,
    ).bind(iso, total, matches.length, nextScanAt(now, { ok: true, matched: matches.length, count: total, ats: b.ats }), b.ats, b.slug));
    stmts.push(env.DB.prepare('INSERT INTO scans (ran_at, day, board, ok, total, matched, new_count) VALUES (?, ?, ?, 1, ?, ?, ?)')
      .bind(iso, day, label, total, matches.length, fresh));
    results.push(`${label}: ${total} postings, ${matches.length} matched, ${fresh} new${changed ? `, ${changed} changed` : ''}`);
    newTotal += fresh;
  }
  // One row per day for the app's summary (cheaper than counting the scan log on every open).
  stmts.push(env.DB.prepare(
    `INSERT INTO scan_days (day, boards, ok, new_count, last_ran) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(day) DO UPDATE SET boards = boards + excluded.boards, ok = ok + excluded.ok,
       new_count = new_count + excluded.new_count, last_ran = excluded.last_ran`,
  ).bind(day, boards.length, listed.length, newTotal, iso));
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return results;
}

/** Greenhouse list endpoints don't include descriptions; fetch a few per tick and rescore. */
export async function backfillDescriptions(env: Env, now = new Date(), limit = BACKFILL_SPARE_TICK): Promise<number> {
  // jobs_backfill is a partial index over exactly these rows (newest first), so this reads only
  // postings still waiting, however large the table gets. Almost all are Greenhouse; any other
  // board's posting with an empty description is settled below so it doesn't block the queue.
  const rows = await env.DB.prepare(
    `SELECT j.id, j.title, j.location, j.comp_min, j.comp_max,
       COALESCE((SELECT b.startup FROM boards b WHERE b.ats = 'greenhouse' AND b.slug = substr(j.id, 4, instr(substr(j.id, 4), ':') - 1)), 0) AS startup
     FROM jobs j WHERE j.description = '' AND j.closed = 0
     ORDER BY j.first_seen DESC LIMIT ?`,
  ).bind(limit).all<{ id: string; title: string; location: string; comp_min: number | null; comp_max: number | null; startup: number }>();
  if (!rows.results.length) return 0;
  const isGh = (id: string) => id.startsWith('gh:');
  const details = await Promise.allSettled(rows.results.map((r) => {
    if (!isGh(r.id)) return Promise.reject(new Error('not a Greenhouse posting'));
    const [, slug, jobId] = r.id.split(':');
    return fetchJSON(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${jobId}`);
  }));
  const stmts: D1PreparedStatement[] = [];
  let n = 0;
  rows.results.forEach((r, i) => {
    const f = details[i];
    if (!isGh(r.id)) {
      stmts.push(env.DB.prepare(`UPDATE jobs SET description = '(no description)' WHERE id = ?`).bind(r.id));
      return;
    }
    if (f.status === 'rejected') {
      stmts.push(env.DB.prepare(`UPDATE jobs SET description = '(description unavailable)' WHERE id = ?`).bind(r.id));
      return;
    }
    const d = normalizeGreenhouseDetail(f.value);
    const compMin = r.comp_min ?? d.compMin;
    const compMax = r.comp_max ?? d.compMax;
    const { score, reasons, analysis } = scoreJob({ title: r.title, location: r.location, description: d.description,
      compMin, compMax, startup: !!r.startup });
    stmts.push(env.DB.prepare(
      `UPDATE jobs SET description = ?, comp_min = ?, comp_max = ?,
         comp_text = CASE WHEN comp_text = '' THEN ? ELSE comp_text END, score = ?, score_reasons = ?, analysis = ?, analysis_v = ?
       WHERE id = ?`,
    ).bind(d.description || '(no description)', compMin, compMax, d.compText, score, JSON.stringify(reasons),
      JSON.stringify(analysis), ANALYSIS_VERSION, r.id));
    n++;
  });
  await env.DB.batch(stmts);
  return n;
}

/**
 * Re-scores stored postings whose analysis predates ANALYSIS_VERSION (and fills the breakdown
 * for rows saved before it existed). Pure CPU on stored text, batched writes; a small batch per tick.
 */
export async function reanalyze(env: Env, limit = REANALYZE_PER_TICK): Promise<number> {
  // Hacker News posts count as startups (the thread is mostly startups); board postings use their board's flag.
  const rows = await env.DB.prepare(
    `SELECT id, title, location, description, comp_min, comp_max,
       CASE WHEN id >= 'hn:' AND id < 'hn;' THEN 1
         ELSE COALESCE((SELECT MAX(startup) FROM boards b WHERE b.company = jobs.company), 0) END AS startup
     FROM jobs WHERE analysis_v < ? LIMIT ?`,
  ).bind(ANALYSIS_VERSION, limit).all<{ id: string; title: string; location: string; description: string;
    comp_min: number | null; comp_max: number | null; startup: number }>();
  const stmts = rows.results.map((r) => {
    const { score, reasons, analysis } = scoreJob({ title: r.title, location: r.location, description: r.description,
      compMin: r.comp_min, compMax: r.comp_max, startup: !!r.startup });
    return env.DB.prepare('UPDATE jobs SET score = ?, score_reasons = ?, analysis = ?, analysis_v = ? WHERE id = ?')
      .bind(score, JSON.stringify(reasons), JSON.stringify(analysis), ANALYSIS_VERSION, r.id);
  });
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return stmts.length;
}
