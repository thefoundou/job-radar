import { describe, expect, it } from 'vitest';
import { classify, extractLinks, matchJob, nextStatus, planActions, type CandidateJob, type MailInput } from '../src/shared/mail-rules';
import { htmlToText, parseMessage } from '../src/worker/gmail';
import { mailAlertText } from '../src/worker/mail';

const mail = (p: Partial<MailInput>): MailInput => ({ fromAddr: 'no-reply@us.greenhouse-mail.io', fromName: '', subject: '', body: '',
  listUnsubscribe: false, labels: ['INBOX'], ...p });

const JOBS: CandidateJob[] = [
  { id: 'gh:stripe:1', company: 'Stripe', title: 'Software Engineer, Payments', status: 'applied' },
  { id: 'ab:ramp:1', company: 'Ramp', title: 'Senior Backend Engineer', status: 'recruiter_screen' },
  { id: 'ab:perplexity:1', company: 'Perplexity', title: 'Software Engineer (SRE)', status: 'applied' },
  { id: 'ab:perplexity:2', company: 'Perplexity', title: 'GPU Infrastructure Engineer', status: 'applied' },
  { id: 'ab:modal:1', company: 'Modal', title: 'Member of Technical Staff', status: 'ready_to_submit' },
];

describe('classify', () => {
  it('spots rejections', () => {
    const m = mail({ fromName: 'Stripe Recruiting', subject: 'Your application to Stripe',
      body: 'Thank you for your interest in Stripe. After careful consideration, we have decided to move forward with other candidates whose experience more closely matches the role.' });
    expect(classify(m)).toMatchObject({ kind: 'rejection', confidence: 'high', ats: true });
  });
  it('treats a lone "unfortunately" as a low-confidence rejection', () => {
    expect(classify(mail({ subject: 'Update on your application', body: 'Unfortunately the team has paused this search.' })))
      .toMatchObject({ kind: 'rejection', confidence: 'low' });
  });
  it('spots interview requests and keeps the scheduling link', () => {
    const c = classify(mail({ fromAddr: 'jane@ramp.com', fromName: 'Jane Doe', subject: 'Ramp — next steps',
      body: 'Hi Ryan, we would love to set up a technical interview with the team. Please select a time here: https://calendly.com/ramp-eng/60min. Thanks!' }));
    expect(c.kind).toBe('interview');
    expect(c.confidence).toBe('high');
    expect(c.links).toEqual(['https://calendly.com/ramp-eng/60min']);
  });
  it('spots assessments, offers, confirmations and codes', () => {
    expect(classify(mail({ body: 'Next step is a CodeSignal coding assessment for your application.' })).kind).toBe('assessment');
    expect(classify(mail({ body: 'We are thrilled to extend you an offer for the role.' })).kind).toBe('offer');
    expect(classify(mail({ subject: 'Thank you for applying to Modal', body: 'We have received your application and will review it.' })).kind).toBe('received');
    expect(classify(mail({ fromAddr: 'security@greenhouse.io', subject: 'Your verification code', body: 'Your code is 123456' })).kind).toBe('verification');
  });
  it('a rejection that thanks you for applying is still a rejection', () => {
    expect(classify(mail({ body: 'Thank you for applying. We regret to inform you that we will not be moving forward.' })).kind).toBe('rejection');
  });
  it('marks bulk mail as junk only when it is clearly bulk', () => {
    expect(classify(mail({ fromAddr: 'jobalerts-noreply@linkedin.com', subject: '30 new jobs for you', listUnsubscribe: true })))
      .toMatchObject({ kind: 'junk', confidence: 'high' });
    expect(classify(mail({ fromAddr: 'deals@shop.example', labels: ['CATEGORY_PROMOTIONS'], subject: '50% off', listUnsubscribe: true })))
      .toMatchObject({ kind: 'junk', confidence: 'high' });
    // ATS mail is never junk, even in Promotions.
    expect(classify(mail({ labels: ['CATEGORY_PROMOTIONS'], body: 'We have received your application.' })).kind).toBe('received');
  });
  it('leaves ordinary mail alone', () => {
    expect(classify(mail({ fromAddr: 'friend@gmail.com', subject: 'dinner?', body: 'are you free friday' })).kind).toBe('other');
  });
});

describe('matchJob', () => {
  it('matches by sender name and the only application there', () => {
    expect(matchJob(mail({ fromName: 'Stripe Recruiting' }), JOBS)).toMatchObject({ company: 'Stripe', jobId: 'gh:stripe:1' });
  });
  it('matches by sender domain', () => {
    expect(matchJob(mail({ fromAddr: 'jane@ramp.com' }), JOBS)).toMatchObject({ company: 'Ramp', jobId: 'ab:ramp:1' });
  });
  it('uses the title to pick among several applications', () => {
    const m = mail({ fromName: 'Perplexity Hiring Team', body: 'Thanks for applying to the GPU Infrastructure Engineer role.' });
    expect(matchJob(m, JOBS)).toMatchObject({ company: 'Perplexity', jobId: 'ab:perplexity:2' });
  });
  it('does not guess when the title is missing', () => {
    expect(matchJob(mail({ fromName: 'Perplexity Hiring Team', body: 'Update on your application' }), JOBS))
      .toMatchObject({ company: 'Perplexity', jobId: null });
  });
  it('needs a capitalized name in the body for common words', () => {
    expect(matchJob(mail({ fromName: 'Ashby', body: 'the modal dialog in our app' }), JOBS).company).toBeNull();
    expect(matchJob(mail({ fromName: 'Ashby', body: 'Thanks for applying to Modal.' }), JOBS).company).toBe('Modal');
  });
});

