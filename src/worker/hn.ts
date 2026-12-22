// Hacker News "Ask HN: Who is hiring?" as a source, through the public HN Algolia API.
// Each run reads the comments posted since the last run (oldest first, 100 at a time) in the
// current month's thread and, for each company post in NYC or US-remote:
//   - links to an Ashby / Greenhouse / Lever board add that board to the scan list, so every
//     role there is scanned, scored and tracked like the rest (the post itself isn't stored);
//   - otherwise the post is stored as one posting per company (id hn:<company>), updated when
//     the company reposts next month and closed when it's older than HN_CLOSE_AFTER_DAYS.
import { postingSig } from '../shared/boards';
import { parseHnPost, threadMonth, type HnPost } from '../shared/hn';
import { ANALYSIS_VERSION, scoreJob } from '../shared/score';
import type { Env } from './env';

const ALGOLIA = 'https://hn.algolia.com/api/v1';
const PAGE_SIZE = 100;                     // comments to aim for per run
const WINDOW_MAX = 200;                    // most comments one window may return
const INDEX_LAG_S = 600;
export const MAX_ENABLED_BOARDS = 450;    // past this, posts' boards aren't added (keeps scans within budget)
export const HN_CLOSE_AFTER_DAYS = 45;
/**
 * Boards one HN account may add while they're listed. Anyone can post in the thread, so without a
 * cap one account's many posts could fill every slot up to MAX_ENABLED_BOARDS with boards that
 * don't exist (they're only switched off after DISABLE_AFTER_404S failed scans, about two days).
 */
export const MAX_HN_BOARDS_PER_AUTHOR = 2;    // an un-reposted HN post closes after this long
const FRESH_THREAD_DAYS = 3;              // early in the month posts arrive fast: read every 30 minutes
const UA = { 'User-Agent': 'job-radar (personal job search)', Accept: 'application/json' };

interface Thread { id: number; title: string; createdAtI: number }

async function getState(env: Env, key: string): Promise<string | null> {
  return (await env.DB.prepare('SELECT value FROM state WHERE key = ?').bind(key).first<{ value: string }>())?.value ?? null;
}
const setState = (env: Env, key: string, value: string) =>
  env.DB.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value);

async function getJSON(url: string): Promise<any> {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`${r.status} from hn.algolia.com`);
  return r.json();
}

export const hnEnabled = (env: Env) => (env.HN_SOURCE ?? 'on').toLowerCase() !== 'off';

export async function hnDue(env: Env, now = new Date()): Promise<boolean> {
  if (!hnEnabled(env)) return false;
  const next = await getState(env, 'hn_next_at');
  return !next || next <= now.toISOString();
}

/** The newest "Who is hiring?" thread (posted by the whoishiring account on the 1st of each month). */
export async function latestThread(): Promise<Thread | null> {
  const d = await getJSON(`${ALGOLIA}/search_by_date?tags=story,author_whoishiring&hitsPerPage=6`);
  const hit = (d?.hits ?? []).find((h: any) => /who is hiring\?/i.test(String(h.title ?? '')));
  return hit ? { id: Number(hit.objectID), title: String(hit.title), createdAtI: Number(hit.created_at_i) } : null;
}

/**
 * Comments in the thread posted after `cursor` (unix seconds), oldest first, about PAGE_SIZE at
 * a time. Reads by time window rather than by page: a window's results don't shift as new
 * comments arrive, so nothing is skipped. Windows halve when too full and widen when sparse. The
 * cursor stays INDEX_LAG_S behind now, because Algolia indexes new comments a few minutes late.
 */
export async function readNewComments(thread: Thread, cursor: number, nowS: number, fetchJson = getJSON) {
  const cap = nowS - INDEX_LAG_S;
  let lo = Math.max(cursor, thread.createdAtI - 1);
  let span = 4 * 3600;
  const hits: any[] = [];
  for (let requests = 0; lo < cap && hits.length < PAGE_SIZE && requests < 8; requests++) {
    const hi = Math.min(cap, lo + span);
    const url = `${ALGOLIA}/search_by_date?tags=comment,story_${thread.id}` +
      `&numericFilters=${encodeURIComponent(`created_at_i>${lo},created_at_i<=${hi}`)}&hitsPerPage=${WINDOW_MAX}` +
      `&attributesToRetrieve=comment_text,created_at_i,parent_id,author&attributesToHighlight=`;
    const d = await fetchJson(url);
    const n = Number(d?.nbHits ?? 0);
    // Too many for one request: narrow in proportion (a burst of posts narrows fast), down to a minute.
    if (n > WINDOW_MAX && hi - lo > 60) { span = Math.max(60, Math.floor(((hi - lo) * PAGE_SIZE) / n)); continue; }
    hits.push(...(d?.hits ?? []));
    lo = hi;
    if (n < PAGE_SIZE / 2) span *= 2; // sparse: widen
  }
  hits.sort((a, b) => Number(a.created_at_i) - Number(b.created_at_i));
  return { hits, cursor: lo, more: lo < cap };
}

