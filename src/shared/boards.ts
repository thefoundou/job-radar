// Fetch and normalize public job-board APIs (Greenhouse, Ashby, Lever).
import { htmlToText, parseComp } from './score';

export type Ats = 'greenhouse' | 'ashby' | 'lever';

export interface Posting {
  id: string;            // `${prefix}:${slug}:${jobId}`
  title: string;
  location: string;
  url: string;
  compText: string;
  compMin: number | null;
  compMax: number | null;
  description: string;   // '' when the board's list API doesn't include it (Greenhouse)
  postedAt: string | null;
  detailUrl?: string;    // where to fetch the description later
}

/**
 * A posting as listed, before the costly part (HTML to text, pay parsing). The scan filters on
 * title and location first and only finishes postings that pass and have changed.
 */
export interface RawPosting {
  id: string;
  title: string;
  location: string;
  url: string;
  compText: string;
  rawDescription: string; // HTML or plain text as the board returned it; '' for Greenhouse lists
  postedAt: string | null;
  detailUrl?: string;
}

export const prefixFor = (ats: Ats) => (ats === 'greenhouse' ? 'gh' : ats);

export function boardUrl(ats: Ats, slug: string): string {
  switch (ats) {
    case 'greenhouse': return `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`;
    case 'ashby': return `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`;
    case 'lever': return `https://api.lever.co/v0/postings/${slug}?mode=json`;
  }
}

const dedupeLocations = (s: string) => [...new Set(s.split(' / ').map((x) => x.trim()).filter(Boolean))].join(' / ');

export function listPostings(ats: Ats, slug: string, data: any): RawPosting[] {
  if (ats === 'greenhouse') {
    return (data?.jobs ?? []).map((j: any) => ({
      id: `gh:${slug}:${j.id}`,
      title: String(j.title ?? ''),
      location: dedupeLocations(String(j.location?.name ?? '')),
      url: String(j.absolute_url ?? ''),
      compText: '',
      rawDescription: '',
      postedAt: j.updated_at ?? null,
      detailUrl: `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${j.id}`,
    }));
  }
  if (ats === 'ashby') {
    return (data?.jobs ?? []).filter((j: any) => j.isListed !== false).map((j: any) => ({
      id: `ashby:${slug}:${j.id}`,
      title: String(j.title ?? ''),
      location: dedupeLocations([j.location, ...(j.secondaryLocations ?? []).map((s: any) => s.location), j.isRemote ? 'Remote' : '']
        .filter(Boolean).join(' / ')),
      url: String(j.jobUrl ?? ''),
      compText: String(j.compensation?.compensationTierSummary ?? ''),
      rawDescription: String(j.descriptionPlain ?? j.descriptionHtml ?? ''),
      postedAt: j.publishedAt ?? null,
    }));
  }
  return (Array.isArray(data) ? data : []).map((j: any) => ({
    id: `lever:${slug}:${j.id}`,
    title: String(j.text ?? ''),
    location: dedupeLocations([j.categories?.location, ...(j.categories?.allLocations ?? []), j.workplaceType]
      .filter(Boolean).join(' / ')),
    url: String(j.hostedUrl ?? ''),
    compText: j.salaryRange ? `$${j.salaryRange.min} - $${j.salaryRange.max} ${j.salaryRange.currency ?? ''}`.trim() : '',
    rawDescription: [j.descriptionPlain, ...(j.lists ?? []).map((l: any) => `${l.text}\n${l.content}`), j.additionalPlain]
      .filter(Boolean).join('\n\n'),
    postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : null,
  }));
}

/** Plain-text description and pay range for a listed posting. */
export function finishPosting(r: RawPosting): Posting {
  const { rawDescription, ...rest } = r;
  const description = rawDescription ? htmlToText(rawDescription) : '';
  const c = parseComp(r.compText || description);
  return { ...rest, description, compMin: c.min, compMax: c.max };
}

export function normalize(ats: Ats, slug: string, data: any): Posting[] {
  return listPostings(ats, slug, data).map(finishPosting);
}

/** FNV-1a over what the board shows for a posting: equal signatures mean there's nothing to rescore. */
export function postingSig(r: Pick<RawPosting, 'title' | 'location' | 'url' | 'compText' | 'rawDescription'>): string {
  const s = [r.title, r.location, r.url, r.compText, r.rawDescription].join('\u0001');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return `${s.length.toString(36)}-${(h >>> 0).toString(36)}`;
}

/** Greenhouse single-job detail → description text and any pay range in it. */
export function normalizeGreenhouseDetail(data: any): { description: string; compMin: number | null; compMax: number | null; compText: string } {
  const description = htmlToText(String(data?.content ?? ''));
  const c = parseComp(description);
  return { description, compMin: c.min, compMax: c.max, compText: c.min ? `$${Math.round(c.min / 1000)}K – $${Math.round((c.max ?? c.min) / 1000)}K` : '' };
}

export async function fetchJSON(url: string): Promise<any> {
  const r = await fetch(url, { headers: { 'User-Agent': 'job-radar (personal job search)', Accept: 'application/json' } });
  if (!r.ok) throw new HttpError(r.status, `${r.status} ${r.statusText} from ${new URL(url).host}`);
  return r.json();
}

/** A non-2xx answer; `status` lets the scheduler tell a removed board (404) from a hiccup. */
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
