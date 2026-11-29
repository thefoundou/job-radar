// Interview prep and study plans, one per company (all of Ryan's roles there share it).
//
// Flow: a job reaches a trigger status (STUDY_TRIGGER: "applied", the default, or "interview")
// → its company shows up in GET /api/study/due → Claude's prep routine researches reported
// interview questions and PUTs {intel, plan} → the Study tab shows them, Ryan checks items off.
// Research is redone after REFRESH_DAYS, or when Ryan taps "Refresh research".
import type { Env } from './env';
import { fireRoutine } from './prep';
import { pushAll, setPushMessage } from './push';

export const REFRESH_DAYS = 60;
export const RESEARCH_COOLDOWN_MINUTES = 10;
export const STUDY_SETTLE_MINUTES = 3;

const INTERVIEWING = ['recruiter_screen', 'technical', 'onsite'];
/** Job statuses that make a company's research due. */
export function triggerStatuses(env: Pick<Env, 'STUDY_TRIGGER'>): string[] {
  return env.STUDY_TRIGGER === 'interview' ? INTERVIEWING : ['applied', ...INTERVIEWING];
}
/** Statuses shown on the Study tab (offers keep their plan visible). */
const SHOWN = ['applied', ...INTERVIEWING, 'offer'];

// ---------- Shapes ----------
export type Confidence = 'high' | 'medium' | 'low';
export interface Source { title: string; url: string }
export interface LoopStage { stage: string; detail: string; source?: string; confidence: Confidence }
export interface Question { type: string; text: string; source?: string; confidence: Confidence; roles?: string[] }
export interface Intel { summary: string[]; loop: LoopStage[]; questions: Question[]; sources: Source[] }
export interface PlanItem { id: string; task: string; minutes?: number; why?: string; role?: string; url?: string }
export interface PlanSection { id: string; title: string; when?: string; items: PlanItem[] }
export interface Plan { notes: string[]; sections: PlanSection[] }

export const QUESTION_TYPES = ['coding', 'design', 'product', 'behavioral', 'domain', 'other'];
const CONF = ['high', 'medium', 'low'];

function str(v: unknown, max: number, what: string, required = true): string | undefined {
  if (v === undefined || v === null || v === '') { if (required) throw new Error(`${what} is required`); return undefined; }
  if (typeof v !== 'string' || v.length > max) throw new Error(`${what} must be a string up to ${max} chars`);
  return v;
}
function arr<T>(v: unknown, max: number, what: string, each: (x: any, i: number) => T): T[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > max) throw new Error(`${what} must be an array of up to ${max}`);
  return v.map((x, i) => each(x, i));
}
const httpsUrl = (v: unknown, what: string, required = true) => {
  const s = str(v, 500, what, required);
  if (s !== undefined && !/^https:\/\/[^\s]+$/.test(s)) throw new Error(`${what} must be an https URL`);
  return s;
};
const conf = (v: unknown, what: string): Confidence => {
  if (!CONF.includes(v as string)) throw new Error(`${what} must be high, medium or low`);
  return v as Confidence;
};
const ID = /^[A-Za-z0-9_-]{1,40}$/;

