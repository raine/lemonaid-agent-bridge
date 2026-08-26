.bail on
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TEMP TABLE sync_assertions (
  value INTEGER NOT NULL CHECK (value = 0)
);

CREATE TEMP TABLE sync_files (
  name TEXT PRIMARY KEY,
  body TEXT
);
INSERT INTO sync_files VALUES
  ('manifest', CAST(readfile(@run_path || '/manifest.json') AS TEXT)),
  ('records', CAST(readfile(@run_path || '/derived/records.json') AS TEXT)),
  ('files', CAST(readfile(@run_path || '/derived/files.json') AS TEXT)),
  ('ledger', CAST(readfile(@run_path || '/derived/ledger.json') AS TEXT)),
  ('controls', CAST(readfile(@run_path || '/derived/controls.json') AS TEXT));

INSERT INTO sync_assertions
SELECT COUNT(*) FROM sync_files WHERE body IS NULL OR json_valid(body) = 0;
DELETE FROM sync_assertions;

INSERT INTO sync_assertions
SELECT 5 - COUNT(*) FROM sync_files;
DELETE FROM sync_assertions;

CREATE TEMP TABLE sync_context AS
SELECT
  json_extract(body, '$.run.runKey') AS run_key,
  json_extract(body, '$.run.startedAt') AS started_at,
  json_extract(body, '$.run.completedAt') AS completed_at,
  json_extract(body, '$.run.portalVersion') AS portal_version,
  json_extract(body, '$.run.companyId') AS company_id,
  json_extract(body, '$.run.notes') AS notes
FROM sync_files
WHERE name = 'controls';

INSERT INTO sync_assertions
SELECT COUNT(*)
FROM sync_context
WHERE run_key IS NULL
   OR started_at IS NULL
   OR completed_at IS NULL
   OR company_id IS NULL;
DELETE FROM sync_assertions;

INSERT INTO sync_assertions
SELECT 1 - COUNT(*)
FROM sync_files, sync_context
WHERE sync_files.name = 'manifest'
  AND json_extract(sync_files.body, '$.runId') = sync_context.run_key
  AND json_extract(sync_files.body, '$.companyBusinessId') = sync_context.company_id;
DELETE FROM sync_assertions;

INSERT INTO sync_assertions
SELECT 1 - COUNT(*)
FROM metadata, sync_context
WHERE metadata.key = 'company_business_id'
  AND metadata.value = sync_context.company_id;
DELETE FROM sync_assertions;

INSERT INTO sync_assertions
SELECT COUNT(*)
FROM runs
WHERE run_key = (SELECT run_key FROM sync_context);
DELETE FROM sync_assertions;

WITH expected AS (
  SELECT json_extract(body, '$.counts.records') AS count
  FROM sync_files WHERE name = 'controls'
), actual AS (
  SELECT COUNT(*) AS count
  FROM sync_files, json_each(sync_files.body, '$.records')
  WHERE sync_files.name = 'records'
)
INSERT INTO sync_assertions
SELECT expected.count - actual.count FROM expected, actual;
DELETE FROM sync_assertions;

WITH expected AS (
  SELECT json_extract(body, '$.counts.files') AS count
  FROM sync_files WHERE name = 'controls'
), actual AS (
  SELECT COUNT(*) AS count
  FROM sync_files, json_each(sync_files.body, '$.files')
  WHERE sync_files.name = 'files'
)
INSERT INTO sync_assertions
SELECT expected.count - actual.count FROM expected, actual;
DELETE FROM sync_assertions;

WITH expected AS (
  SELECT json_extract(body, '$.counts.ledgerRows') AS count
  FROM sync_files WHERE name = 'controls'
), actual AS (
  SELECT COUNT(*) AS count
  FROM sync_files, json_each(sync_files.body, '$.rows')
  WHERE sync_files.name = 'ledger'
)
INSERT INTO sync_assertions
SELECT expected.count - actual.count FROM expected, actual;
DELETE FROM sync_assertions;