describe('nextStatus', () => {
  it('only moves forward', () => {
    expect(nextStatus('ready_to_submit', 'received')).toBe('applied');
    expect(nextStatus('applied', 'received')).toBeNull();
    expect(nextStatus('applied', 'interview')).toBe('recruiter_screen');
    expect(nextStatus('onsite', 'interview')).toBeNull();
    expect(nextStatus('recruiter_screen', 'assessment')).toBe('technical');
    expect(nextStatus('technical', 'rejection')).toBe('rejected');
    expect(nextStatus('rejected', 'rejection')).toBeNull();
  });
});

describe('planActions', () => {
  const stripe = JOBS[0];
  it('closes out a clear rejection without bothering anyone', () => {
    const m = mail({ fromName: 'Stripe', body: 'We will not be moving forward with your application.' });
    expect(planActions(classify(m), matchJob(m, JOBS), stripe)).toMatchObject({ status: 'rejected', notify: false, review: 'none' });
  });
  it('advances, notifies and queues interview emails for Claude', () => {
    const m = mail({ fromName: 'Stripe', body: 'We would like to schedule a phone screen. Book a time: https://app.goodtime.io/x' });
    expect(planActions(classify(m), matchJob(m, JOBS), stripe)).toMatchObject({
      status: 'recruiter_screen', notify: true, review: 'pending', nextStep: 'Reply to schedule the interview: https://app.goodtime.io/x' });
  });
  it('queues rather than guesses when the job is unclear', () => {
    const m = mail({ fromName: 'Perplexity', body: 'We will not be moving forward with your application.' });
    const p = planActions(classify(m), matchJob(m, JOBS), null);
    expect(p).toMatchObject({ status: null, review: 'pending' });
    expect(p.reviewReason).toMatch(/2 applications at Perplexity/);
  });
  it('archives junk but never junk that names an application', () => {
    const m = mail({ fromAddr: 'jobalerts-noreply@linkedin.com', subject: 'New jobs for you', listUnsubscribe: true });
    expect(planActions(classify(m), matchJob(m, JOBS), null).junk).toBe(true);
    const m2 = mail({ fromAddr: 'jobalerts-noreply@linkedin.com', subject: 'Stripe is hiring', listUnsubscribe: true });
    expect(planActions(classify(m2), matchJob(m2, JOBS), null).junk).toBe(false);
  });
  it('settles a role-less confirmation when every application there is already applied', () => {
    const m = mail({ fromName: 'Perplexity', body: 'Thanks for applying! We have received your application.' });
    const at = JOBS.filter((j) => j.company === 'Perplexity');
    expect(planActions(classify(m), matchJob(m, JOBS), null, at)).toMatchObject({ status: null, review: 'none' });
    expect(planActions(classify(m), matchJob(m, JOBS), null, [...at, { ...at[0], id: 'x', status: 'ready_to_submit' }]).review).toBe('pending');
  });
  it('ignores personal mail and codes', () => {
    const m = mail({ fromAddr: 'friend@gmail.com', subject: 'dinner?' });
    expect(planActions(classify(m), matchJob(m, JOBS), null)).toMatchObject({ review: 'none', notify: false, junk: false });
  });
});

describe('gmail parsing', () => {
  const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  it('reads headers and the plain-text part', () => {
    const p = parseMessage({ id: 'a', threadId: 't', internalDate: '1764374400000', labelIds: ['INBOX'], snippet: 'hi',
      payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: '"Ramp Hiring" <no-reply@ashbyhq.com>' },
        { name: 'Subject', value: 'Next steps' }, { name: 'List-Unsubscribe', value: '<mailto:x>' }],
      parts: [{ mimeType: 'text/plain', body: { data: b64('Hello Ryan — café') } }, { mimeType: 'text/html', body: { data: b64('<p>x</p>') } }] } });
    expect(p).toMatchObject({ fromAddr: 'no-reply@ashbyhq.com', fromName: 'Ramp Hiring', subject: 'Next steps', body: 'Hello Ryan — café', listUnsubscribe: true });
  });
  it('falls back to HTML, keeping link targets', () => {
    expect(htmlToText('<style>x{}</style><p>Pick a <a href="https://calendly.com/a/b">time</a></p>')).toBe('Pick a time https://calendly.com/a/b');
  });
  it('extracts only action links', () => {
    expect(extractLinks('see https://ramp.com/careers and https://meet.google.com/abc-defg-hij.')).toEqual(['https://meet.google.com/abc-defg-hij']);
  });
});

describe('mailAlertText', () => {
  it('names one email or summarizes several', () => {
    expect(mailAlertText(['Ramp: interview request']).title).toBe('Ramp: interview request');
    expect(mailAlertText(['Ramp: interview request', 'Stripe: offer']).title).toBe('2 application emails need you');
  });
});
