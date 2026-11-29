import { localNow, type Env } from './env';
import { notePrepReady } from './alerts';
import { currentPushMessage, digest, pushAll, setPushMessage } from './push';
import { prepStatus, requestPrep } from './prep';
import { backfillDescriptions, nextDueBoard, scanBoard } from './scan';
import { companyInfo, companyPatch, upsertCompany } from './companies';

export const STATUSES = ['new', 'flagged', 'skipped', 'needs_input', 'ready_to_submit', 'applied', 'recruiter_screen', 'technical',
  'onsite', 'offer', 'rejected', 'withdrawn', 'ghosted'] as const;
const ACTIVE = ['applied', 'recruiter_screen', 'technical', 'onsite', 'offer'];

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const bad = (msg: string, status = 400) => json({ error: msg }, status);

const LIST_COLS = `id, company, title, location, url, comp_text, comp_min, comp_max, first_seen, last_seen, closed,
  score, score_reasons, status, notes, next_step, applied_on, interview_at, resume_file, cover_letter_file, updated_at`;

const parseRow = (r: any) => r && ({ ...r, score_reasons: JSON.parse(r.score_reasons || '[]'), closed: !!r.closed });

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
      `SELECT day, COUNT(*) AS boards, SUM(ok) AS ok, SUM(new_count) AS new_count, MAX(ran_at) AS last_ran
       FROM scans GROUP BY day ORDER BY day DESC LIMIT 14`,
    ).all();
    const boards = await env.DB.prepare(
      `SELECT COUNT(*) AS total, SUM(last_error IS NOT NULL) AS failing FROM boards WHERE enabled = 1`,
    ).first();
    return json({ day, counts, scans: scans.results, boards, prep: await prepStatus(env) });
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
    const sort = url.searchParams.get('sort') === 'recent' ? 'first_seen DESC, score DESC' : 'score DESC, first_seen DESC';
    const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') ?? '50', 10) || 50));
    const offset = Math.max(0, parseInt(url.searchParams.get('offset') ?? '0', 10) || 0);
    const sql = `SELECT ${LIST_COLS} FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${sort} LIMIT ? OFFSET ?`;
    const rs = await env.DB.prepare(sql).bind(...args, limit, offset).all();
    const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM jobs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`)
      .bind(...args).first<{ n: number }>();
    return json({ total: total?.n ?? 0, jobs: rs.results.map(parseRow) });
  }

  const jobMatch = path.match(/^\/api\/jobs\/([A-Za-z0-9:_%.-]+)$/);
  if (jobMatch) {
    const id = decodeURIComponent(jobMatch[1]);
    if (m === 'GET') {
      const r = await env.DB.prepare(`SELECT ${LIST_COLS}, description FROM jobs WHERE id = ?`).bind(id).first<any>();
      if (!r) return bad('not found', 404);
      return json({ ...parseRow(r), company_info: await companyInfo(env, r.company, r.location) });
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

  if (path === '/api/boards' && m === 'GET') {
    const rs = await env.DB.prepare('SELECT * FROM boards ORDER BY company').all();
    return json(rs.results);
  }

  // Runs one scan step now (next due board, else description backfill), ignoring the morning window.
  if (path === '/api/scan-now' && m === 'POST') {
    const board = await nextDueBoard(env);
    const msg = board ? await scanBoard(env, board, localNow(env).day) : `backfilled ${await backfillDescriptions(env)} descriptions`;
    return json({ result: msg });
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
