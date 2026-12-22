import { describe, expect, it } from 'vitest';
import { listPostings, normalize, postingSig } from '../src/shared/boards';
import { companyKey, extractBoards, parseHnPost, threadMonth, type HnComment } from '../src/shared/hn';
import { isRelevant, isTargetLocation, nicheTitle, scoreJob } from '../src/shared/score';
import { boardsByAuthor, hnBoardNote, MAX_HN_BOARDS_PER_AUTHOR, noteAuthor, readNewComments } from '../src/worker/hn';
import {
  BIG_RESCAN_MINUTES, COLD_RESCAN_MINUTES, estimateKb, HOT_RESCAN_MINUTES, nextScanAt, pickBatch, type BoardRow,
} from '../src/worker/scan';

describe('wider title match', () => {
  it('keeps startup-style titles outside the usual ladder', () => {
    for (const t of [
      'Founding Engineer',
      'Founding Backend Engineer',
      'First Engineering Hire: Founding Software Engineer',
      'Forward Deployed Engineer',
      'Senior Engineer',
      'Staff Engineer, Integrations',
      'Engineer, Platform',
      'Engineer - Backend',
      'Java Developer',
      'Senior Golang Engineer',
      'Integrations Engineer',
      'Identity Engineer',
      'AI Agents Engineer',
      'Software Development Engineer II',
      'Backend Architect',
    ]) expect(isRelevant(t, 'New York, NY'), t).toBe(true);
  });

  it('says which niche pattern matched, and nothing for ladder titles', () => {
    expect(nicheTitle('Founding Engineer')).toBe('Founding engineer');
    expect(nicheTitle('Forward Deployed Engineer')).toBe('Forward-deployed engineer');
    expect(nicheTitle('Engineer, Platform')).toBe('Engineer (field in the title)');
    expect(nicheTitle('Kotlin Engineer')).toBe('Language-named role');
    expect(nicheTitle('Senior Software Engineer, Backend')).toBeNull();
  });

  it('keeps other engineering disciplines and non-IC roles out', () => {
    for (const t of [
      'Founding Mechanical Engineer',
      'Senior Electrical Engineer',
      'Forward Deployed Engineer, Customer Success',
      'Senior Network Engineer',
      'Staff Reliability Engineer',
      'Senior DevOps Engineer',
      'Founding Frontend Engineer',
      'Senior IT Engineer, Identity & Access',
      'GTM Analytics Engineering Lead',
      'Founding Engineer & CTO',
      'Senior Engineer Manager',
      'Principal Engineer',
      'Field Engineer',
    ]) expect(isRelevant(t, 'New York, NY'), t).toBe(false);
  });

  it('counts founding roles as senior-equivalent and says why the title surfaced', () => {
    const r = scoreJob({ title: 'Founding Engineer', location: 'New York, NY', description: 'Java, Kafka', compMin: 200000, compMax: 240000, startup: true });
    const level = r.analysis.factors.find((f) => f.key === 'level');
    expect(level?.points).toBe(10);
    expect(r.analysis.notes.some((n) => /wider title match \(founding engineer\)/i.test(n))).toBe(true);
  });
});

describe('location', () => {
  it('reads a bare NY entry and more ways of saying US-remote', () => {
    for (const l of ['SF / NY', 'NY; Remote', 'NY (Hybrid)', 'US - Remote', 'USA (Remote)', 'Remote in the US', 'Remote within the United States', 'Remote - Worldwide'])
      expect(isTargetLocation(l), l).toBe(true);
  });
  it('still drops other places that contain NY or remote', () => {
    for (const l of ['Albany, NY', 'Sunnyvale, CA', 'London / Remote', 'Remote - Canada', 'Remote (EMEA)'])
      expect(isTargetLocation(l), l).toBe(false);
  });
});

