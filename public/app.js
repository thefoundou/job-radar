'use strict';
// Job Radar phone app. All data comes from /api; every value is written with textContent.

const $ = (s, el = document) => el.querySelector(s);
const STATUS_LABEL = {
  new: 'To review', flagged: 'Flagged', skipped: 'Skipped', needs_input: 'Needs your input', ready_to_submit: 'Ready to submit', applied: 'Applied',
  recruiter_screen: 'Recruiter screen', technical: 'Technical', onsite: 'Onsite', offer: 'Offer',
  rejected: 'Rejected', withdrawn: 'Withdrawn', ghosted: 'No reply',
};
const VIEWS = ['today', 'found', 'pipeline', 'settings'];
const PAGE = 30;

const state = { found: { status: 'new', q: '', minScore: '70', sort: 'score', offset: 0 }, current: null };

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

function jobCard(j, { quick = false } = {}) {
  const card = el('div', { role: 'button', tabindex: '0', class: 'job' + (j.closed ? ' closed' : ''),
    'aria-label': `${j.company}: ${j.title}, fit score ${j.score}`,
    onclick: () => openDetail(j.id),
    onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === card) { e.preventDefault(); openDetail(j.id); } } },
    el('span', { class: 'co', text: j.company }),
    el('span', { class: `score ${scoreClass(j.score)}`, text: String(j.score), 'aria-label': `Fit score ${j.score}` }),
    el('span', { class: 'title', text: j.title }),
    el('span', { class: 'meta', text: [j.location, payText(j), j.closed ? 'Posting closed' : `Found ${fmtDay(j.first_seen)}`].filter(Boolean).join(' · ') }),
    j.status === 'needs_input' && j.next_step ? el('span', { class: 'meta todo', text: j.next_step }) : null,
    el('span', { class: 'why' },
      j.status !== 'new' ? el('span', { class: `chip status st-${j.status}`, text: STATUS_LABEL[j.status] || j.status }) : null,
      (j.score_reasons || [])
        .filter((r) => /^(Stack match|Pay|Whole pay|Asks|Remote US|Staff|Frontend|Startup|Mid-level)/.test(r))
        .slice(0, 3).map((r) => el('span', { class: 'chip', text: r.replace(/^Stack match: /, '') })),
      j.interview_at ? el('span', { class: 'chip', text: `Interview ${new Date(j.interview_at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` }) : null),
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
    stat(c.ready, 'Ready to submit', 'pipeline', undefined, true),
    stat(c.active, 'Applied', 'pipeline'),
    stat(c.interviewing, 'Interviewing', 'pipeline'),
    stat(c.offers, 'Offers', 'pipeline'));
  const last = (s.scans || [])[0];
  $('#scan-status').textContent = last
    ? `Last scan ${fmtDay(last.day)}: ${last.ok} of ${s.boards?.total ?? '?'} boards OK, ${last.new_count} new postings. ${s.boards?.failing ? `${s.boards.failing} board(s) failing.` : ''}`
    : 'No scans yet. Boards are scanned in the four hours before your morning notification.';
  return s;
}

async function loadToday() {
  const s = await refreshSummary();
  const [today, flagged] = await Promise.all([
    api(`/api/jobs?since=${s.day}&sort=score&limit=15`),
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
  document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.status === status)));
}
async function loadFound(append = false) {
  const f = state.found;
  if (!append) f.offset = 0;
  const p = new URLSearchParams({ sort: f.sort, limit: String(PAGE), offset: String(f.offset) });
  if (f.status) p.set('status', f.status);
  if (f.q) p.set('q', f.q);
  if (f.minScore) p.set('min_score', f.minScore);
  const r = await api(`/api/jobs?${p}`);
  const list = $('#found-list');
  const cards = r.jobs.map((j) => jobCard(j, { quick: true }));
  if (append) list.append(...cards);
  else fillList(list, r.jobs, 'No postings match these filters.', { quick: true });
  f.offset += r.jobs.length;
  $('#found-count').textContent = `${r.total} posting${r.total === 1 ? '' : 's'}`;
  $('#found-more').hidden = f.offset >= r.total;
}

// ---------- Pipeline ----------
async function loadPipeline() {
  const [needs, ready, active, closed] = await Promise.all([
    api('/api/jobs?status=needs_input&open=all&limit=100'),
    api('/api/jobs?status=ready_to_submit&open=all&limit=100'),
    api('/api/jobs?status=active&open=all&sort=recent&limit=100'),
    api('/api/jobs?status=rejected,withdrawn,ghosted&open=all&sort=recent&limit=100'),
  ]);
  fillList($('#needs-list'), needs.jobs, 'None. Jobs that ask for written answers or ban AI help land here for you to finish.');
  fillList($('#ready-list'), ready.jobs, 'Nothing waiting. Flag jobs on Found and Claude prepares them.');
  fillList($('#active-list'), active.jobs, 'No applications in progress yet.');
  fillList($('#closed-list'), closed.jobs, 'None.');
}

// ---------- Settings ----------
async function loadSettings() {
  await refreshSummary();
  const boards = await api('/api/boards');
  $('#boards').replaceChildren(...boards.map((b) => el('div', {},
    el('span', { text: b.company }),
    el('span', { class: b.last_error ? 'err' : 'muted', text: b.last_error ? 'Failing' : b.last_scanned_at ? `${b.last_count ?? 0} postings` : 'Not scanned yet' }))));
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
  $('#d-reasons').replaceChildren(...(j.score_reasons || []).map((r) => el('span', { class: 'chip', text: r })));
  const link = $('#d-link'); const u = safeUrl(j.url);
  link.hidden = !u; if (u) link.href = u;
  const sel = $('#d-status');
  sel.replaceChildren(...Object.entries(STATUS_LABEL).map(([v, l]) => new Option(l, v, false, v === j.status)));
  $('#d-interview').value = j.interview_at ? j.interview_at.slice(0, 16) : '';
  $('#d-next').value = j.next_step || '';
  $('#d-notes').value = j.notes || '';
  $('#d-saved').textContent = '';
  renderCompany(j.company_info);
  $('#d-desc').textContent = j.description || 'No description saved yet.';
  $('#detail details').open = false;
  if (!d.open) d.showModal();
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
  const view = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'today';
  VIEWS.forEach((v) => { $(`#view-${v}`).hidden = v !== view; });
  document.querySelectorAll('.tabs a').forEach((a) => a.setAttribute('aria-current', a.dataset.view === view ? 'page' : 'false'));
  const load = { today: loadToday, found: () => loadFound(), pipeline: loadPipeline, settings: loadSettings }[view];
  load().catch((e) => { if (!silent) toast(e.message); });
}

document.querySelectorAll('.seg button').forEach((b) => b.addEventListener('click', () => { setFoundStatus(b.dataset.status); loadFound(); }));
let qTimer;
$('#q').addEventListener('input', (e) => { clearTimeout(qTimer); qTimer = setTimeout(() => { state.found.q = e.target.value.trim(); loadFound(); }, 250); });
$('#min-score').addEventListener('change', (e) => { state.found.minScore = e.target.value; loadFound(); });
$('#sort').addEventListener('change', (e) => { state.found.sort = e.target.value; loadFound(); });
$('#found-more').addEventListener('click', () => loadFound(true));
$('#d-save').addEventListener('click', () => saveDetail());
document.querySelectorAll('#d-actions [data-set]').forEach((b) => b.addEventListener('click', () => {
  $('#d-status').value = b.dataset.set; saveDetail();
}));
$('#prep-now').addEventListener('click', prepareNow);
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
window.addEventListener('hashchange', () => route());
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') route(true); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
route();