WITH expected AS (
  SELECT json_extract(body, '$.counts.segments') AS count
  FROM sync_files WHERE name = 'controls'
), actual AS (
  SELECT COUNT(*) AS count
  FROM sync_files, json_each(sync_files.body, '$.segments')
  WHERE sync_files.name = 'ledger'
)
INSERT INTO sync_assertions
SELECT expected.count - actual.count FROM expected, actual;
DELETE FROM sync_assertions;

INSERT INTO runs (
  started_at,
  status,
  portal_version,
  company_id,
  notes,
  run_key,
  source_system
)
SELECT started_at, 'running', portal_version, company_id, notes, run_key, 'Lemonaid'
FROM sync_context;

ALTER TABLE sync_context ADD COLUMN run_id INTEGER;
UPDATE sync_context SET run_id = last_insert_rowid();

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.fiscalYears')
  WHERE sync_files.name = 'controls'
)
INSERT INTO sync_assertions
SELECT COUNT(*)
FROM items
JOIN fiscal_years fy
  ON fy.provider_record_id = json_extract(items.value, '$.providerId')
WHERE fy.label <> json_extract(items.value, '$.label')
   OR fy.starts_on <> json_extract(items.value, '$.startsOn')
   OR fy.ends_on <> json_extract(items.value, '$.endsOn');
DELETE FROM sync_assertions;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.fiscalYears')
  WHERE sync_files.name = 'controls'
)
INSERT INTO sync_assertions
SELECT COUNT(*)
FROM items
JOIN fiscal_years fy
  ON fy.provider_record_id <> json_extract(items.value, '$.providerId')
 AND fy.starts_on <= json_extract(items.value, '$.endsOn')
 AND fy.ends_on >= json_extract(items.value, '$.startsOn');
DELETE FROM sync_assertions;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.fiscalYears')
  WHERE sync_files.name = 'controls'
)
INSERT INTO fiscal_years (
  provider_record_id, label, starts_on, ends_on, locked, source_url, captured_at
)
SELECT
  json_extract(value, '$.providerId'),
  json_extract(value, '$.label'),
  json_extract(value, '$.startsOn'),
  json_extract(value, '$.endsOn'),
  json_extract(value, '$.locked'),
  'https://lemonaid.lemontree.fi',
  (SELECT completed_at FROM sync_context)
FROM items
WHERE 1
ON CONFLICT(provider_record_id) DO UPDATE SET
  locked = excluded.locked,
  captured_at = excluded.captured_at;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.fiscalYears')
  WHERE sync_files.name = 'controls'
)
INSERT OR IGNORE INTO ledger_sync_authorizations (
  fiscal_year_id, source_system, contract_version, authorized_at, evidence
)
SELECT
  fy.id, 'Lemonaid', 2, (SELECT completed_at FROM sync_context),
  json_extract(items.value, '$.evidencePath')
FROM items
JOIN fiscal_years fy
  ON fy.provider_record_id = json_extract(items.value, '$.providerId')
WHERE json_extract(items.value, '$.authorizeLedger') = 1;

INSERT INTO metadata(key, value)
SELECT 'lemonaid_baseline_complete', '1'
FROM sync_files
WHERE name = 'controls'
  AND json_extract(body, '$.baselineComplete') = 1
ON CONFLICT(key) DO UPDATE SET value = excluded.value;

CREATE TEMP TABLE sync_ledger_year AS
SELECT fy.id AS fiscal_year_id
FROM sync_files
JOIN fiscal_years fy
  ON fy.provider_record_id = json_extract(sync_files.body, '$.fiscalYearProviderId')
JOIN ledger_sync_authorizations a
  ON a.fiscal_year_id = fy.id
 AND a.source_system = 'Lemonaid'
 AND a.contract_version = 2
WHERE sync_files.name = 'ledger'
  AND json_extract(sync_files.body, '$.fiscalYearProviderId') IS NOT NULL;

INSERT INTO sync_assertions
SELECT CASE
  WHEN (SELECT json_extract(body, '$.fiscalYearProviderId') FROM sync_files WHERE name = 'ledger') IS NULL
    THEN (SELECT COUNT(*) FROM sync_ledger_year)
  ELSE 1 - (SELECT COUNT(*) FROM sync_ledger_year)
