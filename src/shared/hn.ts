// Hacker News "Ask HN: Who is hiring?" posts → postings and job-board links. Pure functions, no I/O.
// Posts follow a loose convention: a first line like
//   Acme (YC W24) | Senior Backend Engineer, Founding Engineer | NYC or REMOTE (US) | Full-time | $180k-$220k | https://acme.com
// then free text. The first segment is the company, the rest are roles, places, pay, links.
import type { Ats } from './boards';
import { decodeEntities, htmlToText, isEngineeringTitle, isTargetLocation, parseComp, scoreJob } from './score';

export interface HnComment {
  id: string;          // HN item id
  parentId: number;    // the thread's id for top-level posts
  createdAtI: number;  // unix seconds
  author: string;
  html: string;        // comment_text as HN serves it
}

export interface BoardLink { ats: Ats; slug: string }

export interface HnPost {
  id: string;            // hn:<company key>, so a company's monthly reposts update one row
  commentId: string;
  author: string;        // the HN account that posted it (anyone can post in the thread)
  company: string;
  roles: string[];       // engineering roles that pass the title filter, best fit first
  title: string;         // best role, plus "(+N more)"
  location: string;      // the post's location segments
  locationOk: boolean;   // NYC, US-remote, or plain "Remote"
  compText: string;
  compMin: number | null;
  compMax: number | null;
  description: string;
  boards: BoardLink[];   // Ashby / Greenhouse / Lever boards the post links to
  url: string;
  postedAt: string;
}

const ATS_LINKS: Array<[Ats, RegExp]> = [
  ['ashby', /\bjobs\.ashbyhq\.com\/([A-Za-z0-9][A-Za-z0-9._-]*)/gi],
  ['greenhouse', /\b(?:boards|job-boards)\.greenhouse\.io\/(?!embed\b)([A-Za-z0-9][A-Za-z0-9_-]*)/gi],
  ['greenhouse', /\bgreenhouse\.io\/embed\/job_board(?:\/js)?\?for=([A-Za-z0-9_-]+)/gi],
  ['lever', /(?<![\w.])jobs\.lever\.co\/([A-Za-z0-9][A-Za-z0-9._-]*)/gi],
];
const NOT_A_SLUG = /^(jobs?|embed|v\d|api|apply|careers?|search)$/i;

/** Ashby, Greenhouse and Lever boards linked anywhere in a post (slugs lowercased, deduplicated). */
export function extractBoards(html: string): BoardLink[] {
  const text = decodeEntities(html);
  const seen = new Set<string>();
  const out: BoardLink[] = [];
  for (const [ats, re] of ATS_LINKS) {
    for (const m of text.matchAll(re)) {
      const slug = m[1].replace(/\.+$/, '').toLowerCase();
      if (!slug || NOT_A_SLUG.test(slug) || seen.has(`${ats}:${slug}`)) continue;
      seen.add(`${ats}:${slug}`);
      out.push({ ats, slug });
    }
  }
  return out;
}

const ROLEISH = /\b(engineers?|engrs?|engineering|developers?|swe|sde|mts|member of technical staff|architect|programmer|tech lead)\b/i;
const LOCATIONISH = /\b(remote|onsite|on-site|hybrid|in[- ]person|in[- ]office|relocation|anywhere|worldwide|nyc|new york|brooklyn|manhattan|sf|bay area|san francisco|london|berlin|toronto|seattle|austin|boston|chicago|los angeles|denver|europe|eu|uk|usa?|canada|emea|apac|americas|latam|india)\b/i;
const CITY_STATE = /\b[A-Z][a-z]+(?: [A-Z][a-z]+)*,\s?[A-Z]{2}\b/;
const COMPISH = /[$€£¥]\s?\d|\b\d{2,3}\s?k\b|\bsalary\b|\bequity\b|\bcompensation\b|\bOTE\b/i;
const TYPEISH = /^(full[- ]?time|part[- ]?time|contract(or)?|freelance|intern(ship)?s?|w-?2|1099|permanent|ft|pt)\b/i;
const URLISH = /https?:\/\/|www\.|\b[a-z0-9-]+\.(com|io|ai|co|dev|so|app|tech|xyz|org|net)\b/i;
const BARE_REMOTE = /^(fully |100% |full )?remote( only| first|-first| ok| friendly)?$/i;
const JOB_SEEKER = /\bwilling to relocate\b|\bresum[eé]\s*:|\bcv\s*:|\blooking for (work|a job|my next|new opportunities)\b/i;

