import { describe, expect, it } from 'vitest';
import { cityFromLocation, companyPatch, linkedinSlug, peopleSearches } from '../src/worker/companies';

describe('cityFromLocation', () => {
  it('prefers New York when listed anywhere', () => {
    expect(cityFromLocation('San Francisco / New York City / Seattle')).toBe('New York, NY');
    expect(cityFromLocation('NYC, Sea, SF, Tor')).toBe('New York, NY');
    expect(cityFromLocation('Betterment HQ - New York City')).toBe('New York, NY');
  });
  it('falls back to the first non-remote place', () => {
    expect(cityFromLocation('Remote / Toronto / Montreal')).toBe('Toronto');
    expect(cityFromLocation('Remote US')).toBeNull();
    expect(cityFromLocation('')).toBeNull();
  });
});

describe('LinkedIn links', () => {
  it('parses company slugs', () => {
    expect(linkedinSlug('https://www.linkedin.com/company/modal-labs/')).toBe('modal-labs');
    expect(linkedinSlug('https://evil.example/company/x')).toBeNull();
  });
  it('builds people searches on the company page, or a keyword search without one', () => {
    expect(peopleSearches('Ramp', 'https://www.linkedin.com/company/ramp/')[0].url)
      .toBe('https://www.linkedin.com/company/ramp/people/?keywords=staff%20engineer');
    expect(peopleSearches('Hex', null)[0].url).toContain('/search/results/people/?keywords=staff%20engineer%20Hex');
  });
});

describe('companyPatch', () => {
  it('accepts a full update and clears coordinates for a new address', () => {
    const out = companyPatch({
      linkedin_url: 'https://www.linkedin.com/company/hex-technologies/',
      office_address: '1 Main St, New York, NY',
      contacts: [{ name: 'A B', title: 'Staff Engineer at Hex', url: 'https://www.linkedin.com/in/ab/' }],
    });
    expect(out.lat).toBeNull();
    expect(JSON.parse(out.contacts as string)).toHaveLength(1);
    expect(out.contacts_updated_at).toBeTypeOf('string');
  });
  it('rejects non-LinkedIn contact URLs and bad company URLs', () => {
    expect(() => companyPatch({ contacts: [{ name: 'x', title: 'y', url: 'https://example.com/in/x' }] })).toThrow(/linkedin/);
    expect(() => companyPatch({ linkedin_url: 'javascript:alert(1)' })).toThrow();
    expect(() => companyPatch({})).toThrow(/nothing/);
  });
});
