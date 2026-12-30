/**
 * Job Radar inbox script. Runs inside the application Gmail account
 * every 5 minutes, sends new inbox mail to Job Radar, and applies what Job Radar decides:
 * every handled thread gets the label Radar-Processed; clear junk also gets Radar-Junk and is
 * archived (or trashed, if the Worker's MAIL_JUNK_ACTION is "trash"). It never sends mail.
 *
 * Setup (README → Application inbox):
 *   1. script.google.com → New project (signed in as the application Gmail) → paste this file.
 *   2. Project Settings → Script properties: RADAR_URL (the app's URL, no slash at the end), and
 *      CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (a Cloudflare Access service token that
 *      the Job Radar Access policy allows).
 *   3. Run setup() once and allow access. It creates the labels and the 5-minute trigger.
 */
const PROCESSED = 'Radar-Processed';
const JUNK = 'Radar-Junk';
const THREADS_PER_RUN = 8;
const MESSAGES_PER_THREAD = 3;   // newest ones; the Worker skips messages it has already seen
const QUERY = `in:inbox -label:${PROCESSED} newer_than:30d`;

function setup() {
  label_(PROCESSED);
  label_(JUNK);
  ScriptApp.getProjectTriggers()
    .filter((t) => t.getHandlerFunction() === 'checkInbox')
    .forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('checkInbox').timeBased().everyMinutes(5).create();
  checkInbox();
}

function checkInbox() {
  const props = PropertiesService.getScriptProperties();
  const radarUrl = props.getProperty('RADAR_URL');
  const clientId = props.getProperty('CF_ACCESS_CLIENT_ID');
  const clientSecret = props.getProperty('CF_ACCESS_CLIENT_SECRET');
  if (!radarUrl || !clientId || !clientSecret) throw new Error('Set RADAR_URL, CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET under Project Settings → Script properties.');

  const threads = GmailApp.search(QUERY, 0, THREADS_PER_RUN);
  if (!threads.length) return;
  const promo = new Set(GmailApp.search(`${QUERY} category:promotions`, 0, 50).map((t) => t.getId()));
  const me = Session.getEffectiveUser().getEmail().toLowerCase();

  const messages = [];
  const threadOf = {};
  threads.forEach((t) => {
    t.getMessages().slice(-MESSAGES_PER_THREAD).forEach((m) => {
      if (m.isDraft() || m.getFrom().toLowerCase().includes(me)) return;
      threadOf[m.getId()] = t.getId();
      messages.push({
        id: m.getId(),
        threadId: t.getId(),
        receivedAt: m.getDate().toISOString(),
        from: m.getFrom(),
        subject: m.getSubject(),
        body: bodyText_(m),
        listUnsubscribe: !!m.getHeader('List-Unsubscribe'),
        promotions: promo.has(t.getId()),
      });
    });
  });

  let res = { results: [], junk_action: 'archive' };
  if (messages.length) {
    const r = UrlFetchApp.fetch(`${radarUrl}/api/mail/ingest`, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'CF-Access-Client-Id': clientId, 'CF-Access-Client-Secret': clientSecret },
      payload: JSON.stringify({ messages }),
      muteHttpExceptions: true,
      followRedirects: false,
    });
    const code = r.getResponseCode();
    const text = r.getContentText();
    if (code !== 200 || !/^\s*\{/.test(text)) {
      throw new Error(`Job Radar answered ${code}${code === 302 || code === 401 || code === 403 ? ' (check the service token and that the Access policy allows it)' : ''}: ${text.slice(0, 200)}`);
    }
    res = JSON.parse(text);
  }

  // A thread is junk only if every message we sent from it was junk.
  const junkThreads = {};
  res.results.forEach((x) => {
    const tid = threadOf[x.id];
    if (!tid) return;
    junkThreads[tid] = (junkThreads[tid] === undefined ? true : junkThreads[tid]) && !!x.junk;
  });
  const processed = label_(PROCESSED);
  const junk = label_(JUNK);
  threads.forEach((t) => {
    t.addLabel(processed);
    if (junkThreads[t.getId()]) {
      t.addLabel(junk);
      t.markRead();
      if (res.junk_action === 'trash') t.moveToTrash(); else t.moveToArchive();
    }
  });
}

/** Plain text, plus the link targets from the HTML part (scheduling links often live only there). */
function bodyText_(m) {
  let text = m.getPlainBody() || '';
  const links = [];
  const re = /href="(https?:\/\/[^"]+)"/gi;
  const html = m.getBody() || '';
  let x;
  while ((x = re.exec(html)) && links.length < 30) {
    const u = x[1].replace(/&amp;/g, '&');
    if (!links.includes(u) && !text.includes(u)) links.push(u);
  }
  if (links.length) text += '\n\nLinks:\n' + links.join('\n');
  return text.slice(0, 8000);
}

function label_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}