END;
DELETE FROM sync_assertions;

INSERT INTO sync_assertions
SELECT CASE WHEN
  EXISTS(
    SELECT 1 FROM ledger_rows
    WHERE fiscal_year_id IN (SELECT fiscal_year_id FROM sync_ledger_year)
  )
  AND (
    SELECT json_array_length(body, '$.rows')
    FROM sync_files WHERE name = 'ledger'
  ) = 0
THEN 1 ELSE 0 END;
DELETE FROM sync_assertions;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.files')
  WHERE sync_files.name = 'files'
)
INSERT OR IGNORE INTO blobs (
  sha256,
  byte_size,
  media_type,
  magic_type,
  relative_path,
  first_seen_at
)
SELECT
  json_extract(value, '$.sha256'),
  json_extract(value, '$.byteSize'),
  json_extract(value, '$.mediaType'),
  json_extract(value, '$.magicType'),
  json_extract(value, '$.blobRelativePath'),
  json_extract(value, '$.downloadedAt')
FROM items;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.files')
  WHERE sync_files.name = 'files'
)
INSERT OR IGNORE INTO files (
  run_id,
  category,
  fiscal_year_id,
  original_name,
  relative_path,
  source_url,
  downloaded_at,
  byte_size,
  sha256,
  media_type,
  magic_type,
  immutable
)
SELECT
  (SELECT run_id FROM sync_context),
  json_extract(value, '$.category'),
  (SELECT id FROM fiscal_years
   WHERE provider_record_id = json_extract(value, '$.fiscalYearProviderId')),
  json_extract(value, '$.originalName'),
  json_extract(value, '$.relativePath'),
  json_extract(value, '$.sourceUrl'),
  json_extract(value, '$.downloadedAt'),
  json_extract(value, '$.byteSize'),
  json_extract(value, '$.sha256'),
  json_extract(value, '$.mediaType'),
  json_extract(value, '$.magicType'),
  1
FROM items;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.files')
  WHERE sync_files.name = 'files'
)
INSERT OR IGNORE INTO file_blobs (file_id, blob_sha256)
SELECT f.id, json_extract(items.value, '$.sha256')
FROM items
JOIN files f
  ON f.relative_path = json_extract(items.value, '$.relativePath');

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.records')
  WHERE sync_files.name = 'records'
)
INSERT INTO source_records (
  source_system,
  category,
  portal_record_id,
  first_seen_at,
  last_seen_at
)
SELECT
  json_extract(value, '$.sourceSystem'),
  json_extract(value, '$.category'),
  json_extract(value, '$.portalRecordId'),
  json_extract(value, '$.observedAt'),
  json_extract(value, '$.observedAt')
FROM items
WHERE 1
ON CONFLICT(source_system, category, portal_record_id) DO UPDATE SET
  last_seen_at = excluded.last_seen_at;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.records')
  WHERE sync_files.name = 'records'
), resolved AS (
  SELECT sr.id AS source_record_id, items.value
  FROM items
  JOIN source_records sr
    ON sr.source_system = json_extract(items.value, '$.sourceSystem')
   AND sr.category = json_extract(items.value, '$.category')
   AND sr.portal_record_id = json_extract(items.value, '$.portalRecordId')
  WHERE json_extract(items.value, '$.changed') = 1
)
INSERT INTO record_versions (
  source_record_id,
  run_id,
  captured_at,
  list_metadata_json,
  detail_metadata_json,
  file_id,
  sanitized_source_path,
  canonical_sha256
)
SELECT
  resolved.source_record_id,
  (SELECT run_id FROM sync_context),
  json_extract(resolved.value, '$.observedAt'),
  json_extract(resolved.value, '$.listMetadata'),
  json_extract(resolved.value, '$.detailMetadata'),
  (
    SELECT MIN(f.id)
    FROM files f
    WHERE f.sha256 = json_extract(resolved.value, '$.fileSha256')
  ),
  json_extract(resolved.value, '$.sanitizedSourcePath'),
  json_extract(resolved.value, '$.canonicalSha256')
