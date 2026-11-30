// Scheduled work (cron every minute): read the application inbox every few minutes, else scan
// the one board most overdue for its hourly scan, otherwise backfill descriptions; send the daily notification at NOTIFY_HOUR.
// One board per tick keeps each invocation small for the Workers free plan; 60 ticks an
// hour comfortably covers 43 boards, so every board is rescanned about once an hour.
import { boardUrl, fetchJSON, normalize, normalizeGreenhouseDetail, prefixFor, type Ats, type Posting } from '../shared/boards';
import { ANALYSIS_VERSION, isRelevant, scoreJob } from '../shared/score';
import { localNow, type Env } from './env';
import { maybeSendPrepDone, maybeSendStrongAlert } from './alerts';
import { sendDailyNotification } from './push';
import { checkMail, mailDue, maybeRequestMailReview, maybeSendMailAlert } from './mail';
import { maybeSendStudyReady } from './study';
import { checkFlaggedForms, maybeDailyPrep } from './prep';

const RESCAN_AFTER_MINUTES = 55;
const BACKFILL_PER_TICK = 8;
const REANALYZE_PER_TICK = 60;
const KEEP_SCAN_LOG_DAYS = 30;

interface BoardRow { slug: string; ats: Ats; company: string; startup: number }

export async function nextDueBoard(env: Env, now = new Date()): Promise<BoardRow | null> {
  const cutoff = new Date(now.getTime() - RESCAN_AFTER_MINUTES * 60_000).toISOString();
  return env.DB.prepare(
    `SELECT slug, ats, company, startup FROM boards
     WHERE enabled = 1 AND (last_scanned_at IS NULL OR last_scanned_at < ?)
     ORDER BY last_scanned_at IS NOT NULL, last_scanned_at LIMIT 1`,
  ).bind(cutoff).first<BoardRow>();
}

export async function tick(env: Env, now = new Date()): Promise<string> {
  const { day, hour } = localNow(env, now);
  const notifyHour = parseInt(env.NOTIFY_HOUR || '7', 10);

  // Every MAIL_EVERY_MINUTES (default 5) the tick reads the application inbox instead of
  // scanning a board; the other ~48 ticks an hour still cover all 43 boards.
  let did: string;
  if (await mailDue(env, now)) {
    did = await checkMail(env, now);
    const review = await maybeRequestMailReview(env, now).catch(() => null);
    if (review?.status === 200) did += '; asked Claude to review mail';
  } else {
    const board = await nextDueBoard(env, now);
    if (board) did = await scanBoard(env, board, day, now);
    else {
      const forms = await checkFlaggedForms(env, now).catch(() => 0);
      did = forms ? `checked ${forms} application forms` : `backfilled ${await backfillDescriptions(env, now)} descriptions`;
    }
  }

  // Board scans take nearly every tick, so stale breakdowns are caught up a small batch at a
  // time on every tick (a no-op query once everything is on ANALYSIS_VERSION).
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
      await env.DB.prepare('DELETE FROM scans WHERE ran_at < ?').bind(cutoff).run();
    }
  }
  return did;
}

