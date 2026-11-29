import { describe, expect, it } from 'vitest';
import { classifyForm, parseAshby, parseGreenhouse, parseLever, type FormField } from '../src/shared/forms';

const f = (label: string, kind: FormField['kind'], required = true, note?: string): FormField => ({ label, kind, required, note });
const base = [f('First Name', 'text'), f('Email', 'text'), f('Resume/CV', 'file'), f('Do you require sponsorship?', 'choice')];

describe('classifyForm', () => {
  it('passes a plain factual form', () => {
    const r = classifyForm('greenhouse', [...base, f('How did you hear about us?', 'text'), f('What is your current location?', 'text'),
      f('Cover Letter', 'file', false), f('Other Links', 'longtext', false)], [], 'Build search systems.');
    expect(r.verdict).toBe('ok');
    expect(r.cover_letter).toBe('optional');
    expect(r.prompts).toEqual([]);
  });
  it('flags long-text and question-style prompts', () => {
    const r = classifyForm('ashby', [...base, f('Why Hex?', 'text'), f('Tell us about a system you built', 'longtext', false)], [], '');
    expect(r.verdict).toBe('needs_input');
    expect(r.prompts).toEqual(['Why Hex?', 'Tell us about a system you built']);
  });
  it('keeps optional catch-alls out of prompts', () => {
    const r = classifyForm('ashby', [...base, f('Anything else you want to add?', 'longtext', false)], [], '');
    expect(r.verdict).toBe('ok');
    expect(r.catchall).toEqual(['Anything else you want to add?']);
  });
  it('finds no-AI language in notices or the posting', () => {
    expect(classifyForm('ashby', base, ['More about you\nPlease answer in your own original, unassisted writing.'], '').no_ai.length).toBe(1);
    expect(classifyForm('greenhouse', base, [], 'AI-generated responses will be disqualified.').verdict).toBe('needs_input');
    expect(classifyForm('greenhouse', base, [], 'We build AI tools for developers.').verdict).toBe('ok');
  });
  it('flags required exercises, including by section name', () => {
    expect(classifyForm('ashby', [...base, f('Shared URL', 'other', true, 'Perplexity Exercise')], [], '').exercise).toEqual(['Shared URL']);
    expect(classifyForm('greenhouse', [...base, f('Take-home assessment link', 'other', false)], [], '').verdict).toBe('ok');
  });
  it('marks a required cover letter', () => {
    expect(classifyForm('greenhouse', [...base, f('Cover Letter', 'file', true)], [], '').cover_letter).toBe('required');
  });
});

describe('board parsers', () => {
  it('Greenhouse questions', () => {
    const { fields } = parseGreenhouse({ questions: [
      { label: 'Resume/CV', required: true, fields: [{ type: 'input_file' }, { type: 'textarea' }] },
      { label: 'Why us?', required: false, fields: [{ type: 'textarea' }] },
      { label: 'Sponsorship?', required: true, fields: [{ type: 'multi_value_single_select' }] },
    ] });
    expect(fields.map((x) => x.kind)).toEqual(['file', 'longtext', 'choice']);
  });
  it('Ashby sections', () => {
    const { fields, notices } = parseAshby({ data: { jobPosting: { applicationForm: { sections: [
      { title: 'More', descriptionHtml: '<p>Use your <strong>own words</strong></p>', fieldEntries: [{ isRequired: false, field: { type: 'LongText', title: 'Why?' } }] },
    ] } } } });
    expect(fields[0]).toMatchObject({ label: 'Why?', kind: 'longtext', required: false, note: 'More' });
    expect(notices[0]).toContain('own words');
  });
  it('Lever cards', () => {
    const card = JSON.stringify({ text: 'Questions', fields: [{ type: 'textarea', text: 'What excites you about Ro?', required: true }] }).replace(/"/g, '&quot;');
    const { fields } = parseLever(`<input type="hidden" value="${card}" name="cards[abc][baseTemplate]">`);
    expect(fields.at(-1)).toMatchObject({ label: 'What excites you about Ro?', kind: 'longtext', required: true });
  });
});
