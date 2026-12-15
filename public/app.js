'use strict';
// Job Radar phone app. All data comes from /api; every value is written with textContent.

const $ = (s, el = document) => el.querySelector(s);
const STATUS_LABEL = {
  new: 'To review', flagged: 'Flagged', skipped: 'Skipped', needs_input: 'Needs your input', ready_to_submit: 'Ready to submit', applied: 'Applied',
  recruiter_screen: 'Recruiter screen', technical: 'Technical', onsite: 'Onsite', offer: 'Offer',
  rejected: 'Rejected', withdrawn: 'Withdrawn', ghosted: 'No reply',
};
const VIEWS = ['today', 'found', 'pipeline', 'study', 'inbox', 'settings'];
const STUDY_STATUSES = ['applied', 'recruiter_screen', 'technical', 'onsite', 'offer'];
const KIND_LABEL = {
  rejection: 'Rejection', received: 'Application received', interview: 'Interview', assessment: 'Assessment', offer: 'Offer',
  next_steps: 'Recruiter email', verification: 'Code', junk: 'Junk', other: 'Other',
};
const PAGE = 30;

const FACTORS = [
  ['level', 'Level', 'Lvl'], ['location', 'Location', 'Loc'], ['pay', 'Pay', 'Pay'], ['stack', 'Stack', 'Stack'],
  ['focus', 'Role focus', 'Focus'], ['type', 'Role type', 'Type'], ['experience', 'Experience asked', 'Exp'], ['company', 'Company', 'Co'],
];
const PREFS_KEY = 'jr.found';
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch { return {}; }
}
function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ hideApplied: state.found.hideApplied, layout: state.found.layout })); } catch { /* storage unavailable */ }
}
const prefs = loadPrefs();
const state = { found: { status: 'new', q: '', minScore: '70', sort: 'score', offset: 0,
  hideApplied: !!prefs.hideApplied, layout: prefs.layout === 'table' ? 'table' : 'cards', rows: [], tableSort: null }, current: null };

