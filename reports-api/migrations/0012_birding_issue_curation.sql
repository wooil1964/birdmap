-- Additive only: the 0011 Worker keeps working on this schema (rollback notes in README.md).
-- A correction keeps its withdrawn original as history and names it once.
ALTER TABLE birding_issue_sources ADD COLUMN corrects_id TEXT;
ALTER TABLE birding_issue_sources ADD COLUMN scientific_name TEXT;
ALTER TABLE birding_issue_sources ADD COLUMN original_name TEXT;
ALTER TABLE birding_issue_sources ADD COLUMN issue_kind TEXT;
ALTER TABLE birding_issue_sources ADD COLUMN source_published_at TEXT;
ALTER TABLE birding_issue_sources ADD COLUMN source_updated_at TEXT;
-- One external record (for example "inaturalist:123") across its identification versions.
ALTER TABLE birding_issue_sources ADD COLUMN external_id TEXT;
CREATE INDEX birding_issue_source_external ON birding_issue_sources (external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX birding_issue_source_correction ON birding_issue_sources (corrects_id) WHERE corrects_id IS NOT NULL;

-- Issue kind decides how long an observation keeps its card open. NULL keeps the 0011 rule.
ALTER TABLE birding_issue_entries ADD COLUMN issue_kind TEXT;

-- A published slot (site, species, day) whose source was withdrawn or no longer
-- qualifies can be taken over by a correction. Each takeover is kept here.
CREATE TABLE birding_issue_entry_changes (
  site_id TEXT NOT NULL,
  species TEXT NOT NULL,
  observed_on TEXT NOT NULL,
  from_report_id TEXT NOT NULL,
  to_report_id TEXT NOT NULL,
  changed_on TEXT NOT NULL,
  run_id TEXT NOT NULL,
  PRIMARY KEY (site_id, species, observed_on, to_report_id)
);

ALTER TABLE birding_issue_runs ADD COLUMN started_at TEXT;
ALTER TABLE birding_issue_runs ADD COLUMN candidate_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE birding_issue_runs ADD COLUMN duplicate_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE birding_issue_runs ADD COLUMN corrected_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE birding_issue_runs ADD COLUMN source_results TEXT;
