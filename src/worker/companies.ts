import type { Env } from './env';

// Company profiles: LinkedIn page, NYC office (address + map pin), and people to reach out to.

export interface Contact { name: string; title: string; url: string; location?: string; note?: string }

export interface CompanyInfo {
  name: string;
  linkedin_url: string | null;
  website: string | null;
  office_address: string | null;
  office_note: string | null;
  contacts: Contact[];
  contacts_updated_at: string | null;
  /** Map pin. `precise` is false when it only marks the city from the posting's location. */
  pin: { lat: number; lng: number; label: string; precise: boolean } | null;
  /** LinkedIn searches that always work (company people page filtered by title, or a keyword search). */
  people_searches: { label: string; url: string }[];
}

const NYC = { lat: 40.7128, lng: -74.006 };
const NOMINATIM = 'https://nominatim.openstreetmap.org/search';
// Generic client name for the geocoder (no personal details in outside requests).
const UA = 'JobRadar/1.0 (personal job tracker)';

const SEARCH_TITLES = [
  { label: 'Staff / principal engineers', kw: 'staff engineer' },
  { label: 'Senior engineers', kw: 'senior software engineer' },
  { label: 'Tech leads', kw: 'tech lead' },
  { label: 'Engineering managers', kw: 'engineering manager' },
];

/** LinkedIn company slug from a company page URL, e.g. https://www.linkedin.com/company/ramp/ → "ramp". */
export function linkedinSlug(url: string | null | undefined): string | null {
  const m = (url || '').match(/^https:\/\/(?:www\.)?linkedin\.com\/company\/([A-Za-z0-9_-]+)\/?$/);
  return m ? m[1] : null;
}

export function peopleSearches(company: string, linkedinUrl: string | null): { label: string; url: string }[] {
  const slug = linkedinSlug(linkedinUrl);
  return SEARCH_TITLES.map(({ label, kw }) => ({
    label,
    // The company's People tab lists only people whose current position is at that company.
    url: slug
      ? `https://www.linkedin.com/company/${slug}/people/?keywords=${encodeURIComponent(kw)}`
      : `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(`${kw} ${company}`)}`,
  }));
}

/** The place to pin when the company's office isn't on file: New York if the posting lists it, else the first place. */
export function cityFromLocation(location: string): string | null {
  if (/new york|\bnyc\b|manhattan|brooklyn/i.test(location || '')) return 'New York, NY';
  const first = (location || '').split(/\s*[/;•|]\s*/)
    .map((s) => s.replace(/\(.*?\)|\b(?:hybrid|onsite|in-office)\b/gi, '').trim())
    .find((p) => p && !/remote|united states|^us$|^usa$|anywhere/i.test(p));
  return first || null;
}

