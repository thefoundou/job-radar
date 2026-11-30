import { describe, expect, it } from 'vitest';
import { normalize, normalizeGreenhouseDetail } from '../src/shared/boards';
import { htmlToText, isRelevant, parseComp, scoreJob, yearsRequired } from '../src/shared/score';

describe('isRelevant', () => {
  it('keeps NYC and US-remote engineering roles', () => {
    expect(isRelevant('Senior Software Engineer, Backend', 'New York, NY')).toBe(true);
    expect(isRelevant('Software Engineer, Backend (Product)', 'Remote US / NYC / SF')).toBe(true);
    expect(isRelevant('Member of Technical Staff', 'Remote - US')).toBe(true);
  });
  it('drops managers, interns, mobile and non-US locations', () => {
    expect(isRelevant('Engineering Manager, Payments', 'New York, NY')).toBe(false);
    expect(isRelevant('Software Engineer Intern', 'New York, NY')).toBe(false);
    expect(isRelevant('Senior iOS Engineer', 'New York, NY')).toBe(false);
    expect(isRelevant('Senior Software Engineer', 'London / Remote')).toBe(false);
    expect(isRelevant('Senior Software Engineer', 'Toronto, Canada')).toBe(false);
  });
});

describe('parseComp', () => {
  it('reads common range formats', () => {
    expect(parseComp('USA base pay range (CA, WA, NY): $195,000 - 255,000')).toEqual({ min: 195000, max: 255000 });
    expect(parseComp('$198.75K – $295K • Offers Equity')).toEqual({ min: 198750, max: 295000 });
    expect(parseComp('New York City: $170,000 - $195,000')).toEqual({ min: 170000, max: 195000 });
    expect(parseComp('$220K to $405K + equity')).toEqual({ min: 220000, max: 405000 });
  });
  it('ignores non-salary dollar amounts', () => {
    expect(parseComp('We raised $50 - $60 million')).toEqual({ min: null, max: null });
    expect(parseComp('No range here')).toEqual({ min: null, max: null });
  });
});

describe('yearsRequired', () => {
  it('finds the largest experience requirement', () => {
    expect(yearsRequired('You have 4+ years of experience designing backend systems. 10+ years of professional experience preferred.')).toBe(10);
    expect(yearsRequired('5 years of industry experience')).toBe(5);
    expect(yearsRequired('We have been around for 12 years.')).toBeNull();
  });
});

describe('scoreJob', () => {
  const base = { location: 'New York, NY', description: '', compMin: null, compMax: null, startup: false };
  it('rewards senior NYC backend roles with a matching stack and pay', () => {
    const r = scoreJob({ ...base, title: 'Senior Software Engineer, Backend (AI Platform)', location: 'Remote US / New York',
      description: 'Java, Kafka, Kubernetes, MCP, OIDC. 4+ years of experience.', compMin: 195000, compMax: 255000, startup: true });
    expect(r.score).toBeGreaterThanOrEqual(85);
    expect(r.reasons).toContain('Pay range reaches $200K+');
    expect(r.reasons.some((x) => x.startsWith('Stack match'))).toBe(true);
  });
  it('penalizes low pay, frontend focus and 10+ year asks', () => {
    const r = scoreJob({ ...base, title: 'Staff Frontend Engineer', description: '10+ years of experience', compMin: 140000, compMax: 170000 });
    expect(r.score).toBeLessThan(40);
    expect(r.reasons).toEqual(expect.arrayContaining(['Pay tops out under $180K', 'Frontend role', 'Asks 10+ years']));
  });
  it('stays within 0-100', () => {
    const r = scoreJob({ ...base, title: 'Senior Backend Platform Engineer', location: 'New York / Remote US',
      description: 'java spring kafka graphql opensearch kubernetes typescript python mcp oidc event-driven distributed systems llm',
      compMin: 250000, compMax: 400000, startup: true });
    expect(r.score).toBeLessThanOrEqual(100);
  });
});

describe('htmlToText', () => {
  it('handles entity-escaped Greenhouse HTML', () => {
    expect(htmlToText('&lt;p&gt;Build &amp;amp; ship&lt;/p&gt;&lt;ul&gt;&lt;li&gt;Kafka&lt;/li&gt;&lt;/ul&gt;')).toBe('Build & ship\n\n• Kafka');
  });
});

