import { describe, expect, it } from 'vitest';
import { inQuietHours, prepDoneText, strongAlertText } from '../src/worker/alerts';

describe('inQuietHours', () => {
  it('handles windows that wrap past midnight', () => {
    expect(inQuietHours(23, 22, 7)).toBe(true);
    expect(inQuietHours(3, 22, 7)).toBe(true);
    expect(inQuietHours(7, 22, 7)).toBe(false);
    expect(inQuietHours(12, 22, 7)).toBe(false);
  });
  it('handles same-day windows and disabled quiet hours', () => {
    expect(inQuietHours(13, 12, 14)).toBe(true);
    expect(inQuietHours(14, 12, 14)).toBe(false);
    expect(inQuietHours(3, 0, 0)).toBe(false);
  });
});

describe('alert text', () => {
  it('names a single strong match', () => {
    expect(strongAlertText([{ company: 'Ramp', title: 'Senior Backend Engineer', score: 91 }]))
      .toEqual({ title: 'Strong match: Ramp', body: 'Senior Backend Engineer · fit 91' });
  });
  it('summarizes several, listing other companies once', () => {
    const t = strongAlertText([
      { company: 'Ramp', title: 'Senior Backend Engineer', score: 91 },
      { company: 'Ramp', title: 'Staff Engineer', score: 88 },
      { company: 'Modal', title: 'MTS Platform', score: 87 },
    ]);
    expect(t.title).toBe('3 strong new matches');
    expect(t.body).toBe('Ramp: Senior Backend Engineer (91) · also Modal');
  });
  it('lists companies when prep finishes', () => {
    expect(prepDoneText([{ company: 'Mercury' }, { company: 'Mercury' }, { company: 'Modal' }]))
      .toEqual({ title: '3 applications ready to submit', body: 'Mercury, Modal — open Pipeline to review.' });
  });
});