describe('board postings', () => {
  const ashby = {
    jobs: [
      { id: 'a1', title: 'Founding Engineer', location: 'New York', secondaryLocations: [], isRemote: false, jobUrl: 'https://jobs.ashbyhq.com/acme/a1', compensation: { compensationTierSummary: '$200K – $250K' }, descriptionHtml: '<p>Java and Kafka</p>', publishedAt: '2026-12-01T00:00:00Z' },
      { id: 'a2', title: 'Hidden', isListed: false },
    ],
  };

  it('lists postings cheaply and finishes them the same way normalize does', () => {
    const raw = listPostings('ashby', 'acme', ashby);
    expect(raw).toHaveLength(1);
    expect(raw[0].rawDescription).toBe('<p>Java and Kafka</p>');
    const [p] = normalize('ashby', 'acme', ashby);
    expect(p).toMatchObject({ id: 'ashby:acme:a1', description: 'Java and Kafka', compMin: 200000, compMax: 250000 });
  });

  it('changes the signature only when what the board shows changes', () => {
    const [r] = listPostings('ashby', 'acme', ashby);
    const same = postingSig({ ...r });
    expect(postingSig(r)).toBe(same);
    expect(postingSig({ ...r, title: 'Founding Engineer II' })).not.toBe(same);
    expect(postingSig({ ...r, rawDescription: '<p>Java, Kafka and Go</p>' })).not.toBe(same);
    expect(postingSig({ ...r, compText: '$210K – $250K' })).not.toBe(same);
  });
});

describe('scan scheduling', () => {
  const board = (slug: string, ats: BoardRow['ats'], last_count: number | null): BoardRow =>
    ({ slug, ats, company: slug, startup: 1, last_count, last_matched: null, fail_count: 0 });

  it('estimates JSON size from what a board returned last time', () => {
    expect(estimateKb(board('a', 'ashby', 100))).toBe(1800);
    expect(estimateKb(board('g', 'greenhouse', 100))).toBe(150);
    expect(estimateKb(board('n', 'lever', null))).toBe(300);
  });

  it('fills a tick up to the budget, always taking the most overdue board', () => {
    const due = [board('huge', 'ashby', 900), board('a', 'ashby', 100), board('g1', 'greenhouse', 300), board('g2', 'greenhouse', 300)];
    expect(pickBatch(due).map((b) => b.slug)).toEqual(['huge']);
    expect(pickBatch(due.slice(1)).map((b) => b.slug)).toEqual(['a', 'g1']);
    const small = Array.from({ length: 10 }, (_, i) => board(`s${i}`, 'greenhouse', 10));
    expect(pickBatch(small)).toHaveLength(6);
  });

  it('rescans hot boards hourly, big ones less often, quiet ones every few hours, and backs off failures', () => {
    const now = new Date('2026-12-15T12:00:00Z');
    const mins = (iso: string) => (Date.parse(iso) - now.getTime()) / 60_000;
    expect(mins(nextScanAt(now, { ok: true, matched: 3, count: 40, ats: 'ashby' }))).toBe(HOT_RESCAN_MINUTES);
    expect(mins(nextScanAt(now, { ok: true, matched: 3, count: 400, ats: 'ashby' }))).toBe(BIG_RESCAN_MINUTES);
    expect(mins(nextScanAt(now, { ok: true, matched: 0, count: 40, ats: 'ashby' }))).toBe(COLD_RESCAN_MINUTES);
    expect([1, 2, 3, 6, 9].map((n) => mins(nextScanAt(now, { ok: false, failCount: n })))).toEqual([60, 120, 240, 1440, 1440]);
  });
});