async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, credentials: 'same-origin' });
  if (r.status === 401) { location.reload(); throw new Error('Signed out'); }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Request failed (${r.status})`);
  return r.json();
}

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k);
  return e;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

const money = (n) => (n >= 1000 ? `$${Math.round(n / 1000)}K` : `$${n}`);
function payText(j) {
  if (j.comp_min && j.comp_max) return `${money(j.comp_min)} – ${money(j.comp_max)}`;
  return j.comp_text || 'Pay not posted';
}
const fmtDay = (d) => {
  if (!d) return '';
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(y, m - 1, dd).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
};
const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : null);
const scoreClass = (s) => (s >= 75 ? 's-high' : s >= 60 ? 's-mid' : '');
const isHn = (j) => String(j.id || '').startsWith('hn:');

function jobCard(j, { quick = false } = {}) {
  const card = el('div', { role: 'button', tabindex: '0', class: 'job' + (j.closed ? ' closed' : ''),
    'aria-label': `${j.company}: ${j.title}, fit score ${j.score}`,
    onclick: () => openDetail(j.id),
    onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === card) { e.preventDefault(); openDetail(j.id); } } },
    el('span', { class: 'co', text: j.company }),
    el('span', { class: `score ${scoreClass(j.score)}`, text: String(j.score), 'aria-label': `Fit score ${j.score}` }),
    el('span', { class: 'title', text: j.title }),
    el('span', { class: 'meta', text: [j.location, payText(j), isHn(j) ? 'Hacker News post' : null, j.closed ? 'Posting closed' : `Found ${fmtDay(j.first_seen)}`].filter(Boolean).join(' · ') }),
    j.status === 'needs_input' && j.next_step ? el('span', { class: 'meta todo', text: j.next_step }) : null,
    el('span', { class: 'why' },
      j.status !== 'new' ? el('span', { class: `chip status st-${j.status}`, text: STATUS_LABEL[j.status] || j.status }) : null,
      appliedChip(j),
      j.analysis ? null : (j.score_reasons || [])
        .filter((r) => /^(Stack match|Pay|Whole pay|Asks|Remote US|Staff|Frontend|Startup|Mid-level)/.test(r))
        .slice(0, 3).map((r) => el('span', { class: 'chip', text: r.replace(/^Stack match: /, '') })),
      j.interview_at ? el('span', { class: 'chip', text: `Interview ${new Date(j.interview_at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` }) : null),
    j.analysis ? pcLine('pros', j.analysis.pros) : null,
    j.analysis ? pcLine('cons', j.analysis.cons) : null,
  );
  if (quick && j.status === 'new') {
    const q = el('span', { class: 'quick' },
      el('button', { type: 'button', class: 'btn sm primary', text: 'Prepare',
        onclick: (e) => { e.stopPropagation(); setStatus(j.id, 'flagged', card); } }),
      el('button', { type: 'button', class: 'btn sm', text: 'Skip',
        onclick: (e) => { e.stopPropagation(); setStatus(j.id, 'skipped', card); } }));
    card.append(q);
  }
  return card;
}

// Card lines: the first few pros / cons, shortened (the pay range is already in the meta line).
const shortPc = (t) => t.replace(/ \(\$[^)]*\)$/, '').replace(/^Stack match: /, 'Stack: ').replace(/ \(not on your resume\)$/, '');
function pcLine(kind, items) {
  if (!items?.length) return null;
  const shown = items.slice(0, 3).map(shortPc);
  const more = items.length - shown.length;
  return el('span', { class: `pc ${kind}`, 'aria-label': `${kind === 'pros' ? 'Pros' : 'Cons'}: ${items.join('; ')}` },
    el('span', { class: 'pc-mark', 'aria-hidden': 'true', text: kind === 'pros' ? '+' : '−' }),
    el('span', { text: shown.join(' · ') + (more > 0 ? ` · +${more} more` : '') }));
}
function appliedChip(j) {
  if (!j.applied_here) return null;
  return el('span', { class: 'chip applied', text: `Applied here ×${j.applied_here}${j.applied_here_last ? ` · ${fmtDay(j.applied_here_last)}` : ''}`,
    title: `You've submitted ${j.applied_here} other application${j.applied_here === 1 ? '' : 's'} at ${j.company}` });
}

async function setStatus(id, status, card) {
  try {
    await api(`/api/jobs/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ status }) });
    toast(status === 'flagged' ? 'Flagged for Claude to prepare' : `Marked ${STATUS_LABEL[status].toLowerCase()}`);
    if (card) card.remove();
    refreshSummary();
  } catch (e) { toast(e.message); }
}

function fillList(container, jobs, emptyText, opts) {
  container.replaceChildren(...(jobs.length ? jobs.map((j) => jobCard(j, opts)) : [el('p', { class: 'empty', text: emptyText })]));
}

// ---------- Today ----------
async function refreshSummary() {
  const s = await api('/api/summary');
  const c = s.counts || {};
  $('#day').textContent = new Date().toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  const lede = $('#lede');
  lede.replaceChildren(
    el('b', { text: String(c.new_today || 0) }), ` new match${c.new_today === 1 ? '' : 'es'} today. `,
    el('b', { text: String(c.ready || 0) }), ' ready to submit.');
  const stat = (n, l, view, status, hot) => el('button', { type: 'button', class: 'stat' + (hot ? ' hot' : ''),
    onclick: () => { if (status !== undefined) setFoundStatus(status); location.hash = view; } },
    el('span', { class: 'n', text: String(n || 0) }), el('span', { class: 'l', text: l }));
  $('#stats').replaceChildren(
    stat(c.unreviewed, 'To review', 'found', 'new'),
    stat(c.flagged, 'Flagged', 'found', 'flagged'),
    stat(c.ready, 'Ready to submit', 'pipeline/ready', undefined, true),
    stat(c.active, 'Applied', 'pipeline/applied'),
    stat(c.interviewing, 'Interviewing', 'pipeline/interviewing'),
    stat(c.offers, 'Offers', 'pipeline/offers'));
  const badge = $('#inbox-badge');
  const pendingMail = s.mail?.pending_review || 0;
  badge.hidden = !pendingMail; badge.textContent = String(pendingMail);
  const last = (s.scans || [])[0];
  const b = s.boards || {};
  $('#scan-status').textContent = last
    ? `${b.total ?? '?'} boards watched, ${b.with_matches || 0} with matching roles. ${fmtDay(last.day)}: ${last.ok} of ${last.boards} scans OK, ${last.new_count} new postings.` +
      `${b.due ? ` ${b.due} due now.` : ''}${b.failing ? ` ${b.failing} failing.` : ''}`
    : 'No scans yet. Boards with matching roles are rescanned about hourly, quiet ones every few hours.';
  return s;
}

async function loadToday() {
  const s = await refreshSummary();
  const [today, flagged] = await Promise.all([
    api(`/api/jobs?since=${s.day}&sort=score&limit=15${state.found.hideApplied ? '&hide_applied=1' : ''}`),
    api('/api/jobs?status=flagged&limit=50'),
  ]);
  fillList($('#today-list'), today.jobs, 'Nothing new yet today.', { quick: true });
  fillList($('#flagged-list'), flagged.jobs, 'Tap Prepare on a job to flag it. Claude prepares flagged jobs on its next run.');
  renderPrep(s.prep, flagged.total);
}

function renderPrep(prep, flaggedCount) {
  const btn = $('#prep-now');
  const status = $('#prep-status');
  btn.hidden = !prep?.configured || !flaggedCount;
  btn.textContent = `Prepare now (${flaggedCount})`;
  const last = prep?.last_requested_at ? new Date(prep.last_requested_at) : null;
  status.textContent = !prep?.configured ? 'Claude prepares flagged jobs every morning at 6.'
    : last && Date.now() - last.getTime() < 2 * 3600_000
      ? `Claude was asked at ${last.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}. Prepared jobs move to Pipeline → Ready to submit, usually within 10–20 minutes.`
      : flaggedCount ? 'Claude prepares these at 6 AM, or now if you tap Prepare now.' : '';
}

async function prepareNow(e) {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const r = await api('/api/prepare-now', { method: 'POST' });
    toast(`Claude is preparing ${r.flagged} job${r.flagged === 1 ? '' : 's'}`);
    renderPrep({ configured: true, last_requested_at: r.requested_at }, r.flagged);
  } catch (err) { toast(err.message); }
  btn.disabled = false;
}

// ---------- Found ----------
function setFoundStatus(status) {
  state.found.status = status;
  document.querySelectorAll('.seg button[data-status]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.status === status)));
}
async function loadFound(append = false) {
  const f = state.found;
  if (!append) f.offset = 0;
  const p = new URLSearchParams({ sort: f.sort, limit: String(PAGE), offset: String(f.offset) });
  if (f.status) p.set('status', f.status);
  if (f.q) p.set('q', f.q);
  if (f.minScore) p.set('min_score', f.minScore);
  if (f.hideApplied) p.set('hide_applied', '1');
  const r = await api(`/api/jobs?${p}`);
  f.rows = append ? f.rows.concat(r.jobs) : r.jobs;
  f.offset += r.jobs.length;
  const table = f.layout === 'table';
  $('#found-list').hidden = table;
  $('#found-table').hidden = !table;
  if (table) renderTable();
  else {
    const list = $('#found-list');
    if (append) list.append(...r.jobs.map((j) => jobCard(j, { quick: true })));
    else fillList(list, r.jobs, 'No postings match these filters.', { quick: true });
  }
  $('#found-count').textContent = `${r.total} posting${r.total === 1 ? '' : 's'}${r.hidden ? ` · ${r.hidden} hidden at companies you've applied to` : ''}`;
  $('#found-more').hidden = f.offset >= r.total;
  $('#found-more').textContent = `Show ${Math.min(PAGE, r.total - f.offset)} more`;
}

// Breakdown layout: one row per posting, one column per score factor. Sorting here reorders
// the rows already loaded; "Show more" loads the next page in the server's order.
const factorPts = (j, key) => j.analysis?.factors?.find((x) => x.key === key);
const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
function renderTable() {
  const f = state.found;
  const box = $('#found-table');
  if (!f.rows.length) { box.replaceChildren(el('p', { class: 'empty', text: 'No postings match these filters.' })); return; }
  const cols = [
    { key: 'score', label: 'Score', val: (j) => j.score },
    { key: 'job', label: 'Posting', val: (j) => `${j.company} ${j.title}`.toLowerCase(), text: true },
    ...FACTORS.map(([key, label, short]) => ({ key, label: short, title: label, val: (j) => factorPts(j, key)?.points ?? 0, factor: true })),
    { key: 'maxpay', label: 'Top pay', val: (j) => j.comp_max || 0 },
    { key: 'pros', label: 'Pros', val: (j) => j.analysis?.pros.length ?? 0 },
    { key: 'cons', label: 'Cons', val: (j) => j.analysis?.cons.length ?? 0 },
  ];
  let rows = f.rows;
  if (f.tableSort) {
    const c = cols.find((x) => x.key === f.tableSort.key);
    const dir = f.tableSort.dir;
    rows = [...rows].sort((a, b) => {
      const va = c.val(a); const vb = c.val(b);
      return (c.text ? String(va).localeCompare(String(vb)) : va - vb) * dir || b.score - a.score;
    });
  }
  const head = el('tr', {}, ...cols.map((c) => {
    const on = f.tableSort?.key === c.key;
    return el('th', { scope: 'col', class: c.key === 'job' ? 'sticky' : undefined,
      'aria-sort': on ? (f.tableSort.dir > 0 ? 'ascending' : 'descending') : undefined },
    el('button', { type: 'button', title: c.title ? `${c.title}: sort` : `Sort by ${c.label.toLowerCase()}`, text: c.label + (on ? (f.tableSort.dir > 0 ? ' ↑' : ' ↓') : ''),
      onclick: () => {
        f.tableSort = on ? { key: c.key, dir: -f.tableSort.dir } : { key: c.key, dir: c.text ? 1 : -1 };
        renderTable();
      } }));
  }));
  const body = rows.map((j) => {
    const tr = el('tr', { tabindex: '0', class: j.closed ? 'closed' : undefined, onclick: () => openDetail(j.id),
      onkeydown: (e) => { if (e.key === 'Enter') openDetail(j.id); } },
    el('td', {}, el('span', { class: `score ${scoreClass(j.score)}`, text: String(j.score) })),
    el('td', { class: 'sticky job-cell' },
      el('b', { text: j.company }), el('span', { text: j.title }),
      el('span', { class: 'muted', text: [j.location, j.status !== 'new' ? STATUS_LABEL[j.status] : null].filter(Boolean).join(' · ') }),
      appliedChip(j)),
    ...FACTORS.map(([key, label]) => {
      const fx = factorPts(j, key);
      const n = fx?.points ?? 0;
      return el('td', { class: `pts ${n > 0 ? 'pos' : n < 0 ? 'neg' : 'zero'}`, title: fx ? `${label}: ${fx.detail}` : 'Not analyzed yet', text: fx ? signed(n) : '–' });
    }),
    el('td', { class: 'num', text: j.comp_max ? money(j.comp_max) : '–' }),
    el('td', { class: 'pc-cell pros', title: (j.analysis?.pros || []).join('\n'), text: String(j.analysis?.pros.length ?? '–') }),
    el('td', { class: 'pc-cell cons', title: (j.analysis?.cons || []).join('\n'), text: String(j.analysis?.cons.length ?? '–') }));
    return tr;
  });
  box.replaceChildren(
    el('table', { class: 'bd' }, el('caption', { class: 'sr-only', text: 'Score breakdown per posting. Points each factor added or took away from the base of 35.' }),
      el('thead', {}, head), el('tbody', {}, ...body)),
    el('p', { class: 'muted small legend', text: `Each column is the points that factor added to the base of 35. Tap a column to sort the ${f.rows.length} loaded rows; tap a row for the full breakdown.` }));
}

// ---------- Pipeline ----------
const PIPE_TABS = [
  { key: 'needs', label: 'Needs input', query: 'status=needs_input',
    note: 'These ask for written answers or say no AI help. Claude prepared the resume only; you write the answers and submit.',
    empty: 'None. Jobs that ask for written answers or ban AI help land here for you to finish.' },
  { key: 'ready', label: 'Ready', query: 'status=ready_to_submit', note: 'Prepared by Claude and waiting for you to submit.',
    empty: 'Nothing waiting. Flag jobs on Found and Claude prepares them.' },
  { key: 'applied', label: 'Applied', query: 'status=applied&sort=recent', note: 'Submitted, no reply yet.', empty: 'No submitted applications waiting on a reply.' },
  { key: 'interviewing', label: 'Interviewing', query: 'status=recruiter_screen,technical,onsite&sort=recent',
    note: 'Recruiter screens, technical rounds and onsites.', empty: 'No interviews in progress yet.' },
  { key: 'offers', label: 'Offers', query: 'status=offer&sort=recent', note: '', empty: 'No offers yet.' },
  { key: 'closed', label: 'Closed', query: 'status=rejected,withdrawn,ghosted&sort=recent', note: 'Rejected, withdrawn, or no reply.', empty: 'None.' },
];
const PIPE_KEY = 'jr.pipeTab';
const pipe = { data: {}, tab: null };
const validPipeTab = (k) => PIPE_TABS.some((t) => t.key === k);

async function loadPipeline(arg) {
  const results = await Promise.all(PIPE_TABS.map((t) => api(`/api/jobs?${t.query}&open=all&limit=100`)));
  PIPE_TABS.forEach((t, i) => { pipe.data[t.key] = results[i]; });
  let saved = null;
  try { saved = localStorage.getItem(PIPE_KEY); } catch { /* storage unavailable */ }
  // A link (#pipeline/ready) wins; then the tab in use; then the last one used; then the first stage with jobs in it.
  const tab = validPipeTab(arg) ? arg : validPipeTab(pipe.tab) ? pipe.tab : validPipeTab(saved) ? saved
    : (PIPE_TABS.find((t) => pipe.data[t.key].total) || PIPE_TABS[1]).key;
  showPipeTab(tab);
}

function showPipeTab(key, focus = false) {
  pipe.tab = key;
  try { localStorage.setItem(PIPE_KEY, key); } catch { /* storage unavailable */ }
  $('#ptabs').replaceChildren(...PIPE_TABS.map((t, i) => {
    const on = t.key === key;
    const n = pipe.data[t.key]?.total ?? 0;
    return el('button', { type: 'button', role: 'tab', id: `ptab-${t.key}`, 'aria-selected': String(on), 'aria-controls': 'pipe-panel',
      tabindex: on ? '0' : '-1', class: n && (t.key === 'needs' || t.key === 'ready') ? 'attn' : undefined,
      onclick: () => showPipeTab(t.key),
      onkeydown: (e) => {
        const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: PIPE_TABS.length - 1 }[e.key];
        if (j === undefined) return;
        e.preventDefault();
        showPipeTab(PIPE_TABS[(j + PIPE_TABS.length) % PIPE_TABS.length].key, true);
      } },
    el('span', { text: t.label }), el('span', { class: 'n', text: String(n), 'aria-label': `${n} jobs` }));
  }));
  const tabEl = $(`#ptab-${key}`);
  tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (focus) tabEl.focus();
  const t = PIPE_TABS.find((x) => x.key === key);
  $('#pipe-panel').setAttribute('aria-labelledby', `ptab-${key}`);
  $('#pipe-note').textContent = t.note;
  fillList($('#pipe-list'), pipe.data[key]?.jobs || [], t.empty);
  if (location.hash !== `#pipeline/${key}`) history.replaceState(null, '', `#pipeline/${key}`);
}

// ---------- Study ----------
const Q_LABEL = { coding: 'Coding and practical', design: 'System design', product: 'Product', behavioral: 'Behavioral', domain: 'Domain and stack', other: 'Other' };
const PREP_LABEL = { ready: 'Plan ready', queued: 'Researching', waiting: 'Research queued', not_started: 'Waiting for a reply' };
const hrs = (min) => (min >= 60 ? `${Math.round(min / 6) / 10} h` : `${min} min`);
function untilText(iso) {
  const d = new Date(iso); const days = Math.ceil((d - Date.now()) / 86_400_000);
  const when = d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return days <= 0 ? `Interview today · ${when}` : `Interview in ${days} day${days === 1 ? '' : 's'} · ${when}`;
}
const studyHref = (company) => `#study/${encodeURIComponent(company)}`;

async function loadStudy(arg) {
  const company = arg ? decodeURIComponent(arg) : '';
  $('#study-list-box').hidden = !!company;
  $('#study-detail').hidden = !company;
  if (company) return loadStudyDetail(company);
  const [list, summary] = await Promise.all([api('/api/study'), api('/api/summary')]);
  const onInterview = summary.study_trigger === 'interview';
  const ready = list.filter((c) => c.prep === 'ready').length;
  const soon = list.find((c) => c.next_interview);
  $('#study-lede').replaceChildren(
    el('b', { text: String(ready) }), ` study plan${ready === 1 ? '' : 's'} ready`,
    soon ? `. Next interview: ${soon.company}.` : '.');
  $('#study-how').textContent = `${onInterview
    ? 'When a company moves you forward (an interview or assessment email, or you set the job to Recruiter screen or later), '
    : 'When you apply, '}Claude looks up interview questions people have reported for that company (Glassdoor, LeetCode Discuss, Reddit, Blind, prep sites) and builds a plan for your hours. One plan covers every role at a company.${onInterview ? ' Tap a company and Research now to start one early.' : ''}`;
  $('#study-list').replaceChildren(...(list.length ? list.map(studyCard)
    : [el('p', { class: 'empty', text: 'No applications in progress yet. Plans appear here once you apply.' })]));
}

function studyCard(c) {
  const pct = c.progress.total ? Math.round((100 * c.progress.done) / c.progress.total) : 0;
  return el('a', { class: 'study-co', href: studyHref(c.company), style: 'text-decoration:none' },
    el('span', { class: 'co', text: c.company }),
    el('span', { class: `chip p-${c.prep}`, text: c.stale ? 'Research is old' : PREP_LABEL[c.prep] || c.prep }),
    el('span', { class: 'roles', text: c.jobs.map((j) => `${j.title} (${STATUS_LABEL[j.status] || j.status})`).join(' · ') }),
    c.next_interview ? el('span', { class: 'meta' }, el('span', { class: 'chip soon', text: untilText(c.next_interview) })) : null,
    c.progress.total ? el('span', { class: 'bar', role: 'img', 'aria-label': `${pct}% done` }, el('span', { style: `width:${pct}%` })) : null,
    c.progress.total ? el('span', { class: 'meta', text: `${c.progress.done} of ${c.progress.total} done · about ${hrs(c.progress.minutes_left)} left` }) : null);
}

async function loadStudyDetail(company) {
  const box = $('#study-detail');
  const d = await api(`/api/study/${encodeURIComponent(company)}`);
  const plan = d.plan || {}; const intel = d.intel || {};
  const items = (plan.sections || []).flatMap((s) => s.items || []);
  const done = new Set(Object.keys(d.done || {}));
  const progress = el('p', { class: 'muted small' });
  const bar = el('span', {});
  const refreshProgress = () => {
    const left = items.filter((i) => !done.has(i.id));
    progress.textContent = items.length ? `${items.length - left.length} of ${items.length} done · about ${hrs(left.reduce((a, i) => a + (i.minutes || 0), 0))} left` : '';
    bar.style.width = `${items.length ? Math.round((100 * (items.length - left.length)) / items.length) : 0}%`;
  };

  const researchBtn = el('button', { type: 'button', class: 'btn sm', text: d.prep === 'ready' ? 'Refresh research' : 'Research now',
    onclick: async (e) => {
      const b = e.currentTarget; b.disabled = true;
      try { const r = await api(`/api/study/${encodeURIComponent(company)}/research`, { method: 'POST' }); toast(r.note || 'Queued'); loadStudyDetail(company); }
      catch (err) { toast(err.message); b.disabled = false; }
    } });

  const upcoming = (d.jobs || []).map((j) => j.interview_at).filter(Boolean).sort().find((t) => new Date(t) > Date.now() - 86_400_000);
  const head = el('div', { class: 'sd-head card' },
    el('h2', { class: 'co-name', text: company }),
    el('div', { class: 'chips' }, ...(d.jobs || []).map((j) => el('button', { type: 'button', class: `chip status st-${j.status}`, text: `${j.title} · ${STATUS_LABEL[j.status] || j.status}`, onclick: () => openDetail(j.id) }))),
    upcoming ? el('span', {}, el('span', { class: 'chip soon', text: untilText(upcoming) })) : null,
    el('p', { class: 'muted small', text: d.researched_at
      ? `Researched ${new Date(d.researched_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}${d.glassdoor ? ' · includes Glassdoor' : ' · Glassdoor not read yet'}${d.prep === 'queued' ? ' · refresh in progress' : ''}`
      : d.prep === 'queued' ? 'Claude is researching this company. The plan usually lands within 20 minutes of a run starting.'
      : 'Not researched yet. It starts when this company moves you forward, or tap Research now.' }),
    items.length ? el('span', { class: 'bar' }, bar) : null, progress,
    el('div', { class: 'actions' }, researchBtn));

  const parts = [el('button', { type: 'button', class: 'back', text: '‹ All study plans', onclick: () => { location.hash = 'study'; } }), head];

  if ((intel.summary || []).length) {
    parts.push(el('h2', { text: 'Bottom line' }),
      el('div', { class: 'card' }, el('ol', { class: 'bottom-line' }, ...intel.summary.map((t) => el('li', { text: t })))));
  }
  if ((plan.notes || []).length || (plan.sections || []).length) {
    parts.push(el('h2', { text: 'Your plan' }));
    for (const n of plan.notes || []) parts.push(el('div', { class: 'card' }, el('p', { class: 'muted', text: n })));
    for (const sec of plan.sections || []) {
      const secMin = (sec.items || []).reduce((a, i) => a + (i.minutes || 0), 0);
      parts.push(el('div', { class: 'card plan-sec' },
        el('h3', { text: sec.title }),
        sec.when || secMin ? el('p', { class: 'muted small when', text: [sec.when, secMin ? `about ${hrs(secMin)}` : ''].filter(Boolean).join(' · ') }) : null,
        ...(sec.items || []).map((it) => planItem(company, it, done, refreshProgress))));
    }
  }
  if ((intel.loop || []).length) {
    parts.push(el('h2', { text: 'Reported interview loop' }),
      el('div', { class: 'card loop' }, ...intel.loop.map((s) => el('div', {},
        el('b', { text: s.stage }), el('span', { text: s.detail }),
        el('span', { class: 'chips' }, confChip(s.confidence), s.source ? el('span', { class: 'src', text: s.source }) : null)))));
  }
  const qs = intel.questions || [];
  if (qs.length) {
    parts.push(el('h2', { text: 'Reported questions' }));
    for (const type of Object.keys(Q_LABEL)) {
      const group = qs.filter((q) => q.type === type);
      if (!group.length) continue;
      parts.push(el('div', { class: 'card q-group' }, el('h3', { text: Q_LABEL[type] }),
        ...group.map((q) => el('div', { class: 'q' }, el('span', { text: q.text }),
          el('span', { class: 'chips' }, confChip(q.confidence), ...(q.roles || []).map((r) => el('span', { class: 'chip', text: r })),
            q.source ? el('span', { class: 'src', text: q.source }) : null)))));
    }
  }
  if ((intel.sources || []).length) {
    parts.push(el('h2', { text: 'Sources' }),
      el('div', { class: 'card' }, el('ul', { class: 'sources' }, ...intel.sources.filter((x) => safeUrl(x.url)).map((x) =>
        el('li', {}, el('a', { href: x.url, target: '_blank', rel: 'noopener noreferrer', text: x.title }))))));
  }
  box.replaceChildren(...parts);
  refreshProgress();
}

const confChip = (c) => el('span', { class: `chip c-${c}`, text: c === 'high' ? 'Confirmed' : c === 'medium' ? 'One report' : 'Unverified' });

function planItem(company, it, done, onChange) {
  const id = `it-${it.id}`;
  const row = el('div', { class: 'item' + (done.has(it.id) ? ' done' : '') });
  const box = el('input', { type: 'checkbox', id, checked: done.has(it.id),
    onchange: async () => {
      const v = box.checked;
      row.classList.toggle('done', v); v ? done.add(it.id) : done.delete(it.id); onChange();
      try { await api(`/api/study/${encodeURIComponent(company)}/items/${encodeURIComponent(it.id)}`, { method: 'PATCH', body: JSON.stringify({ done: v }) }); }
      catch (e) { box.checked = !v; row.classList.toggle('done', !v); v ? done.delete(it.id) : done.add(it.id); onChange(); toast(e.message); }
    } });
  row.append(box, el('label', { class: 'task', for: id, text: it.task }));
  const sub = [it.minutes ? el('span', { text: hrs(it.minutes) }) : null, it.role ? el('span', { class: 'chip', text: it.role }) : null,
    safeUrl(it.url) ? extLink(it.url, 'Open') : null].filter(Boolean);
  if (sub.length) row.append(el('span', { class: 'sub' }, ...sub));
  if (it.why) row.append(el('p', { class: 'why', text: it.why }));
  return row;
}

// ---------- Inbox ----------
const fmtTime = (iso) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function gmailUrl(m, address) {
  return `https://mail.google.com/mail/${address ? `?authuser=${encodeURIComponent(address)}` : 'u/0/'}#all/${encodeURIComponent(m.thread_id)}`;
}
function emailCard(m, { address, inJob = false } = {}) {
  const card = el('div', { class: `email k-${m.kind}` },
    el('span', { class: 'co', text: m.company || m.from_name || m.from_addr }),
    el('span', { class: `chip kind k-${m.kind}`, text: KIND_LABEL[m.kind] || m.kind }),
    el('span', { class: 'title', text: m.subject || '(no subject)' }),
    el('span', { class: 'meta', text: [fmtTime(m.received_at), m.from_addr].join(' · ') }),
    m.action ? el('span', { class: 'meta', text: `Did: ${m.action}` }) : null,
    m.review === 'pending' && m.review_reason ? el('span', { class: 'meta todo', text: `Why it needs a look: ${m.review_reason}` }) : null,
    m.review_note ? el('span', { class: 'meta', text: `Claude: ${m.review_note}` }) : null,
    el('span', { class: 'actions' },
      ...(m.links || []).filter(safeUrl).slice(0, 2).map((u) => extLink(u, /calendly|goodtime|cal\.com|schedul|book/i.test(u) ? 'Pick a time' : /meet|zoom|teams/i.test(u) ? 'Join link' : 'Open assessment', 'btn sm primary')),
      extLink(gmailUrl(m, address), 'Open in Gmail'),
      m.job_id && !inJob ? el('button', { type: 'button', class: 'btn sm', text: 'Open job', onclick: () => openDetail(m.job_id) }) : null,
      m.review === 'pending' ? el('button', { type: 'button', class: 'btn sm', text: 'Done',
        onclick: async () => {
          try { await api(`/api/emails/${encodeURIComponent(m.id)}`, { method: 'PATCH', body: JSON.stringify({ review: 'done', review_note: 'Handled by Ryan' }) }); card.remove(); refreshSummary(); }
          catch (e) { toast(e.message); }
        } }) : null));
  return card;
}
async function loadInbox() {
  const s = await refreshSummary();
  const ms = s.mail || {};
  const [pending, recent] = await Promise.all([api('/api/emails?review=pending&limit=50'), api('/api/emails?limit=40')]);
  const lastErr = ms.last_error ? ` Last error: ${ms.last_error.replace(/^\S+ /, '')}` : '';
  $('#mail-status').textContent = !ms.configured
    ? 'Not connected yet. Install the inbox Apps Script in the application Gmail (see README, Application inbox).'
    : `${ms.source === 'script' ? 'The inbox script sends' : 'Reading'} ${ms.address || 'the application inbox'} every few minutes.${ms.last_check ? ` Last check ${fmtTime(ms.last_check)}: ${ms.last_result || '…'}.` : ''}${lastErr}`;
  $('#mail-check').hidden = ms.source !== 'api';
  $('#mail-review').hidden = !ms.review_webhook || !pending.length;
  const opts = { address: ms.address };
  $('#mail-pending').replaceChildren(...(pending.length ? pending.map((m) => emailCard(m, opts)) : [el('p', { class: 'empty', text: 'Nothing waiting.' })]));
  const auto = recent.filter((m) => m.review !== 'pending');
  $('#mail-recent').replaceChildren(...(auto.length ? auto.map((m) => emailCard(m, opts)) : [el('p', { class: 'empty', text: 'No application email yet.' })]));
}

// ---------- Settings ----------
const ATS_LABEL = { greenhouse: 'Greenhouse', ashby: 'Ashby', lever: 'Lever' };
const SOURCE_LABEL = { watchlist: 'your watchlist', research: 'researched', hn: 'found on HN', manual: 'added in the app' };

function boardRow(b) {
  const status = !b.enabled ? (b.note || 'Switched off')
    : b.last_error ? `Failing: ${b.last_error}`
    : !b.last_scanned_at ? 'Not scanned yet'
    : `${b.last_matched ?? 0} matching of ${b.last_count ?? 0}`;
  const toggle = el('button', { type: 'button', class: 'btn sm', text: b.enabled ? 'Switch off' : 'Switch on',
    onclick: async (e) => {
      e.target.disabled = true;
      try { await api(`/api/boards/${b.ats}/${encodeURIComponent(b.slug)}`, { method: 'PATCH', body: JSON.stringify({ enabled: !b.enabled }) }); await loadSettings(); }
      catch (err) { toast(err.message); e.target.disabled = false; }
    } });
  return el('div', { class: 'row' },
    el('span', { class: 'name' }, el('span', { text: b.company }), el('small', { text: `${ATS_LABEL[b.ats] || b.ats} · ${SOURCE_LABEL[b.source] || b.source}${b.startup ? ' · startup' : ''}` })),
    el('span', { class: 'side' }, el('span', { class: b.enabled && b.last_error ? 'err small' : 'muted small', text: status }), toggle));
}

async function loadSettings() {
  const s = await refreshSummary();
  const hn = s.hn || {};
  $('#hn-status').textContent = !hn.enabled ? 'Off (HN_SOURCE is "off").'
    : !hn.last_run ? 'Not read yet. The first run reads this month’s thread from the start.'
    : `${hn.thread ? `${hn.thread.month} thread. ` : ''}Last read ${fmtTime(hn.last_run)}: ${(hn.last_result || '…').replace(/^hn [^:]*:\s*/, '')}. ${hn.open_postings} open HN postings, ${hn.boards_added} boards found on HN.`;
  const boards = await api('/api/boards');
  const groups = [
    ['With matching roles', boards.filter((b) => b.enabled && !b.last_error && b.last_matched > 0), true],
    ['No matching roles right now', boards.filter((b) => b.enabled && !b.last_error && !(b.last_matched > 0)), false],
    ['Failing', boards.filter((b) => b.enabled && b.last_error), true],
    ['Switched off', boards.filter((b) => !b.enabled), false],
  ].filter(([, list]) => list.length);
  const bs = s.boards || {};
  $('#boards-summary').textContent = `${bs.total ?? boards.length} boards: ${bs.with_matches || 0} with matching roles, ${bs.from_hn || 0} found on Hacker News${bs.disabled ? `, ${bs.disabled} switched off` : ''}.`;
  $('#boards').replaceChildren(...groups.map(([label, list, open]) =>
    el('details', { open }, el('summary', { text: `${label} (${list.length})` }), ...list.map(boardRow))));
  await refreshPushUi();
}

const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const b64ToBytes = (s) => {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
async function refreshPushUi() {
  const status = $('#push-status');
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  $('#install-hint').hidden = isStandalone();
  if (!supported) {
    status.textContent = isStandalone() ? 'This browser does not support notifications.' : 'Add Job Radar to your Home Screen to turn on notifications.';
    $('#push-on').hidden = true; $('#push-off').hidden = true; $('#push-test').hidden = true;
    return;
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  status.textContent = sub ? 'On.' :
    Notification.permission === 'denied' ? 'Blocked in system settings. Allow notifications for Job Radar to turn them on.' : 'Off.';
  $('#push-on').hidden = !!sub; $('#push-off').hidden = !sub; $('#push-test').hidden = !sub;
}
async function pushOn() {
  try {
    const { key } = await api('/api/push/key');
    if (!key) return toast('Notifications are not set up on the server yet (VAPID keys).');
    if ((await Notification.requestPermission()) !== 'granted') return refreshPushUi();
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) });
    await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) });
    toast('Notifications on');
  } catch (e) { toast(e.message); }
  refreshPushUi();
}
async function pushOff() {
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (sub) {
    await api('/api/push/subscribe', { method: 'DELETE', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
    await sub.unsubscribe();
  }
  toast('Notifications off');
  refreshPushUi();
}

// ---------- Detail ----------
async function openDetail(id) {
  const d = $('#detail');
  let j;
  try { j = await api(`/api/jobs/${encodeURIComponent(id)}`); } catch (e) { return toast(e.message); }
  state.current = j;
  $('#d-company').textContent = j.company;
  $('#d-title').textContent = j.title;
  $('#d-meta').replaceChildren(el('div', { style: 'display:contents' },
    el('span', { text: j.location || 'Location not listed' }),
    el('span', { text: payText(j) }),
    el('span', { text: `Fit score ${j.score} · found ${fmtDay(j.first_seen)}${j.closed ? ' · posting closed' : ''}${j.applied_on ? ` · applied ${fmtDay(j.applied_on)}` : ''}` }),
    j.resume_file ? el('span', { text: `Resume: ${j.resume_file}` }) : null,
    j.cover_letter_file ? el('span', { text: `Cover letter: ${j.cover_letter_file}` }) : null));
  renderFit(j);
  const link = $('#d-link'); const u = safeUrl(j.url);
  link.hidden = !u; if (u) link.href = u;
  const sel = $('#d-status');
  sel.replaceChildren(...Object.entries(STATUS_LABEL).map(([v, l]) => new Option(l, v, false, v === j.status)));
  $('#d-interview').value = j.interview_at ? j.interview_at.slice(0, 16) : '';
  $('#d-next').value = j.next_step || '';
  $('#d-notes').value = j.notes || '';
  $('#d-saved').textContent = '';
  renderCompany(j.company_info);
  const sl = $('#d-study');
  sl.hidden = !STUDY_STATUSES.includes(j.status);
  sl.href = studyHref(j.company);
  api(`/api/emails?job_id=${encodeURIComponent(j.id)}&limit=20`).then((list) => {
    if (state.current?.id !== j.id) return;
    $('#d-emails-box').hidden = !list.length;
    $('#d-emails').replaceChildren(...list.map((m) => emailCard(m, { inJob: true })));
  }).catch(() => { $('#d-emails-box').hidden = true; });
  $('#d-desc').textContent = j.description || 'No description saved yet.';
  $('#detail details').open = false;
  if (!d.open) d.showModal();
}
function renderFit(j) {
  const a = j.analysis;
  const note = $('#d-applied');
  note.hidden = !j.applied_here;
  note.textContent = j.applied_here
    ? `You've already applied to ${j.applied_here} other role${j.applied_here === 1 ? '' : 's'} at ${j.company}${j.applied_here_last ? ` (latest ${fmtDay(j.applied_here_last)})` : ''}. Many companies only consider a few applications per period.`
    : '';
  $('#d-fit-h').textContent = `Why it scored ${j.score}`;
  if (!a) {
    $('#d-factors').replaceChildren(el('p', { class: 'muted small', text: 'Breakdown not computed yet (it fills in within a few minutes). Reasons so far:' }),
      el('div', { class: 'chips' }, ...(j.score_reasons || []).map((r) => el('span', { class: 'chip', text: r }))));
    $('#d-pros').replaceChildren(); $('#d-cons').replaceChildren(); $('#d-notes-list').replaceChildren();
    return;
  }
  const MAXP = 20; // largest swing any one factor has; bars are scaled to it
  const row = (label, detail, pts, cls = '') => el('div', { class: `fx-row ${cls}` },
    el('span', { class: 'fx-label', text: label }),
    el('span', { class: 'fx-detail', text: detail }),
    el('span', { class: `fx-pts ${pts > 0 ? 'pos' : pts < 0 ? 'neg' : 'zero'}`, text: cls ? String(pts) : signed(pts) }),
    cls ? null : el('span', { class: 'fx-bar', 'aria-hidden': 'true' },
      el('span', { class: pts >= 0 ? 'pos' : 'neg', style: `width:${Math.min(50, (Math.abs(pts) / MAXP) * 50)}%;${pts >= 0 ? 'left:50%' : `right:50%`}` })));
  const label = Object.fromEntries(FACTORS.map(([k, l]) => [k, l]));
  const sum = a.factors.reduce((s, x) => s + x.points, 0);
  $('#d-factors').replaceChildren(
    row('Base', 'Every posting that passes the title and location filter', a.base, 'base'),
    ...a.factors.map((x) => row(label[x.key] || x.key, x.detail, x.points)),
    row('Score', `${a.base} ${sum < 0 ? '−' : '+'} ${Math.abs(sum)}${a.total > 100 ? ' (capped at 100)' : a.total < 0 ? ' (floored at 0)' : ''}`, j.score, 'base total'));
  const li = (t) => el('li', { text: t });
  $('#d-pros').replaceChildren(...(a.pros.length ? a.pros.map(li) : [el('li', { class: 'none', text: 'None found' })]));
  $('#d-cons').replaceChildren(...(a.cons.length ? a.cons.map(li) : [el('li', { class: 'none', text: 'None found' })]));
  $('#d-notes-list').replaceChildren(...a.notes.map(li));
}

const extLink = (href, text, cls = 'btn sm') => el('a', { class: cls, href, target: '_blank', rel: 'noopener noreferrer', text });
const linkedinSearch = (q) => `https://www.linkedin.com/search/results/companies/?keywords=${encodeURIComponent(q)}`;

function renderCompany(c) {
  const box = $('#d-company-info');
  box.hidden = !c;
  if (!c) return;
  const li = safeUrl(c.linkedin_url);
  $('#d-co-links').replaceChildren(...[
    li ? extLink(li, 'LinkedIn page') : extLink(linkedinSearch(c.name), 'Find on LinkedIn'),
    safeUrl(c.website) ? extLink(c.website, 'Website') : null].filter(Boolean));

  const office = $('#d-office');
  const p = c.pin;
  if (!p) {
    office.replaceChildren(el('p', { class: 'muted small', text: 'Office location not on file yet.' }));
  } else {
    const d = p.precise ? 0.006 : 0.06; // zoom: street level for an office, city level otherwise
    const bbox = [p.lng - d * 1.4, p.lat - d, p.lng + d * 1.4, p.lat + d].map((n) => n.toFixed(5)).join(',');
    const ll = `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
    const q = encodeURIComponent(p.precise ? `${c.name}, ${p.label}` : p.label);
    office.replaceChildren(el('div', { class: 'office' },
      el('p', { class: 'addr', text: p.precise ? p.label : `${p.label} (city only)` }),
      !p.precise ? el('p', { class: 'muted small', text: 'The NYC office address isn’t on file yet, so the pin marks the city. Claude adds it when you flag a job here.' }) : null,
      c.office_note ? el('p', { class: 'muted small', text: c.office_note }) : null,
      el('iframe', { class: 'map', title: `Map of ${c.name} office`, referrerpolicy: 'no-referrer',
        src: `https://www.openstreetmap.org/export/embed.html?bbox=${bbox}&layer=mapnik&marker=${ll}` }),
      el('div', { class: 'actions' },
        extLink(`https://maps.apple.com/?q=${q}&ll=${ll}`, 'Apple Maps'),
        extLink(`https://www.google.com/maps/search/?api=1&query=${q}`, 'Google Maps'))));
  }

  const people = (c.contacts || []).filter((x) => safeUrl(x.url));
  $('#d-people').replaceChildren(...(people.length
    ? people.map((x) => el('a', { class: 'person', href: x.url, target: '_blank', rel: 'noopener noreferrer' },
      el('b', { text: x.name }),
      el('span', { text: [x.title, x.location].filter(Boolean).join(' · ') }),
      x.note ? el('span', { text: x.note }) : null))
    : [el('p', { class: 'muted small', text: 'No one saved yet. When you flag a job, Claude looks up a few senior and lead engineers who list this company as their current employer.' })]));
  $('#d-people-search').replaceChildren(...(c.people_searches || []).filter((s) => safeUrl(s.url)).map((s) => extLink(s.url, s.label)));
}

