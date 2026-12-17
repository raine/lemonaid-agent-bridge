use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, ensure};
use chrono::{Datelike, NaiveDate};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveConfig {
    pub archive_type: String,
    pub schema_version: u32,
    pub company: Company,
    pub database: String,
    pub sync_contracts: SyncContracts,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Company {
    pub business_id: String,
}

#[derive(Deserialize)]
pub struct SyncContracts {
    pub lemonaid: Contract,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Contract {
    pub version: u32,
    pub state_query: String,
    pub apply: String,
    pub integrity: String,
    pub publish_outputs: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveState {
    pub contract_version: u32,
    pub archive_schema_version: u32,
    pub company_business_id: String,
    pub baseline_complete: bool,
    pub authorize_new_ledger_years: bool,
    pub latest_run: Option<LatestRun>,
    #[serde(default)]
    pub scopes: Vec<Scope>,
    #[serde(default)]
    pub records: Vec<PreviousRecord>,
    #[serde(default)]
    pub files: Vec<PreviousFile>,
    #[serde(default)]
    pub fiscal_years: Vec<FiscalYear>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestRun {
    pub id: i64,
    pub company_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    pub key: String,
    pub last_checked_at: Option<String>,
    pub cursor: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousRecord {
    pub source_system: String,
    pub category: String,
    pub portal_record_id: String,
    pub canonical_sha256: Option<String>,
    pub record_month: Option<String>,
    pub state: Option<String>,
    pub sanitized_source_path: Option<String>,
    pub file_sha256: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousFile {
    pub sha256: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalYear {
    pub provider_id: String,
    pub label: String,
    pub starts_on: String,
    pub ends_on: String,
    pub locked: bool,
    pub ledger_authorized: bool,
    #[serde(default)]
    pub accounts: Vec<Account>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Account {
    pub number: String,
    pub name: String,
    #[serde(rename = "type")]
    pub account_type: String,
}

pub struct Archive {
    pub root: PathBuf,
    pub config: ArchiveConfig,
    pub state_query: PathBuf,
    pub apply: PathBuf,
    pub integrity: PathBuf,
    pub publish_outputs: PathBuf,
}

impl Archive {
    pub fn load(path: &Path) -> Result<Self> {
        let root = path
            .canonicalize()
            .with_context(|| format!("Unable to resolve archive: {}", path.display()))?;
        let config: ArchiveConfig = serde_json::from_slice(
            &fs::read(root.join("archive.json")).context("Unable to read archive.json.")?,
        )
        .context("archive.json is invalid.")?;
        ensure!(
            config.archive_type == "provider-neutral-company-bookkeeping",
            "Unsupported archive type."
        );
        ensure!(
            config.sync_contracts.lemonaid.version == 2,
            "Lemonaid sync contract version 2 is required."
        );
        let contract = &config.sync_contracts.lemonaid;
        Ok(Self {
            state_query: contract_path(&root, &contract.state_query)?,
            apply: contract_path(&root, &contract.apply)?,
            integrity: contract_path(&root, &contract.integrity)?,
            publish_outputs: contract_path(&root, &contract.publish_outputs)?,
            root,
            config,
        })
    }

    pub fn database(&self) -> Result<PathBuf> {
        contract_path(&self.root, &self.config.database)
    }

    pub fn state(&self) -> Result<ArchiveState> {
        let output = Command::new("sqlite3")
            .args(["-json", &self.database()?.to_string_lossy()])
            .stdin(fs::File::open(&self.state_query)?)
            .current_dir(&self.root)
            .output()
            .context("Unable to run the archive state query.")?;
        ensure!(
            output.status.success(),
            "Archive state query failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        let rows: Value = serde_json::from_slice(&output.stdout)
            .context("Archive state query returned invalid JSON.")?;
        let state = rows
            .as_array()
            .and_then(|rows| rows.first())
            .and_then(|row| row.get("state"))
            .cloned()
            .context("Archive state query returned no state.")?;
        let state = if let Some(encoded) = state.as_str() {
            serde_json::from_str(encoded)?
        } else {
            state
        };
        let state: ArchiveState = serde_json::from_value(state)?;
        ensure!(
            state.contract_version == 2,
            "Archive state contract differs."
        );
        ensure!(
            state.archive_schema_version == self.config.schema_version,
            "archive.json and database schema versions differ."
        );
        ensure!(
            state.company_business_id == self.config.company.business_id,
            "archive.json and database Business IDs differ."
        );
        ensure!(
            state
                .latest_run
                .as_ref()
                .is_none_or(|run| { run.company_id == self.config.company.business_id }),
            "The latest Lemonaid run belongs to another company."
        );
        Ok(state)
    }
}

fn contract_path(root: &Path, relative: &str) -> Result<PathBuf> {
    let path = Path::new(relative);
    ensure!(
        !path.is_absolute(),
        "Archive contract paths must be relative."
    );
    ensure!(
        path.components()
            .all(|component| matches!(component, Component::Normal(_))),
        "Archive contract path is unsafe: {relative}"
    );
    let resolved = root
        .join(path)
        .canonicalize()
        .with_context(|| format!("Archive contract file is missing: {relative}"))?;
    ensure!(
        resolved.starts_with(root),
        "Archive contract path escapes the archive."
    );
    ensure!(resolved.is_file(), "Archive contract path is not a file.");
    Ok(resolved)
}

pub fn fiscal_years_from_profile(profile: &Value) -> Result<Vec<FiscalYear>> {
    let items = profile
        .pointer("/customer/fields/tilikaudet")
        .and_then(Value::as_array)
        .context("Lemonaid profile has no fiscal years.")?;
    let mut years = Vec::new();
    for item in items {
        let provider_id = item
            .get("avain")
            .and_then(Value::as_str)
            .context("Fiscal year has no stable provider ID.")?;
        ensure!(
            (1..=160).contains(&provider_id.len())
                && provider_id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-'),
            "Fiscal-year provider ID is invalid."
        );
        let starts_on = provider_date(
            item.get("alkaa")
                .context("Fiscal year has no start date.")?,
        )?;
        let ends_on = provider_date(item.get("loppuu").context("Fiscal year has no end date.")?)?;
        ensure!(starts_on <= ends_on, "Fiscal-year boundaries are invalid.");
        let label = ends_on[..4].to_owned();
        years.push(FiscalYear {
            provider_id: provider_id.to_owned(),
            label,
            starts_on,
            ends_on,
            locked: item
                .get("lukittu")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            ledger_authorized: true,
            accounts: Vec::new(),
        });
    }
    years.sort_by(|left, right| left.starts_on.cmp(&right.starts_on));
    for pair in years.windows(2) {
        ensure!(pair[0].ends_on < pair[1].starts_on, "Fiscal years overlap.");
        ensure!(
            pair[0].provider_id != pair[1].provider_id,
            "Duplicate fiscal-year ID."
        );
    }
    Ok(years)
}

fn provider_date(value: &Value) -> Result<String> {
    let year = value
        .get("year")
        .and_then(Value::as_i64)
        .context("Date has no year.")?;
    let month = value
        .get("month")
        .and_then(Value::as_u64)
        .context("Date has no month.")?;
    let day = value
        .get("day")
        .and_then(Value::as_u64)
        .context("Date has no day.")?;
    let date = NaiveDate::from_ymd_opt(year as i32, month as u32, day as u32)
        .context("Fiscal-year date is invalid.")?;
    Ok(date.format("%Y-%m-%d").to_string())
}

pub fn baseline_months(years: &[FiscalYear], today: NaiveDate) -> Result<Vec<String>> {
    let first = years
        .first()
        .context("The company has no fiscal year.")?
        .starts_on
        .parse::<NaiveDate>()?;
    Ok(month_range(
        NaiveDate::from_ymd_opt(first.year(), first.month(), 1).unwrap(),
        NaiveDate::from_ymd_opt(today.year(), today.month(), 1).unwrap(),
    ))
}

pub fn select_incremental_months(
    today: NaiveDate,
    state: &ArchiveState,
    current_status: &Value,
    previous_status: Option<&Value>,
) -> Vec<String> {
    let mut selected = BTreeSet::new();
    let current = NaiveDate::from_ymd_opt(today.year(), today.month(), 1).unwrap();
    for offset in 0..3 {
        selected.insert(subtract_months(current, offset).format("%Y-%m").to_string());
    }
    let current_values = accounting_months(current_status);
    let prior_values = previous_status.map(accounting_months).unwrap_or_default();
    for (month, value) in &current_values {
        if prior_values.get(month).is_some_and(|prior| prior != value) {
            selected.insert(month.clone());
        }
    }
    let recent_floor = subtract_months(current, 2);
    let checked = state
        .scopes
        .iter()
        .filter_map(|scope| {
            Some((
                scope.key.strip_prefix("records:")?.to_owned(),
                scope.last_checked_at.as_deref().unwrap_or("").to_owned(),
            ))
        })
        .collect::<BTreeMap<_, _>>();
    if let Some(first) = state
        .fiscal_years
        .first()
        .and_then(|year| NaiveDate::parse_from_str(&year.starts_on, "%Y-%m-%d").ok())
    {
        let historical_end = subtract_months(recent_floor, 1);
        let first_month = NaiveDate::from_ymd_opt(first.year(), first.month(), 1).unwrap();
        let mut rotation = month_range(first_month, historical_end)
            .into_iter()
            .map(|month| (checked.get(&month).cloned().unwrap_or_default(), month))
            .collect::<Vec<_>>();
        rotation.sort();
        selected.extend(rotation.into_iter().take(2).map(|(_, month)| month));
    }
    selected.into_iter().collect()
}

pub fn has_scope(state: &ArchiveState, key: &str) -> bool {
    state.scopes.iter().any(|scope| scope.key == key)
}

pub fn has_locked_ledger_capture(state: &ArchiveState, key: &str) -> bool {
    state.scopes.iter().any(|scope| {
        scope.key == key
            && scope
                .cursor
                .as_ref()
                .and_then(|cursor| cursor.get("lockedAtCapture"))
                .and_then(Value::as_bool)
                == Some(true)
    })
}

pub fn should_capture_ledger_year(
    state: &ArchiveState,
    year: &FiscalYear,
    baseline: bool,
    today: &str,
) -> bool {
    if !year.ledger_authorized || (!baseline && year.starts_on.as_str() > today) {
        return false;
    }

    let key = format!("ledger:{}_{}", year.starts_on, year.ends_on);
    if year.locked {
        !has_locked_ledger_capture(state, &key)
    } else {
        !baseline || !has_scope(state, &key)
    }
}

fn accounting_months(value: &Value) -> BTreeMap<String, String> {
    value
        .pointer("/status/fields")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|fields| fields.iter())
        .filter_map(|(key, value)| {
            if key.len() == 4 && key.bytes().all(|byte| byte.is_ascii_digit()) {
                Some((format!("20{}-{}", &key[..2], &key[2..]), value.to_string()))
            } else {
                None
            }
        })
        .collect()
}

fn month_range(mut month: NaiveDate, end: NaiveDate) -> Vec<String> {
    let mut result = Vec::new();
    while month <= end {
        result.push(month.format("%Y-%m").to_string());
        month = add_months(month, 1);
    }
    result
}

fn subtract_months(month: NaiveDate, count: u32) -> NaiveDate {
    let total = month.year() * 12 + month.month0() as i32 - count as i32;
    NaiveDate::from_ymd_opt(total.div_euclid(12), total.rem_euclid(12) as u32 + 1, 1).unwrap()
}

fn add_months(month: NaiveDate, count: u32) -> NaiveDate {
    let total = month.year() * 12 + month.month0() as i32 + count as i32;
    NaiveDate::from_ymd_opt(total.div_euclid(12), total.rem_euclid(12) as u32 + 1, 1).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_short_non_calendar_fiscal_years() {
        let profile = json!({"customer":{"fields":{"tilikaudet":[
            {"avain":"a","alkaa":{"year":2022,"month":10,"day":6},
             "loppuu":{"year":2023,"month":9,"day":30},"lukittu":true},
            {"avain":"b","alkaa":{"year":2023,"month":10,"day":1},
             "loppuu":{"year":2024,"month":9,"day":30},"lukittu":false}
        ]}}});
        let years = fiscal_years_from_profile(&profile).unwrap();
        assert_eq!(years[0].starts_on, "2022-10-06");
        assert!(years[0].locked);
        assert_eq!(years[1].label, "2024");
    }

    #[test]
    fn baseline_spans_elapsed_company_months() {
        let years = vec![FiscalYear {
            provider_id: "a".into(),
            label: "2023".into(),
            starts_on: "2022-10-06".into(),
            ends_on: "2023-09-30".into(),
            locked: true,
            ledger_authorized: true,
            accounts: vec![],
        }];
        let months = baseline_months(&years, NaiveDate::from_ymd_opt(2023, 1, 2).unwrap()).unwrap();
        assert_eq!(months, vec!["2022-10", "2022-11", "2022-12", "2023-01"]);
    }

    #[test]
    fn locked_ledger_refresh_requires_a_successful_capture_while_locked() {
        let mut state = ArchiveState {
            contract_version: 2,
            archive_schema_version: 1,
            company_business_id: "1234567-8".into(),
            baseline_complete: true,
            authorize_new_ledger_years: true,
            latest_run: None,
            scopes: vec![],
            records: vec![],
            files: vec![],
            fiscal_years: vec![],
        };
        let key = "ledger:2025-10-01_2026-09-30";
        let mut year = FiscalYear {
            provider_id: "year-2026".into(),
            label: "2026".into(),
            starts_on: "2025-10-01".into(),
            ends_on: "2026-09-30".into(),
            locked: false,
            ledger_authorized: true,
            accounts: vec![],
        };
        let today = "2026-12-17";

        assert!(should_capture_ledger_year(&state, &year, false, today));
        state.scopes.push(Scope {
            key: key.into(),
            last_checked_at: Some("2026-08-26T14:32:36Z".into()),
            cursor: Some(json!({"lockedAtCapture":false})),
        });

        year.locked = true;
        assert!(should_capture_ledger_year(&state, &year, false, today));
        // A failed refresh leaves the previous successful scope unchanged.
        assert!(should_capture_ledger_year(&state, &year, false, today));

        state.scopes[0].cursor = Some(json!({"lockedAtCapture":true}));
        assert!(!should_capture_ledger_year(&state, &year, false, today));

        state.scopes[0].cursor = None;
        assert!(should_capture_ledger_year(&state, &year, false, today));
        year.ledger_authorized = false;
        assert!(!should_capture_ledger_year(&state, &year, false, today));
    }

    #[test]
    fn incremental_rotation_includes_historical_months_without_contract_scopes() {
        let state = ArchiveState {
            contract_version: 2,
            archive_schema_version: 1,
            company_business_id: "1234567-8".into(),
            baseline_complete: true,
            authorize_new_ledger_years: true,
            latest_run: None,
            scopes: vec![Scope {
                key: "month-refresh:2022-10".into(),
                last_checked_at: Some("2026-01-01T00:00:00Z".into()),
                cursor: None,
            }],
            records: vec![],
            files: vec![],
            fiscal_years: vec![FiscalYear {
                provider_id: "year-1".into(),
                label: "2023".into(),
                starts_on: "2022-10-06".into(),
                ends_on: "2023-09-30".into(),
                locked: true,
                ledger_authorized: true,
                accounts: vec![],
            }],
        };
        let months = select_incremental_months(
            NaiveDate::from_ymd_opt(2023, 3, 15).unwrap(),
            &state,
            &json!({"status":{"fields":{}}}),
            None,
        );
        assert_eq!(
            months,
            vec!["2022-10", "2022-11", "2023-01", "2023-02", "2023-03"]
        );
    }
}
