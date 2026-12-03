-- Manual rollback of migrations/0013_report_owner_withdrawal.sql (not applied by wrangler).
-- Normally NOT needed: set REPORTS_OWNER_WITHDRAWAL=false on both Workers instead. The flag-off
-- Workers ignore these tables, and the triggers below keep withdrawn reports off the map.
-- Use only after rolling both Workers back to a build without 0013, after a D1 Time Travel
-- bookmark and an export of report_owner_proofs, report_owner_withdrawals and report_owner_restorations.
-- Withdrawn reports stay rejected. Their duplicate key stays 'withdrawn:<id>' (the original key
-- is only in the exported ledger), so a later identical report is still accepted.
-- Without the triggers an admin could re-approve a withdrawn report: check the export first.
DROP TRIGGER report_owner_no_new_link;
DROP TRIGGER report_owner_keep_withdrawn;
DROP TRIGGER report_owner_restoration_no_delete;
DROP TRIGGER report_owner_restoration_no_update;
DROP TRIGGER report_owner_withdrawal_no_delete;
DROP TRIGGER report_owner_withdrawal_no_update;
DROP TABLE report_owner_restorations;
DROP TABLE report_owner_withdrawals;
DROP TABLE report_owner_proofs;
