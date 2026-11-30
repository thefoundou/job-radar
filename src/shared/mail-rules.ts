// Rule-based reading of job-application email. No LLM: phrase lists decide what an email is,
// company names decide which application it belongs to. Anything the rules can't settle is
// queued for Claude (review = 'pending') instead of guessed.

export type MailKind = 'rejection' | 'received' | 'interview' | 'assessment' | 'offer' | 'next_steps' | 'verification' | 'junk' | 'other';

export interface MailInput {
  fromAddr: string;
  fromName: string;
  subject: string;
  body: string;            // plain text
  listUnsubscribe: boolean;
  labels: string[];        // Gmail label ids, e.g. CATEGORY_PROMOTIONS
}

export interface Classification {
  kind: MailKind;
  confidence: 'high' | 'low';
  signals: string[];
  links: string[];
  ats: boolean;            // sent by an applicant-tracking / scheduling / assessment system
  hiring: boolean;         // mentions applications, recruiting or interviews at all
}

const ATS_DOMAINS = [
  'greenhouse-mail.io', 'greenhouse.io', 'ashbyhq.com', 'lever.co', 'myworkday.com', 'myworkdayjobs.com', 'workday.com',
  'smartrecruiters.com', 'icims.com', 'jobvite.com', 'gem.com', 'goodtime.io', 'calendly.com', 'rippling.com',
  'bamboohr.com', 'workablemail.com', 'workable.com', 'recruitee.com', 'dover.com', 'hackerrank.com', 'codesignal.com',
  'coderpad.io', 'codility.com', 'karat.io', 'karat.com', 'paradox.ai', 'yello.co', 'teamtailor.com', 'pinpointhq.com',
];

// Mass senders whose mail is never about one of Ryan's applications.
const BULK_SENDERS = [
  /jobalerts?-noreply@linkedin\.com/, /^(news|newsletter|marketing|promo|offers|deals|digest)[^@]*@/, /@(e|email|mail|news|info|mkt)\./,
  /@(indeed|glassdoor|ziprecruiter|monster|dice|wellfound|builtin|otta|welcometothejungle|handshake)\./,
];

const P = (s: string) => new RegExp(s, 'i');

const VERIFICATION = [P('\\bverification code\\b'), P('\\bverify your (email|account|identity)\\b'), P('\\bconfirm your email\\b'),
  P('\\bone[- ]time (pass)?code\\b'), P('\\bsecurity code\\b'), P('\\byour (login |sign[- ]in )?code is\\b')];

const OFFER = [P('\\b(pleased|excited|delighted|thrilled|happy) to (extend|offer you|present you with)'), P('\\boffer letter\\b'),
  P('\\b(formal|verbal|written) offer\\b'), P('\\bextend (you )?an offer\\b')];

const REJECTION = [
  P('\\bnot (be )?(moving|proceeding|going) forward with (your|you)\\b'),
  P('\\b(decided|chosen|elected) (not )?to (move|proceed|go) forward with (other|another|a different) (candidate|applicant)'),
  P('\\b(move|moving|proceed|proceeding) forward with (other|another|different) (candidate|applicant)s?'),
  P('\\bpursue (other|another) (candidate|applicant)s?'),
  P('\\bwill not be (moving|proceeding) forward\\b'), P('\\bnot to (move|proceed) forward\\b'),
  P('\\bunable to (move|proceed) forward\\b'), P('\\bnot (able to )?offer you (a|the) (position|role)\\b'),
  P('\\b(position|role|req(uisition)?) (has|have) (now )?been filled\\b'), P('\\bno longer (considering|under consideration)\\b'),
  P('\\bcandidates? whose (qualifications|experience|background|skills)'), P('\\bregret to inform\\b'),
  P('\\bdecided to go (in|with) (a )?different direction\\b'), P('\\bnot (the right |a )(fit|match) (for|at) this time\\b'),
  P('\\bwe (will|won.t|cannot|can.t) (not )?be (moving|proceeding) (forward|ahead)\\b'), P('\\b(closed|closing) (out )?your (application|candidacy)\\b'),
];

