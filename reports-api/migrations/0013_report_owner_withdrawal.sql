-- Only new submissions can establish ownership. The receipt ID is public.
CREATE TABLE report_owner_proofs (
  report_id TEXT NOT NULL PRIMARY KEY REFERENCES reports(id) ON DELETE CASCADE,
  proof_hash TEXT NOT NULL CHECK(length(proof_hash)=64 AND proof_hash NOT GLOB '*[^0-9a-f]*')
);
-- Preserve the old review state without storing identity, species or coordinates.
-- dedupe_hash keeps the original duplicate key: a withdrawn report releases it so
-- the reporter can submit a corrected report, and an admin restore takes it back if free.
CREATE TABLE report_owner_withdrawals (
  report_id TEXT NOT NULL PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  previous_status TEXT NOT NULL CHECK(previous_status IN ('pending','approved','rejected')),
  withdrawn_at TEXT NOT NULL,
  dedupe_hash TEXT NOT NULL
);
CREATE TABLE report_owner_restorations (
  report_id TEXT NOT NULL PRIMARY KEY REFERENCES report_owner_withdrawals(report_id),
  request_id TEXT NOT NULL UNIQUE,
  restored_at TEXT NOT NULL
);
CREATE TRIGGER report_owner_withdrawal_no_update BEFORE UPDATE ON report_owner_withdrawals
BEGIN SELECT RAISE(ABORT,'withdrawal_audit_immutable'); END;
CREATE TRIGGER report_owner_withdrawal_no_delete BEFORE DELETE ON report_owner_withdrawals
BEGIN SELECT RAISE(ABORT,'withdrawal_audit_immutable'); END;
CREATE TRIGGER report_owner_restoration_no_update BEFORE UPDATE ON report_owner_restorations
BEGIN SELECT RAISE(ABORT,'withdrawal_audit_immutable'); END;
CREATE TRIGGER report_owner_restoration_no_delete BEFORE DELETE ON report_owner_restorations
BEGIN SELECT RAISE(ABORT,'withdrawal_audit_immutable'); END;
CREATE TRIGGER report_owner_keep_withdrawn BEFORE UPDATE ON reports
WHEN (NEW.status<>'rejected' OR NEW.pending_public<>0)
 AND EXISTS (SELECT 1 FROM report_owner_withdrawals w WHERE w.report_id=OLD.id)
 AND NOT EXISTS (SELECT 1 FROM report_owner_restorations r WHERE r.report_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'report_owner_withdrawn'); END;
CREATE TRIGGER report_owner_no_new_link BEFORE UPDATE OF spot_key ON reports
WHEN NEW.spot_key IS NOT OLD.spot_key
 AND EXISTS (SELECT 1 FROM report_owner_withdrawals w WHERE w.report_id=NEW.spot_key)
 AND NOT EXISTS (SELECT 1 FROM report_owner_restorations r WHERE r.report_id=NEW.spot_key)
BEGIN SELECT RAISE(ABORT,'report_owner_withdrawn'); END;
