-- Manual rollback of migrations/0012_birding_issue_curation.sql (not applied by wrangler).
-- Normally NOT needed: 0012 is additive and the 0011 Worker runs on it unchanged.
-- Use only after rolling the Worker back to 0011, after D1 Time Travel bookmark and export.
-- Discovered rows (source='inaturalist') stay but the 0011 reader rejects that source.
-- Correction links, takeover history and run details are lost: export them first.
DROP INDEX birding_issue_source_correction;
DROP INDEX birding_issue_source_external;
DROP TABLE birding_issue_entry_changes;
ALTER TABLE birding_issue_sources DROP COLUMN corrects_id;
ALTER TABLE birding_issue_sources DROP COLUMN scientific_name;
ALTER TABLE birding_issue_sources DROP COLUMN original_name;
ALTER TABLE birding_issue_sources DROP COLUMN issue_kind;
ALTER TABLE birding_issue_sources DROP COLUMN source_published_at;
ALTER TABLE birding_issue_sources DROP COLUMN source_updated_at;
ALTER TABLE birding_issue_sources DROP COLUMN external_id;
ALTER TABLE birding_issue_entries DROP COLUMN issue_kind;
ALTER TABLE birding_issue_runs DROP COLUMN started_at;
ALTER TABLE birding_issue_runs DROP COLUMN candidate_count;
ALTER TABLE birding_issue_runs DROP COLUMN duplicate_count;
ALTER TABLE birding_issue_runs DROP COLUMN corrected_count;
ALTER TABLE birding_issue_runs DROP COLUMN source_results;
