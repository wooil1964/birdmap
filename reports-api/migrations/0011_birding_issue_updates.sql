-- Legacy entries keep their original card date and primary key.
ALTER TABLE birding_issue_entries ADD COLUMN issue_started_on TEXT;
CREATE INDEX birding_issue_observation_day ON birding_issue_entries (observed_on);

-- Reviewed leads are independent of official reports, sightings and statistics.
CREATE TABLE birding_issue_sources (
  id TEXT PRIMARY KEY NOT NULL,
  region TEXT NOT NULL,
  species TEXT NOT NULL,
  identification TEXT NOT NULL CHECK (identification IN ('confirmed', 'tentative', 'unidentified')),
  series_id TEXT,
  source TEXT NOT NULL,
  source_url TEXT NOT NULL,
  observed_on TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  reviewed_by TEXT NOT NULL,
  withdrawn_at TEXT,
  CHECK ((identification = 'unidentified') = (series_id IS NOT NULL))
);
CREATE INDEX birding_issue_source_day ON birding_issue_sources (observed_on) WHERE withdrawn_at IS NULL;

CREATE TABLE birding_issue_runs (
  id TEXT PRIMARY KEY NOT NULL,
  run_day TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'failed')),
  new_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  ended_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  active_keys TEXT,
  error_code TEXT
);
CREATE UNIQUE INDEX birding_issue_run_success ON birding_issue_runs (run_day) WHERE status = 'success';

-- Existing open maps fetch the issue list again when its publication revision changes.
CREATE TRIGGER birding_issue_run_published AFTER INSERT ON birding_issue_runs
WHEN NEW.status = 'success' AND NEW.new_count + NEW.updated_count + NEW.ended_count > 0
BEGIN
  UPDATE public_publication_state SET revision=revision+1 WHERE id=1;
END;

-- A withdrawal invalidates the current browser publication lease as well.
CREATE TRIGGER birding_issue_source_withdrawn AFTER UPDATE OF withdrawn_at ON birding_issue_sources
WHEN OLD.withdrawn_at IS NULL AND NEW.withdrawn_at IS NOT NULL
BEGIN
  UPDATE public_publication_state SET revision=revision+1 WHERE id=1;
END;
