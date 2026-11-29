// Scheduled work: scan one due board, backfill descriptions, send the daily notification.
import { boardUrl, fetchJSON, normalize, normalizeGreenhouseDetail, prefixFor, type Ats, type Posting } from '../shared/boards';
import { isRelevant, scoreJob } from '../shared/score';
import { localNow, type Env } from './env';
import { sendDailyNotification } from './push';

const RESCAN_AFTER_HOURS = 12;
const SCAN_WINDOW_HOURS = 4;   // boards are scanned in the 4 hours before NOTIFY_HOUR
const BACKFILL_PER_TICK = 8;

interface BoardRow { slug: string; ats: Ats; company: string; startup: number }

export async function nextDueBoard(env: Env, now = new Date()): Promise<BoardRow | null> {
  const cutoff = new Date(now.getTime() - RESCAN_AFTER_HOURS * 3600_000).toISOString();
  return env.DB.prepare(
    `SELECT slug, ats, company, startup FROM boards
     WHERE enabled = 1 AND (last_scanned_at IS NULL OR last_scanned_at < ?)
     ORDER BY last_scanned_at IS NOT NULL, last_scanned_at LIMIT 1`,
  ).bind(cutoff).first<BoardRow>();
}

export async function tick(env: Env, now = new Date()): Promise<string> {
  const { day, hour } = localNow(env, now);
  const notifyHour = parseInt(env.NOTIFY_HOUR || '7', 10);
  const hoursBefore = (notifyHour - hour + 24) % 24; // 1..4 inside the window
  const inWindow = hoursBefore >= 1 && hoursBefore <= SCAN_WINDOW_HOURS;

  const board = inWindow ? await nextDueBoard(env, now) : null;
  let did: string;
  if (board) did = await scanBoard(env, board, day, now);
  else did = `backfilled ${await backfillDescriptions(env, now)} descriptions`;

  if (hour === notifyHour) {
    const sent = await sendDailyNotification(env, day);
    if (sent) did += `; ${sent}`;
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
      if (p.description) {
        const { score, reasons } = scoreJob({ title: p.title, location: p.location, description: p.description,
          compMin: p.compMin, compMax: p.compMax, startup: !!b.startup });
        stmts.push(env.DB.prepare(
          `UPDATE jobs SET title = ?, location = ?, url = ?, last_seen = ?, closed = 0,
             comp_text = CASE WHEN ? <> '' THEN ? ELSE comp_text END,
             comp_min = COALESCE(?, comp_min), comp_max = COALESCE(?, comp_max),
             description = ?, score = ?, score_reasons = ?
           WHERE id = ?`,
        ).bind(p.title, p.location, p.url, day, p.compText, p.compText, p.compMin, p.compMax, p.description, score, JSON.stringify(reasons), p.id));
      } else {
        stmts.push(env.DB.prepare(`UPDATE jobs SET title = ?, location = ?, url = ?, last_seen = ?, closed = 0 WHERE id = ?`)
          .bind(p.title, p.location, p.url, day, p.id));
      }
    } else {
      fresh++;
      const { score, reasons } = scoreJob({ title: p.title, location: p.location, description: p.description,
        compMin: p.compMin, compMax: p.compMax, startup: !!b.startup });
      stmts.push(env.DB.prepare(
        `INSERT INTO jobs (id, company, title, location, url, comp_text, comp_min, comp_max, description, posted_at,
           first_seen, last_seen, score, score_reasons, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(p.id, b.company, p.title, p.location, p.url, p.compText, p.compMin, p.compMax, p.description, p.postedAt,
        day, day, score, JSON.stringify(reasons), iso));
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
      const { score, reasons } = scoreJob({ title: r.title, location: r.location, description: d.description,
        compMin, compMax, startup: !!r.startup });
      await env.DB.prepare(
        `UPDATE jobs SET description = ?, comp_min = ?, comp_max = ?,
           comp_text = CASE WHEN comp_text = '' THEN ? ELSE comp_text END, score = ?, score_reasons = ?
         WHERE id = ?`,
      ).bind(d.description || '(no description)', compMin, compMax, d.compText, score, JSON.stringify(reasons), r.id).run();
      n++;
    } catch {
      await env.DB.prepare(`UPDATE jobs SET description = '(description unavailable)' WHERE id = ?`).bind(r.id).run();
    }
  }
  return n;
}