/** Validates the routine's PUT body. Throws with a readable message. */
export function parseStudyBody(body: any): { intel: Intel; plan: Plan; glassdoor: boolean } {
  if (!body || typeof body !== 'object') throw new Error('body must be an object');
  const i = body.intel, p = body.plan;
  if (!i || typeof i !== 'object') throw new Error('intel is required');
  if (!p || typeof p !== 'object') throw new Error('plan is required');
  const intel: Intel = {
    summary: arr(i.summary, 12, 'intel.summary', (x, n) => str(x, 600, `intel.summary[${n}]`)!),
    loop: arr(i.loop, 20, 'intel.loop', (x, n) => {
      const w = `intel.loop[${n}]`;
      const o: LoopStage = { stage: str(x?.stage, 120, `${w}.stage`)!, detail: str(x?.detail, 800, `${w}.detail`)!, confidence: conf(x?.confidence, `${w}.confidence`) };
      const s = str(x?.source, 200, `${w}.source`, false); if (s) o.source = s;
      return o;
    }),
    questions: arr(i.questions, 80, 'intel.questions', (x, n) => {
      const w = `intel.questions[${n}]`;
      if (!QUESTION_TYPES.includes(x?.type)) throw new Error(`${w}.type must be one of ${QUESTION_TYPES.join(', ')}`);
      const o: Question = { type: x.type, text: str(x.text, 800, `${w}.text`)!, confidence: conf(x.confidence, `${w}.confidence`) };
      const s = str(x.source, 200, `${w}.source`, false); if (s) o.source = s;
      const roles = arr(x.roles, 6, `${w}.roles`, (r, k) => str(r, 80, `${w}.roles[${k}]`)!);
      if (roles.length) o.roles = roles;
      return o;
    }),
    sources: arr(i.sources, 40, 'intel.sources', (x, n) => ({ title: str(x?.title, 200, `intel.sources[${n}].title`)!, url: httpsUrl(x?.url, `intel.sources[${n}].url`)! })),
  };
  const ids = new Set<string>();
  const plan: Plan = {
    notes: arr(p.notes, 10, 'plan.notes', (x, n) => str(x, 600, `plan.notes[${n}]`)!),
    sections: arr(p.sections, 10, 'plan.sections', (s, n) => {
      const w = `plan.sections[${n}]`;
      const id = str(s?.id, 40, `${w}.id`)!;
      if (!ID.test(id)) throw new Error(`${w}.id must be letters, digits, - or _`);
      const sec: PlanSection = { id, title: str(s.title, 120, `${w}.title`)!, items: [] };
      const when = str(s.when, 200, `${w}.when`, false); if (when) sec.when = when;
      sec.items = arr(s.items, 40, `${w}.items`, (x, k) => {
        const wi = `${w}.items[${k}]`;
        const iid = str(x?.id, 40, `${wi}.id`)!;
        if (!ID.test(iid)) throw new Error(`${wi}.id must be letters, digits, - or _`);
        if (ids.has(iid)) throw new Error(`item id ${iid} is used twice`);
        ids.add(iid);
        const it: PlanItem = { id: iid, task: str(x.task, 600, `${wi}.task`)! };
        if (x.minutes !== undefined && x.minutes !== null) {
          if (!Number.isInteger(x.minutes) || x.minutes < 1 || x.minutes > 600) throw new Error(`${wi}.minutes must be 1–600`);
          it.minutes = x.minutes;
        }
        const why = str(x.why, 600, `${wi}.why`, false); if (why) it.why = why;
        const role = str(x.role, 80, `${wi}.role`, false); if (role) it.role = role;
        const url = httpsUrl(x.url, `${wi}.url`, false); if (url) it.url = url;
        return it;
      });
      return sec;
    }),
  };
  if (!plan.sections.length) throw new Error('plan.sections needs at least one section');
  return { intel, plan, glassdoor: body.glassdoor === true };
}

const parse = <T>(s: unknown, d: T): T => { try { return JSON.parse(String(s)) as T; } catch { return d; } };
const daysAgo = (iso: string | null, now: Date) => (iso ? (now.getTime() - new Date(iso).getTime()) / 86_400_000 : Infinity);

interface JobLite { id: string; company: string; title: string; status: string; url: string; applied_on: string | null; interview_at: string | null }

async function shownJobs(env: Env, company?: string): Promise<JobLite[]> {
  const where = `status IN (${SHOWN.map(() => '?').join(',')})${company ? ' AND company = ?' : ''}`;
  const rs = await env.DB.prepare(`SELECT id, company, title, status, url, applied_on, interview_at FROM jobs WHERE ${where}
    ORDER BY company, applied_on DESC`).bind(...SHOWN, ...(company ? [company] : [])).all<JobLite>();
  return rs.results;
}

/** Companies whose research is due, oldest request first (for the routine). */
export async function dueCompanies(env: Env, now = new Date(), limit = 3) {
  const trig = triggerStatuses(env);
  const rs = await env.DB.prepare(
    `SELECT j.company, p.status, p.requested_at, p.researched_at
     FROM (SELECT DISTINCT company FROM jobs WHERE status IN (${trig.map(() => '?').join(',')})) j
     LEFT JOIN interview_prep p ON p.company = j.company`,
  ).bind(...trig).all<{ company: string; status: string | null; requested_at: string | null; researched_at: string | null }>();
  // Explicit requests (Refresh / new company) first, then stale research.
  const due = rs.results
    .map((r) => ({ ...r, reason: !r.status ? 'new' : r.status === 'queued' ? 'requested' : daysAgo(r.researched_at, now) > REFRESH_DAYS ? 'stale' : null }))
    .filter((r) => r.reason)
    .sort((a, b) => (a.reason === 'stale' ? 1 : 0) - (b.reason === 'stale' ? 1 : 0) || String(a.requested_at ?? '').localeCompare(String(b.requested_at ?? '')));
  const out = [];
  for (const r of due.slice(0, limit)) {
    out.push({ company: r.company, reason: r.reason, researched_at: r.researched_at,
      jobs: (await shownJobs(env, r.company)).map(({ id, title, status, url, interview_at }) => ({ id, title, status, url, interview_at })) });
  }
  return { total: due.length, companies: out };
}