/** One step: read the next batch of new posts in the current thread. */
export async function runHn(env: Env, day: string, now = new Date()): Promise<string> {
  const nowS = Math.floor(now.getTime() / 1000);
  let thread: Thread | null = JSON.parse((await getState(env, 'hn_thread')) || 'null');
  let cursor = Number((await getState(env, 'hn_cursor')) || 0);
  // A new thread appears on the 1st; look for it once the current one is a few weeks old.
  if (!thread || nowS - thread.createdAtI > 20 * 86400) {
    const latest = await latestThread();
    if (latest && latest.id !== thread?.id) { thread = latest; cursor = 0; }
  }
  if (!thread) {
    await env.DB.batch([setState(env, 'hn_next_at', new Date(now.getTime() + 6 * 3600_000).toISOString()),
      setState(env, 'hn_last_result', 'No "Who is hiring?" thread found')]);
    return 'hn: no thread found';
  }

  const { hits, cursor: nextCursor, more } = await readNewComments(thread, cursor, nowS);

  const posts: HnPost[] = [];
  for (const h of hits) {
    if (Number(h.parent_id) !== thread.id || !h.comment_text) continue; // replies aren't job posts
    const p = parseHnPost({ id: String(h.objectID), parentId: thread.id, createdAtI: Number(h.created_at_i), author: String(h.author ?? ''), html: String(h.comment_text) });
    if (p && p.locationOk) posts.push(p);
  }
  const month = threadMonth(thread.title);
  const { added, stored, skipped } = posts.length ? await savePosts(env, posts, month, day, now) : { added: 0, stored: 0, skipped: 0 };

  // HN posts that weren't reposted for a while are treated as closed.
  const cutoff = new Date(now.getTime() - HN_CLOSE_AFTER_DAYS * 86400_000).toISOString();
  const fresh = nowS - thread.createdAtI < FRESH_THREAD_DAYS * 86400;
  const nextAt = new Date(now.getTime() + (more ? 60_000 : fresh ? 30 * 60_000 : 3 * 3600_000)).toISOString();
  const summary = `hn ${month}: read ${hits.length} comments, ${posts.length} posts in NYC / US-remote; ` +
    `${added} new boards, ${stored} postings saved${skipped ? `, ${skipped} covered by boards` : ''}${more ? ' (more to read)' : ''}`;
  await env.DB.batch([
    env.DB.prepare(`UPDATE jobs SET closed = 1 WHERE id >= 'hn:' AND id < 'hn;' AND closed = 0 AND posted_at < ?`).bind(cutoff),
    setState(env, 'hn_thread', JSON.stringify(thread)),
    setState(env, 'hn_cursor', String(nextCursor)),
    setState(env, 'hn_next_at', nextAt),
    setState(env, 'hn_last_run', now.toISOString()),
    setState(env, 'hn_last_result', summary),
  ]);
  return summary;
}

/** The HN account a board's note names ("… by <author>: <url>"), or null for other notes. */
export function noteAuthor(note: string | null): string | null {
  return note?.match(/^From HN "Who is hiring\?" \([^)]*\) by ([A-Za-z0-9_-]+): /)?.[1] ?? null;
}

/** An HN account name as notes keep it (HN names are letters, digits, _ and -). */
export const authorKey = (author: string) => author.replace(/[^A-Za-z0-9_-]/g, '') || 'unknown';

/** The note saved with a board found in an HN post. */
export const hnBoardNote = (month: string, p: Pick<HnPost, 'author' | 'url'>) =>
  `From HN "Who is hiring?" (${month}) by ${authorKey(p.author)}: ${p.url}`;

/** Boards already added per HN account, from the listed boards' notes. */
export function boardsByAuthor(boards: Array<{ source: string | null; note: string | null }>): Map<string, number> {
  const out = new Map<string, number>();
  for (const b of boards) {
    const a = b.source === 'hn' ? noteAuthor(b.note) : null;
    if (a) out.set(a, (out.get(a) ?? 0) + 1);
  }
  return out;
}