async function saveDetail(extra = {}) {
  const j = state.current; if (!j) return;
  const body = {
    status: $('#d-status').value, next_step: $('#d-next').value, notes: $('#d-notes').value,
    interview_at: $('#d-interview').value || null, ...extra,
  };
  try {
    const r = await api(`/api/jobs/${encodeURIComponent(j.id)}`, { method: 'PATCH', body: JSON.stringify(body) });
    state.current = { ...j, ...r };
    $('#d-status').value = r.status;
    $('#d-saved').textContent = 'Saved';
    route(true);
  } catch (e) { toast(e.message); }
}

// ---------- Routing ----------
function route(silent) {
  const [first, ...rest] = location.hash.slice(1).split('/');
  const view = VIEWS.includes(first) ? first : 'today';
  const arg = rest.join('/');
  VIEWS.forEach((v) => { $(`#view-${v}`).hidden = v !== view; });
  document.querySelectorAll('.tabs a').forEach((a) => a.setAttribute('aria-current', a.dataset.view === view ? 'page' : 'false'));
  const load = { today: loadToday, found: () => loadFound(), pipeline: () => loadPipeline(arg), study: () => loadStudy(arg), inbox: loadInbox, settings: loadSettings }[view];
  load().catch((e) => { if (!silent) toast(e.message); });
}