describe('Hacker News posts', () => {
  const post = (html: string, id = '42000001'): HnComment => ({ id, parentId: 42000000, createdAtI: 1764633600, author: 'someone', html });

  it('finds linked Ashby, Greenhouse and Lever boards', () => {
    const html = 'Apply: <a href="https:&#x2F;&#x2F;jobs.ashbyhq.com&#x2F;Acme&#x2F;123">jobs.ashbyhq.com/Acme/123</a> '
      + 'or https://job-boards.greenhouse.io/widgetco/jobs/9, https://boards.greenhouse.io/embed/job_board?for=embedco, '
      + 'https://jobs.lever.co/leverco/abc and https://jobs.lever.co/leverco/def';
    expect(extractBoards(html)).toEqual([
      { ats: 'ashby', slug: 'acme' },
      { ats: 'greenhouse', slug: 'widgetco' },
      { ats: 'greenhouse', slug: 'embedco' },
      { ats: 'lever', slug: 'leverco' },
    ]);
  });

  it('reads a typical header: company, roles, location and pay', () => {
    const p = parseHnPost(post('Acme (YC W24) | Senior Backend Engineer, Founding Engineer, Product Designer | NYC or REMOTE (US) | Full-time | $180k-$220k + equity | https:&#x2F;&#x2F;acme.com<p>We build payments infrastructure in Java and Kafka.'));
    expect(p).not.toBeNull();
    expect(p!.id).toBe('hn:acme');
    expect(p!.company).toBe('Acme');
    expect(p!.roles).toEqual(expect.arrayContaining(['Senior Backend Engineer', 'Founding Engineer']));
    expect(p!.roles).not.toContain('Product Designer');
    expect(p!.title).toMatch(/\(\+1 more\)$/);
    expect(p!.locationOk).toBe(true);
    expect([p!.compMin, p!.compMax]).toEqual([180000, 220000]);
    expect(p!.description).toMatch(/^Roles in this post: /);
    expect(p!.url).toBe('https://news.ycombinator.com/item?id=42000001');
  });

  it('keeps parenthesized role details together and reads roles from the body when the header has none', () => {
    const a = parseHnPost(post('Widget Co | Software Engineers (Backend, Platform) | Remote (US)<p>Details'));
    expect(a!.roles).toEqual(['Software Engineers (Backend, Platform)']);
    const b = parseHnPost(post('Gadget Inc | New York, NY | Multiple roles<p>Open roles:<p>- Senior Software Engineer, Data<p>- Account Executive'));
    expect(b!.roles).toEqual(['Senior Software Engineer, Data']);
    expect(b!.locationOk).toBe(true);
    const c = parseHnPost(post('Numbered Co | NYC | Several roles<p>1. Senior Backend Engineer<p>2. Infrastructure Engineer'));
    expect(c!.roles).toEqual(expect.arrayContaining(['Senior Backend Engineer', 'Infrastructure Engineer']));
  });

  it('keeps a field after a comma with its role, but splits off other roles', () => {
    const roles = (header: string) => parseHnPost(post(`Acme | ${header} | Remote (US)<p>Details`))!.roles;
    expect(roles('Senior Software Engineer, Data & ML')).toEqual(['Senior Software Engineer, Data & ML']);
    expect(roles('Backend Engineer, SRE, TPM')).toEqual(['Backend Engineer']);
    expect(roles('Engineers, EMs, GTM, Former Founders')).toEqual(['Engineers']);
    expect(roles('Founding engineer, as an owner')).toEqual(['Founding engineer']);
  });

  it('marks posts outside NYC / US-remote and skips job seekers and non-posts', () => {
    expect(parseHnPost(post('Euro GmbH | Backend Engineer | Berlin | Onsite<p>...'))!.locationOk).toBe(false);
    expect(parseHnPost(post('Remote | Willing to relocate | Backend engineer<p>Resume: ...'))).toBeNull();
    expect(parseHnPost(post('Great thread, thanks for posting!'))).toBeNull();
  });

  it('keys a company the same way across months, and reads the month from the thread title', () => {
    expect(companyKey('Acme, Inc.')).toBe('acme-inc');
    expect(threadMonth('Ask HN: Who is hiring? (December 2026)')).toBe('December 2026');
  });
});