async function geocode(env: Env, query: string): Promise<{ lat: number; lng: number } | null> {
  const key = query.trim().toLowerCase();
  if (key === 'new york, ny') return NYC;
  const hit = await env.DB.prepare('SELECT lat, lng FROM geocache WHERE query = ?').bind(key).first<{ lat: number | null; lng: number | null }>();
  if (hit) return hit.lat == null || hit.lng == null ? null : { lat: hit.lat, lng: hit.lng };
  let out: { lat: number; lng: number } | null = null;
  try {
    const r = await fetch(`${NOMINATIM}?${new URLSearchParams({ q: query, format: 'json', limit: '1' })}`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return null; // don't cache failures
    const rows = (await r.json()) as { lat: string; lon: string }[];
    if (rows[0]) out = { lat: Number(rows[0].lat), lng: Number(rows[0].lon) };
  } catch { return null; }
  await env.DB.prepare('INSERT OR REPLACE INTO geocache (query, lat, lng, fetched_at) VALUES (?, ?, ?, ?)')
    .bind(key, out?.lat ?? null, out?.lng ?? null, new Date().toISOString()).run();
  return out;
}

const parseContacts = (s: unknown): Contact[] => { try { const a = JSON.parse(String(s || '[]')); return Array.isArray(a) ? a : []; } catch { return []; } };

/** Profile for a job's company, geocoding the office (or the posting's city) on first view. */
export async function companyInfo(env: Env, company: string, jobLocation: string): Promise<CompanyInfo> {
  const row = await env.DB.prepare('SELECT * FROM companies WHERE name = ?').bind(company).first<any>();
  let pin: CompanyInfo['pin'] = null;
  if (row?.office_address) {
    let lat = row.lat as number | null, lng = row.lng as number | null;
    if (lat == null || lng == null) {
      const g = await geocode(env, row.office_address);
      if (g) {
        ({ lat, lng } = g);
        await env.DB.prepare('UPDATE companies SET lat = ?, lng = ? WHERE name = ?').bind(lat, lng, company).run();
      }
    }
    if (lat != null && lng != null) pin = { lat, lng, label: row.office_address, precise: true };
  }
  if (!pin) {
    const city = cityFromLocation(jobLocation);
    const g = city ? await geocode(env, city) : null;
    if (g && city) pin = { ...g, label: city, precise: false };
  }
  return {
    name: company,
    linkedin_url: row?.linkedin_url ?? null,
    website: row?.website ?? null,
    office_address: row?.office_address ?? null,
    office_note: row?.office_note ?? null,
    contacts: parseContacts(row?.contacts),
    contacts_updated_at: row?.contacts_updated_at ?? null,
    pin,
    people_searches: peopleSearches(company, row?.linkedin_url ?? null),
  };
}

const httpsUrl = (v: unknown, re: RegExp, k: string) => {
  if (v === null || v === '') return null;
  if (typeof v !== 'string' || v.length > 300 || !re.test(v)) throw new Error(`${k} must be a matching https URL or null`);
  return v;
};

/** Validates a PATCH body; returns column → value. Throws with a message on bad input. */
export function companyPatch(body: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!body || typeof body !== 'object') throw new Error('body must be an object');
  if (body.linkedin_url !== undefined) out.linkedin_url = httpsUrl(body.linkedin_url, /^https:\/\/(www\.)?linkedin\.com\/company\/[A-Za-z0-9_-]+\/?$/, 'linkedin_url');
  if (body.website !== undefined) out.website = httpsUrl(body.website, /^https:\/\/[^\s]+$/, 'website');
  for (const k of ['office_address', 'office_note'] as const) {
    if (body[k] === undefined) continue;
    if (body[k] !== null && (typeof body[k] !== 'string' || body[k].length > 300)) throw new Error(`${k} must be a string up to 300 chars or null`);
    out[k] = body[k] || null;
  }
  if (out.office_address !== undefined) {
    // A new address is geocoded on next view unless coordinates come with it.
    const has = typeof body.lat === 'number' && typeof body.lng === 'number' && Math.abs(body.lat) <= 90 && Math.abs(body.lng) <= 180;
    out.lat = has ? body.lat : null; out.lng = has ? body.lng : null;
  }
  if (body.contacts !== undefined) {
    if (!Array.isArray(body.contacts) || body.contacts.length > 10) throw new Error('contacts must be an array of up to 10');
    const str = (v: unknown, max: number, k: string, req = false) => {
      if (v === undefined || v === null || v === '') { if (req) throw new Error(`contact ${k} is required`); return undefined; }
      if (typeof v !== 'string' || v.length > max) throw new Error(`contact ${k} must be a string up to ${max} chars`);
      return v;
    };
    out.contacts = JSON.stringify(body.contacts.map((c: any) => {
      const url = str(c?.url, 300, 'url', true)!;
      if (!/^https:\/\/(www\.)?linkedin\.com\/in\/[A-Za-z0-9_%-]+\/?$/.test(url)) throw new Error('contact url must be a linkedin.com/in/ profile');
      const o: Contact = { name: str(c.name, 100, 'name', true)!, title: str(c.title, 200, 'title', true)!, url };
      const loc = str(c.location, 100, 'location'); if (loc) o.location = loc;
      const note = str(c.note, 300, 'note'); if (note) o.note = note;
      return o;
    }));
    out.contacts_updated_at = new Date().toISOString();
  }
  if (!Object.keys(out).length) throw new Error('nothing to update');
  return out;
}

export async function upsertCompany(env: Env, name: string, cols: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(cols);
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO companies (name, ${keys.join(', ')}, updated_at) VALUES (?, ${keys.map(() => '?').join(', ')}, ?)
     ON CONFLICT(name) DO UPDATE SET ${keys.map((k) => `${k} = excluded.${k}`).join(', ')}, updated_at = excluded.updated_at`,
  ).bind(name, ...keys.map((k) => cols[k]), now).run();
}