FROM resolved;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.records')
  WHERE sync_files.name = 'records'
), resolved AS (
  SELECT sr.id AS source_record_id, items.value
  FROM items
  JOIN source_records sr
    ON sr.source_system = json_extract(items.value, '$.sourceSystem')
   AND sr.category = json_extract(items.value, '$.category')
   AND sr.portal_record_id = json_extract(items.value, '$.portalRecordId')
)
INSERT INTO record_observations (
  source_record_id,
  record_version_id,
  run_id,
  observed_at,
  state
)
SELECT
  resolved.source_record_id,
  (
    SELECT rv.id
    FROM record_versions rv
    WHERE rv.source_record_id = resolved.source_record_id
    ORDER BY rv.captured_at DESC, rv.id DESC
    LIMIT 1
  ),
  (SELECT run_id FROM sync_context),
  json_extract(resolved.value, '$.observedAt'),
  COALESCE(json_extract(resolved.value, '$.state'), 'present')
FROM resolved;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.inventories')
  WHERE sync_files.name = 'controls'
)
INSERT INTO inventory_snapshots (
  run_id,
  source_system,
  scope_key,
  period_start,
  period_end,
  record_count,
  truncated,
  canonical_sha256,
  raw_json_path,
  captured_at
)
SELECT
  (SELECT run_id FROM sync_context),
  'Lemonaid',
  json_extract(value, '$.key'),
  json_extract(value, '$.periodStart'),
  json_extract(value, '$.periodEnd'),
  json_extract(value, '$.recordCount'),
  json_extract(value, '$.truncated'),
  json_extract(value, '$.canonicalSha256'),
  json_extract(value, '$.evidencePath'),
  json_extract(value, '$.capturedAt')
FROM items;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.inventories')
  WHERE sync_files.name = 'controls'
)
INSERT INTO tasks (
  run_id,
  section,
  scope_key,
  status,
  positive_evidence,
  attempt_count,
  started_at,
  updated_at,
  completed_at
)
SELECT
  (SELECT run_id FROM sync_context),
  CASE
    WHEN instr(json_extract(value, '$.key'), ':') > 0
      THEN substr(json_extract(value, '$.key'), 1,
        instr(json_extract(value, '$.key'), ':') - 1)
    ELSE json_extract(value, '$.key')
  END,
  json_extract(value, '$.key'),
  CASE WHEN json_extract(value, '$.recordCount') = 0
    THEN 'empty' ELSE 'exported' END,
  json_extract(value, '$.evidencePath'),
  1,
  (SELECT started_at FROM sync_context),
  (SELECT completed_at FROM sync_context),
  (SELECT completed_at FROM sync_context)
FROM items;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.controlTotals')
  WHERE sync_files.name = 'controls'
)
INSERT INTO control_totals (
  run_id,
  section,
  scope_key,
  measured_at,
  measurement_phase,
  record_count,
  amount_cents,
  source_evidence
)
SELECT
  (SELECT run_id FROM sync_context),
  json_extract(value, '$.section'),
  json_extract(value, '$.scopeKey'),
  json_extract(value, '$.measuredAt'),
  json_extract(value, '$.measurementPhase'),
  json_extract(value, '$.recordCount'),
  json_extract(value, '$.amountCents'),
  json_extract(value, '$.sourceEvidence')
FROM items;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.validations')
  WHERE sync_files.name = 'controls'
)
INSERT INTO validations (
  run_id, check_name, scope, status, details, checked_at
)
SELECT
  (SELECT run_id FROM sync_context),
  json_extract(value, '$.checkName'),
  json_extract(value, '$.scope'),
  json_extract(value, '$.status'),
  json_extract(value, '$.details'),
  (SELECT completed_at FROM sync_context)
FROM items;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.observations')
  WHERE sync_files.name = 'controls'
)
INSERT INTO observations (
  run_id, area, kind, payload_json, raw_json_path, captured_at
)
SELECT
  (SELECT run_id FROM sync_context),
  json_extract(value, '$.area'),
  json_extract(value, '$.kind'),
  json_extract(value, '$.payloadJson'),
  json_extract(value, '$.rawJsonPath'),
  json_extract(value, '$.capturedAt')
