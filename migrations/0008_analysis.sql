-- Score breakdown, pros and cons (src/shared/score.ts Analysis). analysis_v below
-- ANALYSIS_VERSION means the row is re-analyzed by the cron (a few hundred rows a tick).
ALTER TABLE jobs ADD COLUMN analysis TEXT NOT NULL DEFAULT '';
ALTER TABLE jobs ADD COLUMN analysis_v INTEGER NOT NULL DEFAULT 0;
CREATE INDEX jobs_analysis_v ON jobs (analysis_v);
-- "Hide companies I've applied to" looks jobs up by company and status.
CREATE INDEX jobs_company_status ON jobs (company, status);
