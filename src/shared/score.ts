// Rule-based filtering and scoring of job postings. Pure functions, no I/O.
// The profile they encode: senior / lead backend engineer, ~4.5 years total,
// tech lead at Apple; Java/Spring, Kafka, GraphQL, OpenSearch, Kubernetes, MCP,
// OIDC; targeting NYC (moving March 2027) or US-remote; pay target $200K+;
// leans toward startups.

export const TITLE_YES = /\b(software|backend|back-end|back end|platform|full[- ]?stack|infrastructure|distributed systems|search|data|ai|ml|product) (engineer|developer)|\bengineer(ing)? (ii|iii|iv)\b|\bsoftware engineer|\bmember of technical staff\b|\btech(nical)? lead\b|\bswe\b/i;
/**
 * Titles outside the usual ladder that are still backend-shaped work, mostly at startups:
 * founding and forward-deployed engineers, bare "Senior Engineer", "Engineer, Platform"
 * style inverted titles, language-named roles, and integration / identity / API engineers.
 * Each entry's label is shown on the posting so it's clear why it surfaced.
 */
export const NICHE_TITLES: Array<[string, RegExp]> = [
  ['Founding engineer', /\b(founding|first)\b[^,|;]{0,30}\b(engineer|developer|member of technical staff|mts)\b|\bearly engineer\b|\bengineer #\s?\d\b/i],
  ['Forward-deployed engineer', /\bforward[- ]deployed\b[^,|;]{0,25}\b(engineer|developer)\b|\bfde\b/i],
  ['Engineer (field in the title)', /\bengineer\s*[,(–—:-]\s*(backend|back-end|platform|infrastructure|infra|apis?|search|data|distributed|core|systems|server|integrations?|identity|auth|payments|developer|product|full[- ]?stack|ai|ml|agents?|mcp)\b/i],
  ['Senior / lead engineer', /\b(senior|sr\.?|staff|lead) engineer\b|^\W*(senior |sr\.? |staff |lead )?engineers?\W*$/i],
  ['Language-named role', /\b(java|kotlin|scala|python|node(\.?js)?|typescript|go|golang|rust|elixir|ruby|rails|clojure|haskell|ocaml) (software )?(engineer|developer)\b/i],
  ['Integration / API / identity engineer', /\b(api|apis|integrations?|identity|auth|relevance|ranking|core|server|developer (experience|productivity|tools)|devex|gen ?ai|llm|agents?|ai agents?) (engineer|developer)\b/i],
  ['Software development engineer', /\bsoftware development engineer\b|\bsde\s?(i{1,3}|[1-3])?\b/i],
  ['Architect / engineering lead', /\b(software|backend|platform|api) architect\b|\bengineering lead\b/i],
];
export const TITLE_NO = /\b(manager|director|head of|vp|intern|internship|new grad|university|apprentice|sales|solutions|support|recruit|designer|analyst|scientist|counsel|account|marketing|security engineer|ios|android|mobile|embedded|hardware|firmware|qa|test engineer|sdet|principal)\b/i;
/** Extra exclusions for niche titles only, so the wider net doesn't pull in other engineering disciplines. */
export const NICHE_NO = /\b(mechanical|electrical|civil|structural|chemical|manufacturing|industrial|process|field|network|hvac|rf|optical|photonics|validation|construction|facilities|avionics|propulsion|robotics|perception|technician|cto|co-?founder|devops|sre|reliability|research|frontend|front-end|game|unity|blockchain|smart contract|customer|implementation|deployment strategist|analytics|gtm|go-to-market|safety|compliance|it engineer)\b/i;
// A bare "NY" counts only as its own location entry ("SF / NY", "NY; Remote"), so "Albany, NY" doesn't.
export const LOC_NYC = /new york|\bnyc\b|brooklyn|manhattan|(?:^|[\/;|•]\s*)ny\s*(?=$|[\/;|•(])/i;
export const LOC_REMOTE_US = /remote\W{0,3}(us|u\.s\.|usa|united states|north america|americas)\b|^remote$|united states\W{0,3}remote|\b(us|usa|u\.s\.)\W{1,3}remote\b|remote (in|within) (the )?(us|u\.s\.|usa|united states)\b|anywhere in the us|remote\W{0,3}(worldwide|global|anywhere)\b/i;

/** Which niche pattern a title matched (null for an ordinary ladder title, or no match). */
export function nicheTitle(title: string): string | null {
  if (TITLE_YES.test(title) || TITLE_NO.test(title) || NICHE_NO.test(title) || /\bIT\b/.test(title)) return null;
  for (const [label, re] of NICHE_TITLES) if (re.test(title)) return label;
  return null;
}

export const isEngineeringTitle = (title: string): boolean =>
  (TITLE_YES.test(title) && !TITLE_NO.test(title)) || nicheTitle(title) !== null;

export const isTargetLocation = (location: string): boolean => LOC_NYC.test(location) || LOC_REMOTE_US.test(location);

export function isRelevant(title: string, location: string): boolean {
  return isEngineeringTitle(title) && isTargetLocation(location);
}

const toNumber = (n: string, k?: string): number => {
  const v = parseFloat(n.replace(/,/g, ''));
  return k ? v * 1000 : v;
};

/** Finds the first salary range like "$195,000 - 255,000" or "$198.8K – $295K" in text. */
export function parseComp(text: string): { min: number | null; max: number | null } {
  const re = /\$\s?([\d][\d,]*(?:\.\d+)?)\s*([kK])?\s*(?:-|–|—|to)\s*(?:USD\s*)?\$?\s?([\d][\d,]*(?:\.\d+)?)\s*([kK])?/g;
  for (const m of text.matchAll(re)) {
    let min = toNumber(m[1], m[2]);
    let max = toNumber(m[3], m[4] || m[2]);
    if (max < 1000 && min >= 1000) max *= 1000; // "$195K - 255" style
    if (min >= 50_000 && max >= min && max <= 2_000_000) return { min: Math.round(min), max: Math.round(max) };
  }
  return { min: null, max: null };
}

/** Largest "N+ years ... experience" requirement mentioned, if any. */
export function yearsRequired(text: string): number | null {
  let best: number | null = null;
  for (const m of text.matchAll(/(\d{1,2})\s*\+?\s*(?:or more\s+)?years?(?:\s+of)?[^.]{0,60}?experience/gi)) {
    const n = parseInt(m[1], 10);
    if (n > 0 && n <= 20 && (best === null || n > best)) best = n;
  }
  return best;
}

const STACK: Array<[string, RegExp]> = [
  ['Java', /\bjava\b(?!script)/i],
  ['Spring', /\bspring( boot)?\b/i],
  ['Kafka', /\bkafka\b/i],
  ['GraphQL', /\bgraphql\b/i],
  ['OpenSearch/Elasticsearch', /\b(opensearch|elasticsearch)\b/i],
  ['Kubernetes', /\b(kubernetes|k8s)\b/i],
  ['TypeScript', /\btypescript\b/i],
  ['Python', /\bpython\b/i],
  ['MCP', /\b(mcp|model context protocol)\b/i],
  ['OIDC/OAuth', /\b(oidc|openid connect|oauth)\b/i],
  ['event-driven', /\bevent[- ]driven\b/i],
  ['distributed systems', /\bdistributed systems?\b/i],
  ['search', /\bsearch (infrastructure|platform|relevance|indexing)|\bindexing\b/i],
  ['AI agents', /\b(ai agents?|agentic|llm)\b/i],
];

const FOCUS = /\b(backend|back-end|platform|api|search|infrastructure|developer|identity|auth|agent|integrations?)\b/i;

export interface ScoreInput {
  title: string;
  location: string;
  description: string;
  compMin: number | null;
  compMax: number | null;
  startup: boolean;
}

/** Bump when the rules below change: the cron re-analyzes rows stored under an older version. */
export const ANALYSIS_VERSION = 3;
export const BASE_SCORE = 35;

export type FactorKey = 'level' | 'location' | 'pay' | 'stack' | 'focus' | 'type' | 'experience' | 'company';
/** One line of the score: what was found and how many points it moved the score. */
export interface Factor { key: FactorKey; points: number; detail: string }
/** Everything the app shows about a posting's fit: the score's parts plus pros and cons. */
export interface Analysis {
  v: number;
  base: number;
  total: number;      // base + points, before clamping to 0-100
  factors: Factor[];  // one per FactorKey, in display order
  pros: string[];
  cons: string[];
  notes: string[];    // neutral facts worth knowing (hybrid days, years asked within range…)
}

// Languages a posting might lean on that aren't on Ryan's resume.
const GAPS: Array<[string, RegExp]> = [
  ['Go', /\bgolang\b|\bGo\b(?=\s*(?:[,/)]|and\b|or\b))|(?:[,(/]|\band|\bor)\s*Go\b/],
  ['Rust', /\bRust\b/],
  ['Ruby/Rails', /\bRuby\b|\bRails\b/],
  ['Elixir', /\bElixir\b/],
  ['C#/.NET', /C#|\.NET\b/],
  ['PHP', /\bPHP\b/],
];

// Things in the description that don't move the score but are worth seeing at a glance.
const SIGNAL_PROS: Array<[RegExp, string]> = [
  [/\b(equity|stock options|rsus?)\b/i, 'Equity offered'],
  [/401\s?\(?k\)?[^.]{0,60}\bmatch/i, '401(k) match'],
  [/\b(learning|education|professional development) (budget|stipend|allowance)\b/i, 'Learning budget'],
  [/\b(greenfield|zero to one|from the ground up|from scratch)\b|\b0\s?(?:to|→|->)\s?1\b/i, 'Greenfield / 0→1 work'],
  [/\b(seed|series [a-c])\b|\bearly[- ]stage\b/i, 'Early-stage company'],
];
const SIGNAL_CONS: Array<[RegExp, string]> = [
  [/\bon[- ]call\b|\bpagerduty\b/i, 'On-call rotation mentioned'],
  [/\b(5|five) days (a|per) week\b[^.]{0,30}\b(office|on[- ]?site|in[- ]person)\b|\b(fully|100%) (in[- ]office|on[- ]?site|in[- ]person)\b/i, 'Fully in-office'],
  [/\b(security clearance|ts\/sci|secret clearance)\b/i, 'Needs a security clearance'],
  [/\btravel\b[^.]{0,20}\b\d{2}%/i, 'Regular travel'],
  [/\b(contract(-to-hire)? (role|position)|this is a contract|fixed[- ]term|temporary (role|position))\b/i, 'Contract / fixed-term role'],
];
const DAYS = '(one|two|three|four|1|2|3|4)';
const HYBRID = new RegExp(`\\b${DAYS}\\s*(?:\\(\\d\\)\\s*)?days? (?:a|per|each) week\\b[^.]{0,40}\\b(?:office|on[- ]?site|in[- ]person)\\b|\\b(?:office|on[- ]?site|in[- ]person)\\b[^.]{0,40}\\b${DAYS}\\s*days? (?:a|per|each) week\\b`, 'i');

export function scoreJob(j: ScoreInput): { score: number; reasons: string[]; analysis: Analysis } {
  // 35 base; a senior NYC backend role with posted $200K+ pay and a few stack matches lands ~85.
  // `reasons` keeps the original short strings (the prep routine and tracker read them).
  const r: string[] = [];
  const f = {} as Record<FactorKey, Factor>;
  const set = (key: FactorKey, points: number, detail: string, reason: string | null = detail) => {
    f[key] = { key, points, detail };
    if (reason) r.push(reason);
  };
  const t = j.title;
  const hasDesc = !!j.description && !/^\((no description|description unavailable)\)$/.test(j.description);

  const tNoMts = t.replace(/member of technical staff|\bmts\b/gi, 'senior');
  if (/\bstaff\b/i.test(tNoMts)) set('level', 5, 'Staff level (a reach)');
  else if (/\b(senior|sr\.?|lead|iii|3)\b/i.test(tNoMts)) set('level', 15, 'Senior / lead level');
  else if (/\b(founding|first|early) ([\w/-]+ )?(engineer|developer|member of technical staff)\b/i.test(t)) set('level', 10, 'Founding role (usually senior-equivalent)');
  else if (/\b(ii|2|associate|junior|jr\.?)\b/i.test(t)) set('level', -15, 'Mid-level title');
  else set('level', 0, 'Level not stated');

  const nyc = LOC_NYC.test(j.location);
  const remote = LOC_REMOTE_US.test(j.location);
  if (nyc && remote) set('location', 12, 'NYC or remote US');
  else if (remote) set('location', 8, 'Remote US: can start before the March move');
  else if (nyc) set('location', 10, 'NYC');
  else set('location', 0, 'Location unclear', null);

  const k = (n: number) => `$${Math.round(n / 1000)}K`;
  const range = j.compMin !== null && j.compMax !== null ? ` (${k(j.compMin)} – ${k(j.compMax)})` : '';
  if (j.compMin !== null && j.compMin >= 200_000) set('pay', 15, `Whole pay range is $200K+${range}`, 'Whole pay range is $200K+');
  else if (j.compMax !== null && j.compMax >= 200_000) set('pay', 10, `Pay range reaches $200K+${range}`, 'Pay range reaches $200K+');
  else if (j.compMax !== null && j.compMax < 180_000) set('pay', -15, `Pay tops out under $180K${range}`, 'Pay tops out under $180K');
  else if (j.compMax === null) set('pay', 0, 'No pay range found');
  else set('pay', 0, `Pay tops out between $180K and $200K${range}`, null);

  const text = `${t}\n${j.description}`;
  const hits = STACK.filter(([, re]) => re.test(text)).map(([name]) => name);
  if (hits.length) set('stack', Math.min(18, hits.length * 3), `Stack match: ${hits.join(', ')}`);
  else set('stack', 0, hasDesc ? 'None of your stack is mentioned' : 'No description yet to match against', null);

  const focus = t.match(FOCUS);
  if (focus) set('focus', 6, `Role focus: ${focus[1].toLowerCase()}`);
  else set('focus', 0, 'No backend / platform focus in the title', null);

  if (/\b(front[- ]?end|frontend|ui engineer)\b/i.test(t)) set('type', -15, 'Frontend role');
  else if (/\bfull[- ]?stack\b/i.test(t)) set('type', 0, 'Full-stack (no penalty)', 'Full-stack');
  else set('type', 0, 'Not frontend or full-stack', null);

  const yrs = yearsRequired(j.description);
  if (yrs !== null && yrs >= 10) set('experience', -20, `Asks ${yrs}+ years`);
  else if (yrs !== null && yrs >= 8) set('experience', -10, `Asks ${yrs}+ years`);
  else if (yrs !== null) set('experience', 0, `Asks ${yrs}+ years`);
  else set('experience', 0, 'No years requirement found', null);

  if (j.startup) set('company', 5, 'Startup');
  else set('company', 0, 'Established company', null);

  const order: FactorKey[] = ['level', 'location', 'pay', 'stack', 'focus', 'type', 'experience', 'company'];
  const factors = order.map((key) => f[key]);
  const total = BASE_SCORE + factors.reduce((a, x) => a + x.points, 0);

  const pros: string[] = [];
  const cons: string[] = [];
  const notes: string[] = [];
  for (const x of factors) {
    if (x.points > 0) pros.push(x.detail);
    else if (x.points < 0) cons.push(x.detail);
  }
  if (j.compMax === null) cons.push('No pay range posted');
  if (hasDesc && !hits.length) cons.push('None of your stack is mentioned');
  if (yrs !== null && yrs >= 6 && yrs < 8) cons.push(`Asks ${yrs}+ years (you have about 4.5)`);
  else if (yrs !== null && yrs < 6) notes.push(`Asks ${yrs}+ years: within your range`);
  if (f.level.points === 0) notes.push('Level not stated in the title');
  const niche = nicheTitle(t);
  if (niche) notes.push(`Wider title match (${niche.toLowerCase()}): read the description to check the fit`);

  if (hasDesc) {
    const gaps = GAPS.filter(([, re]) => re.test(j.description)).map(([name]) => name);
    if (gaps.length) cons.push(`Mentions ${gaps.join(', ')} (not on your resume)`);
    for (const [re, label] of SIGNAL_PROS) if (re.test(j.description)) pros.push(label);
    for (const [re, label] of SIGNAL_CONS) if (re.test(j.description)) cons.push(label);
    const hy = j.description.match(HYBRID);
    if (hy && !cons.includes('Fully in-office')) {
      const n = (hy[1] || hy[2]).toLowerCase();
      notes.push(`Hybrid: ${n} day${n === '1' || n === 'one' ? '' : 's'} a week in the office`);
    }
  } else notes.push('Description not fetched yet; pros and cons fill in once it is');

  const score = Math.max(0, Math.min(100, Math.round(total)));
  return { score, reasons: r, analysis: { v: ANALYSIS_VERSION, base: BASE_SCORE, total, factors, pros, cons, notes } };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…' };
export function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** HTML (possibly entity-escaped HTML, as Greenhouse returns) to readable plain text. */
export function htmlToText(html: string, max = 20_000): string {
  let s = html;
  if (/&lt;\w/.test(s)) s = decodeEntities(s);
  s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n• ')
    .replace(/<\/\s*(p|div|h[1-6]|ul|ol|li|tr)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  s = decodeEntities(s).replace(/[ \t ]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}