FROM items;

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.accounts')
  WHERE sync_files.name = 'ledger'
)
INSERT INTO accounts (
  account_number, name, account_type, active, source_url, captured_at
)
SELECT
  json_extract(value, '$.number'),
  json_extract(value, '$.name'),
  json_extract(value, '$.type'),
  1,
  json_extract(value, '$.sourceUrl'),
  (SELECT completed_at FROM sync_context)
FROM items
WHERE 1
ON CONFLICT(account_number) DO UPDATE SET
  name = excluded.name,
  account_type = excluded.account_type,
  active = 1,
  source_url = excluded.source_url,
  captured_at = excluded.captured_at;

DELETE FROM journal_lines
WHERE voucher_id IN (
  SELECT v.id
  FROM vouchers v
  JOIN fiscal_years fy ON fy.id = v.fiscal_year_id
  WHERE fy.id IN (SELECT fiscal_year_id FROM sync_ledger_year)
);

DELETE FROM ledger_rows
WHERE fiscal_year_id IN (SELECT fiscal_year_id FROM sync_ledger_year);

DELETE FROM ledger_capture_segments
WHERE fiscal_year_id IN (SELECT fiscal_year_id FROM sync_ledger_year);

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.segments')
  WHERE sync_files.name = 'ledger'
)
INSERT INTO ledger_capture_segments (
  fiscal_year_id,
  account_id,
  period_start,
  period_end,
  report_type,
  state,
  source_url,
  raw_json_path,
  captured_at
)
SELECT
  (SELECT fiscal_year_id FROM sync_ledger_year),
  (SELECT id FROM accounts
   WHERE account_number = json_extract(value, '$.accountNumber')),
  json_extract(value, '$.periodStart'),
  json_extract(value, '$.periodEnd'),
  json_extract(value, '$.reportType'),
  json_extract(value, '$.state'),
  json_extract(value, '$.sourceUrl'),
  json_extract(value, '$.rawJsonPath'),
  (SELECT completed_at FROM sync_context)
FROM items;

WITH segments AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.segments')
  WHERE sync_files.name = 'ledger'
), rows AS (
  SELECT segments.value AS segment, row.value AS row
  FROM segments, json_each(segments.value, '$.rows') AS row
)
INSERT INTO ledger_segment_rows (
  segment_id,
  ordinal,
  row_type,
  document_type,
  voucher_number,
  transaction_date,
  description,
  vat_basis_points,
  vat_code,
  debit_cents,
  credit_cents,
  balance_cents
)
SELECT
  s.id,
  json_extract(rows.row, '$.ordinal'),
  'transaction',
  json_extract(rows.row, '$.documentType'),
  json_extract(rows.row, '$.voucherNumber'),
  json_extract(rows.row, '$.transactionDate'),
  json_extract(rows.row, '$.description'),
  json_extract(rows.row, '$.vatBasisPoints'),
  json_extract(rows.row, '$.vatCode'),
  json_extract(rows.row, '$.debitCents'),
  json_extract(rows.row, '$.creditCents'),
  json_extract(rows.row, '$.balanceCents')
FROM rows
JOIN accounts a
  ON a.account_number = json_extract(rows.segment, '$.accountNumber')
