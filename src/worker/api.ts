import { localNow, type Env } from './env';
import { notePrepReady } from './alerts';
import { currentPushMessage, digest, isPushEndpoint, pushAll, setPushMessage } from './push';
import { checkJobForm, parseForm, prepQueue, prepStatus, requestPrep } from './prep';
import { backfillDescriptions, scanDue } from './scan';
import { hnStatus, runHn } from './hn';
import { extractBoards } from '../shared/hn';
import { companyInfo, companyPatch, upsertCompany } from './companies';
import { checkMail, ingestMail, mailStatus, maybeRequestMailReview } from './mail';
import { dueCompanies, requestResearch, saveStudy, setItemDone, studyDetail, studyList } from './study';

export const STATUSES = ['new', 'flagged', 'skipped', 'needs_input', 'ready_to_submit', 'applied', 'recruiter_screen', 'technical',
  'onsite', 'offer', 'rejected', 'withdrawn', 'ghosted'] as const;
const ACTIVE = ['applied', 'recruiter_screen', 'technical', 'onsite', 'offer'];

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const bad = (msg: string, status = 400) => json({ error: msg }, status);

// Statuses that mean an application went in. Companies often cap how many you can send in a
// window, so the app can hide (not delete) other postings at companies with one of these.
export const SUBMITTED = ['applied', 'recruiter_screen', 'technical', 'onsite', 'offer', 'rejected', 'withdrawn', 'ghosted'];
const SUBMITTED_SQL = SUBMITTED.map((x) => `'${x}'`).join(',');

const LIST_COLS = `id, company, title, location, url, comp_text, comp_min, comp_max, posted_at, first_seen, last_seen, closed,
  score, score_reasons, analysis, status, notes, next_step, applied_on, interview_at, resume_file, cover_letter_file, updated_at,
  (SELECT COUNT(*) FROM jobs a WHERE a.company = jobs.company AND a.id <> jobs.id AND a.status IN (${SUBMITTED_SQL})) AS applied_here,
  (SELECT MAX(a.applied_on) FROM jobs a WHERE a.company = jobs.company AND a.id <> jobs.id AND a.status IN (${SUBMITTED_SQL})) AS applied_here_last`;

const EMAIL_KINDS = ['rejection', 'received', 'interview', 'assessment', 'offer', 'next_steps', 'verification', 'junk', 'other'];
const parseEmail = (r: any) => r && ({ ...r, signals: JSON.parse(r.signals || '[]'), links: JSON.parse(r.links || '[]') });

const parseRow = (r: any) => r && ({ ...r, score_reasons: JSON.parse(r.score_reasons || '[]'), analysis: r.analysis ? JSON.parse(r.analysis) : null, closed: !!r.closed });

