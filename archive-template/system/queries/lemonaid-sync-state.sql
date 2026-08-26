.bail on
PRAGMA foreign_keys = ON;

SELECT json_object(
  'contractVersion', 2,
  'archiveSchemaVersion', (
    SELECT CAST(value AS INTEGER) FROM metadata WHERE key = 'schema_version'
  ),
  'companyBusinessId', (
    SELECT value FROM metadata WHERE key = 'company_business_id'
  ),
  'baselineComplete', CASE
    WHEN (SELECT value FROM metadata WHERE key = 'lemonaid_baseline_complete') = '1'
      THEN json('true') ELSE json('false') END,
  'authorizeNewLedgerYears', CASE
    WHEN (SELECT value FROM metadata WHERE key = 'lemonaid_authorize_new_ledger_years') = '1'
      THEN json('true') ELSE json('false') END,
  'latestRun', json((
    SELECT json_object(
      'id', id,
      'runKey', run_key,
      'companyId', company_id,
      'completedAt', completed_at
    )
    FROM runs
    WHERE source_system = 'Lemonaid' AND status = 'complete'
    ORDER BY id DESC LIMIT 1
  )),
  'scopes', json(COALESCE((
    SELECT json_group_array(json_object(
      'key', scope_key,
      'lastCheckedAt', last_checked_at,
      'sourceStateHash', source_state_hash,
      'cursor', json(cursor_json)
    ))
    FROM (
      SELECT * FROM sync_scopes
      WHERE source_system = 'Lemonaid'
      ORDER BY scope_key
    )
  ), '[]')),
  'records', json(COALESCE((
    SELECT json_group_array(json_object(
      'sourceSystem', source_system,
      'category', category,
      'portalRecordId', portal_record_id,
      'canonicalSha256', canonical_sha256,
      'recordMonth', record_month,
      'state', observation_state,
      'sanitizedSourcePath', sanitized_source_path,
      'fileSha256', file_sha256
    ))
    FROM (
      SELECT
        sr.source_system,
        sr.category,
        sr.portal_record_id,
        rv.canonical_sha256,
        CASE
          WHEN json_type(rv.list_metadata_json, '$.fields.pvm') = 'text'
            THEN substr(json_extract(rv.list_metadata_json, '$.fields.pvm'), 1, 7)
          WHEN json_type(rv.list_metadata_json, '$.fields.localPvm') = 'object'
            THEN printf(
              '%04d-%02d',
              json_extract(rv.list_metadata_json, '$.fields.localPvm.year'),
              json_extract(rv.list_metadata_json, '$.fields.localPvm.month')
            )
          WHEN json_type(rv.list_metadata_json, '$.fields.p') IN ('integer', 'real')
            THEN printf(
              '%04d-%02d',
              CAST((CASE
                WHEN json_extract(rv.list_metadata_json, '$.fields.p') < 10000000
                  THEN 20000000 + json_extract(rv.list_metadata_json, '$.fields.p')
                ELSE json_extract(rv.list_metadata_json, '$.fields.p')
              END) / 10000 AS INTEGER),
              CAST((CASE
                WHEN json_extract(rv.list_metadata_json, '$.fields.p') < 10000000
                  THEN 20000000 + json_extract(rv.list_metadata_json, '$.fields.p')
                ELSE json_extract(rv.list_metadata_json, '$.fields.p')
              END) / 100 AS INTEGER) % 100
            )
          ELSE NULL
        END AS record_month,
        (
          SELECT ro.state FROM record_observations ro
          WHERE ro.source_record_id = sr.id
          ORDER BY ro.observed_at DESC, ro.id DESC LIMIT 1
        ) AS observation_state,
        rv.sanitized_source_path,
        f.sha256 AS file_sha256
      FROM source_records sr
      JOIN record_versions rv ON rv.id = (
        SELECT rv2.id FROM record_versions rv2
        WHERE rv2.source_record_id = sr.id
        ORDER BY rv2.captured_at DESC, rv2.id DESC LIMIT 1
      )
      LEFT JOIN files f ON f.id = rv.file_id
      WHERE (
        sr.source_system = 'Lemonaid'
        AND (
          sr.category IN ('receipt', 'outgoing-invoice')
          OR sr.category LIKE 'company-document:%'
        )
      ) OR (
        sr.source_system = 'salaxy'
        AND sr.category IN (
          'payroll-calculation-records',
          'payroll-records',
          'payroll-employment-records',
          'payroll-taxcard-records',
          'payroll-file-records'
        )
      )
      ORDER BY sr.source_system, sr.category, sr.portal_record_id
    )
  ), '[]')),
  'files', json(COALESCE((
    SELECT json_group_array(json_object('sha256', sha256))
    FROM (SELECT sha256 FROM blobs ORDER BY sha256)
  ), '[]')),
  'fiscalYears', json(COALESCE((
    SELECT json_group_array(json_object(
      'providerId', provider_record_id,
      'label', label,
      'startsOn', starts_on,
      'endsOn', ends_on,
      'locked', CASE WHEN locked = 1 THEN json('true') ELSE json('false') END,
      'ledgerAuthorized', CASE WHEN authorized = 1 THEN json('true') ELSE json('false') END,
      'accounts', json(accounts_json)
    ))
    FROM (
      SELECT
        fy.*,
        EXISTS(
          SELECT 1 FROM ledger_sync_authorizations a
          WHERE a.fiscal_year_id = fy.id
            AND a.source_system = 'Lemonaid'
            AND a.contract_version = 2
        ) AS authorized,
        COALESCE((
          SELECT json_group_array(json_object(
            'number', account_number,
            'name', name,
            'type', account_type
          ))
          FROM (
            SELECT DISTINCT a.account_number, a.name, a.account_type
            FROM accounts a
            JOIN ledger_capture_segments s ON s.account_id = a.id
            WHERE s.fiscal_year_id = fy.id
            ORDER BY a.account_number
          )
        ), '[]') AS accounts_json
      FROM fiscal_years fy
      ORDER BY fy.starts_on, fy.ends_on
    )
  ), '[]'))
) AS state;
