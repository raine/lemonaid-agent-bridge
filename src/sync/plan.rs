use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, ensure};
use chrono::{Datelike, NaiveDate};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchiveConfig {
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
    pub schema_version: u32,
    pub latest_lemonaid_run: Option<LatestRun>,
    #[serde(default)]
    pub scopes: Vec<Scope>,
    #[serde(default)]
    pub records: Vec<PreviousRecord>,
    #[serde(default)]
    pub files: Vec<PreviousFile>,
    pub fiscal_year: FiscalYear,
    #[serde(default)]
    pub accounts: Vec<Account>,
    #[serde(default)]
    pub approved_finding_groups: Vec<FindingGroup>,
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
    pub sanitized_source_path: Option<String>,
    pub file_sha256: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousFile {
    pub sha256: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FiscalYear {
    pub label: String,
    pub starts_on: String,
    pub ends_on: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Account {
    pub number: String,
    pub name: String,
    #[serde(rename = "type")]
    pub account_type: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindingGroup {
    pub voucher_number: String,
    pub voucher_date: Option<String>,
    pub line_count: usize,
    pub debit_cents: i64,
    pub credit_cents: i64,
    pub difference_cents: i64,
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
            config.schema_version == 10,
            "Archive schema version 10 is required."
        );
        ensure!(
            config.sync_contracts.lemonaid.version == 1,
            "Unsupported Lemonaid sync contract version."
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
            state.schema_version == 10,
            "Archive database schema version 10 is required."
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

pub fn select_months(
    today: NaiveDate,
    state: &ArchiveState,
    current_status: &Value,
    previous_status: Option<&Value>,
) -> Result<Vec<String>> {
    let mut selected = BTreeSet::new();
    let current = NaiveDate::from_ymd_opt(today.year(), today.month(), 1).unwrap();
    for offset in 0..3 {
        let month = subtract_months(current, offset);
        selected.insert(month.format("%Y-%m").to_string());
    }

    let current_values = accounting_months(current_status);
    let prior_values = previous_status.map(accounting_months).unwrap_or_default();
    for (month, value) in &current_values {
        if prior_values.get(month).is_some_and(|prior| prior != value) {
            selected.insert(month.clone());
        }
    }

    let recent_floor = subtract_months(current, 2).format("%Y-%m").to_string();
    let mut rotation = state
        .scopes
        .iter()
        .filter_map(|scope| {
            let month = scope.key.strip_prefix("month-refresh:")?;
            (month < recent_floor.as_str()).then(|| {
                (
                    scope.last_checked_at.as_deref().unwrap_or(""),
                    month.to_owned(),
                )
            })
        })
        .collect::<Vec<_>>();
    rotation.sort();
    selected.extend(rotation.into_iter().take(2).map(|(_, month)| month));
    Ok(selected.into_iter().collect())
}

fn accounting_months(value: &Value) -> BTreeMap<String, String> {
    value
        .pointer("/status/fields")
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|fields| fields.iter())
        .filter_map(|(key, value)| {
            if key.len() == 4 && key.bytes().all(|byte| byte.is_ascii_digit()) {
                Some((
                    format!("20{}-{}", &key[..2], &key[2..]),
                    value.as_str().unwrap_or_default().to_owned(),
                ))
            } else {
                None
            }
        })
        .collect()
}

fn subtract_months(month: NaiveDate, count: u32) -> NaiveDate {
    let total = month.year() * 12 + month.month0() as i32 - count as i32;
    NaiveDate::from_ymd_opt(total.div_euclid(12), total.rem_euclid(12) as u32 + 1, 1).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn selects_recent_changed_and_oldest_rotation_months() {
        let state: ArchiveState = serde_json::from_value(json!({
            "schemaVersion": 10,
            "scopes": [
                {"key":"month-refresh:2025-01","lastCheckedAt":"2026-01-01"},
                {"key":"month-refresh:2025-02","lastCheckedAt":"2026-02-01"},
                {"key":"month-refresh:2025-03","lastCheckedAt":"2026-03-01"}
            ],
            "records": [], "files": [],
            "fiscalYear":{"label":"2026","startsOn":"2025-10-01","endsOn":"2026-09-30"},
            "accounts": [], "approvedFindingGroups": []
        }))
        .unwrap();
        let current = json!({"status":{"fields":{"2605":"ok","2607":"ok"}}});
        let previous = json!({"status":{"fields":{"2605":"not-ok","2607":"not-ok"}}});
        assert_eq!(
            select_months(
                NaiveDate::from_ymd_opt(2026, 8, 25).unwrap(),
                &state,
                &current,
                Some(&previous),
            )
            .unwrap(),
            vec![
                "2025-01", "2025-02", "2026-05", "2026-06", "2026-07", "2026-08"
            ]
        );
    }
}
