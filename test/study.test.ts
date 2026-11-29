import { describe, expect, it } from 'vitest';
import { parseStudyBody, triggerStatuses } from '../src/worker/study';

const good = () => ({
  glassdoor: true,
  intel: {
    summary: ['Coding is practical, not LeetCode.'],
    loop: [{ stage: 'Web dev round', detail: 'Build a notes app against an API', source: 'PracHub, Jul 2026', confidence: 'high' }],
    questions: [{ type: 'coding', text: 'Order notebook cells by dependencies', confidence: 'low', roles: ['Backend'] }],
    sources: [{ title: 'Glassdoor', url: 'https://www.glassdoor.com/Interview/x.htm' }],
  },
  plan: {
    notes: ['Use TypeScript for practical rounds.'],
    sections: [{ id: 'now', title: 'Now', when: 'Weeks 1–3', items: [{ id: 'build-1', task: 'Autosave notes app', minutes: 90, why: 'Reported round' }] }],
  },
});

describe('parseStudyBody', () => {
  it('accepts a complete body', () => {
    const r = parseStudyBody(good());
    expect(r.glassdoor).toBe(true);
    expect(r.plan.sections[0].items[0]).toEqual({ id: 'build-1', task: 'Autosave notes app', minutes: 90, why: 'Reported round' });
    expect(r.intel.questions[0].roles).toEqual(['Backend']);
  });
  it('drops unknown fields', () => {
    const b: any = good(); b.intel.loop[0].evil = '<script>'; b.plan.sections[0].items[0].extra = 1;
    const r = parseStudyBody(b);
    expect(r.intel.loop[0]).not.toHaveProperty('evil');
    expect(r.plan.sections[0].items[0]).not.toHaveProperty('extra');
  });
  it('rejects bad input with a readable message', () => {
    const bad = (f: (b: any) => void) => { const b: any = good(); f(b); return () => parseStudyBody(b); };
    expect(bad((b) => { b.intel.sources[0].url = 'javascript:alert(1)'; })).toThrow(/https/);
    expect(bad((b) => { b.intel.questions[0].type = 'trivia'; })).toThrow(/type/);
    expect(bad((b) => { b.intel.loop[0].confidence = 'sure'; })).toThrow(/high, medium or low/);
    expect(bad((b) => { b.plan.sections[0].items.push({ id: 'build-1', task: 'dup' }); })).toThrow(/twice/);
    expect(bad((b) => { b.plan.sections[0].items[0].id = 'has space'; })).toThrow(/letters/);
    expect(bad((b) => { b.plan.sections = []; })).toThrow(/at least one/);
    expect(bad((b) => { b.plan.sections[0].items[0].minutes = 5000; })).toThrow(/minutes/);
    expect(() => parseStudyBody({ plan: {} })).toThrow(/intel/);
  });
});

describe('triggerStatuses', () => {
  it('starts research on apply by default, or only once interviewing', () => {
    expect(triggerStatuses({})).toContain('applied');
    expect(triggerStatuses({ STUDY_TRIGGER: 'interview' })).not.toContain('applied');
    expect(triggerStatuses({ STUDY_TRIGGER: 'interview' })).toContain('technical');
  });
});
