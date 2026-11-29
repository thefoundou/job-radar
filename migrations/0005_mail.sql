-- Job-application inbox (Gmail API). One row per email the Worker has looked at: what the
-- rules decided it was, which job it matched, what the Worker did, and whether Claude (or Ryan)
-- still needs to read it. Bodies are kept only while a review is pending and for 30 days.
CREATE TABLE emails (
  id            TEXT PRIMARY KEY,           -- Gmail message id
  thread_id     TEXT NOT NULL,
  received_at   TEXT NOT NULL,              -- ISO time from Gmail internalDate
  from_addr     TEXT NOT NULL DEFAULT '',
  from_name     TEXT NOT NULL DEFAULT '',
  subject       TEXT NOT NULL DEFAULT '',
  snippet       TEXT NOT NULL DEFAULT '',
  body          TEXT NOT NULL DEFAULT '',   -- plain text, truncated
  kind          TEXT NOT NULL,              -- rejection | received | interview | assessment | offer | next_steps | verification | junk | other
  confidence    TEXT NOT NULL DEFAULT 'low',-- high | low
  signals       TEXT NOT NULL DEFAULT '[]', -- JSON: phrases that drove the classification
  links         TEXT NOT NULL DEFAULT '[]', -- JSON: scheduling / assessment links found
  company       TEXT,                       -- company the rules matched, if any
  job_id        TEXT,                       -- job the rules matched, if exactly one
  action        TEXT NOT NULL DEFAULT '',   -- what the Worker did, human-readable
  review        TEXT NOT NULL DEFAULT 'none' CHECK (review IN ('none', 'pending', 'done')),
  review_reason TEXT NOT NULL DEFAULT '',
  review_note   TEXT NOT NULL DEFAULT '',   -- what Claude/Ryan concluded
  created_at    TEXT NOT NULL
);
CREATE INDEX emails_review ON emails (review, received_at DESC);
CREATE INDEX emails_job ON emails (job_id, received_at DESC);
CREATE INDEX emails_received ON emails (received_at DESC);
