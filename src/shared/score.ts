// Rule-based filtering and scoring of job postings. Pure functions, no I/O.
// The profile they encode: senior / lead backend engineer, ~4.5 years total,
// tech lead at Apple; Java/Spring, Kafka, GraphQL, OpenSearch, Kubernetes, MCP,
// OIDC; targeting NYC (moving March 2027) or US-remote; pay target $200K+;
// leans toward startups.

export const TITLE_YES = /\b(software|backend|back-end|back end|platform|full[- ]?stack|infrastructure|distributed systems|search|data|ai|ml|product) (engineer|developer)|\bengineer(ing)? (ii|iii|iv)\b|\bsoftware engineer|\bmember of technical staff\b|\btech(nical)? lead\b|\bswe\b/i;
export const TITLE_NO = /\b(manager|director|head of|vp|intern|internship|new grad|university|apprentice|sales|solutions|support|recruit|designer|analyst|scientist|counsel|account|marketing|security engineer|ios|android|mobile|embedded|hardware|firmware|qa|test engineer|sdet|principal)\b/i;
export const LOC_NYC = /new york|\bnyc\b|brooklyn|manhattan/i;
export const LOC_REMOTE_US = /remote\W{0,3}(us|u\.s\.|usa|united states|north america|americas)\b|^remote$|united states\W{0,3}remote|\bus[- ]remote\b|anywhere in the us/i;

export function isRelevant(title: string, location: string): boolean {
  return TITLE_YES.test(title) && !TITLE_NO.test(title) && (LOC_NYC.test(location) || LOC_REMOTE_US.test(location));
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

export function scoreJob(j: ScoreInput): { score: number; reasons: string[] } {
  // 35 base; a senior NYC backend role with posted $200K+ pay and a few stack matches lands ~85.
  let s = 35;
  const r: string[] = [];
  const t = j.title;

  const tNoMts = t.replace(/member of technical staff|\bmts\b/gi, 'senior');
  if (/\bstaff\b/i.test(tNoMts)) { s += 5; r.push('Staff level (a reach)'); }
  else if (/\b(senior|sr\.?|lead|iii|3)\b/i.test(tNoMts)) { s += 15; r.push('Senior / lead level'); }
  else if (/\b(ii|2|associate|junior|jr\.?)\b/i.test(t)) { s -= 15; r.push('Mid-level title'); }
  else r.push('Level not stated');

  const nyc = LOC_NYC.test(j.location);
  const remote = LOC_REMOTE_US.test(j.location);
  if (nyc && remote) { s += 12; r.push('NYC or remote US'); }
  else if (remote) { s += 8; r.push('Remote US: can start before the March move'); }
  else if (nyc) { s += 10; r.push('NYC'); }

  if (j.compMin !== null && j.compMin >= 200_000) { s += 15; r.push('Whole pay range is $200K+'); }
  else if (j.compMax !== null && j.compMax >= 200_000) { s += 10; r.push('Pay range reaches $200K+'); }
  else if (j.compMax !== null && j.compMax < 180_000) { s -= 15; r.push('Pay tops out under $180K'); }
  else if (j.compMax === null) r.push('No pay range found');

  const text = `${t}\n${j.description}`;
  const hits = STACK.filter(([, re]) => re.test(text)).map(([name]) => name);
  if (hits.length) { s += Math.min(18, hits.length * 3); r.push(`Stack match: ${hits.join(', ')}`); }

  const focus = t.match(FOCUS);
  if (focus) { s += 6; r.push(`Role focus: ${focus[1].toLowerCase()}`); }

  if (/\b(front[- ]?end|frontend|ui engineer)\b/i.test(t)) { s -= 15; r.push('Frontend role'); }
  else if (/\bfull[- ]?stack\b/i.test(t)) { s -= 3; r.push('Full-stack'); }

  const yrs = yearsRequired(j.description);
  if (yrs !== null && yrs >= 10) { s -= 20; r.push(`Asks ${yrs}+ years`); }
  else if (yrs !== null && yrs >= 8) { s -= 10; r.push(`Asks ${yrs}+ years`); }
  else if (yrs !== null) r.push(`Asks ${yrs}+ years`);

  if (j.startup) { s += 5; r.push('Startup'); }

  return { score: Math.max(0, Math.min(100, Math.round(s))), reasons: r };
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