JOIN ledger_capture_segments s
  ON s.fiscal_year_id = (SELECT fiscal_year_id FROM sync_ledger_year)
 AND s.account_id = a.id
 AND s.period_start = json_extract(rows.segment, '$.periodStart')
 AND s.period_end = json_extract(rows.segment, '$.periodEnd')
 AND s.report_type = json_extract(rows.segment, '$.reportType');

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.rows')
  WHERE sync_files.name = 'ledger'
)
INSERT INTO ledger_rows (
  fiscal_year_id,
  account_id,
  ordinal,
  row_type,
  document_type,
  voucher_number,
  transaction_date,
  description,
  vat_basis_points,
  debit_cents,
  credit_cents,
  balance_cents,
  source_url,
  raw_json_path,
  captured_at,
  vat_code
)
SELECT
  (SELECT fiscal_year_id FROM sync_ledger_year),
  (SELECT id FROM accounts
   WHERE account_number = json_extract(value, '$.accountNumber')),
  json_extract(value, '$.ordinal'),
  'transaction',
  json_extract(value, '$.documentType'),
  json_extract(value, '$.voucherNumber'),
  json_extract(value, '$.transactionDate'),
  json_extract(value, '$.description'),
  json_extract(value, '$.vatBasisPoints'),
  json_extract(value, '$.debitCents'),
  json_extract(value, '$.creditCents'),
  json_extract(value, '$.balanceCents'),
  json_extract(value, '$.sourceUrl'),
  json_extract(value, '$.rawJsonPath'),
  (SELECT completed_at FROM sync_context),
  json_extract(value, '$.vatCode')
FROM items;

INSERT INTO vouchers (
  fiscal_year_id, voucher_number, voucher_date, description, source
)
SELECT
  lr.fiscal_year_id,
  lr.voucher_number,
  MIN(lr.transaction_date),
  MIN(lr.description),
  'derived'
FROM ledger_rows lr
JOIN fiscal_years fy ON fy.id = lr.fiscal_year_id
WHERE fy.id IN (SELECT fiscal_year_id FROM sync_ledger_year) AND lr.voucher_number IS NOT NULL
GROUP BY lr.fiscal_year_id, lr.voucher_number
ON CONFLICT(fiscal_year_id, voucher_number) DO UPDATE SET
  voucher_date = excluded.voucher_date,
  description = excluded.description;

INSERT INTO journal_lines (
  voucher_id,
  ledger_row_id,
  line_number,
  account_id,
  debit_cents,
  credit_cents,
  description,
  vat_basis_points,
  vat_code
)
SELECT
  v.id,
  lr.id,
  ROW_NUMBER() OVER (
    PARTITION BY v.id
    ORDER BY lr.transaction_date, a.account_number, lr.ordinal, lr.id
  ),
  lr.account_id,
  lr.debit_cents,
  lr.credit_cents,
  lr.description,
  lr.vat_basis_points,
  lr.vat_code
FROM ledger_rows lr
JOIN fiscal_years fy ON fy.id = lr.fiscal_year_id
 AND fy.id IN (SELECT fiscal_year_id FROM sync_ledger_year)
JOIN vouchers v
  ON v.fiscal_year_id = lr.fiscal_year_id
 AND v.voucher_number = lr.voucher_number
JOIN accounts a ON a.id = lr.account_id;

DELETE FROM vouchers
WHERE fiscal_year_id IN (SELECT fiscal_year_id FROM sync_ledger_year)
  AND NOT EXISTS (
    SELECT 1 FROM journal_lines jl WHERE jl.voucher_id = vouchers.id
  );

WITH items AS (
  SELECT value
  FROM sync_files, json_each(sync_files.body, '$.scopes')
  WHERE sync_files.name = 'controls'
)
INSERT INTO sync_scopes (
  source_system,
  scope_key,
  last_successful_run_id,
  last_checked_at,
  source_state_hash,
  cursor_json
)
SELECT
  'Lemonaid',
  json_extract(value, '$.key'),
  (SELECT run_id FROM sync_context),
  (SELECT completed_at FROM sync_context),
  json_extract(value, '$.canonicalSha256'),
  json_extract(value, '$.cursorJson')
FROM items
WHERE 1
ON CONFLICT(source_system, scope_key) DO UPDATE SET
  last_successful_run_id = excluded.last_successful_run_id,
  last_checked_at = excluded.last_checked_at,
  source_state_hash = excluded.source_state_hash,
  cursor_json = excluded.cursor_json;

UPDATE runs
SET completed_at = (SELECT completed_at FROM sync_context),
    status = 'complete'
WHERE id = (SELECT run_id FROM sync_context);

.read system/queries/integrity.sql

COMMIT;
SELECT run_id AS database_run_id FROM sync_context;
PRAGMA foreign_key_check;
PRAGMA integrity_check;
