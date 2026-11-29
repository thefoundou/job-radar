-- Application-form check (src/shared/forms.ts): the form's questions and the "own words" verdict,
-- filled when a job is flagged so Claude's prep routine doesn't fetch forms itself.
ALTER TABLE jobs ADD COLUMN form TEXT;              -- JSON FormCheck, or {"error": "..."}
ALTER TABLE jobs ADD COLUMN form_checked_at TEXT;
