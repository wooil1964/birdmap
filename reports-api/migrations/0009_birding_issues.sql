-- Private publication ledger. Keep source links outside the public response and
-- avoid foreign keys that would block the existing report purge operation.
CREATE TABLE IF NOT EXISTS birding_issue_entries (
  site_id TEXT NOT NULL,
  species TEXT NOT NULL,
  report_id TEXT NOT NULL,
  observed_on TEXT NOT NULL,
  published_on TEXT NOT NULL,
  expires_on TEXT NOT NULL,
  region_order INTEGER NOT NULL,
  species_order INTEGER NOT NULL,
  PRIMARY KEY (site_id, species),
  UNIQUE (report_id, species)
);

CREATE INDEX IF NOT EXISTS birding_issue_expiry ON birding_issue_entries (expires_on);
CREATE INDEX IF NOT EXISTS birding_issue_day ON birding_issue_entries (published_on);
CREATE INDEX IF NOT EXISTS reports_birding_issue_candidates
  ON reports (observed_on DESC, id)
  WHERE status='approved' AND pending_public=0 AND site_id IS NOT NULL;
