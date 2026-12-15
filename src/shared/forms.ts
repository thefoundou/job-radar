// Application-form check: fetch a job's form questions from the board's public API and apply
// Ryan's "own words" rule with plain patterns, so Claude's prep routine doesn't have to fetch
// and read each form. The verdict is advisory: Claude still rechecks the live form before submit.
import { htmlToText } from './score';

export type FieldKind = 'text' | 'longtext' | 'file' | 'choice' | 'other';
export interface FormField { label: string; kind: FieldKind; required: boolean; note?: string }
export interface FormCheck {
  checked_at: string;
  source: 'greenhouse' | 'ashby' | 'lever';
  fields: FormField[];
  prompts: string[];         // writing prompts → needs_input
  catchall: string[];        // optional "anything else?" boxes: leave blank or a factual line only
  no_ai: string[];           // short snippets of no-AI language found in the form or posting
  exercise: string[];        // required exercise / assessment fields
  cover_letter: 'required' | 'optional' | 'none';
  verdict: 'needs_input' | 'ok';
}

const UA = { 'User-Agent': 'job-radar (personal job search)' };

// Labels that are factual even when they're questions.
const FACTUAL = /sponsor|authori[sz]ed|work permit|visa|located|locat(ion|e)|relocat|reside|city|state|country|address|zip|salary|compens|pay|hear about|learn about|referr|start date|notice period|pronoun|preferred name|pronunciation|name|e-?mail|phone|linkedin|github|website|portfolio|url|link|employed|worked (at|for)|previous(ly)? (work|employ)|clearance|citizen|18|age|office|days|hybrid|on-?site|remote|time ?zone|veteran|gender|race|ethnic|disab|hispanic|current (company|employer|title)|school|degree|graduat|gpa|years of/i;
const QUESTION = /\b(why|describe|tell us|explain|share|walk us|what (are|is|was|excites|interests|draws|motivates|would)|how (do|did|would|have|are)|in your (own )?words|give an example|which project)\b/i;
const CATCHALL = /anything else|additional (info|information|comments|details)|other (links|information)|cover letter or anything/i;
const STANDARD_LONG = /^(resume|cv|resume\/cv|cover letter|other links|links|additional links)\b/i;
const NO_AI = /(own (original )?words|original,? unassisted|unassisted|ai[- ]generated (responses|answers|content)|written (by|with) (ai|chatgpt|an llm)|(do not|don't|please refrain from|without) (us(e|ing) )?(chatgpt|ai|generative ai|llms?|ai tools)|use of (ai|chatgpt|generative ai)[^.]{0,40}(disqualif|prohibit|not (be )?(permitted|allowed))|disqualif[^.]{0,60}\b(ai|chatgpt)\b)/i;
const EXERCISE = /exercise|assessment|take[- ]home|coding (challenge|test|exercise)|work sample|hackerrank|codesignal|codility/i;

export function classifyForm(source: FormCheck['source'], fields: FormField[], notices: string[], posting: string, now = new Date()): FormCheck {
  const prompts: string[] = [];
  const catchall: string[] = [];
  const exercise: string[] = [];
  let cover: FormCheck['cover_letter'] = 'none';
  for (const f of fields) {
    const label = f.label.trim();
    if (/cover letter/i.test(label) && !CATCHALL.test(label)) {
      cover = f.required ? 'required' : cover === 'required' ? cover : 'optional';
      continue;
    }
    // A required field named for an exercise, or inside a section named for one ("Perplexity Exercise").
    if (f.required && (EXERCISE.test(label) || (f.note && EXERCISE.test(f.note.split('\n')[0])))) { exercise.push(label); continue; }
    if (f.kind === 'longtext') {
      if (STANDARD_LONG.test(label)) continue;
      if (CATCHALL.test(label) && !f.required) {
        catchall.push(label);
        if (/cover letter/i.test(label)) cover = cover === 'required' ? cover : 'optional';
        continue;
      }
      prompts.push(label);
    } else if (f.kind === 'text') {
      if (QUESTION.test(label) && !FACTUAL.test(label.replace(QUESTION, ''))) prompts.push(label);
    }
  }
  const no_ai: string[] = [];
  for (const text of [...notices, ...fields.map((f) => `${f.label} ${f.note ?? ''}`), posting]) {
    const m = text.match(NO_AI);
    if (m && m.index !== undefined) {
      const s = text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60).replace(/\s+/g, ' ').trim();
      if (!no_ai.some((x) => x.includes(m[0]))) no_ai.push(s);
    }
  }
  const uniq = (a: string[]) => [...new Set(a)].slice(0, 20);
  return {
    checked_at: now.toISOString(), source, fields: fields.slice(0, 80),
    prompts: uniq(prompts), catchall: uniq(catchall), no_ai: uniq(no_ai).slice(0, 5), exercise: uniq(exercise),
    cover_letter: cover,
    verdict: prompts.length || no_ai.length || exercise.length ? 'needs_input' : 'ok',
  };
}

// ---- per-board parsers (exported for tests) -------------------------------------------------

export function parseGreenhouse(data: any): { fields: FormField[]; notices: string[] } {
  const fields: FormField[] = [];
  for (const q of [...(data?.questions ?? []), ...(data?.location_questions ?? [])]) {
    const types: string[] = (q.fields ?? []).map((f: any) => String(f.type));
    const kind: FieldKind = types.includes('input_file') ? 'file'
      : types.some((t) => t.startsWith('multi_value')) ? 'choice'
      : types.includes('textarea') ? 'longtext' : types.includes('input_text') ? 'text' : 'other';
    fields.push({ label: String(q.label ?? '').trim(), kind, required: !!q.required, note: q.description ? htmlToText(String(q.description), 400) : undefined });
  }
  return { fields, notices: [] };
}

export function parseAshby(data: any): { fields: FormField[]; notices: string[] } {
  const fields: FormField[] = [];
  const notices: string[] = [];
  const kindOf = (t: string): FieldKind => t === 'LongText' ? 'longtext' : t === 'String' ? 'text' : t === 'File' ? 'file'
    : /Select|Boolean/.test(t) ? 'choice' : 'other';
  for (const s of data?.data?.jobPosting?.applicationForm?.sections ?? []) {
    const title = String(s.title ?? '').trim();
    const desc = s.descriptionHtml ? htmlToText(String(s.descriptionHtml), 1500) : '';
    if (title || desc) notices.push([title, desc].filter(Boolean).join('\n'));
    for (const e of s.fieldEntries ?? []) {
      const f = e.field ?? {};
      fields.push({ label: String(f.title ?? '').trim(), kind: kindOf(String(f.type ?? '')), required: !!e.isRequired,
        note: title || (e.descriptionHtml ? htmlToText(String(e.descriptionHtml), 400) : undefined) });
    }
  }
  return { fields, notices };
}

const unescapeHtml = (s: string) => s.replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

export function parseLever(html: string): { fields: FormField[]; notices: string[] } {
  const fields: FormField[] = [
    { label: 'Resume/CV', kind: 'file', required: true },
    { label: 'Full name', kind: 'text', required: true },
    { label: 'Email', kind: 'text', required: true },
    { label: 'Phone', kind: 'text', required: false },
  ];
  const notices: string[] = [];
  for (const m of html.matchAll(/<input[^>]*name="cards\[[^\]]+\]\[baseTemplate\]"[^>]*>/g)) {
    const v = m[0].match(/value="([^"]*)"/);
    if (!v) continue;
    let card: any;
    try { card = JSON.parse(unescapeHtml(v[1])); } catch { continue; }
    if (card.instructions) notices.push(`${card.text ?? ''}\n${card.instructions}`);
    for (const f of card.fields ?? []) {
      const t = String(f.type ?? '');
      fields.push({ label: String(f.text ?? '').trim(), required: !!f.required, note: card.text || undefined,
        kind: t === 'textarea' ? 'longtext' : t === 'text' ? 'text' : t === 'file-upload' ? 'file' : /choice|select|dropdown/.test(t) ? 'choice' : 'other' });
    }
  }
  // Lever's standard "Additional information" box, when the form has one.
  const extra = html.match(/<textarea[^>]*name="comments"[^>]*placeholder="([^"]*)"/);
  if (extra) fields.push({ label: unescapeHtml(extra[1]) || 'Additional information', kind: 'longtext', required: false });
  return { fields, notices };
}