/** The Study tab's list: every company with an active application, with prep status and progress. */
export async function studyList(env: Env, now = new Date()) {
  const jobs = await shownJobs(env);
  const preps = await env.DB.prepare('SELECT company, status, requested_at, researched_at, glassdoor, plan FROM interview_prep').all<any>();
  const done = await env.DB.prepare('SELECT company, item_id FROM study_progress').all<{ company: string; item_id: string }>();
  const byCo = new Map<string, JobLite[]>();
  for (const j of jobs) byCo.set(j.company, [...(byCo.get(j.company) ?? []), j]);
  const prepBy = new Map(preps.results.map((p) => [p.company, p]));
  const doneBy = new Map<string, Set<string>>();
  for (const d of done.results) doneBy.set(d.company, (doneBy.get(d.company) ?? new Set()).add(d.item_id));
  const trig = new Set(triggerStatuses(env));

  const list = [...byCo.entries()].map(([company, js]) => {
    const p = prepBy.get(company);
    const plan = parse<Plan>(p?.plan, { notes: [], sections: [] });
    const items = (plan.sections ?? []).flatMap((s) => s.items ?? []);
    const doneSet = doneBy.get(company) ?? new Set();
    const left = items.filter((i) => !doneSet.has(i.id));
    const upcoming = js.map((j) => j.interview_at).filter((t): t is string => !!t && new Date(t).getTime() > now.getTime() - 86_400_000).sort();
    const willResearch = js.some((j) => trig.has(j.status));
    return {
      company,
      jobs: js.map(({ id, title, status, interview_at }) => ({ id, title, status, interview_at })),
      prep: !p ? (willResearch ? 'waiting' : 'not_started') : p.status === 'queued' ? 'queued' : 'ready',
      researched_at: p?.researched_at ?? null,
      requested_at: p?.requested_at ?? null,
      stale: !!p?.researched_at && daysAgo(p.researched_at, now) > REFRESH_DAYS,
      glassdoor: !!p?.glassdoor,
      progress: { done: items.length - left.length, total: items.length, minutes_left: left.reduce((a, i) => a + (i.minutes ?? 0), 0) },
      next_interview: upcoming[0] ?? null,
    };
  });
  // Soonest interview first, then plans that are ready, then the rest by name.
  return list.sort((a, b) =>
    (a.next_interview ? 0 : 1) - (b.next_interview ? 0 : 1) || String(a.next_interview).localeCompare(String(b.next_interview))
    || (a.prep === 'ready' ? 0 : 1) - (b.prep === 'ready' ? 0 : 1) || a.company.localeCompare(b.company));
}

export async function studyDetail(env: Env, company: string) {
  const p = await env.DB.prepare('SELECT * FROM interview_prep WHERE company = ?').bind(company).first<any>();
  const done = await env.DB.prepare('SELECT item_id, done_at FROM study_progress WHERE company = ?').bind(company).all<{ item_id: string; done_at: string }>();
  return {
    company,
    jobs: await shownJobs(env, company),
    prep: p ? p.status : null,
    requested_at: p?.requested_at ?? null,
    researched_at: p?.researched_at ?? null,
    glassdoor: !!p?.glassdoor,
    intel: p ? parse<Intel | {}>(p.intel, {}) : null,
    plan: p ? parse<Plan | {}>(p.plan, {}) : null,
    done: Object.fromEntries(done.results.map((d) => [d.item_id, d.done_at])),
  };
}

async function setState(env: Env, key: string, value: string) {
  await env.DB.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();
}
async function getState(env: Env, key: string) {
  return (await env.DB.prepare('SELECT value FROM state WHERE key = ?').bind(key).first<{ value: string }>())?.value ?? null;
}