function cleanCompany(seg: string): string {
  let s = seg.replace(/\s*\(?https?:\/\/\S+\)?/g, '').replace(/^[\s*_"'“”]+|[\s*_"'“”:]+$/g, '');
  s = s.replace(/\s+(is|are)\s+hiring\b.*$/i, '');
  s = s.replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
  s = s.replace(/\bYC\s?['’]?\s?[A-Z]?\d{2,4}\b|\b(Series|Seed)\s+[A-Z]?\b.*$/i, ' ');
  s = s.split(/\s+[-–—]\s+|,\s+/)[0];
  const url = s.match(/^(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+)\.[a-z.]+\/?$/i);
  if (url) s = url[1];
  return s.replace(/\s+/g, ' ').trim().slice(0, 60);
}

export const companyKey = (company: string): string =>
  company.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

const ROLE_SEP = /^(,|;|\s&\s|\s\+\s|and|or|•|·)$/i;
/** Job nouns other than engineer: "Product Designer" after a comma is another role, not a field. */
const OTHER_JOB = /\b(designer|manager|scientist|analyst|executive|director|recruiter|marketer|representative|rep|specialist|associate|coordinator|writer|counsel|researcher|operations|ops|pm|sales|support|success|lead|head|officer|accountant|assistant|partner|intern|generalist|sysadmin|admin|sre|tpm|devops|qa|security|design|it|em|gtm|founder|cto|ceo|vp|ae|sdr|bdr)s?\b/i;
/** A field after a role, in title case and at most three words: "Data", "AI Systems", "Payments & Risk". */
const FIELD = /^[A-Z0-9][\w./-]*(?:\s+(?:&\s+)?[A-Z0-9][\w./-]*){0,2}$/;

/**
 * Splits a header segment that lists several roles ("Senior Backend Engineer & Staff Engineer"),
 * leaving separators inside parentheses alone ("Software Engineer (SRE, Platform)").
 */
function splitRoles(seg: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  let sep = '';
  const push = () => {
    // A piece with no role word continues the previous role: "Senior Software Engineer, Data & ML".
    const field = !ROLEISH.test(cur) && !OTHER_JOB.test(cur) && !LOCATIONISH.test(cur) && FIELD.test(cur.trim());
    if (parts.length && field) parts[parts.length - 1] += sep + cur;
    else parts.push(cur);
  };
  for (const t of seg.split(/(\(|\)|,|;|\s&\s|\s\+\s|\band\b|\bor\b|•|·)/i)) {
    if (t === '(') depth++;
    else if (t === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && ROLE_SEP.test(t)) { push(); cur = ''; sep = t; } else cur += t;
  }
  push();
  return parts
    .map((r) => r.replace(/https?:\/\/\S+/g, '').replace(/\([^)]*[$€£\d][^)]*\)/g, '')
      .replace(/^(?:[\s\-–*•+]|\d{1,2}[.)]\s)+|[\s\-–*•.:]+$/g, '')
      .replace(/^(roles?|positions?|open roles|(now |we'?re |we are )?hiring( for)?)\b\s*[:\-–]?\s*/i, '')
      .trim())
    .map((r) => {
      // "Platform engineering lead: shipping scientific software" → the part that reads as a title.
      const [head, ...tail] = r.split(/:\s+/);
      return tail.length && isEngineeringTitle(head) ? head : r;
    })
    .filter((r) => r.length >= 3 && r.length <= 90);
}

/** A job title, not a sentence that mentions engineers. */
const looksLikeTitle = (r: string): boolean =>
  r.split(/\s+/).length <= 9 && !/\b(we|we're|our|you|your|looking|join|are|is|will|have|has|with|who|that|help|build|building)\b/i.test(r);

/** Parses one top-level thread comment. Null for posts that can't be read as a company's job post. */
export function parseHnPost(c: HnComment): HnPost | null {
  const paragraphs = c.html.replace(/<p>/gi, '\n\n');
  const description = htmlToText(paragraphs);
  if (!description || JOB_SEEKER.test(description)) return null;
  const header = htmlToText(c.html.split(/<p>/i)[0]).replace(/\s+/g, ' ').trim();
  let segs = header.split(/\s*\|\s*/);
  if (segs.length < 2) segs = header.split(/\s+[-–—•·]\s+/);
  segs = segs.map((s) => s.trim()).filter(Boolean);
  if (segs.length < 2) return null;

  const company = cleanCompany(segs[0]);
  if (!company || ROLEISH.test(company) || company.length < 2) return null;
  const rest = segs.slice(1);

  const locSegs = rest.filter((s) => (LOCATIONISH.test(s) || CITY_STATE.test(s) || isTargetLocation(s)) && !URLISH.test(s) && !(ROLEISH.test(s) && !isTargetLocation(s)));
  const location = locSegs.join(' / ');
  const locationOk = isTargetLocation(location) || locSegs.some((s) => BARE_REMOTE.test(s.trim()) || /^remote\W+(or|\/)\W*(onsite|hybrid|on-site)/i.test(s.trim()));

  const compSeg = rest.find((s) => COMPISH.test(s)) ?? '';
  const comp = parseComp(`${compSeg}\n${description}`);

  // "Acme is hiring: Backend Engineers, ..." puts the roles in the company segment.
  const inCompany = segs[0].match(/\bhiring\b\s*(?:for)?\s*:?\s*(.+)$/i)?.[1];
  const headerRoles = [...(inCompany ? [inCompany] : []), ...rest.filter((s) => ROLEISH.test(s) && !TYPEISH.test(s))];
  let roles = headerRoles.flatMap(splitRoles).filter((r) => looksLikeTitle(r) && isEngineeringTitle(r));
  if (!roles.length) {
    // "Multiple roles" headers list them in the body, usually one per line or bullet.
    roles = description.split('\n').map((l) => l.trim()).filter((l) => l.length <= 120 && ROLEISH.test(l))
      .flatMap(splitRoles).filter((r) => looksLikeTitle(r) && isEngineeringTitle(r));
  }
  roles = [...new Set(roles)];
  // Best fit first: the scorer reads the title, so the strongest role carries the post.
  const ranked = roles.map((r) => ({ r, s: scoreJob({ title: r, location, description: '', compMin: comp.min, compMax: comp.max, startup: true }).score }))
    .sort((a, b) => b.s - a.s).map((x) => x.r).slice(0, 6);
  const title = ranked.length ? `${ranked[0]}${ranked.length > 1 ? ` (+${ranked.length - 1} more)` : ''}` : '';

  const key = companyKey(company) || c.id;
  return {
    id: `hn:${key}`,
    commentId: c.id,
    author: c.author,
    company,
    roles: ranked,
    title,
    location: location || 'Not stated',
    locationOk,
    compText: compSeg.slice(0, 120),
    compMin: comp.min,
    compMax: comp.max,
    description: ranked.length > 1 ? `Roles in this post: ${ranked.join(' · ')}\n\n${description}` : description,
    boards: extractBoards(c.html),
    url: `https://news.ycombinator.com/item?id=${c.id}`,
    postedAt: new Date(c.createdAtI * 1000).toISOString(),
  };
}

/** "Ask HN: Who is hiring? (December 2026)" → "December 2026". */
export const threadMonth = (title: string): string => title.match(/\(([^)]+)\)\s*$/)?.[1] ?? title;