/** Fetches and classifies the application form for a job id like gh:affirm:123, ashby:hex:uuid, lever:spotify:uuid. */
export async function fetchForm(jobId: string, posting: string, now = new Date()): Promise<FormCheck> {
  const [prefix, slug, id] = jobId.split(':');
  if (prefix === 'gh') {
    const r = await fetch(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${id}?questions=true`, { headers: { ...UA, Accept: 'application/json' } });
    if (!r.ok) throw new Error(`${r.status} from Greenhouse`);
    const { fields, notices } = parseGreenhouse(await r.json());
    return classifyForm('greenhouse', fields, notices, posting, now);
  }
  if (prefix === 'ashby') {
    const query = 'query ApiJobPosting($organizationHostedJobsPageName: String!, $jobPostingId: String!) { jobPosting(organizationHostedJobsPageName: $organizationHostedJobsPageName, jobPostingId: $jobPostingId) { id applicationForm { sections { title descriptionHtml fieldEntries { field isRequired descriptionHtml } } } } }';
    const r = await fetch('https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiJobPosting', {
      method: 'POST', headers: { ...UA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationName: 'ApiJobPosting', variables: { organizationHostedJobsPageName: slug, jobPostingId: id }, query }),
    });
    if (!r.ok) throw new Error(`${r.status} from Ashby`);
    const data: any = await r.json();
    if (!data?.data?.jobPosting) throw new Error('Ashby returned no form (posting closed?)');
    const { fields, notices } = parseAshby(data);
    return classifyForm('ashby', fields, notices, posting, now);
  }
  if (prefix === 'lever') {
    const r = await fetch(`https://jobs.lever.co/${slug}/${id}/apply`, { headers: UA });
    if (!r.ok) throw new Error(`${r.status} from Lever`);
    const { fields, notices } = parseLever(await r.text());
    return classifyForm('lever', fields, notices, posting, now);
  }
  if (prefix === 'hn') throw new Error('Hacker News post: there is no form to read. Apply through the link or email in the post.');
  throw new Error(`unknown board for ${jobId}`);
}