/** Saves Claude's research. Keeps check-offs for items whose id survived. */
export async function saveStudy(env: Env, company: string, body: unknown, now = new Date()) {
  const { intel, plan, glassdoor } = parseStudyBody(body);
  const iso = now.toISOString();
  const ids = plan.sections.flatMap((s) => s.items.map((i) => i.id));
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO interview_prep (company, status, researched_at, glassdoor, intel, plan, updated_at)
      VALUES (?, 'ready', ?, ?, ?, ?, ?)
      ON CONFLICT(company) DO UPDATE SET status = 'ready', researched_at = excluded.researched_at, glassdoor = excluded.glassdoor,
        intel = excluded.intel, plan = excluded.plan, updated_at = excluded.updated_at`)
      .bind(company, iso, glassdoor ? 1 : 0, JSON.stringify(intel), JSON.stringify(plan), iso),
    env.DB.prepare(`DELETE FROM study_progress WHERE company = ? AND item_id NOT IN (SELECT value FROM json_each(?))`)
      .bind(company, JSON.stringify(ids)),
  ]);
  const raw = await getState(env, 'study_ready_pending');
  const pending = raw ? parse<{ companies: string[] }>(raw, { companies: [] }) : { companies: [] };
  if (!pending.companies.includes(company)) pending.companies.push(company);
  await setState(env, 'study_ready_pending', JSON.stringify({ companies: pending.companies, last_at: iso }));
  return studyDetail(env, company);
}

export async function setItemDone(env: Env, company: string, itemId: string, done: boolean, now = new Date()) {
  if (!ID.test(itemId)) throw new Error('bad item id');
  if (done) {
    await env.DB.prepare('INSERT INTO study_progress (company, item_id, done_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .bind(company, itemId, now.toISOString()).run();
  } else {
    await env.DB.prepare('DELETE FROM study_progress WHERE company = ? AND item_id = ?').bind(company, itemId).run();
  }
}

/** "Refresh research" / "Research now": queue the company and wake the routine (rate-limited). */
export async function requestResearch(env: Env, company: string, now = new Date()): Promise<{ status: number; body: Record<string, unknown> }> {
  const has = await env.DB.prepare(`SELECT 1 FROM jobs WHERE company = ? AND status IN (${SHOWN.map(() => '?').join(',')}) LIMIT 1`)
    .bind(company, ...SHOWN).first();
  if (!has) return { status: 400, body: { error: `No active application at ${company}.` } };
  const iso = now.toISOString();
  await env.DB.prepare(`INSERT INTO interview_prep (company, status, requested_at, updated_at) VALUES (?, 'queued', ?, ?)
    ON CONFLICT(company) DO UPDATE SET status = 'queued', requested_at = excluded.requested_at, updated_at = excluded.updated_at`)
    .bind(company, iso, iso).run();
  if (!env.PREP_WEBHOOK_URL) return { status: 200, body: { queued: true, started: false, note: 'Queued for the next daily run.' } };
  const last = await getState(env, 'last_research_request');
  if (last && now.getTime() - new Date(last).getTime() < RESEARCH_COOLDOWN_MINUTES * 60_000) {
    return { status: 200, body: { queued: true, started: false, note: 'Queued. Claude was started a few minutes ago and picks up everything queued.' } };
  }
  const err = await fireRoutine(env, `Research interviews: ${company} (requested ${iso}). Run the interview-research step for queued companies.`, { research: company });
  if (err) return { status: 200, body: { queued: true, started: false, note: `Queued for the next daily run (${err}).` } };
  await setState(env, 'last_research_request', iso);
  return { status: 200, body: { queued: true, started: true, note: 'Claude is researching. The plan usually lands in 10–20 minutes.' } };
}

/** One push once Claude has gone quiet after saving plans. */
export async function maybeSendStudyReady(env: Env, now = new Date()): Promise<string | null> {
  const raw = await getState(env, 'study_ready_pending');
  if (!raw) return null;
  const p = parse<{ companies: string[]; last_at: string }>(raw, { companies: [], last_at: now.toISOString() });
  if (now.getTime() - new Date(p.last_at).getTime() < STUDY_SETTLE_MINUTES * 60_000) return null;
  await env.DB.prepare(`DELETE FROM state WHERE key = 'study_ready_pending'`).run();
  if (!p.companies.length) return null;
  const names = p.companies;
  await setPushMessage(env, {
    title: names.length === 1 ? `Study plan ready: ${names[0]}` : `${names.length} study plans ready`,
    body: names.length === 1 ? 'Reported interview questions and a plan for your time. Open Study.' : `${names.slice(0, 4).join(', ')} — open Study.`,
    url: '/#study', tag: 'study-ready',
  });
  return `study-ready alert (${names.length}): ${await pushAll(env)}`;
}