/** Adds linked boards and upserts the remaining posts. */
export async function savePosts(env: Env, posts: HnPost[], month: string, day: string, now = new Date()) {
  const iso = now.toISOString();
  const boards = (await env.DB.prepare('SELECT ats, slug, company, enabled, source, note FROM boards')
    .all<{ ats: string; slug: string; company: string; enabled: number; source: string | null; note: string | null }>()).results;
  const perAuthor = boardsByAuthor(boards);
  const boardKeys = new Set(boards.map((b) => `${b.ats}:${b.slug.toLowerCase()}`));
  const boardCompanies = new Set(boards.map((b) => b.company.toLowerCase()));
  let enabled = boards.filter((b) => b.enabled).length;

  const stmts: D1PreparedStatement[] = [];
  let added = 0;
  let skipped = 0;
  const keep: HnPost[] = [];
  for (const p of posts) {
    let covered = boardCompanies.has(p.company.toLowerCase());
    for (const link of p.boards.slice(0, 2)) {
      const key = `${link.ats}:${link.slug}`;
      if (boardKeys.has(key)) { covered = true; continue; }
      if (enabled >= MAX_ENABLED_BOARDS) continue;
      const who = authorKey(p.author);
      const mine = perAuthor.get(who) ?? 0;
      if (mine >= MAX_HN_BOARDS_PER_AUTHOR) continue;
      perAuthor.set(who, mine + 1);
      boardKeys.add(key);
      enabled++;
      added++;
      covered = true;
      stmts.push(env.DB.prepare(
        `INSERT OR IGNORE INTO boards (slug, ats, company, startup, source, added_at, note, next_scan_at)
         VALUES (?, ?, ?, 1, 'hn', ?, ?, '')`,
      ).bind(link.slug, link.ats, p.company, iso, hnBoardNote(month, p)));
    }
    if (covered) { skipped++; continue; }
    if (p.roles.length) keep.push(p);
  }

  const existing = new Map<string, { sig: string | null; last_seen: string; closed: number }>();
  const ids = [...new Set(keep.map((p) => p.id))];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const rs = await env.DB.prepare(`SELECT id, sig, last_seen, closed FROM jobs WHERE id IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk).all<{ id: string; sig: string | null; last_seen: string; closed: number }>();
    rs.results.forEach((r) => existing.set(r.id, r));
  }
  let stored = 0;
  const done = new Set<string>();
  // Newest first, so a company that posted twice keeps its latest post.
  for (const p of [...keep].sort((a, b) => b.postedAt.localeCompare(a.postedAt))) {
    if (done.has(p.id)) continue;
    done.add(p.id);
    const sig = postingSig({ title: p.title, location: p.location, url: p.url, compText: p.compText, rawDescription: p.description });
    const old = existing.get(p.id);
    if (old && old.sig === sig) {
      if (old.last_seen !== day || old.closed) stmts.push(env.DB.prepare('UPDATE jobs SET last_seen = ?, closed = 0 WHERE id = ?').bind(day, p.id));
      continue;
    }
    const { score, reasons, analysis } = scoreJob({ title: p.title, location: p.location, description: p.description,
      compMin: p.compMin, compMax: p.compMax, startup: true });
    stored++;
    stmts.push(env.DB.prepare(
      `INSERT INTO jobs (id, company, title, location, url, comp_text, comp_min, comp_max, description, posted_at,
         first_seen, last_seen, score, score_reasons, analysis, analysis_v, sig, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
       ON CONFLICT(id) DO UPDATE SET title = ?3, location = ?4, url = ?5, comp_text = ?6, comp_min = ?7, comp_max = ?8,
         description = ?9, posted_at = ?10, last_seen = ?11, closed = 0, score = ?12, score_reasons = ?13, analysis = ?14,
         analysis_v = ?15, sig = ?16`,
    ).bind(p.id, p.company, p.title, p.location, p.url, p.compText, p.compMin, p.compMax, p.description, p.postedAt,
      day, score, JSON.stringify(reasons), JSON.stringify(analysis), ANALYSIS_VERSION, sig, iso));
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return { added, stored, skipped };
}

export async function hnStatus(env: Env) {
  const rs = await env.DB.prepare(`SELECT key, value FROM state WHERE key IN ('hn_thread', 'hn_last_run', 'hn_last_result', 'hn_next_at')`)
    .all<{ key: string; value: string }>();
  const s = Object.fromEntries(rs.results.map((r) => [r.key, r.value]));
  const thread: Thread | null = s.hn_thread ? JSON.parse(s.hn_thread) : null;
  const open = await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE id >= 'hn:' AND id < 'hn;' AND closed = 0`).first<{ n: number }>();
  const boards = await env.DB.prepare(`SELECT COUNT(*) AS n FROM boards WHERE source = 'hn'`).first<{ n: number }>();
  return {
    enabled: hnEnabled(env),
    thread: thread && { id: thread.id, month: threadMonth(thread.title), url: `https://news.ycombinator.com/item?id=${thread.id}` },
    last_run: s.hn_last_run ?? null,
    last_result: s.hn_last_result ?? null,
    next_at: s.hn_next_at ?? null,
    open_postings: open?.n ?? 0,
    boards_added: boards?.n ?? 0,
  };
}
