.bail on
PRAGMA foreign_keys = ON;

CREATE TEMP TABLE integrity_results (
  check_name TEXT PRIMARY KEY,
  failure_count INTEGER NOT NULL,
  enforced INTEGER NOT NULL CHECK (enforced IN (0, 1))
);
INSERT INTO integrity_results VALUES
  ('sqlite_integrity_errors',
   (SELECT COUNT(*) FROM pragma_integrity_check WHERE integrity_check <> 'ok'), 1),
  ('foreign_key_violations',
   (SELECT COUNT(*) FROM pragma_foreign_key_check), 1),
  ('running_runs',
   (SELECT COUNT(*) FROM runs WHERE status = 'running'), 1),
  ('failed_validations',
   (SELECT COUNT(*) FROM validations WHERE status = 'fail'), 1),
  ('truncated_complete_inventories',
   (SELECT COUNT(*) FROM inventory_snapshots i JOIN runs r ON r.id = i.run_id
    WHERE r.status = 'complete' AND i.truncated = 1), 1),
  ('files_without_blobs',
   (SELECT COUNT(*) FROM files f LEFT JOIN file_blobs b ON b.file_id = f.id
    WHERE b.file_id IS NULL), 1),
  ('file_blob_mismatches',
   (SELECT COUNT(*) FROM files f JOIN file_blobs fb ON fb.file_id = f.id
    JOIN blobs b ON b.sha256 = fb.blob_sha256
    WHERE f.sha256 <> b.sha256 OR f.byte_size <> b.byte_size), 1),
  ('versions_without_observations',
   (SELECT COUNT(*) FROM record_versions v
    LEFT JOIN record_observations o ON o.record_version_id = v.id
    WHERE o.id IS NULL), 1),
  ('observation_provenance_mismatches',
   (SELECT COUNT(*) FROM record_observations o
    JOIN record_versions v ON v.id = o.record_version_id
    WHERE o.source_record_id <> v.source_record_id OR o.observed_at < v.captured_at), 1),
  ('complete_segments_without_rows',
   (SELECT COUNT(*) FROM (
      SELECT s.id FROM ledger_capture_segments s
      LEFT JOIN ledger_segment_rows r ON r.segment_id = s.id
      WHERE s.state = 'complete'
      GROUP BY s.id HAVING COUNT(r.id) = 0
    )), 1),
  ('unauthorized_ledger_segments',
   (SELECT COUNT(*) FROM ledger_capture_segments s
    LEFT JOIN ledger_sync_authorizations a ON a.fiscal_year_id = s.fiscal_year_id
    WHERE a.fiscal_year_id IS NULL), 1),
  ('vouchers_without_journal_lines',
   (SELECT COUNT(*) FROM vouchers v
    LEFT JOIN journal_lines jl ON jl.voucher_id = v.id
    WHERE jl.id IS NULL), 1),
  ('individually_non_balancing_groups_advisory',
   (SELECT COUNT(*) FROM derived_voucher_group_balances
    WHERE group_state = 'individually_non_balancing'), 0);

SELECT check_name, failure_count FROM integrity_results ORDER BY rowid;
CREATE TEMP TABLE integrity_gate (
  check_name TEXT PRIMARY KEY,
  failure_count INTEGER NOT NULL CHECK (failure_count = 0)
);
INSERT INTO integrity_gate
SELECT check_name, failure_count FROM integrity_results WHERE enforced = 1;