export async function scanBoard(env: Env, b: BoardRow, day: string, now = new Date()): Promise<string> {
  const iso = now.toISOString();
  const label = `${b.ats}:${b.slug}`;
  let postings: Posting[];
  try {
    postings = normalize(b.ats, b.slug, await fetchJSON(boardUrl(b.ats, b.slug)));
  } catch (e) {
    const msg = String((e as Error).message ?? e).slice(0, 300);
    await env.DB.batch([
      env.DB.prepare('UPDATE boards SET last_scanned_at = ?, last_error = ? WHERE ats = ? AND slug = ?').bind(iso, msg, b.ats, b.slug),
      env.DB.prepare('INSERT INTO scans (ran_at, day, board, ok, error) VALUES (?, ?, ?, 0, ?)').bind(iso, day, label, msg),
    ]);
    return `${label} failed: ${msg}`;
  }

  const matches = postings.filter((p) => isRelevant(p.title, p.location));
  const ids = matches.map((m) => m.id);
  const existing = new Set<string>();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const rs = await env.DB.prepare(`SELECT id FROM jobs WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all<{ id: string }>();
    rs.results.forEach((r) => existing.add(r.id));
  }

  const stmts: D1PreparedStatement[] = [];
  let fresh = 0;
  for (const p of matches) {
    if (existing.has(p.id)) {
      // Rescore when the board gives a description (Ashby/Lever); Greenhouse rows keep theirs
      // and are rescored by backfillDescriptions.
      // The WHERE clauses skip rows where nothing changed, so hourly rescans write each
      // posting about once a day (D1 counts only rows actually written).
      if (p.description) {
        const { score, reasons, analysis } = scoreJob({ title: p.title, location: p.location, description: p.description,
          compMin: p.compMin, compMax: p.compMax, startup: !!b.startup });
        stmts.push(env.DB.prepare(
          `UPDATE jobs SET title = ?1, location = ?2, url = ?3, last_seen = ?4, closed = 0,
             comp_text = CASE WHEN ?5 <> '' THEN ?5 ELSE comp_text END,
             comp_min = COALESCE(?6, comp_min), comp_max = COALESCE(?7, comp_max),
             description = ?8, score = ?9, score_reasons = ?10, analysis = ?12, analysis_v = ?13
           WHERE id = ?11 AND (last_seen <> ?4 OR closed = 1 OR title <> ?1 OR location <> ?2 OR url <> ?3
             OR description <> ?8 OR score <> ?9 OR analysis_v <> ?13)`,
        ).bind(p.title, p.location, p.url, day, p.compText, p.compMin, p.compMax, p.description, score, JSON.stringify(reasons), p.id,
          JSON.stringify(analysis), ANALYSIS_VERSION));
      } else {
        stmts.push(env.DB.prepare(
          `UPDATE jobs SET title = ?1, location = ?2, url = ?3, last_seen = ?4, closed = 0
           WHERE id = ?5 AND (last_seen <> ?4 OR closed = 1 OR title <> ?1 OR location <> ?2 OR url <> ?3)`,
        ).bind(p.title, p.location, p.url, day, p.id));
      }
    } else {
      fresh++;
      const { score, reasons, analysis } = scoreJob({ title: p.title, location: p.location, description: p.description,
        compMin: p.compMin, compMax: p.compMax, startup: !!b.startup });
      stmts.push(env.DB.prepare(
        `INSERT INTO jobs (id, company, title, location, url, comp_text, comp_min, comp_max, description, posted_at,
           first_seen, last_seen, score, score_reasons, analysis, analysis_v, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(p.id, b.company, p.title, p.location, p.url, p.compText, p.compMin, p.compMax, p.description, p.postedAt,
        day, day, score, JSON.stringify(reasons), JSON.stringify(analysis), ANALYSIS_VERSION, iso));
    }
  }
  // Postings that disappeared from this board are marked closed.
  stmts.push(env.DB.prepare(`UPDATE jobs SET closed = 1 WHERE id LIKE ? AND last_seen < ? AND closed = 0`)
    .bind(`${prefixFor(b.ats)}:${b.slug}:%`, day));
  stmts.push(env.DB.prepare('UPDATE boards SET last_scanned_at = ?, last_error = NULL, last_count = ? WHERE ats = ? AND slug = ?')
    .bind(iso, postings.length, b.ats, b.slug));
  stmts.push(env.DB.prepare('INSERT INTO scans (ran_at, day, board, ok, total, matched, new_count) VALUES (?, ?, ?, 1, ?, ?, ?)')
    .bind(iso, day, label, postings.length, matches.length, fresh));
  for (let i = 0; i < stmts.length; i += 50) await env.DB.batch(stmts.slice(i, i + 50));
  return `${label}: ${postings.length} postings, ${matches.length} matched, ${fresh} new`;
}

/** Greenhouse list endpoints don't include descriptions; fetch a few per tick and rescore. */
export async function backfillDescriptions(env: Env, now = new Date()): Promise<number> {
  const rows = await env.DB.prepare(
    `SELECT j.id, j.title, j.location, j.comp_min, j.comp_max, b.startup
     FROM jobs j JOIN boards b ON b.ats = 'greenhouse' AND j.id LIKE 'gh:' || b.slug || ':%'
     WHERE j.description = '' AND j.closed = 0 ORDER BY j.first_seen DESC LIMIT ?`,
  ).bind(BACKFILL_PER_TICK).all<{ id: string; title: string; location: string; comp_min: number | null; comp_max: number | null; startup: number }>();
  let n = 0;
  for (const r of rows.results) {
    const [, slug, jobId] = r.id.split(':');
    try {
      const d = normalizeGreenhouseDetail(await fetchJSON(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${jobId}`));
      const compMin = r.comp_min ?? d.compMin;
      const compMax = r.comp_max ?? d.compMax;
      const { score, reasons, analysis } = scoreJob({ title: r.title, location: r.location, description: d.description,
        compMin, compMax, startup: !!r.startup });
      await env.DB.prepare(
        `UPDATE jobs SET description = ?, comp_min = ?, comp_max = ?,
           comp_text = CASE WHEN comp_text = '' THEN ? ELSE comp_text END, score = ?, score_reasons = ?, analysis = ?, analysis_v = ?
         WHERE id = ?`,
      ).bind(d.description || '(no description)', compMin, compMax, d.compText, score, JSON.stringify(reasons),
        JSON.stringify(analysis), ANALYSIS_VERSION, r.id).run();
      n++;
    } catch {
      await env.DB.prepare(`UPDATE jobs SET description = '(description unavailable)' WHERE id = ?`).bind(r.id).run();
    }
  }
  return n;
}

/**
 * Re-scores stored postings whose analysis predates ANALYSIS_VERSION (and fills the breakdown
 * for rows saved before it existed). Pure CPU on stored text, batched writes; runs on spare ticks.
 */
export async function reanalyze(env: Env, limit = REANALYZE_PER_TICK): Promise<number> {
  const rows = await env.DB.prepare(
    `SELECT id, title, location, description, comp_min, comp_max,
       COALESCE((SELECT MAX(startup) FROM boards b WHERE b.company = jobs.company), 0) AS startup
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
