-- Job boards to scan. Edit rows to add/remove companies (or use the seed in 0002).
CREATE TABLE boards (
  slug        TEXT NOT NULL,
  ats         TEXT NOT NULL CHECK (ats IN ('greenhouse', 'ashby', 'lever')),
  company     TEXT NOT NULL,
  startup     INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  last_scanned_at TEXT,
  last_error  TEXT,
  last_count  INTEGER,
  PRIMARY KEY (ats, slug)
);

-- Every posting that passed the title/location filter, plus its tracker state.
CREATE TABLE jobs (
  id            TEXT PRIMARY KEY,          -- e.g. gh:stripe:123
  company       TEXT NOT NULL,
  title         TEXT NOT NULL,
  location      TEXT NOT NULL DEFAULT '',
  url           TEXT NOT NULL,
  comp_text     TEXT NOT NULL DEFAULT '',
  comp_min      INTEGER,
  comp_max      INTEGER,
  description   TEXT NOT NULL DEFAULT '',  -- plain text, truncated
  posted_at     TEXT,
  first_seen    TEXT NOT NULL,             -- YYYY-MM-DD (local)
  last_seen     TEXT NOT NULL,
  closed        INTEGER NOT NULL DEFAULT 0,
  score         INTEGER NOT NULL DEFAULT 0,
  score_reasons TEXT NOT NULL DEFAULT '[]',-- JSON array of strings
  status        TEXT NOT NULL DEFAULT 'new',
  notes         TEXT NOT NULL DEFAULT '',
  next_step     TEXT NOT NULL DEFAULT '',
  applied_on    TEXT,
  interview_at  TEXT,
  resume_file   TEXT NOT NULL DEFAULT '',
  cover_letter_file TEXT NOT NULL DEFAULT '',
  updated_at    TEXT NOT NULL
);
CREATE INDEX jobs_status ON jobs (status, score DESC);
CREATE INDEX jobs_first_seen ON jobs (first_seen);

-- One row per board scan.
CREATE TABLE scans (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ran_at    TEXT NOT NULL,
  day       TEXT NOT NULL,                 -- YYYY-MM-DD (local)
  board     TEXT NOT NULL,
  ok        INTEGER NOT NULL,
  error     TEXT,
  total     INTEGER NOT NULL DEFAULT 0,    -- postings on the board
  matched   INTEGER NOT NULL DEFAULT 0,    -- passed the filter
  new_count INTEGER NOT NULL DEFAULT 0     -- first seen in this scan
);
CREATE INDEX scans_day ON scans (day);

CREATE TABLE push_subscriptions (
  endpoint   TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

-- Small key/value state (e.g. last notification day).
CREATE TABLE state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
