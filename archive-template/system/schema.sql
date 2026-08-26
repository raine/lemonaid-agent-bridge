PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  applied_at TEXT NOT NULL
);
CREATE TABLE runs (
  id INTEGER PRIMARY KEY,
  run_key TEXT NOT NULL UNIQUE,
  source_system TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'failed')),
  portal_version TEXT,
  company_id TEXT,
  notes TEXT
);
CREATE TABLE fiscal_years (
  id INTEGER PRIMARY KEY,
  provider_record_id TEXT UNIQUE,
  label TEXT NOT NULL,
  starts_on TEXT NOT NULL,
  ends_on TEXT NOT NULL,
  locked INTEGER NOT NULL DEFAULT 0 CHECK (locked IN (0, 1)),
  source_url TEXT,
  captured_at TEXT NOT NULL,
  UNIQUE(starts_on, ends_on),
  CHECK (starts_on <= ends_on)
);
CREATE TABLE ledger_sync_authorizations (
  fiscal_year_id INTEGER PRIMARY KEY REFERENCES fiscal_years(id),
  source_system TEXT NOT NULL,
  contract_version INTEGER NOT NULL,
  authorized_at TEXT NOT NULL,
  evidence TEXT NOT NULL
);
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  account_number TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  account_type TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  source_url TEXT,
  captured_at TEXT NOT NULL
);
CREATE TABLE source_records (
  id INTEGER PRIMARY KEY,
  source_system TEXT NOT NULL,
  category TEXT NOT NULL,
  portal_record_id TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE(source_system, category, portal_record_id)
);
CREATE INDEX idx_source_records_category
  ON source_records(source_system, category);
CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY,
  byte_size INTEGER NOT NULL,
  media_type TEXT,
  magic_type TEXT,
  relative_path TEXT NOT NULL UNIQUE,
  first_seen_at TEXT NOT NULL
);
CREATE TABLE files (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  category TEXT NOT NULL,
  fiscal_year_id INTEGER REFERENCES fiscal_years(id),
  original_name TEXT NOT NULL,
  relative_path TEXT NOT NULL UNIQUE,
  source_url TEXT,
  downloaded_at TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  media_type TEXT,
  magic_type TEXT,
  immutable INTEGER NOT NULL DEFAULT 1 CHECK (immutable IN (0, 1))
);
CREATE INDEX idx_files_category ON files(category, fiscal_year_id);
CREATE TABLE file_blobs (
  file_id INTEGER PRIMARY KEY REFERENCES files(id),
  blob_sha256 TEXT NOT NULL REFERENCES blobs(sha256)
);
CREATE TABLE record_versions (
  id INTEGER PRIMARY KEY,
  source_record_id INTEGER NOT NULL REFERENCES source_records(id),
  run_id INTEGER NOT NULL REFERENCES runs(id),
  captured_at TEXT NOT NULL,
  list_metadata_json TEXT,
  detail_metadata_json TEXT,
  file_id INTEGER REFERENCES files(id),
  sanitized_source_path TEXT,
  canonical_sha256 TEXT,
  UNIQUE(source_record_id, run_id, captured_at)
);
CREATE INDEX idx_record_versions_record
  ON record_versions(source_record_id, captured_at);
CREATE INDEX idx_record_versions_canonical
  ON record_versions(source_record_id, canonical_sha256);
CREATE TABLE record_observations (
  id INTEGER PRIMARY KEY,
  source_record_id INTEGER NOT NULL REFERENCES source_records(id),
  record_version_id INTEGER NOT NULL REFERENCES record_versions(id),
  run_id INTEGER NOT NULL REFERENCES runs(id),
  observed_at TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'present' CHECK (state IN ('present', 'absent')),
  UNIQUE(source_record_id, run_id, observed_at)
);
CREATE INDEX idx_record_observations_record
  ON record_observations(source_record_id, observed_at);
CREATE TABLE inventory_snapshots (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  source_system TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  period_start TEXT,
  period_end TEXT,
  record_count INTEGER NOT NULL,
  truncated INTEGER NOT NULL CHECK (truncated IN (0, 1)),
  canonical_sha256 TEXT NOT NULL,
  raw_json_path TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  UNIQUE(run_id, source_system, scope_key, period_start, period_end)
);
CREATE INDEX idx_inventory_snapshots_scope
  ON inventory_snapshots(source_system, scope_key, captured_at);
CREATE TABLE sync_scopes (
  source_system TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  last_successful_run_id INTEGER REFERENCES runs(id),
  last_checked_at TEXT,
  source_state_hash TEXT,
  cursor_json TEXT,
  PRIMARY KEY(source_system, scope_key)
);
CREATE TABLE ledger_capture_segments (
  id INTEGER PRIMARY KEY,
  fiscal_year_id INTEGER NOT NULL REFERENCES fiscal_years(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  report_type TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('complete', 'empty', 'blocked')),
  source_url TEXT NOT NULL,
  raw_json_path TEXT,
  captured_at TEXT NOT NULL,
  UNIQUE(fiscal_year_id, account_id, period_start, period_end, report_type)
);
CREATE INDEX idx_segments_scope
  ON ledger_capture_segments(fiscal_year_id, account_id, period_start);