const ASSESSMENT = [P('\\bcoding (challenge|assessment|exercise|test)\\b'), P('\\btake[- ]home\\b'), P('\\b(hackerrank|codesignal|coderpad|codility|karat)\\b'),
  P('\\b(technical|online) assessment\\b'), P('\\bwork sample\\b')];

const INTERVIEW = [
  P('\\bschedule (a |an |your |the |some )?(call|chat|interview|time|conversation|phone screen|meeting|video)'),
  P('\\b(phone|recruiter|technical|initial|intro(ductory)?|hiring manager|virtual|final)[- ](screen|interview|call|chat|round)\\b'),
  P('\\binterview (invitation|request|invite)\\b'), P('\\binvite you to (an? )?(interview|chat|call|onsite)'),
  P('\\bwould (love|like) to (set up|schedule|chat|talk|speak|connect|move you forward)'), P('\\b(share|send)( me| us)? (your|some) availability\\b'),
  P('\\bwhat (is|does) your availability\\b'), P('\\b(times|time slots?) that work\\b'), P('\\bbook a time\\b'), P('\\bselect a time\\b'),
  P('\\b(next|final) round\\b'), P('\\b(virtual )?onsite\\b'), P('\\bmove (you )?forward to the next\\b'),
  P('\\binterview (is )?(scheduled|confirmed)\\b'), P('\\binterview (details|confirmation|reminder)\\b'),
];

const RECEIVED = [P('\\b(thank you|thanks) for (applying|your application|submitting your application)\\b'),
  P('\\bapplication (has been |was )?(received|submitted)\\b'), P('\\b(we.ve|we have) received your application\\b'),
  P('\\breceived your application\\b'), P('\\bthanks? for your interest in\\b')];

const HIRING = [P('\\b(your|the) application\\b'), P('\\bcandidacy\\b'), P('\\brecruit(er|ing)\\b'), P('\\bhiring (team|manager)\\b'),
  P('\\binterview'), P('\\bnext steps?\\b'), P('\\bposition\\b'), P('\\brole\\b')];

const BULK_TEXT = [P('\\bjob alerts?\\b'), P('\\bjobs you may be interested\\b'), P('\\brecommended (jobs|for you)\\b'), P('\\bnew jobs (for you|matching)\\b'),
  P('\\bwebinar\\b'), P('\\bnewsletter\\b'), P('\\b\\d+% off\\b'), P('\\blimited[- ]time\\b'), P('\\bsale\\b'), P('\\bpromo(tion)? code\\b'),
  P('\\bview in (your )?browser\\b'), P('\\bmanage (your )?(email )?preferences\\b')];