describe('reading a thread by time window', () => {
  const thread = { id: 1, title: 'Ask HN: Who is hiring? (December 2026)', createdAtI: 1_000_000 };
  /** A fake Algolia search over comments posted at the given times. */
  const fakeAlgolia = (times: number[]) => {
    const calls: Array<[number, number]> = [];
    const fetchJson = async (url: string) => {
      const f = decodeURIComponent(url.match(/numericFilters=([^&]+)/)![1]);
      const [, lo, hi] = f.match(/created_at_i>(\d+),created_at_i<=(\d+)/)!.map(Number);
      calls.push([lo, hi]);
      const inWindow = times.filter((t) => t > lo && t <= hi);
      return { nbHits: inWindow.length, hits: inWindow.slice(0, 200).map((t) => ({ created_at_i: t, objectID: String(t) })) };
    };
    return { fetchJson, calls };
  };

  it('reads every comment exactly once across runs, and stays behind the indexing lag', async () => {
    const times = Array.from({ length: 700 }, (_, i) => thread.createdAtI + 30 + i * 37); // ~7 hours of posts
    const nowS = times[times.length - 1] + 300; // the last few minutes aren't indexed yet
    const { fetchJson } = fakeAlgolia(times);
    const seen: number[] = [];
    let cursor = 0;
    for (let run = 0; run < 30; run++) {
      const r = await readNewComments(thread, cursor, nowS, fetchJson);
      seen.push(...r.hits.map((h) => h.created_at_i));
      expect(r.cursor).toBeGreaterThanOrEqual(cursor);
      cursor = r.cursor;
      if (!r.more) break;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(times.filter((t) => t <= nowS - 600));
    expect(cursor).toBe(nowS - 600);
  });

  it('narrows a window holding more comments than one request returns', async () => {
    const times = Array.from({ length: 500 }, (_, i) => thread.createdAtI + 1 + i); // a burst: 500 in 500 s
    const { fetchJson, calls } = fakeAlgolia(times);
    const r = await readNewComments(thread, 0, thread.createdAtI + 100_000, fetchJson);
    expect(r.hits.length).toBeGreaterThan(0);
    expect(r.hits.length).toBeLessThanOrEqual(200);
    expect(calls.length).toBeGreaterThan(1);
    expect(r.hits.map((h) => h.created_at_i)).toEqual(times.filter((t) => t <= r.cursor));
  });

  it('does nothing when the cursor has caught up', async () => {
    const { fetchJson, calls } = fakeAlgolia([]);
    const r = await readNewComments(thread, 2_000_000, 2_000_000 + 300, fetchJson);
    expect(r).toEqual({ hits: [], cursor: 2_000_000, more: false });
    expect(calls).toHaveLength(0);
  });
});

describe('boards found on HN', () => {
  it('records who posted each board and counts them per account', () => {
    const note = hnBoardNote('December 2026', { author: 'acme_hr', url: 'https://news.ycombinator.com/item?id=1' });
    expect(note).toBe('From HN "Who is hiring?" (December 2026) by acme_hr: https://news.ycombinator.com/item?id=1');
    expect(noteAuthor(note)).toBe('acme_hr');
    // Notes from before authors were recorded, and other sources, count for nobody.
    expect(noteAuthor('From HN "Who is hiring?" (November 2026): https://news.ycombinator.com/item?id=2')).toBeNull();
    expect(noteAuthor('Switched off in the app')).toBeNull();
    const counts = boardsByAuthor([
      { source: 'hn', note },
      { source: 'hn', note: hnBoardNote('December 2026', { author: 'acme_hr', url: 'x' }) },
      { source: 'manual', note },
      { source: 'hn', note: hnBoardNote('December 2026', { author: 'x"><b>', url: 'y' }) },
    ]);
    expect(counts.get('acme_hr')).toBe(2);
    expect(counts.get('xb')).toBe(1);
    expect(MAX_HN_BOARDS_PER_AUTHOR).toBeGreaterThanOrEqual(1);
  });
});
