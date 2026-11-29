-- Interview prep: per-company research on reported interview questions (Glassdoor, LeetCode
-- Discuss, Reddit, Blind, prep sites) plus a study plan built from it. Claude's prep routine
-- writes both; the app's Study tab shows them and keeps Ryan's check-offs.
CREATE TABLE interview_prep (
  company       TEXT PRIMARY KEY,               -- matches jobs.company exactly
  status        TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'ready')),
  requested_at  TEXT,                           -- last time research was asked for
  researched_at TEXT,                           -- last time Claude saved results
  glassdoor     INTEGER NOT NULL DEFAULT 0,     -- 1 once Glassdoor's reports were read
  intel         TEXT NOT NULL DEFAULT '{}',     -- JSON, see src/worker/study.ts
  plan          TEXT NOT NULL DEFAULT '{}',     -- JSON, see src/worker/study.ts
  updated_at    TEXT NOT NULL
);

-- Check-offs survive a plan refresh as long as the item id is kept.
CREATE TABLE study_progress (
  company  TEXT NOT NULL,
  item_id  TEXT NOT NULL,
  done_at  TEXT NOT NULL,
  PRIMARY KEY (company, item_id)
);