export async function handleApi(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, '');
  const m = req.method;

  if (path === '/api/summary' && m === 'GET') {
    const { day } = localNow(env);
    const counts = await env.DB.prepare(
      `SELECT
         SUM(first_seen = ?1 AND closed = 0) AS new_today,
         SUM(status = 'new' AND closed = 0) AS unreviewed,
         SUM(status = 'flagged') AS flagged,
         SUM(status = 'ready_to_submit') AS ready,
         SUM(status = 'needs_input') AS needs_input,
         SUM(status IN ('applied','recruiter_screen','technical','onsite','offer')) AS active,
         SUM(status IN ('recruiter_screen','technical','onsite')) AS interviewing,
         SUM(status = 'offer') AS offers,
         COUNT(*) AS total
       FROM jobs`,
    ).bind(day).first();
    const scans = await env.DB.prepare(
      'SELECT day, boards, ok, new_count, last_ran FROM scan_days ORDER BY day DESC LIMIT 14',
    ).all();
    const boards = await env.DB.prepare(
      `SELECT SUM(enabled = 1) AS total, SUM(enabled = 1 AND last_error IS NOT NULL) AS failing,
         SUM(enabled = 1 AND last_matched > 0) AS with_matches, SUM(enabled = 0) AS disabled,
         SUM(enabled = 1 AND source = 'hn') AS from_hn, SUM(enabled = 1 AND next_scan_at <= ?) AS due
       FROM boards`,
    ).bind(new Date().toISOString()).first();
    return json({ day, counts, scans: scans.results, boards, hn: await hnStatus(env), prep: await prepStatus(env), mail: await mailStatus(env),
      study_trigger: env.STUDY_TRIGGER === 'interview' ? 'interview' : 'applied' });
  }

  if (path === '/api/digest' && m === 'GET') return json(await digest(env));
  if (path === '/api/push/message' && m === 'GET') return json(await currentPushMessage(env));

  if (path === '/api/jobs' && m === 'GET') {
    const where: string[] = [];
    const args: unknown[] = [];
    const status = url.searchParams.get('status');
    if (status === 'active') where.push(`status IN (${ACTIVE.map(() => '?').join(',')})`), args.push(...ACTIVE);
    else if (status) {
      const list = status.split(',').filter((s) => (STATUSES as readonly string[]).includes(s));
      if (!list.length) return bad('unknown status');
      where.push(`status IN (${list.map(() => '?').join(',')})`); args.push(...list);
    }
    if (url.searchParams.get('open') !== 'all') where.push('closed = 0');
    const since = url.searchParams.get('since');
    if (since && /^\d{4}-\d{2}-\d{2}$/.test(since)) { where.push('first_seen >= ?'); args.push(since); }
    const minScore = parseInt(url.searchParams.get('min_score') ?? '', 10);
    if (Number.isFinite(minScore)) { where.push('score >= ?'); args.push(minScore); }
    const q = url.searchParams.get('q')?.trim();
    if (q) { where.push('(company LIKE ? OR title LIKE ? OR location LIKE ?)'); args.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    // Hide every posting at a company with a submitted application (the rows stay in the database).
    if (url.searchParams.get('hide_applied') === '1') where.push(`company NOT IN (SELECT company FROM jobs WHERE status IN (${SUBMITTED_SQL}))`);
    const sortKey = url.searchParams.get('sort');
    const sort = sortKey === 'recent' ? 'first_seen DESC, score DESC'
      : sortKey === 'pay' ? 'comp_max IS NULL, comp_max DESC, comp_min DESC, score DESC'
      : 'score DESC, first_seen DESC';
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') ?? '50', 10) || 50));
    const offset = Math.max(0, parseInt(url.searchParams.get('offset') ?? '0', 10) || 0);
    const sql = `SELECT ${LIST_COLS} FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${sort} LIMIT ? OFFSET ?`;
    const rs = await env.DB.prepare(sql).bind(...args, limit, offset).all();
    const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`)
      .bind(...args).first<{ n: number }>();
    // How many postings the applied-company filter is hiding (only counted when it's on).
    let hidden: number | undefined;
    if (url.searchParams.get('hide_applied') === '1') {
      const w = where.slice(0, -1);
      const all = await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs ${w.length ? 'WHERE ' + w.join(' AND ') : ''}`)
        .bind(...args).first<{ n: number }>();
      hidden = (all?.n ?? 0) - (total?.n ?? 0);
    }
    return json({ total: total?.n ?? 0, hidden, jobs: rs.results.map(parseRow) });
  }

  // One call for the prep routine: top flagged jobs with description, form check, company profile.
  if (path === '/api/prep/queue' && m === 'GET') {
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '5', 10) || 5, 1), 10);
    return json(await prepQueue(env, limit));
  }
  const formMatch = path.match(/^\/api\/jobs\/([A-Za-z0-9:_%.-]+)\/form$/);
  if (formMatch && m === 'POST') {
    const id = decodeURIComponent(formMatch[1]);
    const verdict = await checkJobForm(env, id);
    if (verdict === 'not found') return bad('not found', 404);
    const r = await env.DB.prepare('SELECT form FROM jobs WHERE id = ?').bind(id).first<{ form: string }>();
    return json(parseForm(r?.form));
  }

  const jobMatch = path.match(/^\/api\/jobs\/([A-Za-z0-9:_%.-]+)$/);
  if (jobMatch) {
    const id = decodeURIComponent(jobMatch[1]);
    if (m === 'GET') {
      const r = await env.DB.prepare(`SELECT ${LIST_COLS}, description, form FROM jobs WHERE id = ?`).bind(id).first<any>();
      if (!r) return bad('not found', 404);
      return json({ ...parseRow(r), form: parseForm(r.form), company_info: await companyInfo(env, r.company, r.location) });
    }
    if (m === 'PATCH') {
      let body: any;
      try { body = await req.json(); } catch { return bad('invalid JSON'); }
      const sets: string[] = [];
      const args: unknown[] = [];
      const text = (k: string, max = 2000) => {
        if (body[k] === undefined) return;
        if (typeof body[k] !== 'string' || body[k].length > max) throw new Error(`${k} must be a string up to ${max} chars`);
        sets.push(`${k} = ?`); args.push(body[k]);
      };
      const dateOrNull = (k: string) => {
        if (body[k] === undefined) return;
        if (body[k] !== null && (typeof body[k] !== 'string' || body[k].length > 40)) throw new Error(`${k} must be a date string or null`);
        sets.push(`${k} = ?`); args.push(body[k]);
      };
      try {
        if (body.status !== undefined) {
          if (!(STATUSES as readonly string[]).includes(body.status)) throw new Error('unknown status');
          sets.push('status = ?'); args.push(body.status);
          if (body.status === 'applied' && body.applied_on === undefined) { sets.push('applied_on = COALESCE(applied_on, ?)'); args.push(localNow(env).day); }
        }
        text('notes', 5000); text('next_step', 500); text('resume_file', 300); text('cover_letter_file', 300);
        dateOrNull('applied_on'); dateOrNull('interview_at');
      } catch (e) { return bad((e as Error).message); }
      if (!sets.length) return bad('nothing to update');
      const before = body.status === 'ready_to_submit'
        ? await env.DB.prepare('SELECT status FROM jobs WHERE id = ?').bind(id).first<{ status: string }>() : null;
      sets.push('updated_at = ?'); args.push(new Date().toISOString());
      const res = await env.DB.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).bind(...args, id).run();
      if (!res.meta.changes) return bad('not found', 404);
      if (before && before.status !== 'ready_to_submit') await notePrepReady(env, id);
      // Check the application form as soon as Ryan flags a job (best effort; cron retries).
      if (body.status === 'flagged') await checkJobForm(env, id).catch(() => null);
      const r = await env.DB.prepare(`SELECT ${LIST_COLS} FROM jobs WHERE id = ?`).bind(id).first();
      return json(parseRow(r));
    }
    return bad('method not allowed', 405);
  }

  // Company profiles (LinkedIn page, NYC office, contacts). Names are URL-encoded ("Cockroach%20Labs").
  if (path === '/api/companies' && m === 'GET') {
    const rs = await env.DB.prepare('SELECT * FROM companies ORDER BY name').all<any>();
    return json(rs.results.map((c) => ({ ...c, contacts: JSON.parse(c.contacts || '[]') })));
  }
  const coMatch = path.match(/^\/api\/companies\/([^/]+)$/);
  if (coMatch) {
    let name: string;
    try { name = decodeURIComponent(coMatch[1]); } catch { return bad('bad company name'); }
    if (!name || name.length > 100) return bad('bad company name');
    if (m === 'GET') return json(await companyInfo(env, name, url.searchParams.get('location') || ''));
    if (m === 'PATCH') {
      let cols: Record<string, unknown>;
      try { cols = companyPatch(await req.json()); } catch (e) { return bad(e instanceof SyntaxError ? 'invalid JSON' : (e as Error).message); }
      await upsertCompany(env, name, cols);
      return json(await companyInfo(env, name, ''));
    }
    return bad('method not allowed', 405);
  }

  // Application inbox. List: ?review=pending|done|none, ?job_id=, ?kind=, ?limit=, ?body=1.
  if (path === '/api/emails' && m === 'GET') {
    const where: string[] = [];
    const args: unknown[] = [];
    const review = url.searchParams.get('review');
    if (review) { if (!['pending', 'done', 'none'].includes(review)) return bad('unknown review'); where.push('review = ?'); args.push(review); }
    const jobId = url.searchParams.get('job_id');
    if (jobId) { where.push('job_id = ?'); args.push(jobId); }
    const kind = url.searchParams.get('kind');
    if (kind) { where.push('kind = ?'); args.push(kind); }
    else if (url.searchParams.get('junk') !== '1') where.push(`kind <> 'junk'`);
    const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') ?? '30', 10) || 30));
    const cols = `id, thread_id, received_at, from_addr, from_name, subject, snippet, kind, confidence, signals, links, company, job_id,
      action, review, review_reason, review_note${url.searchParams.get('body') === '1' ? ', body' : ''}`;
    const rs = await env.DB.prepare(`SELECT ${cols} FROM emails ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY received_at DESC LIMIT ?`).bind(...args, limit).all<any>();
    return json(rs.results.map(parseEmail));
  }
  const emailMatch = path.match(/^\/api\/emails\/([A-Za-z0-9_-]{1,64})$/);
  if (emailMatch) {
    const id = emailMatch[1];
    if (m === 'GET') {
      const r = await env.DB.prepare('SELECT * FROM emails WHERE id = ?').bind(id).first<any>();
      return r ? json(parseEmail(r)) : bad('not found', 404);
    }
    if (m === 'PATCH') {
      let body: any;
      try { body = await req.json(); } catch { return bad('invalid JSON'); }
      const sets: string[] = [];
      const args: unknown[] = [];
      if (body.review !== undefined) {
        if (!['pending', 'done', 'none'].includes(body.review)) return bad('review must be pending, done or none');
        sets.push('review = ?'); args.push(body.review);
      }
      if (body.review_note !== undefined) {
        if (typeof body.review_note !== 'string' || body.review_note.length > 2000) return bad('review_note must be a string up to 2000 chars');
        sets.push('review_note = ?'); args.push(body.review_note);
      }
      if (body.kind !== undefined) {
        if (!EMAIL_KINDS.includes(body.kind)) return bad('unknown kind');
        sets.push('kind = ?'); args.push(body.kind);
      }
      if (body.job_id !== undefined) {
        if (body.job_id !== null && (typeof body.job_id !== 'string' || body.job_id.length > 100)) return bad('job_id must be a string or null');
        if (body.job_id && !(await env.DB.prepare('SELECT 1 FROM jobs WHERE id = ?').bind(body.job_id).first())) return bad('no such job');
        sets.push('job_id = ?'); args.push(body.job_id);
      }
      if (!sets.length) return bad('nothing to update');
      const res = await env.DB.prepare(`UPDATE emails SET ${sets.join(', ')} WHERE id = ?`).bind(...args, id).run();
      if (!res.meta.changes) return bad('not found', 404);
      return json(parseEmail(await env.DB.prepare('SELECT * FROM emails WHERE id = ?').bind(id).first()));
    }
    return bad('method not allowed', 405);
  }
  if (path === '/api/mail/ingest' && m === 'POST') {
    let body: unknown;
    try { body = await req.json(); } catch { return bad('invalid JSON'); }
    let out;
    try { out = await ingestMail(env, body); } catch (e) { return bad((e as Error).message); }
    await maybeRequestMailReview(env).catch(() => null);   // no-op unless pending, webhook set, out of cooldown
    return json(out);
  }
  if (path === '/api/mail/check-now' && m === 'POST') return json({ result: await checkMail(env), mail: await mailStatus(env) });
  if (path === '/api/mail/review-now' && m === 'POST') {
    const r = await maybeRequestMailReview(env, new Date(), true);
    return json(r.body, r.status);
  }

  // Interview prep / study plans (one per company). The routine reads /api/study/due and PUTs results.
  if (path === '/api/study' && m === 'GET') return json(await studyList(env));
  if (path === '/api/study/due' && m === 'GET') {
    const limit = Math.min(10, Math.max(1, parseInt(url.searchParams.get('limit') ?? '3', 10) || 3));
    return json(await dueCompanies(env, new Date(), limit));
  }
  const studyMatch = path.match(/^\/api\/study\/([^/]+)(?:\/(research|items\/([A-Za-z0-9_-]{1,40})))?$/);
  if (studyMatch) {
    let company: string;
    try { company = decodeURIComponent(studyMatch[1]); } catch { return bad('bad company name'); }
    if (!company || company.length > 100) return bad('bad company name');
    if (!studyMatch[2]) {
      if (m === 'GET') return json(await studyDetail(env, company));
      if (m === 'PUT') {
        let body: unknown;
        try { body = await req.json(); } catch { return bad('invalid JSON'); }
        try { return json(await saveStudy(env, company, body)); } catch (e) { return bad((e as Error).message); }
      }
      return bad('method not allowed', 405);
    }
    if (studyMatch[2] === 'research' && m === 'POST') {
      const r = await requestResearch(env, company);
      return json(r.body, r.status);
    }
    if (studyMatch[3] && m === 'PATCH') {
      let body: any;
      try { body = await req.json(); } catch { return bad('invalid JSON'); }
      if (typeof body?.done !== 'boolean') return bad('done must be true or false');
      await setItemDone(env, company, studyMatch[3], body.done);
      return json({ ok: true });
    }
    return bad('method not allowed', 405);
  }

  if (path === '/api/boards' && m === 'GET') {
    const rs = await env.DB.prepare(
      `SELECT slug, ats, company, startup, enabled, source, added_at, note, last_scanned_at, next_scan_at, last_error, last_count,
         last_matched, fail_count FROM boards ORDER BY enabled DESC, COALESCE(last_matched, 0) > 0 DESC, company COLLATE NOCASE`,
    ).all();
    return json(rs.results);
  }
  // Add a board from a link to it (jobs.ashbyhq.com/acme, boards.greenhouse.io/acme, jobs.lever.co/acme).
  if (path === '/api/boards' && m === 'POST') {
    let body: any;
    try { body = await req.json(); } catch { return bad('invalid JSON'); }
    const link = typeof body?.url === 'string' ? extractBoards(body.url.slice(0, 500))[0] : null;
    if (!link) return bad('paste a jobs.ashbyhq.com, boards.greenhouse.io or jobs.lever.co link');
    // Links are read lowercase; keep the spelling of a board that's already listed ("DeepL").
    const known = await env.DB.prepare('SELECT slug FROM boards WHERE ats = ? AND slug = ? COLLATE NOCASE')
      .bind(link.ats, link.slug).first<{ slug: string }>();
    if (known) link.slug = known.slug;
    const company = typeof body.company === 'string' && body.company.trim() ? body.company.trim().slice(0, 100) : link.slug;
    const startup = body.startup === false || body.startup === 0 ? 0 : 1;
    const res = await env.DB.prepare(
      `INSERT INTO boards (slug, ats, company, startup, source, added_at, next_scan_at) VALUES (?, ?, ?, ?, 'manual', ?, '')
       ON CONFLICT(ats, slug) DO UPDATE SET enabled = 1, next_scan_at = '', fail_count = 0`,
    ).bind(link.slug, link.ats, company, startup, new Date().toISOString()).run();
    return json({ ...link, company, added: !!res.meta.changes });
  }
  const boardMatch = path.match(/^\/api\/boards\/(greenhouse|ashby|lever)\/([A-Za-z0-9._-]+)$/);
  if (boardMatch && m === 'PATCH') {
    let body: any;
    try { body = await req.json(); } catch { return bad('invalid JSON'); }
    if (typeof body?.enabled !== 'boolean') return bad('enabled must be true or false');
    const res = await env.DB.prepare(
      `UPDATE boards SET enabled = ?, fail_count = 0, next_scan_at = CASE WHEN ? THEN '' ELSE next_scan_at END,
         note = CASE WHEN ? THEN note ELSE 'Switched off in the app' END WHERE ats = ? AND slug = ?`,
    ).bind(body.enabled ? 1 : 0, body.enabled ? 1 : 0, body.enabled ? 1 : 0, boardMatch[1], boardMatch[2]).run();
    if (!res.meta.changes) return bad('not found', 404);
    return json({ ok: true });
  }

  // Runs one scan step now (the next batch of due boards, else description backfill).
  if (path === '/api/scan-now' && m === 'POST') {
    const msg = (await scanDue(env, localNow(env).day)) ?? `nothing due; backfilled ${await backfillDescriptions(env)} descriptions`;
    return json({ result: msg });
  }
  // Reads the next page of new Hacker News "Who is hiring?" posts now.
  if (path === '/api/hn/read-now' && m === 'POST') {
    return json({ result: await runHn(env, localNow(env).day) });
  }

  if (path === '/api/prepare-now' && m === 'POST') {
    const r = await requestPrep(env);
    return json(r.body, r.status);
  }

  if (path === '/api/push/key' && m === 'GET') return json({ key: env.VAPID_PUBLIC_KEY || null });
  if (path === '/api/push/subscribe' && (m === 'POST' || m === 'DELETE')) {
    let body: any;
    try { body = await req.json(); } catch { return bad('invalid JSON'); }
    const endpoint = body?.endpoint;
    if (typeof endpoint !== 'string' || !/^https:\/\//.test(endpoint) || endpoint.length > 1000) return bad('invalid endpoint');
    // Unsubscribing takes any endpoint (to clear old rows); subscribing only a browser push service.
    if (m === 'POST' && !isPushEndpoint(endpoint)) return bad('not a browser push service endpoint');
    if (m === 'POST') {
      await env.DB.prepare('INSERT INTO push_subscriptions (endpoint, created_at) VALUES (?, ?) ON CONFLICT(endpoint) DO NOTHING')
        .bind(endpoint, new Date().toISOString()).run();
    } else await env.DB.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(endpoint).run();
    return json({ ok: true });
  }
  if (path === '/api/push/test' && m === 'POST') {
    await setPushMessage(env, { title: 'Job Radar', body: 'Test notification: alerts are working.', url: '/#settings', tag: 'test' });
    return json({ result: await pushAll(env) });
  }

  return bad('not found', 404);
}
