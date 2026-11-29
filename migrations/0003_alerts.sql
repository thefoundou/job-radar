-- When a strong-match push alert covered this job. Existing jobs are marked as already
-- alerted so turning the feature on doesn't send one alert for the whole backlog.
ALTER TABLE jobs ADD COLUMN alerted_at TEXT;
UPDATE jobs SET alerted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');
