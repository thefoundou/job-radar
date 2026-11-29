# Job Radar

A personal job-search radar on Cloudflare Workers. Every morning it scans public company job boards
(Greenhouse, Ashby, Lever), keeps NYC and US-remote engineering roles, scores them against my
profile with plain rules, and sends one phone notification. The installable web app lets me review
matches, flag the ones worth applying to, and track every application through interviews.

No LLM runs here. Claude only does the judgement-heavy work (tailoring resumes, filling forms) on
jobs I flag. This repo is Phase 1 of moving the mechanical parts out of Claude.

## How it works

| Piece | What it does |
|---|---|
| `src/worker/scan.ts` | Cron every minute. Each tick scans the one board most overdue for its hourly rescan (one board per tick keeps each run inside the Workers free plan's CPU limit), so all 43 boards are rescanned about hourly; spare ticks backfill Greenhouse descriptions. Unchanged postings aren't rewritten. At `NOTIFY_HOUR` it sends the daily push. |
| `src/shared/boards.ts` | Fetches and normalizes the three board APIs. |
| `src/shared/score.ts` | Filter (title + location) and a 0–100 fit score with human-readable reasons: level, NYC/remote, posted pay vs. $200K, stack keywords, role focus, years asked, startup. |
| `src/worker/api.ts` | JSON API for the app (`/api/summary`, `/api/jobs`, `PATCH /api/jobs/:id`, push subscribe/test, `/api/scan-now`). |
| `src/worker/companies.ts` | Company profiles on each posting: LinkedIn page, NYC office address with a map pin (OpenStreetMap embed; addresses geocoded once through Nominatim and cached in `geocache`), saved contacts, and LinkedIn people searches by title. `GET/PATCH /api/companies/:name`; the Claude prep routine fills gaps when a job is flagged. |
| `src/worker/mail.ts`, `src/worker/gmail.ts`, `src/shared/mail-rules.ts` | The application inbox. Every 5 minutes one cron tick reads new Gmail messages (5 per run) instead of scanning a board, classifies them with phrase rules, matches them to an application and acts. See **Application inbox** below. |
| `src/worker/access.ts` | Verifies the Cloudflare Access JWT on every request. With Access not configured the app refuses all requests. |
| `src/worker/push.ts` | Payload-less Web Push (VAPID). The service worker fetches `/api/digest` to build the notification text. |
| `public/` | The phone app: Today, Found, Pipeline, Study, Inbox, Settings. Installable to the iPhone Home Screen. |
| `migrations/` | D1 schema and the initial 43-company watchlist. |

## One-time setup

```bash
npm install
npx wrangler login
```

1. **Database.** `npx wrangler d1 create job-radar`, then paste the printed `database_id` into
   `wrangler.jsonc`. Apply the schema: `npm run db:migrate:remote`.
2. **Notification keys.** `npm run vapid`. Put the public key in `wrangler.jsonc` → `VAPID_PUBLIC_KEY`,
   then `npx wrangler secret put VAPID_PRIVATE_JWK` and paste the JSON line.
3. **Deploy.** `npm run deploy`. Note the URL (`https://job-radar.<your-subdomain>.workers.dev`) and set
   it as `VAPID_SUBJECT` in `wrangler.jsonc`.
4. **Lock it with Cloudflare Access** (free for personal use). Either:
   - Workers & Pages → job-radar → Settings → Domains & Routes → `workers.dev` → **Enable Cloudflare
     Access**, or
   - Zero Trust → Access → Applications → Add → Self-hosted, domain = the workers.dev URL, policy
     "Allow" → Emails → your email.

   Copy the application's **AUD tag** and your **team domain** (e.g. `myteam.cloudflareaccess.com`)
   into `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN` in `wrangler.jsonc`, then `npm run deploy` again.
   Until both are set, every request gets a 503.
5. **Bring over existing data** (optional): `npm run import:remote` reads `../Job Application`
   (`tracker.csv` and `applications/_inbox/new-jobs-*.json`).
6. **On the iPhone:** open the URL in Safari, sign in (Access emails you a code), Share → **Add to
   Home Screen**, open Job Radar from the Home Screen, Settings → **Turn on** notifications.

## Settings

`wrangler.jsonc` → `vars`:
- `NOTIFY_HOUR` (default `7`) and `TIMEZONE` (default `America/Los_Angeles`): when the daily push goes
  out. Boards are rescanned around the clock, about once an hour each.
- `ALERT_MIN_SCORE` (85), `ALERT_EVERY_HOURS` (2), `QUIET_START`/`QUIET_END` (22/7): a push when new
  postings score at or above the threshold, at most once per interval, never in quiet hours. A
  "ready to submit" push also goes out a few minutes after Claude finishes preparing flagged jobs.
- Add or remove companies by editing the `boards` table, e.g.
  `npx wrangler d1 execute job-radar --remote --command "INSERT INTO boards (slug, ats, company, startup) VALUES ('stripe', 'greenhouse', 'Stripe', 0)"`.

## Prepare now (Claude cloud routine)

The **Prepare now** button (Today → Flagged) calls the webhook of the Claude cloud routine
"Job Radar prep", which prepares flagged jobs in the private `thefoundou/job-application` repo and
marks them `ready_to_submit` here. Set two Worker secrets (dashboard → job-radar → Settings →
Variables and Secrets, type *Secret*): `PREP_WEBHOOK_URL` and, if the webhook shows one,
`PREP_WEBHOOK_TOKEN` (sent as `Authorization: Bearer …`). Requests are limited to one per 10 minutes.
The button is hidden until `PREP_WEBHOOK_URL` is set.

**Daily run, only when there's work:** at `PREP_DAILY_HOUR` (local, default 6; `"off"` disables)
the cron calls the same webhook if a job is flagged or interview research is due, and skips the
call otherwise (and if a run was requested in the last 3 hours). Turn off the routine's own schedule.

**Application-form check:** when a job is flagged (and again daily while it stays flagged) the
Worker reads its form from the board's public API (Greenhouse `?questions=true`, Ashby's job-posting
GraphQL, Lever's apply page) and stores `form` on the job: the fields, any writing prompts, optional
catch-all boxes, no-AI language, required exercises, whether a cover letter is accepted, and a
`verdict` (`ok` / `needs_input`). Rules: `src/shared/forms.ts`. `GET /api/prep/queue?limit=5` hands
the routine the top flagged jobs with description, form and company profile in one call;
`POST /api/jobs/<id>/form` rechecks one form.

## Application inbox (Gmail)

Applications use a dedicated Gmail address (`MAIL_ADDRESS`, rfoundoulis@gmail.com). The Worker reads
it through the Gmail API with plain rules. No LLM runs here.

| Email | What the Worker does |
|---|---|
| Rejection | Job → `rejected`, next step cleared, note added. No push. |
| "We received your application" | Job → `applied` if it wasn't yet. |
| Interview request | Job → `recruiter_screen` (if earlier), next step = "Reply to schedule…" with the Calendly/GoodTime/Ashby link, push notification, queued for Claude. |
| Assessment (HackerRank, CodeSignal, take-home…) | Job → `technical` (if earlier), next step with the link, push, queued for Claude. |
| Offer | Job → `offer`, push, queued for Claude. |
| Clear junk (job-alert digests, promotions with an unsubscribe header, no application named) | Labelled `Radar-Junk` and archived (or trashed with `MAIL_JUNK_ACTION=trash`). |
| Verification codes, personal mail | Left alone. |
| Anything job-related the rules can't settle (unknown company, several applications at one company, low confidence) | Stored with `review = pending` for Claude. |

Statuses only move forward, and only high-confidence emails matched to exactly one job change one.
Every processed message gets the Gmail label `Radar-Processed`. The app's **Inbox** tab lists what
was done and what needs a look; each job's sheet lists its emails.

**One-time setup** (about 10 minutes):
1. [Google Cloud console](https://console.cloud.google.com/) → new project "Job Radar" → APIs & Services →
   Library → enable **Gmail API**.
2. OAuth consent screen → External → app name "Job Radar", your email as support/developer contact →
   add yourself (the application Gmail) as a test user → then **Publish app** (status *In production*).
   Unpublished "Testing" apps get refresh tokens that expire after 7 days. Google will warn the app is
   unverified when you sign in; that's expected for a personal app.
3. Credentials → Create credentials → OAuth client ID → **Desktop app** → Download JSON.
4. `npm run gmail:auth -- ~/Downloads/client_secret_….json`, sign in as the application Gmail and allow
   access. The script stores `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET` and `GMAIL_REFRESH_TOKEN` as Worker
   secrets without printing them.
5. `npm run db:migrate:remote` (adds the `emails` table) and `npm run deploy`.

Scope is `gmail.modify`: read, label, archive and trash. The Worker never sends mail and can't
permanently delete anything.

**Claude review (optional).** Pending emails can be read by a Claude cloud routine ("Job Radar mail
review"). Set `MAIL_REVIEW_WEBHOOK_URL` (and `MAIL_REVIEW_WEBHOOK_TOKEN` if the trigger shows one) as
secrets. After a mail check finds pending emails the Worker calls it, at most once every 2 hours and
never in quiet hours. The Inbox tab also has an **Ask Claude to read these** button. The routine reads
`GET /api/emails?review=pending&body=1`, updates the job (`PATCH /api/jobs/:id`) and closes the email
(`PATCH /api/emails/:id {"review":"done","review_note":"…"}`).

API: `GET /api/emails` (`?review=pending|done|none`, `?job_id=`, `?kind=`, `?junk=1`, `?body=1`, `?limit=`),
`GET|PATCH /api/emails/:id` (`review`, `review_note`, `kind`, `job_id`), `POST /api/mail/check-now`,
`POST /api/mail/review-now`. `/api/summary` includes `mail` status.

## Study plans (interview prep)

The **Study** tab has one plan per company where I have an active application. When a job
reaches the trigger status (`STUDY_TRIGGER` in `wrangler.jsonc`: `applied`, the default, or
`interview` for recruiter screen and later), the company appears in `GET /api/study/due`. The
Claude prep routine researches interview questions people have reported (Glassdoor's public
pages, the company's own guides, LeetCode Discuss, Reddit, Blind, first-hand prep-site reports),
builds a plan for my hours, and saves it with `PUT /api/study/<Company>`. A push goes out
when it lands. Research is refreshed after 60 days, or with **Refresh research** in the tab,
which also wakes the routine through the same webhook as Prepare now (10-minute cooldown).

| Endpoint | Use |
|---|---|
| `GET /api/study` | The tab's list: roles, prep status, progress, next interview |
| `GET /api/study/due?limit=2` | Companies the routine should research next |
| `GET/PUT /api/study/<Company>` | One company's research and plan; PUT validates the shape in `src/worker/study.ts` |
| `PATCH /api/study/<Company>/items/<id>` `{"done":true}` | Check an item off (kept across refreshes when the id is reused) |
| `POST /api/study/<Company>/research` | Queue a refresh and wake the routine |

The routine's instructions are in the Job Application repo:
`.claude/skills/nyc-job-search/references/interview-research.md`.

## Using it from Claude (Phase 2)

Create an Access **service token** (Zero Trust → Access → Service Auth) and add it to the Access
policy. Claude can then call the API with the `CF-Access-Client-Id` / `CF-Access-Client-Secret`
headers, e.g. `GET /api/jobs?status=flagged` to find what to prepare and
`PATCH /api/jobs/:id {"status":"ready_to_submit","resume_file":"..."}` when it's done.

## Development

```bash
cp .dev.vars.example .dev.vars      # DEV_ALLOW_UNAUTH=true for local only
npm run db:migrate:local
npm run import:local                # optional: load ../Job Application data
npm run dev                         # http://127.0.0.1:8787
curl "http://127.0.0.1:8787/__scheduled?cron=*+*+*+*+*"   # run one cron tick
npm test && npm run typecheck
```

## Costs

Everything fits the Cloudflare free tier: 1,440 cron ticks/day (limit 100,000 requests), postings rewritten only when they change, a few hundred D1 rows written per
day, Access for one user, and Web Push (free). If boards grow large enough to hit the free plan's
CPU limit per invocation, the $5/month Workers Paid plan removes that limit without code changes.