describe('normalize', () => {
  it('maps Ashby postings with compensation and secondary locations', () => {
    const [p] = normalize('ashby', 'hex', { jobs: [{ id: 'abc', title: 'Software Engineer, Backend', location: 'Remote - US',
      secondaryLocations: [{ location: 'New York' }], isRemote: true, jobUrl: 'https://jobs.ashbyhq.com/hex/abc',
      compensation: { compensationTierSummary: '$198.75K – $295K • Offers Equity' }, descriptionPlain: 'Python and Postgres', publishedAt: '2026-11-01' }] });
    expect(p).toMatchObject({ id: 'ashby:hex:abc', location: 'Remote - US / New York / Remote', compMin: 198750, compMax: 295000 });
  });
  it('maps Greenhouse list entries without descriptions, and details with pay', () => {
    const [p] = normalize('greenhouse', 'affirm', { jobs: [{ id: 1, title: 'Senior SWE', location: { name: 'Remote US' }, absolute_url: 'https://x', updated_at: null }] });
    expect(p).toMatchObject({ id: 'gh:affirm:1', description: '', detailUrl: 'https://boards-api.greenhouse.io/v1/boards/affirm/jobs/1' });
    const d = normalizeGreenhouseDetail({ content: '&lt;p&gt;Pay: $195,000 - 255,000&lt;/p&gt;' });
    expect(d).toMatchObject({ compMin: 195000, compMax: 255000, compText: '$195K – $255K' });
  });
  it('maps Lever postings with salary ranges', () => {
    const [p] = normalize('lever', 'ro', [{ id: 'z', text: 'Senior Backend Engineer', categories: { location: 'New York, NY', allLocations: [] },
      workplaceType: 'hybrid', hostedUrl: 'https://jobs.lever.co/ro/z', salaryRange: { min: 180000, max: 220000, currency: 'USD' }, createdAt: 1700000000000 }]);
    expect(p).toMatchObject({ id: 'lever:ro:z', compMin: 180000, compMax: 220000 });
  });
});

describe('level detection', () => {
  it('treats Member of Technical Staff as senior, not staff', () => {
    const r = scoreJob({ title: 'Member of Technical Staff (Software Engineer, API Platform)', location: 'New York', description: '', compMin: null, compMax: null, startup: false });
    expect(r.reasons).toContain('Senior / lead level');
  });
});

describe('location cleanup', () => {
  it('removes duplicate locations from Lever postings', () => {
    const [p] = normalize('lever', 'palantir', [{ id: 'a', text: 'Senior Backend Software Engineer', categories: { location: 'New York, NY', allLocations: ['New York, NY'] },
      workplaceType: 'hybrid', hostedUrl: 'https://jobs.lever.co/palantir/a' }]);
    expect(p.location).toBe('New York, NY / hybrid');
  });
});

describe('analysis', () => {
  const base = { title: 'Senior Backend Engineer', location: 'New York, NY', compMin: 190000, compMax: 240000, startup: true };
  it('breaks the score into factors that add up', () => {
    const { score, analysis } = scoreJob({ ...base, description: 'Java and Kafka. 5+ years of experience.' });
    expect(analysis.factors.map((f) => f.key)).toEqual(['level', 'location', 'pay', 'stack', 'focus', 'type', 'experience', 'company']);
    expect(analysis.base + analysis.factors.reduce((a, f) => a + f.points, 0)).toBe(analysis.total);
    expect(score).toBe(Math.min(100, analysis.total));
  });
  it('lists pros, cons and notes from the description', () => {
    const { analysis } = scoreJob({ ...base, description:
      'We use Go and Java. Competitive equity. You will join the on-call rotation. Hybrid: three days a week in the office. 6+ years of experience.' });
    expect(analysis.pros).toEqual(expect.arrayContaining(['Senior / lead level', 'Startup', 'Equity offered']));
    expect(analysis.cons).toEqual(expect.arrayContaining(['On-call rotation mentioned', 'Mentions Go (not on your resume)', 'Asks 6+ years (you have about 4.5)']));
    expect(analysis.notes).toContain('Hybrid: three days a week in the office');
  });
  it('does not read the word "go" as the language', () => {
    const { analysis } = scoreJob({ ...base, description: 'Ready to go further? We go fast with Java.' });
    expect(analysis.cons.some((c) => c.includes('Go'))).toBe(false);
  });
  it('flags missing descriptions instead of guessing', () => {
    const { analysis } = scoreJob({ ...base, description: '', compMin: null, compMax: null });
    expect(analysis.cons).toContain('No pay range posted');
    expect(analysis.notes.some((n) => n.startsWith('Description not fetched'))).toBe(true);
  });
});

describe('full-stack', () => {
  it('scores full-stack titles the same as an unlabeled role', () => {
    const j = { location: 'New York, NY', description: '', compMin: null, compMax: null, startup: false };
    const fs = scoreJob({ ...j, title: 'Senior Full-Stack Engineer' });
    const plain = scoreJob({ ...j, title: 'Senior Software Engineer' });
    expect(fs.score).toBe(plain.score);
    expect(fs.analysis.cons).not.toContain('Full-stack');
  });
});