const LINK_RE = /https?:\/\/[^\s<>"')\]]+/gi;
const ACTION_LINKS = [/calendly\.com/i, /goodtime\.io/i, /cal\.com\//i, /ashbyhq\.com\/.*(schedul|interview|availability)/i,
  /greenhouse\.io\/.*(schedul|interview|availability)/i, /lever\.co\/.*(schedul|interview)/i, /gem\.com\/.*(schedul|book)/i,
  /hackerrank\.com/i, /codesignal\.com/i, /coderpad\.io/i, /codility\.com/i, /karat\.(io|com)/i,
  /zoom\.us\/j\//i, /meet\.google\.com\//i, /teams\.microsoft\.com\/l\/meetup/i];

const hits = (res: RegExp[], text: string) => res.map((r) => text.match(r)?.[0]).filter((m): m is string => !!m);

export function senderDomain(addr: string): string {
  return (addr.split('@')[1] || '').toLowerCase().trim();
}
export function isAtsSender(addr: string): boolean {
  const d = senderDomain(addr);
  return ATS_DOMAINS.some((a) => d === a || d.endsWith('.' + a));
}

export function extractLinks(text: string): string[] {
  const out: string[] = [];
  for (const u of text.match(LINK_RE) || []) {
    const clean = u.replace(/[.,;:!?]+$/, '');
    if (ACTION_LINKS.some((r) => r.test(clean)) && !out.includes(clean) && clean.length <= 500) out.push(clean);
    if (out.length >= 5) break;
  }
  return out;
}

export function classify(m: MailInput): Classification {
  const text = `${m.subject}\n${m.body.slice(0, 6000)}`;
  const ats = isAtsSender(m.fromAddr);
  const hiringHits = hits(HIRING, text);
  const hiring = ats || hiringHits.length > 0;
  const links = extractLinks(m.body);
  const base = { links, ats, hiring };

  const v = hits(VERIFICATION, text);
  if (v.length) return { ...base, kind: 'verification', confidence: 'high', signals: v };
  const o = hits(OFFER, text);
  if (o.length) return { ...base, kind: 'offer', confidence: 'high', signals: o };
  const r = hits(REJECTION, text);
  if (r.length) return { ...base, kind: 'rejection', confidence: 'high', signals: r };
  const a = hits(ASSESSMENT, text);
  if (a.length && (hiring || links.length)) return { ...base, kind: 'assessment', confidence: 'high', signals: a };
  const i = hits(INTERVIEW, text);
  if (i.length && (hiring || links.length)) return { ...base, kind: 'interview', confidence: i.length > 1 || links.length || ats ? 'high' : 'low', signals: i };
  const rc = hits(RECEIVED, text);
  if (rc.length) return { ...base, kind: 'received', confidence: 'high', signals: rc };

  // A lone "unfortunately" from a recruiting sender is probably a rejection, but let Claude decide.
  if (hiring && /\bunfortunately\b/i.test(text)) return { ...base, kind: 'rejection', confidence: 'low', signals: ['unfortunately'] };

  const bulkSender = BULK_SENDERS.some((re) => re.test(m.fromAddr.toLowerCase()));
  const bulkText = hits(BULK_TEXT, text);
  const promoLabel = m.labels.some((l) => l === 'SPAM' || l === 'CATEGORY_PROMOTIONS' || l === 'CATEGORY_SOCIAL');
  if (!ats && (promoLabel || bulkSender || (m.listUnsubscribe && bulkText.length))) {
    const signals = [promoLabel ? 'Gmail promotions/social/spam' : '', bulkSender ? 'bulk sender' : '', ...bulkText].filter(Boolean);
    return { ...base, kind: 'junk', confidence: (promoLabel || bulkSender) && m.listUnsubscribe ? 'high' : 'low', signals };
  }
  if (hiring && (ats || hiringHits.length >= 2)) return { ...base, kind: 'next_steps', confidence: 'low', signals: hiringHits.slice(0, 4) };
  return { ...base, kind: 'other', confidence: 'low', signals: [] };
}

// ---------- matching an email to an application ----------

export interface CandidateJob { id: string; company: string; title: string; status: string }
export interface Match { company: string | null; jobId: string | null; reason: string }

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Scores each company Ryan has an application with: sender name/domain (3), subject (2),
 * body (1; case-sensitive and 3+ letters, since names like "Modal" or "Linear" are also words).
 * Then picks the job at that company, using the title when there are several.
 */
export function matchJob(m: MailInput, jobs: CandidateJob[]): Match {
  const byCompany = new Map<string, CandidateJob[]>();
  for (const j of jobs) byCompany.set(j.company, [...(byCompany.get(j.company) || []), j]);
  const domain = senderDomain(m.fromAddr);
  const domainLabels = domain.split('.').map(squash);
  const body = m.body.slice(0, 4000);

  const scored: Array<{ company: string; score: number }> = [];
  for (const company of byCompany.keys()) {
    const word = new RegExp(`(^|[^A-Za-z0-9])${esc(company)}($|[^A-Za-z0-9])`, 'i');
    const wordCase = new RegExp(`(^|[^A-Za-z0-9])${esc(company)}($|[^A-Za-z0-9])`);
    let score = 0;
    if (word.test(m.fromName) || domainLabels.includes(squash(company))) score += 3;
    if (word.test(m.subject)) score += 2;
    if (company.length >= 3 && wordCase.test(body)) score += 1;
    if (score) scored.push({ company, score });
  }
  if (!scored.length) return { company: null, jobId: null, reason: 'no company with an application matched' };
  scored.sort((a, b) => b.score - a.score);
  if (scored.length > 1 && scored[1].score === scored[0].score) {
    return { company: null, jobId: null, reason: `matches several companies: ${scored.slice(0, 3).map((s) => s.company).join(', ')}` };
  }
  const company = scored[0].company;
  const list = byCompany.get(company)!;
  if (list.length === 1) return { company, jobId: list[0].id, reason: 'only application at this company' };

  const hay = squash(`${m.subject} ${body}`);
  const titled = list.filter((j) => {
    const core = squash(j.title.replace(/\(.*?\)/g, '').split(/[,–—-]/)[0]);
    return core.length >= 6 && hay.includes(core);
  });
  if (titled.length === 1) return { company, jobId: titled[0].id, reason: 'title named in the email' };
  // Several applications and the title doesn't settle it: if all but one are already closed out,
  // the open one is the obvious match.
  const open = list.filter((j) => !['rejected', 'withdrawn'].includes(j.status));
  if (!titled.length && open.length === 1) return { company, jobId: open[0].id, reason: 'only open application at this company' };
  return { company, jobId: null, reason: `${list.length} applications at ${company}; the email doesn't say which` };
}

// ---------- what to do ----------

const RANK: Record<string, number> = { flagged: 0, needs_input: 0, ready_to_submit: 0, applied: 1, ghosted: 1,
  recruiter_screen: 2, technical: 3, onsite: 4, offer: 5 };

/** The status an email moves a job to, or null to leave it. Never moves a job backwards. */
export function nextStatus(current: string, kind: MailKind): string | null {
  const rank = RANK[current];
  switch (kind) {
    case 'received': return rank === 0 ? 'applied' : null;
    case 'rejection': return ['rejected', 'withdrawn', 'offer'].includes(current) ? null : 'rejected';
    case 'interview': return rank !== undefined && rank < 2 ? 'recruiter_screen' : null;
    case 'assessment': return rank !== undefined && rank < 3 ? 'technical' : null;
    case 'offer': return current === 'offer' ? null : 'offer';
    default: return null;
  }
}

export interface Plan {
  status: string | null;        // new job status, if any
  nextStep: string | null;      // new next_step text, if any
  notify: boolean;              // push to Ryan's phone
  junk: boolean;                // archive (or trash) and label as junk
  review: 'none' | 'pending';
  reviewReason: string;
}

/** Decides the Worker's actions. Only high-confidence emails tied to exactly one job change it. */
/** `atCompany`: every tracked job at the matched company (lets a role-less confirmation settle itself). */
export function planActions(c: Classification, match: Match, job: CandidateJob | null, atCompany: CandidateJob[] = []): Plan {
  const plan: Plan = { status: null, nextStep: null, notify: false, junk: false, review: 'none', reviewReason: '' };
  const pending = (why: string) => { if (plan.review === 'none') { plan.review = 'pending'; plan.reviewReason = why; } };

  if (c.kind === 'junk') { plan.junk = c.confidence === 'high' && !match.company; return plan; }
  if (c.kind === 'verification') return plan;
  if (!match.company && !c.ats && (c.kind === 'other' || c.kind === 'next_steps')) return plan;
  if (!match.company && c.kind === 'received') return plan;   // confirmations for jobs not tracked here
  // A confirmation that doesn't name the role, when every application there is already past "not applied": nothing to do.
  if (!job && c.kind === 'received' && atCompany.length && atCompany.every((j) => RANK[j.status] !== 0)) return plan;

  if (job && c.confidence === 'high') {
    if (c.kind === 'rejection' && job.status === 'offer') pending('rejection-looking email for a job at the offer stage');
    else plan.status = nextStatus(job.status, c.kind);
  }
  if (c.kind === 'interview' || c.kind === 'assessment' || c.kind === 'offer') {
    plan.notify = true;
    const link = c.links[0];
    plan.nextStep = c.kind === 'offer' ? 'Offer received: review the email'
      : c.kind === 'assessment' ? `Complete the assessment${link ? `: ${link}` : ' (see email)'}`
        : `Reply to schedule the interview${link ? `: ${link}` : ' (see email)'}`;
    if (job) pending('pull out times, deadlines, people and prep notes');
  }
  if (!job) pending(match.reason);
  if (c.confidence === 'low') pending(`unsure this is a ${c.kind.replace('_', ' ')}`);
  if (c.kind === 'next_steps' || c.kind === 'other') pending('job-related but no rule fits');
  return plan;
}