CREATE TABLE ledger_segment_rows (
  id INTEGER PRIMARY KEY,
  segment_id INTEGER NOT NULL REFERENCES ledger_capture_segments(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  row_type TEXT NOT NULL,
  document_type TEXT,
  voucher_number TEXT,
  transaction_date TEXT,
  description TEXT,
  vat_basis_points INTEGER,
  vat_code TEXT,
  debit_cents INTEGER,
  credit_cents INTEGER,
  balance_cents INTEGER,
  UNIQUE(segment_id, ordinal)
);
CREATE TABLE ledger_rows (
  id INTEGER PRIMARY KEY,
  fiscal_year_id INTEGER NOT NULL REFERENCES fiscal_years(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  ordinal INTEGER NOT NULL,
  row_type TEXT NOT NULL DEFAULT 'transaction',
  document_type TEXT,
  voucher_number TEXT,
  transaction_date TEXT,
  description TEXT,
  vat_basis_points INTEGER,
  vat_code TEXT,
  debit_cents INTEGER,
  credit_cents INTEGER,
  balance_cents INTEGER,
  source_url TEXT NOT NULL,
  raw_json_path TEXT,
  captured_at TEXT NOT NULL,
  UNIQUE(fiscal_year_id, account_id, ordinal)
);
CREATE INDEX idx_ledger_voucher
  ON ledger_rows(fiscal_year_id, voucher_number);
CREATE INDEX idx_ledger_date ON ledger_rows(transaction_date);
CREATE TABLE vouchers (
  id INTEGER PRIMARY KEY,
  fiscal_year_id INTEGER NOT NULL REFERENCES fiscal_years(id),
  voucher_number TEXT NOT NULL,
  voucher_date TEXT,
  description TEXT,
  source TEXT NOT NULL DEFAULT 'derived',
  UNIQUE(fiscal_year_id, voucher_number)
);
CREATE TABLE journal_lines (
  id INTEGER PRIMARY KEY,
  voucher_id INTEGER NOT NULL REFERENCES vouchers(id),
  ledger_row_id INTEGER NOT NULL UNIQUE REFERENCES ledger_rows(id),
  line_number INTEGER NOT NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  debit_cents INTEGER,
  credit_cents INTEGER,
  description TEXT,
  vat_basis_points INTEGER,
  vat_code TEXT,
  UNIQUE(voucher_id, line_number)
);
CREATE TABLE control_totals (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  section TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  measured_at TEXT NOT NULL,
  measurement_phase TEXT NOT NULL CHECK (measurement_phase IN ('start', 'end')),
  record_count INTEGER,
  amount_cents INTEGER,
  source_evidence TEXT,
  UNIQUE(run_id, section, scope_key, measurement_phase, measured_at)
);
CREATE TABLE validations (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  check_name TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pass', 'warning', 'fail')),
  details TEXT,
  checked_at TEXT NOT NULL
);
CREATE TABLE observations (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  area TEXT NOT NULL,
  fiscal_year_id INTEGER REFERENCES fiscal_years(id),
  kind TEXT NOT NULL,
  source_url TEXT,
  payload_json TEXT NOT NULL,
  raw_json_path TEXT,
  captured_at TEXT NOT NULL
);
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  section TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'running', 'exported', 'empty', 'unavailable', 'failed', 'requires_provider'
  )),
  positive_evidence TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  CHECK (status <> 'empty' OR positive_evidence IS NOT NULL),
  UNIQUE(run_id, section, scope_key)
);

CREATE VIEW derived_voucher_group_balances AS
SELECT
  v.id AS voucher_group_id,
  v.fiscal_year_id,
  fy.label AS fiscal_year,
  v.voucher_number,
  v.voucher_date,
  v.description,
  COUNT(jl.id) AS captured_line_count,
  SUM(COALESCE(jl.debit_cents, 0)) AS debit_cents,
  SUM(COALESCE(jl.credit_cents, 0)) AS credit_cents,
  SUM(COALESCE(jl.debit_cents, 0))
    - SUM(COALESCE(jl.credit_cents, 0)) AS difference_cents,
  CASE
    WHEN SUM(COALESCE(jl.debit_cents, 0))
       = SUM(COALESCE(jl.credit_cents, 0))
      THEN 'individually_balanced'
    ELSE 'individually_non_balancing'
  END AS group_state
FROM vouchers v
JOIN fiscal_years fy ON fy.id = v.fiscal_year_id
JOIN journal_lines jl ON jl.voucher_id = v.id
GROUP BY v.id;

INSERT INTO metadata(key, value) VALUES
  ('schema_version', '1'),
  ('archive_kind', 'provider-neutral-company-bookkeeping'),
  ('lemonaid_baseline_complete', '0'),
  ('lemonaid_authorize_new_ledger_years', '1');
INSERT INTO schema_migrations(version, name, applied_at)
VALUES (1, 'generic Lemonaid archive foundation', datetime('now'));

COMMIT;
PRAGMA foreign_key_check;
PRAGMA integrity_check;
