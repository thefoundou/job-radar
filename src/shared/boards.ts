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

export const prefixFor = (ats: Ats) => (ats === 'greenhouse' ? 'gh' : ats);

export function boardUrl(ats: Ats, slug: string): string {
  switch (ats) {
    case 'greenhouse': return `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`;
    case 'ashby': return `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`;
    case 'lever': return `https://api.lever.co/v0/postings/${slug}?mode=json`;
  }
}

const dedupeLocations = (s: string) => [...new Set(s.split(' / ').map((x) => x.trim()).filter(Boolean))].join(' / ');

const withComp = (p: Omit<Posting, 'compMin' | 'compMax'>): Posting => {
  const c = parseComp(p.compText || p.description);
  return { ...p, location: dedupeLocations(p.location), compMin: c.min, compMax: c.max };
};

export function normalize(ats: Ats, slug: string, data: any): Posting[] {
  if (ats === 'greenhouse') {
    return (data?.jobs ?? []).map((j: any) => withComp({
      id: `gh:${slug}:${j.id}`,
      title: String(j.title ?? ''),
      location: String(j.location?.name ?? ''),
      url: String(j.absolute_url ?? ''),
      compText: '',
      description: '',
      postedAt: j.updated_at ?? null,
      detailUrl: `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs/${j.id}`,
    }));
  }
  if (ats === 'ashby') {
    return (data?.jobs ?? []).filter((j: any) => j.isListed !== false).map((j: any) => withComp({
      id: `ashby:${slug}:${j.id}`,
      title: String(j.title ?? ''),
      location: [j.location, ...(j.secondaryLocations ?? []).map((s: any) => s.location), j.isRemote ? 'Remote' : '']
        .filter(Boolean).join(' / '),
      url: String(j.jobUrl ?? ''),
      compText: String(j.compensation?.compensationTierSummary ?? ''),
      description: htmlToText(String(j.descriptionPlain ?? j.descriptionHtml ?? '')),
      postedAt: j.publishedAt ?? null,
    }));
  }
  return (Array.isArray(data) ? data : []).map((j: any) => withComp({
    id: `lever:${slug}:${j.id}`,
    title: String(j.text ?? ''),
    location: [j.categories?.location, ...(j.categories?.allLocations ?? []), j.workplaceType]
      .filter(Boolean).join(' / '),
    url: String(j.hostedUrl ?? ''),
    compText: j.salaryRange ? `$${j.salaryRange.min} - $${j.salaryRange.max} ${j.salaryRange.currency ?? ''}`.trim() : '',
    description: htmlToText([j.descriptionPlain, ...(j.lists ?? []).map((l: any) => `${l.text}\n${l.content}`), j.additionalPlain]
      .filter(Boolean).join('\n\n')),
    postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : null,
  }));
}

/** Greenhouse single-job detail → description text and any pay range in it. */
export function normalizeGreenhouseDetail(data: any): { description: string; compMin: number | null; compMax: number | null; compText: string } {
  const description = htmlToText(String(data?.content ?? ''));
  const c = parseComp(description);
  return { description, compMin: c.min, compMax: c.max, compText: c.min ? `$${Math.round(c.min / 1000)}K – $${Math.round((c.max ?? c.min) / 1000)}K` : '' };
}

export async function fetchJSON(url: string): Promise<any> {
  const r = await fetch(url, { headers: { 'User-Agent': 'job-radar (personal job search)', Accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} ${r.statusText} from ${new URL(url).host}`);
  return r.json();
}