document.querySelectorAll('.seg button[data-status]').forEach((b) => b.addEventListener('click', () => { setFoundStatus(b.dataset.status); loadFound(); }));
let qTimer;
$('#q').addEventListener('input', (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { state.found.q = e.target.value.trim(); loadFound(); }, 250); });
$('#min-score').addEventListener('change', (e) => { state.found.minScore = e.target.value; loadFound(); });
$('#sort').addEventListener('change', (e) => { state.found.sort = e.target.value; loadFound(); });
$('#found-more').addEventListener('click', () => loadFound(true));
$('#hide-applied').checked = state.found.hideApplied;
$('#hide-applied').addEventListener('change', (e) => { state.found.hideApplied = e.target.checked; savePrefs(); loadFound(); });
const setLayout = (layout) => {
  state.found.layout = layout;
  document.querySelectorAll('#layout button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.layout === layout)));
};
setLayout(state.found.layout);
document.querySelectorAll('#layout button').forEach((b) => b.addEventListener('click', () => { setLayout(b.dataset.layout); savePrefs(); loadFound(); }));
$('#d-save').addEventListener('click', () => saveDetail());
document.querySelectorAll('#d-actions [data-set]').forEach((b) => b.addEventListener('click', () => {
  $('#d-status').value = b.dataset.set; saveDetail();
}));
$('#prep-now').addEventListener('click', prepareNow);
$('#d-study').addEventListener('click', () => $('#detail').close());
$('#push-on').addEventListener('click', pushOn);
$('#push-off').addEventListener('click', pushOff);
$('#push-test').addEventListener('click', async () => {
  try { const r = await api('/api/push/test', { method: 'POST' }); toast(r.result); } catch (e) { toast(e.message); }
});
$('#scan-now').addEventListener('click', async (e) => {
  e.target.disabled = true; $('#scan-result').textContent = 'Scanning…';
  try { const r = await api('/api/scan-now', { method: 'POST' }); $('#scan-result').textContent = r.result; loadSettings(); }
  catch (err) { $('#scan-result').textContent = err.message; }
  e.target.disabled = false;
});
$('#hn-now').addEventListener('click', async (e) => {
  e.target.disabled = true; $('#hn-result').textContent = 'Reading…';
  try { const r = await api('/api/hn/read-now', { method: 'POST' }); $('#hn-result').textContent = r.result; loadSettings(); }
  catch (err) { $('#hn-result').textContent = err.message; }
  e.target.disabled = false;
});
$('#board-add').addEventListener('submit', async (e) => {
  e.preventDefault();
  const out = $('#board-add-result');
  try {
    const r = await api('/api/boards', { method: 'POST', body: JSON.stringify({ url: $('#board-url').value, company: $('#board-company').value }) });
    out.textContent = `${r.added ? 'Added' : 'Already on the list (switched on)'}: ${r.company} (${ATS_LABEL[r.ats]}). It’s scanned on the next tick.`;
    $('#board-url').value = ''; $('#board-company').value = '';
    loadSettings();
  } catch (err) { out.textContent = err.message; }
});
$('#mail-check').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try { const r = await api('/api/mail/check-now', { method: 'POST' }); toast(r.result); await loadInbox(); } catch (err) { toast(err.message); }
  e.target.disabled = false;
});
$('#mail-review').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try { const r = await api('/api/mail/review-now', { method: 'POST' }); toast(`Claude is reading ${r.pending} email${r.pending === 1 ? '' : 's'}`); } catch (err) { toast(err.message); }
  e.target.disabled = false;
});
window.addEventListener('hashchange', () => route());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') route(true); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
route();
