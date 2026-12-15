-- Wider search: a few hundred boards (startups found in Hacker News "Who is hiring?" threads and a
-- researched list of NYC / US-remote companies) on a schedule that fits the Workers free plan.
-- Boards with matching postings are rescanned about hourly, quiet ones every few hours, failing
-- ones back off, and a board that answers 404 for two days is switched off.
ALTER TABLE boards ADD COLUMN source TEXT NOT NULL DEFAULT 'watchlist';  -- watchlist | research | hn | manual
ALTER TABLE boards ADD COLUMN added_at TEXT;
ALTER TABLE boards ADD COLUMN next_scan_at TEXT NOT NULL DEFAULT '';      -- ISO time the board is next due ('' = now)
ALTER TABLE boards ADD COLUMN last_matched INTEGER;                       -- postings that passed the filter last scan
ALTER TABLE boards ADD COLUMN fail_count INTEGER NOT NULL DEFAULT 0;      -- consecutive failed scans
ALTER TABLE boards ADD COLUMN note TEXT;                                  -- why it was added, or switched off
CREATE INDEX boards_due ON boards (enabled, next_scan_at);
CREATE INDEX boards_company ON boards (company);

-- Signature of what the board showed for a posting (src/shared/boards.ts postingSig): an unchanged
-- posting is not re-processed or rescored on the next scan.
ALTER TABLE jobs ADD COLUMN sig TEXT;
-- Greenhouse postings still waiting for their description (the backfill reads only these rows).
CREATE INDEX jobs_backfill ON jobs (first_seen) WHERE description = '' AND closed = 0;

-- Scan totals per day, kept as the scans happen. With a few thousand board scans a day, the app's
-- summary would otherwise read the whole scan log on every open.
CREATE TABLE scan_days (
  day       TEXT PRIMARY KEY,               -- YYYY-MM-DD (local)
  boards    INTEGER NOT NULL DEFAULT 0,     -- board scans run
  ok        INTEGER NOT NULL DEFAULT 0,
  new_count INTEGER NOT NULL DEFAULT 0,
  last_ran  TEXT
);
INSERT INTO scan_days (day, boards, ok, new_count, last_ran)
  SELECT day, COUNT(*), SUM(ok), SUM(new_count), MAX(ran_at) FROM scans GROUP BY day;
