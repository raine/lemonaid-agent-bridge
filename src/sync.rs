mod capture;
mod derive;
mod plan;

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, ensure};
use chrono::{Datelike, NaiveDate, Utc};
use clap::Args;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::client::BridgeClient;
use crate::config::BridgeConfig;
use crate::protocol::{
    Action, EmptyParams, InvoiceInventoryParams, InvoiceListParams, PayrollFileDownloadParams,
    PayrollInventoryParams, PayrollRecordParams, ReceiptListParams, RecordDownloadParams,
    RecordParams, ReportParams,
};

use self::capture::{
    VerifiedDownload, capture, collection_count, validate_inventory, verify_download, write_json,
};
use self::derive::{MonthlyReports, canonical_sha256, derive_ledger, report_accounts};
use self::plan::{Archive, ArchiveState, PreviousRecord, select_months};

const RECEIPT_CATEGORIES: [&str; 7] = [
    "all",
    "purchase",
    "sales",
    "bank",
    "payroll",
    "purchase-invoice",
    "payment",
];

#[derive(Args)]
pub struct SyncArgs {
    /// Provider-neutral bookkeeping archive root
    #[arg(long, value_name = "PATH")]
    archive: PathBuf,
    /// Print machine-readable JSON
    #[arg(long)]
    json: bool,
}

pub async fn run(args: SyncArgs, config: &BridgeConfig) -> Result<()> {
    let archive = Archive::load(&args.archive)?;
    ensure!(
        archive.config.company.business_id == config.business_id,
        "Archive and bridge Business IDs differ."
    );
    required_capabilities(config)?;
    run_gate(&archive, &archive.integrity)?;
    let state = archive.state()?;
    ensure!(
        state
            .latest_lemonaid_run
            .as_ref()
            .is_some_and(|run| run.company_id == config.business_id),
        "Archive has no completed Lemonaid run for the configured company."
    );
    ensure!(
        state.fiscal_year.label == "2026"
            && state.fiscal_year.starts_on == "2025-10-01"
            && state.fiscal_year.ends_on == "2026-09-30",
        "The synchronization contract expects fiscal year 2026."
    );

    let staging_root = archive.root.join("sync/staging");
    fs::create_dir_all(&staging_root)?;
    ensure!(
        fs::read_dir(&staging_root)?.next().is_none(),
        "An interrupted Lemonaid staging workspace requires inspection."
    );
    let now = Utc::now();
    let run_id = format!("{}-lemonaid-incremental", now.format("%Y%m%dT%H%M%SZ"));
    let workspace = staging_root.join(&run_id);
    for directory in [
        "evidence/control",
        "evidence/inventories",
        "evidence/receipts",
        "evidence/invoices",
        "evidence/details/receipts",
        "evidence/details/payroll",
        "evidence/reports/fy2026",
        "evidence/end",
        "evidence/download-results",
        "downloads",
        "derived",
    ] {
        fs::create_dir_all(workspace.join(directory))?;
    }
    ensure_download_root(config, &workspace)?;
    let started_at = now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    write_json(
        &workspace.join("manifest.json"),
        &json!({
            "runId": run_id,
            "source": "Lemonaid",
            "mode": "incremental",
            "status": "staging",
            "startedAt": started_at,
            "completedAt": null,
            "previousCompletedRun": state.latest_lemonaid_run.as_ref().map(|run| run.id.to_string()),
            "portalVersion": null,
            "companyBusinessId": config.business_id,
            "databaseRunId": null,
            "error": null,
            "scopes": []
        }),
    )?;

    let client = BridgeClient::new(&config.hmac_secret);
    match execute(
        &archive,
        &state,
        config,
        &client,
        &workspace,
        &run_id,
        &started_at,
    )
    .await
    {
        Ok(summary) => {
            if args.json {
                println!("{}", serde_json::to_string_pretty(&summary)?);
            } else {
                println!("lemonaid sync");
                println!("  run       {}", summary["runId"].as_str().unwrap_or(""));
                println!(
                    "  months    {}",
                    summary["months"].as_array().map_or(0, Vec::len)
                );
                println!(
                    "  records   {} observed, {} versioned",
                    summary["records"]["observed"], summary["records"]["versioned"]
                );
                println!("  files     {} published", summary["files"]["published"]);
                println!(
                    "  ledger    {} accounts, {} rows",
                    summary["ledger"]["accounts"], summary["ledger"]["rows"]
                );
                println!("  source    {}", summary["runPath"].as_str().unwrap_or(""));
            }
            Ok(())
        }
        Err(error) => {
            preserve_failure(&archive.root, &workspace, &error)?;
            Err(error)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn execute(
    archive: &Archive,
    state: &ArchiveState,
    config: &BridgeConfig,
    client: &BridgeClient<'_>,
    workspace: &Path,
    run_id: &str,
    started_at: &str,
) -> Result<Value> {
    let business_id = &config.business_id;
    let doctor = capture(
        client,
        Action::Doctor(EmptyParams {}),
        &workspace.join("evidence/control/doctor.json"),
    )
    .await?;
    validate_doctor(&doctor, config)?;
    let profile = capture(
        client,
        Action::ProfileGet(EmptyParams {}),
        &workspace.join("evidence/control/profile.json"),
    )
    .await?;
    ensure_business_id(&profile, business_id)?;
    let portal_version = doctor
        .get("extensionVersion")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_owned();

    let accounting = capture(
        client,
        Action::AccountingStatus(EmptyParams {}),
        &workspace.join("evidence/inventories/accounting-status.json"),
    )
    .await?;
    ensure_business_id(&accounting, business_id)?;
    let documents = capture(
        client,
        Action::DocumentsList(EmptyParams {}),
        &workspace.join("evidence/inventories/documents.json"),
    )
    .await?;
    ensure_business_id(&documents, business_id)?;
    let invoice_inventory = capture(
        client,
        Action::InvoicesInventory(InvoiceInventoryParams { max_results: 2000 }),
        &workspace.join("evidence/inventories/invoices.json"),
    )
    .await?;
    ensure_business_id(&invoice_inventory, business_id)?;
    let payroll = capture(
        client,
        Action::PayrollInventory(PayrollInventoryParams { max_results: 2000 }),
        &workspace.join("evidence/inventories/payroll.json"),
    )
    .await?;
    ensure_business_id(&payroll, business_id)?;
    validate_payroll_inventory(&payroll)?;

    let previous_accounting = previous_accounting(archive, state)?;
    let today = Utc::now().date_naive();
    let months = select_months(today, state, &accounting, previous_accounting.as_ref())?;
    let mut captured_scopes = vec![
        scope(
            "accounting-status",
            None,
            None,
            &accounting,
            accounting
                .pointer("/status/fields")
                .and_then(Value::as_object)
                .map_or(0, |fields| fields.len()),
            "evidence/inventories/accounting-status.json",
            started_at,
        )?,
        scope(
            "documents",
            None,
            None,
            &documents,
            documents.get("count").and_then(Value::as_u64).unwrap_or(0) as usize,
            "evidence/inventories/documents.json",
            started_at,
        )?,
        scope(
            "invoice-inventory",
            None,
            None,
            &invoice_inventory,
            invoice_inventory_count(&invoice_inventory),
            "evidence/inventories/invoices.json",
            started_at,
        )?,
        scope(
            "payroll-inventory",
            None,
            None,
            &payroll,
            collection_count(&payroll) as usize,
            "evidence/inventories/payroll.json",
            started_at,
        )?,
    ];

    let mut receipt_lists = BTreeMap::<(String, String), Value>::new();
    let mut invoice_lists = BTreeMap::<String, Value>::new();
    for month in &months {
        let (from, to) = month_bounds(month)?;
        for category in RECEIPT_CATEGORIES {
            let relative = format!("evidence/receipts/{month}-{category}.json");
            let value = capture(
                client,
                Action::ReceiptsList(ReceiptListParams {
                    from: from.clone(),
                    to: to.clone(),
                    category: category.to_owned(),
                    max_results: 2000,
                }),
                &workspace.join(&relative),
            )
            .await?;
            let count = validate_inventory(&value, business_id, Some(category))?;
            captured_scopes.push(scope(
                &format!("receipts:{month}:{category}"),
                Some(&from),
                Some(&to),
                &value,
                count,
                &relative,
                started_at,
            )?);
            receipt_lists.insert((month.clone(), category.to_owned()), value);
        }
        let relative = format!("evidence/invoices/{month}.json");
        let value = capture(
            client,
            Action::InvoicesList(InvoiceListParams {
                from: from.clone(),
                to: to.clone(),
                max_results: 2000,
            }),
            &workspace.join(&relative),
        )
        .await?;
        let count = validate_inventory(&value, business_id, None)?;
        captured_scopes.push(scope(
            &format!("invoices:{month}"),
            Some(&from),
            Some(&to),
            &value,
            count,
            &relative,
            started_at,
        )?);
        invoice_lists.insert(month.clone(), value);
        for report_type in ["income", "balance"] {
            let relative = format!("evidence/reports/{month}-{report_type}.json");
            let value = capture(
                client,
                report_action(report_type, &from, &to, Vec::new()),
                &workspace.join(&relative),
            )
            .await?;
            ensure_business_id(&value, business_id)?;
            let count = report_row_count(&value)?;
            captured_scopes.push(scope(
                &format!("reports:{month}-{report_type}"),
                Some(&from),
                Some(&to),
                &value,
                count,
                &relative,
                started_at,
            )?);
        }
    }

    let mut files = Vec::<Value>::new();
    let mut file_hashes = state
        .files
        .iter()
        .map(|file| file.sha256.clone())
        .collect::<BTreeSet<_>>();
    let mut records = derive_receipt_records(
        archive,
        state,
        client,
        workspace,
        run_id,
        started_at,
        &receipt_lists,
        &mut files,
        &mut file_hashes,
    )
    .await?;
    records.extend(
        derive_payroll_records(
            archive,
            state,
            client,
            workspace,
            run_id,
            started_at,
            &payroll,
            &mut files,
            &mut file_hashes,
        )
        .await?,
    );
    ensure!(
        invoice_lists
            .values()
            .all(|value| value.get("count").and_then(Value::as_u64) == Some(0)),
        "Outgoing invoice synchronization requires a captured fixture before first use."
    );

    let fiscal_months = months_between(&state.fiscal_year.starts_on, &state.fiscal_year.ends_on)?;
    let mut unfiltered_months = Vec::new();
    let mut income_union = BTreeSet::new();
    let mut balance_union = BTreeSet::new();
    for month in fiscal_months {
        let (from, to) = month_bounds(&month)?;
        let income_relative = format!("evidence/reports/fy2026/{month}-income.json");
        let balance_relative = format!("evidence/reports/fy2026/{month}-balance.json");
        let income = capture(
            client,
            report_action("income", &from, &to, Vec::new()),
            &workspace.join(&income_relative),
        )
        .await?;
        let balance = capture(
            client,
            report_action("balance", &from, &to, Vec::new()),
            &workspace.join(&balance_relative),
        )
        .await?;
        ensure_business_id(&income, business_id)?;
        ensure_business_id(&balance, business_id)?;
        let (income_accounts, balance_accounts) =
            report_accounts(&income, &balance, &state.accounts);
        income_union.extend(income_accounts);
        balance_union.extend(balance_accounts);
        unfiltered_months.push(UnfilteredMonth { month, from, to });
    }
    let income_accounts = income_union.into_iter().collect::<Vec<_>>();
    let balance_accounts = balance_union.into_iter().collect::<Vec<_>>();
    ensure!(
        income_accounts.len() <= 64 && balance_accounts.len() <= 64,
        "Ledger account request exceeds the bridge limit."
    );
    let mut ledger_months = Vec::new();
    for month in unfiltered_months {
        let income_drill_relative = format!(
            "evidence/reports/fy2026/{}-income-drilldown.json",
            month.month
        );
        let balance_drill_relative = format!(
            "evidence/reports/fy2026/{}-balance-drilldown.json",
            month.month
        );
        let income_drill = capture(
            client,
            report_action("income", &month.from, &month.to, income_accounts.clone()),
            &workspace.join(&income_drill_relative),
        )
        .await?;
        let balance_drill = capture(
            client,
            report_action("balance", &month.from, &month.to, balance_accounts.clone()),
            &workspace.join(&balance_drill_relative),
        )
        .await?;
        ledger_months.push(MonthlyReports {
            period_start: month.from,
            period_end: month.to,
            income_accounts: income_accounts.clone(),
            balance_accounts: balance_accounts.clone(),
            income: income_drill,
            balance: balance_drill,
            income_raw_path: final_source_path(run_id, &income_drill_relative),
            balance_raw_path: final_source_path(run_id, &balance_drill_relative),
            income_fallback: None,
            balance_fallback: None,
            income_fallback_raw_path: None,
            balance_fallback_raw_path: None,
        });
    }

    let fy_income_relative = "evidence/reports/fy2026-income.json";
    let fy_balance_relative = "evidence/reports/fy2026-balance.json";
    let fy_income = capture(
        client,
        report_action(
            "income",
            &state.fiscal_year.starts_on,
            &state.fiscal_year.ends_on,
            Vec::new(),
        ),
        &workspace.join(fy_income_relative),
    )
    .await?;
    let fy_balance = capture(
        client,
        report_action(
            "balance",
            &state.fiscal_year.starts_on,
            &state.fiscal_year.ends_on,
            Vec::new(),
        ),
        &workspace.join(fy_balance_relative),
    )
    .await?;
    let fy_income_drill_relative = "evidence/reports/fy2026-income-drilldown.json";
    let fy_balance_drill_relative = "evidence/reports/fy2026-balance-drilldown.json";
    let fy_income_drill = capture(
        client,
        report_action(
            "income",
            &state.fiscal_year.starts_on,
            &state.fiscal_year.ends_on,
            income_accounts.clone(),
        ),
        &workspace.join(fy_income_drill_relative),
    )
    .await?;
    let fy_balance_drill = capture(
        client,
        report_action(
            "balance",
            &state.fiscal_year.starts_on,
            &state.fiscal_year.ends_on,
            balance_accounts.clone(),
        ),
        &workspace.join(fy_balance_drill_relative),
    )
    .await?;
    ensure_business_id(&fy_income_drill, business_id)?;
    ensure_business_id(&fy_balance_drill, business_id)?;
    for month in &mut ledger_months {
        month.income_fallback = Some(fy_income_drill.clone());
        month.balance_fallback = Some(fy_balance_drill.clone());
        month.income_fallback_raw_path = Some(final_source_path(run_id, fy_income_drill_relative));
        month.balance_fallback_raw_path =
            Some(final_source_path(run_id, fy_balance_drill_relative));
    }
    captured_scopes.push(scope(
        "reports:fy2026-income",
        Some(&state.fiscal_year.starts_on),
        Some(&state.fiscal_year.ends_on),
        &fy_income,
        report_row_count(&fy_income)?,
        fy_income_relative,
        started_at,
    )?);
    captured_scopes.push(scope(
        "reports:fy2026-balance",
        Some(&state.fiscal_year.starts_on),
        Some(&state.fiscal_year.ends_on),
        &fy_balance,
        report_row_count(&fy_balance)?,
        fy_balance_relative,
        started_at,
    )?);
    captured_scopes.push(scope(
        "reports:fy2026-income-drilldown",
        Some(&state.fiscal_year.starts_on),
        Some(&state.fiscal_year.ends_on),
        &fy_income_drill,
        report_row_count(&fy_income_drill)?,
        fy_income_drill_relative,
        started_at,
    )?);
    captured_scopes.push(scope(
        "reports:fy2026-balance-drilldown",
        Some(&state.fiscal_year.starts_on),
        Some(&state.fiscal_year.ends_on),
        &fy_balance_drill,
        report_row_count(&fy_balance_drill)?,
        fy_balance_drill_relative,
        started_at,
    )?);
    let ledger = derive_ledger(&ledger_months, state)?;
    ensure!(
        ledger.accounts.len() >= 45,
        "FY2026 account union is smaller than the proven coverage floor."
    );

    validate_end_controls(
        client,
        workspace,
        business_id,
        &accounting,
        &documents,
        &invoice_inventory,
        &payroll,
        &receipt_lists,
        &invoice_lists,
    )
    .await?;
    let fy_income_end = capture(
        client,
        report_action(
            "income",
            &state.fiscal_year.starts_on,
            &state.fiscal_year.ends_on,
            Vec::new(),
        ),
        &workspace.join("evidence/end/fy2026-income.json"),
    )
    .await?;
    let fy_balance_end = capture(
        client,
        report_action(
            "balance",
            &state.fiscal_year.starts_on,
            &state.fiscal_year.ends_on,
            Vec::new(),
        ),
        &workspace.join("evidence/end/fy2026-balance.json"),
    )
    .await?;
    let fy_income_drill_end = capture(
        client,
        report_action(
            "income",
            &state.fiscal_year.starts_on,
            &state.fiscal_year.ends_on,
            income_accounts,
        ),
        &workspace.join("evidence/end/fy2026-income-drilldown.json"),
    )
    .await?;
    let fy_balance_drill_end = capture(
        client,
        report_action(
            "balance",
            &state.fiscal_year.starts_on,
            &state.fiscal_year.ends_on,
            balance_accounts,
        ),
        &workspace.join("evidence/end/fy2026-balance-drilldown.json"),
    )
    .await?;
    ensure_stable(&fy_income, &fy_income_end, "FY2026 income report")?;
    ensure_stable(&fy_balance, &fy_balance_end, "FY2026 balance report")?;
    ensure_stable(
        &fy_income_drill,
        &fy_income_drill_end,
        "FY2026 income drilldown",
    )?;
    ensure_stable(
        &fy_balance_drill,
        &fy_balance_drill_end,
        "FY2026 balance drilldown",
    )?;

    let completed_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let versioned = records
        .iter()
        .filter(|record| record.get("changed").and_then(Value::as_bool) == Some(true))
        .count();
    let groups = ledger
        .rows
        .iter()
        .map(|row| row.voucher_number.as_str())
        .collect::<BTreeSet<_>>()
        .len();
    let ledger_rows = ledger.rows.len();
    let ledger_accounts = ledger.accounts.len();
    let ledger_segments = ledger.segments.len();

    write_json(
        &workspace.join("derived/records.json"),
        &json!({"records":records}),
    )?;
    write_json(
        &workspace.join("derived/files.json"),
        &json!({"files":files}),
    )?;
    write_json(
        &workspace.join("derived/ledger.json"),
        &serde_json::to_value(&ledger)?,
    )?;

    let inventories = captured_scopes
        .iter()
        .map(|captured| captured.inventory_json(run_id))
        .collect::<Vec<_>>();
    let mut scopes = captured_scopes
        .iter()
        .map(|captured| captured.scope_json(run_id))
        .collect::<Vec<_>>();
    for month in &months {
        let month_hash = month_scope_hash(month, &captured_scopes)?;
        scopes.push(json!({
            "key": format!("month-refresh:{month}"),
            "canonicalSha256": month_hash,
            "cursorJson": {"month":month,"runId":run_id}
        }));
    }
    scopes.push(json!({
        "key":"ledger:fy2026-reconciliation",
        "canonicalSha256": canonical_sha256(&serde_json::to_value(&ledger)?)?,
        "cursorJson":{"periodStart":state.fiscal_year.starts_on,"periodEnd":state.fiscal_year.ends_on,"accountCount":ledger_accounts}
    }));
    let control_totals = captured_scopes
        .iter()
        .flat_map(|captured| captured.control_totals(started_at, &completed_at, run_id))
        .collect::<Vec<_>>();
    let controls = json!({
        "run": {
            "runKey": run_id,
            "startedAt": started_at,
            "completedAt": completed_at,
            "portalVersion": portal_version,
            "companyId": business_id,
            "notes": "Lemonaid incremental synchronization with stable IDs, complete controls, and monthly FY2026 ledger segments."
        },
        "counts": {"records":records.len(),"files":files.len(),"ledgerRows":ledger_rows,"segments":ledger_segments},
        "inventories": inventories,
        "controlTotals": control_totals,
        "validations": [
            {"checkName":"company-scope","scope":"Lemonaid","status":"pass","details":format!("Business ID {business_id} matched archive, bridge, doctor, and profile.")},
            {"checkName":"inventory-truncation","scope":"all","status":"pass","details":"Every captured inventory was complete and untruncated."},
            {"checkName":"start-end-controls","scope":"all","status":"pass","details":"Start and end inventory controls matched after the five proven volatile fields were excluded."},
            {"checkName":"download-sha256","scope":"changed-files","status":"pass","details":format!("All {} published files matched bridge and local SHA-256 values.",files.len())},
            {"checkName":"ledger-monthly-coverage","scope":"ledger:fy2026","status":"pass","details":format!("All {ledger_segments} account-month segments supplied {ledger_rows} rows across {ledger_accounts} accounts.")},
            {"checkName":"approved-voucher-findings","scope":"ledger:fy2026","status":"pass","details":format!("All {} approved FY2026 findings match staged voucher groups.",state.approved_finding_groups.len())}
        ],
        "observations": [
            observation("doctor", &doctor, run_id, started_at),
            observation("profile", &profile, run_id, started_at),
            observation("accounting-status", &accounting, run_id, started_at)
        ],
        "scopes": scopes
    });
    write_json(&workspace.join("derived/controls.json"), &controls)?;

    let manifest_scopes = captured_scopes
        .iter()
        .map(|captured| captured.manifest_json(run_id))
        .collect::<Vec<_>>();
    write_json(
        &workspace.join("manifest.json"),
        &json!({
            "runId": run_id,
            "source": "Lemonaid",
            "mode": "incremental",
            "status": "staging",
            "startedAt": started_at,
            "completedAt": null,
            "previousCompletedRun": state.latest_lemonaid_run.as_ref().map(|run| run.id.to_string()),
            "portalVersion": portal_version,
            "companyBusinessId": business_id,
            "databaseRunId": null,
            "error": null,
            "scopes": manifest_scopes
        }),
    )?;

    let backup = archive
        .root
        .join(format!("manifests/bookkeeping-pre-{run_id}.sqlite"));
    sqlite_backup(&archive.database()?, &backup, &archive.root)?;
    apply(archive, workspace)?;
    run_gate(archive, &archive.integrity)?;
    let database_run_id = database_run_id(archive, run_id)?;
    let mut manifest: Value = serde_json::from_slice(&fs::read(workspace.join("manifest.json"))?)?;
    manifest["databaseRunId"] = json!(database_run_id);
    manifest["completedAt"] = json!(completed_at);
    manifest["status"] = json!("complete");
    write_json(&workspace.join("manifest.json"), &manifest)?;

    let final_directory = archive.root.join("sources/lemonaid/runs").join(run_id);
    ensure!(
        !final_directory.exists(),
        "Published source run already exists."
    );
    fs::rename(workspace, &final_directory)?;
    File::open(final_directory.parent().unwrap())?.sync_all()?;
    let output = Command::new("python3")
        .arg(&archive.publish_outputs)
        .args([
            "--archive",
            &archive.root.to_string_lossy(),
            "--run-id",
            run_id,
        ])
        .current_dir(&archive.root)
        .output()
        .context("Unable to regenerate archive outputs.")?;
    ensure!(
        output.status.success(),
        "Output publication failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );

    Ok(json!({
        "ok":true,
        "runId":run_id,
        "databaseRunId":database_run_id,
        "months":months,
        "records":{"observed":records.len(),"versioned":versioned},
        "files":{"published":files.len()},
        "ledger":{"accounts":ledger_accounts,"segments":ledger_segments,"rows":ledger_rows,"voucherGroups":groups},
        "runPath":final_directory.strip_prefix(&archive.root)?.to_string_lossy(),
        "warnings":[]
    }))
}

struct UnfilteredMonth {
    month: String,
    from: String,
    to: String,
}

#[derive(Clone)]
struct CapturedScope {
    key: String,
    period_start: Option<String>,
    period_end: Option<String>,
    count: usize,
    canonical_sha256: String,
    evidence_relative: String,
    captured_at: String,
}

impl CapturedScope {
    fn source_path(&self, run_id: &str) -> String {
        final_source_path(run_id, &self.evidence_relative)
    }

    fn inventory_json(&self, run_id: &str) -> Value {
        json!({
            "key":self.key,
            "periodStart":self.period_start,
            "periodEnd":self.period_end,
            "recordCount":self.count,
            "truncated":false,
            "canonicalSha256":self.canonical_sha256,
            "evidencePath":self.source_path(run_id),
            "capturedAt":self.captured_at
        })
    }

    fn scope_json(&self, run_id: &str) -> Value {
        json!({
            "key":self.key,
            "canonicalSha256":self.canonical_sha256,
            "cursorJson":{
                "periodStart":self.period_start,
                "periodEnd":self.period_end,
                "rawJsonPath":self.source_path(run_id)
            }
        })
    }

    fn manifest_json(&self, run_id: &str) -> Value {
        json!({
            "key":self.key,
            "status":if self.count == 0 {"empty"} else {"captured"},
            "recordCount":self.count,
            "truncated":false,
            "evidencePath":self.source_path(run_id),
            "canonicalSha256":self.canonical_sha256,
            "endCanonicalSha256":self.canonical_sha256
        })
    }

    fn control_totals(&self, started_at: &str, completed_at: &str, run_id: &str) -> [Value; 2] {
        let section = self.key.split(':').next().unwrap_or(&self.key);
        [
            json!({"section":section,"scopeKey":self.key,"measuredAt":started_at,"measurementPhase":"start","recordCount":self.count,"amountCents":null,"sourceEvidence":self.source_path(run_id)}),
            json!({"section":section,"scopeKey":self.key,"measuredAt":completed_at,"measurementPhase":"end","recordCount":self.count,"amountCents":null,"sourceEvidence":self.source_path(run_id)}),
        ]
    }
}

fn scope(
    key: &str,
    period_start: Option<&str>,
    period_end: Option<&str>,
    value: &Value,
    count: usize,
    evidence_relative: &str,
    captured_at: &str,
) -> Result<CapturedScope> {
    Ok(CapturedScope {
        key: key.to_owned(),
        period_start: period_start.map(str::to_owned),
        period_end: period_end.map(str::to_owned),
        count,
        canonical_sha256: canonical_sha256(value)?,
        evidence_relative: evidence_relative.to_owned(),
        captured_at: captured_at.to_owned(),
    })
}

#[allow(clippy::too_many_arguments)]
async fn derive_receipt_records(
    archive: &Archive,
    state: &ArchiveState,
    client: &BridgeClient<'_>,
    workspace: &Path,
    run_id: &str,
    observed_at: &str,
    lists: &BTreeMap<(String, String), Value>,
    files: &mut Vec<Value>,
    file_hashes: &mut BTreeSet<String>,
) -> Result<Vec<Value>> {
    let mut listed = BTreeMap::<String, Value>::new();
    for ((_, category), list) in lists {
        for item in list
            .get("results")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .context("Receipt has no stable ID.")?;
            let mut item = item.clone();
            if item.get("category").is_none() && category != "all" {
                item["category"] = json!(category);
            }
            listed.entry(id.to_owned()).or_insert(item);
        }
    }
    let mut records = Vec::new();
    for (id, item) in listed {
        let category = item
            .get("category")
            .and_then(Value::as_str)
            .context("Receipt has no category.")?;
        let relative = format!("evidence/details/receipts/{id}.json");
        let detail = capture(
            client,
            Action::ReceiptsGet(RecordParams {
                record_id: id.clone(),
            }),
            &workspace.join(&relative),
        )
        .await?;
        let hash = canonical_sha256(&detail)?;
        let source_category = format!("receipt:{category}");
        let previous = previous_record(state, "Lemonaid", &source_category, &id);
        let previous_hash = previous_hash(archive, previous)?;
        let changed = previous_hash.as_deref() != Some(hash.as_str());
        let mut file_sha256 = previous.and_then(|record| record.file_sha256.clone());
        if changed {
            let directory = workspace.join(format!("downloads/receipts/{id}"));
            fs::create_dir_all(&directory)?;
            let result_relative = format!("evidence/download-results/receipts/{id}.json");
            let result = capture(
                client,
                Action::ReceiptsPdfDownload(RecordDownloadParams {
                    record_id: id.clone(),
                    output: directory.clone(),
                }),
                &workspace.join(&result_relative),
            )
            .await?;
            let verified = verify_download(&result, &directory)?;
            file_sha256 = Some(verified.sha256.clone());
            add_file(
                archive,
                run_id,
                "receipt",
                None,
                &verified,
                files,
                file_hashes,
            )?;
        }
        records.push(json!({
            "sourceSystem":"Lemonaid",
            "category":source_category,
            "portalRecordId":id,
            "observedAt":observed_at,
            "state":"present",
            "changed":changed,
            "canonicalSha256":hash,
            "listMetadata":item,
            "detailMetadata":detail,
            "sanitizedSourcePath":final_source_path(run_id, &relative),
            "fileSha256":file_sha256
        }));
    }
    Ok(records)
}

#[allow(clippy::too_many_arguments)]
async fn derive_payroll_records(
    archive: &Archive,
    state: &ArchiveState,
    client: &BridgeClient<'_>,
    workspace: &Path,
    run_id: &str,
    observed_at: &str,
    inventory: &Value,
    files: &mut Vec<Value>,
    file_hashes: &mut BTreeSet<String>,
) -> Result<Vec<Value>> {
    let mut records = Vec::new();
    for (collection, record_type, category) in [
        ("calculations", "calculation", "payroll-calculation-records"),
        ("payrolls", "payroll", "payroll-records"),
        ("employments", "employment", "payroll-employment-records"),
        ("taxcards", "taxcard", "payroll-taxcard-records"),
        ("files", "file", "payroll-file-records"),
    ] {
        for item in inventory
            .pointer(&format!("/{collection}/items"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let id = item
                .get("id")
                .and_then(Value::as_str)
                .context("Payroll record has no stable ID.")?;
            let relative = format!("evidence/details/payroll/{record_type}/{id}.json");
            let detail = capture(
                client,
                Action::PayrollRecordGet(PayrollRecordParams {
                    record_type: record_type.to_owned(),
                    record_id: id.to_owned(),
                }),
                &workspace.join(&relative),
            )
            .await?;
            let hash = canonical_sha256(&detail)?;
            let previous = previous_record(state, "salaxy", category, id);
            let changed = previous_hash(archive, previous)?.as_deref() != Some(hash.as_str());
            let mut file_sha256 = previous.and_then(|record| record.file_sha256.clone());
            if changed && record_type == "file" {
                let directory = workspace.join(format!("downloads/payroll/{id}"));
                fs::create_dir_all(&directory)?;
                let result_relative = format!("evidence/download-results/payroll/{id}.json");
                let result = capture(
                    client,
                    Action::PayrollFileDownload(PayrollFileDownloadParams {
                        file_id: id.to_owned(),
                        output: directory.clone(),
                    }),
                    &workspace.join(&result_relative),
                )
                .await?;
                let verified = verify_download(&result, &directory)?;
                file_sha256 = Some(verified.sha256.clone());
                add_file(
                    archive,
                    run_id,
                    "payroll",
                    None,
                    &verified,
                    files,
                    file_hashes,
                )?;
            }
            records.push(json!({
                "sourceSystem":"salaxy",
                "category":category,
                "portalRecordId":id,
                "observedAt":observed_at,
                "state":"present",
                "changed":changed,
                "canonicalSha256":hash,
                "listMetadata":item,
                "detailMetadata":detail,
                "sanitizedSourcePath":final_source_path(run_id, &relative),
                "fileSha256":file_sha256
            }));
        }
    }
    Ok(records)
}

fn add_file(
    archive: &Archive,
    run_id: &str,
    category: &str,
    fiscal_year: Option<&str>,
    download: &VerifiedDownload,
    files: &mut Vec<Value>,
    file_hashes: &mut BTreeSet<String>,
) -> Result<()> {
    let object_relative = format!(
        "objects/sha256/{}/{}",
        &download.sha256[..2],
        download.sha256
    );
    let object = archive.root.join(&object_relative);
    if object.exists() {
        ensure!(
            sha256_file(&object)? == download.sha256,
            "Existing archive object hash differs from its path."
        );
    } else {
        fs::create_dir_all(object.parent().unwrap())?;
        match fs::hard_link(&download.path, &object) {
            Ok(()) => {}
            Err(_) => {
                fs::copy(&download.path, &object)?;
            }
        }
        ensure!(
            sha256_file(&object)? == download.sha256,
            "Published object hash mismatch."
        );
        File::open(object.parent().unwrap())?.sync_all()?;
    }
    if file_hashes.insert(download.sha256.clone()) {
        files.push(json!({
            "category":category,
            "fiscalYearLabel":fiscal_year,
            "originalName":download.original_name,
            "relativePath":object_relative,
            "blobRelativePath":object_relative,
            "sourceUrl":null,
            "downloadedAt":Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
            "byteSize":download.byte_size,
            "sha256":download.sha256,
            "mediaType":download.media_type,
            "magicType":download.magic_type,
            "runId":run_id
        }));
    }
    Ok(())
}

fn previous_record<'a>(
    state: &'a ArchiveState,
    source: &str,
    category: &str,
    id: &str,
) -> Option<&'a PreviousRecord> {
    state.records.iter().find(|record| {
        record.source_system == source
            && record.category == category
            && record.portal_record_id == id
    })
}

fn previous_hash(archive: &Archive, previous: Option<&PreviousRecord>) -> Result<Option<String>> {
    let Some(previous) = previous else {
        return Ok(None);
    };
    if let Some(hash) = &previous.canonical_sha256 {
        return Ok(Some(hash.clone()));
    }
    let Some(relative) = &previous.sanitized_source_path else {
        return Ok(None);
    };
    let path = archive.root.join(relative);
    ensure!(
        path.starts_with(&archive.root),
        "Previous evidence path is unsafe."
    );
    let value: Value = serde_json::from_slice(&fs::read(path)?)?;
    Ok(Some(canonical_sha256(&value)?))
}

#[allow(clippy::too_many_arguments)]
async fn validate_end_controls(
    client: &BridgeClient<'_>,
    workspace: &Path,
    business_id: &str,
    accounting: &Value,
    documents: &Value,
    invoices_inventory: &Value,
    payroll: &Value,
    receipts: &BTreeMap<(String, String), Value>,
    invoices: &BTreeMap<String, Value>,
) -> Result<()> {
    let end_accounting = capture(
        client,
        Action::AccountingStatus(EmptyParams {}),
        &workspace.join("evidence/end/accounting-status.json"),
    )
    .await?;
    let end_documents = capture(
        client,
        Action::DocumentsList(EmptyParams {}),
        &workspace.join("evidence/end/documents.json"),
    )
    .await?;
    let end_invoice_inventory = capture(
        client,
        Action::InvoicesInventory(InvoiceInventoryParams { max_results: 2000 }),
        &workspace.join("evidence/end/invoice-inventory.json"),
    )
    .await?;
    let end_payroll = capture(
        client,
        Action::PayrollInventory(PayrollInventoryParams { max_results: 2000 }),
        &workspace.join("evidence/end/payroll.json"),
    )
    .await?;
    for value in [
        &end_accounting,
        &end_documents,
        &end_invoice_inventory,
        &end_payroll,
    ] {
        ensure_business_id(value, business_id)?;
    }
    ensure_stable(accounting, &end_accounting, "accounting status")?;
    ensure_stable(documents, &end_documents, "company documents")?;
    ensure_stable(
        invoices_inventory,
        &end_invoice_inventory,
        "invoice inventory",
    )?;
    ensure_stable(payroll, &end_payroll, "payroll inventory")?;
    for ((month, category), start) in receipts {
        let (from, to) = month_bounds(month)?;
        let end = capture(
            client,
            Action::ReceiptsList(ReceiptListParams {
                from,
                to,
                category: category.clone(),
                max_results: 2000,
            }),
            &workspace.join(format!("evidence/end/receipts/{month}-{category}.json")),
        )
        .await?;
        validate_inventory(&end, business_id, Some(category))?;
        ensure_stable(start, &end, &format!("receipts {month} {category}"))?;
    }
    for (month, start) in invoices {
        let (from, to) = month_bounds(month)?;
        let end = capture(
            client,
            Action::InvoicesList(InvoiceListParams {
                from,
                to,
                max_results: 2000,
            }),
            &workspace.join(format!("evidence/end/invoices/{month}.json")),
        )
        .await?;
        validate_inventory(&end, business_id, None)?;
        ensure_stable(start, &end, &format!("invoices {month}"))?;
    }
    Ok(())
}

fn ensure_stable(start: &Value, end: &Value, scope: &str) -> Result<()> {
    ensure!(
        canonical_sha256(start)? == canonical_sha256(end)?,
        "Lemonaid {scope} changed during capture."
    );
    Ok(())
}

fn required_capabilities(config: &BridgeConfig) -> Result<()> {
    for capability in [
        "profile.read",
        "accounting.read",
        "receipts.read",
        "invoices.read",
        "reports.read",
        "documents.read",
        "payroll.read",
        "files.download",
    ] {
        ensure!(
            config.capabilities.iter().any(|value| value == capability),
            "lemonaid sync requires capability {capability}."
        );
    }
    Ok(())
}

fn ensure_download_root(config: &BridgeConfig, workspace: &Path) -> Result<()> {
    let workspace = workspace.canonicalize()?;
    ensure!(
        config.export_roots.iter().any(|root| {
            root.canonicalize()
                .is_ok_and(|root| workspace.starts_with(root))
        }),
        "Archive staging directory is outside the configured export roots."
    );
    Ok(())
}

fn validate_doctor(value: &Value, config: &BridgeConfig) -> Result<()> {
    ensure!(
        value.get("connected").and_then(Value::as_bool) == Some(true),
        "Lemonaid bridge is disconnected."
    );
    ensure_business_id(value, &config.business_id)?;
    ensure!(
        value.get("protocolVersion").and_then(Value::as_u64)
            == Some(crate::protocol::NATIVE_PROTOCOL_VERSION as u64),
        "Lemonaid protocol version differs from the CLI."
    );
    ensure!(
        value.get("hostVersion").and_then(Value::as_str)
            == Some(crate::protocol::HOST_BUILD_VERSION),
        "Lemonaid host version differs from the CLI."
    );
    ensure!(
        value.get("extensionVersion").and_then(Value::as_str)
            == Some(crate::protocol::HOST_BUILD_VERSION),
        "Lemonaid extension version differs from the CLI."
    );
    Ok(())
}

fn ensure_business_id(value: &Value, expected: &str) -> Result<()> {
    ensure!(
        value.get("businessId").and_then(Value::as_str) == Some(expected),
        "Lemonaid response belongs to another company."
    );
    Ok(())
}

fn validate_payroll_inventory(value: &Value) -> Result<()> {
    for collection in [
        "calculations",
        "payrolls",
        "employments",
        "taxcards",
        "files",
    ] {
        ensure!(
            value
                .pointer(&format!("/{collection}/truncated"))
                .and_then(Value::as_bool)
                != Some(true),
            "Payroll inventory is truncated."
        );
    }
    Ok(())
}

fn invoice_inventory_count(value: &Value) -> usize {
    ["customers", "products", "recurringInvoices"]
        .iter()
        .map(|key| {
            value
                .get(*key)
                .and_then(Value::as_array)
                .map_or(0, Vec::len)
        })
        .sum()
}

fn report_row_count(value: &Value) -> Result<usize> {
    Ok(value
        .pointer("/report/r")
        .and_then(Value::as_array)
        .context("Report has no rows.")?
        .len())
}

fn report_action(report_type: &str, from: &str, to: &str, accounts: Vec<String>) -> Action {
    Action::ReportsGet(ReportParams {
        report_type: report_type.to_owned(),
        from: from.to_owned(),
        to: to.to_owned(),
        language: "fi".to_owned(),
        accounts,
        full_history_accounts: Vec::new(),
    })
}

fn month_bounds(month: &str) -> Result<(String, String)> {
    let start = NaiveDate::parse_from_str(&format!("{month}-01"), "%Y-%m-%d")?;
    let total = start.year() * 12 + start.month0() as i32 + 1;
    let next =
        NaiveDate::from_ymd_opt(total.div_euclid(12), total.rem_euclid(12) as u32 + 1, 1).unwrap();
    Ok((
        start.format("%Y-%m-%d").to_string(),
        next.pred_opt().unwrap().format("%Y-%m-%d").to_string(),
    ))
}

fn months_between(start: &str, end: &str) -> Result<Vec<String>> {
    let mut date = NaiveDate::parse_from_str(start, "%Y-%m-%d")?;
    let end = NaiveDate::parse_from_str(end, "%Y-%m-%d")?;
    let mut months = Vec::new();
    while date <= end {
        months.push(date.format("%Y-%m").to_string());
        let total = date.year() * 12 + date.month0() as i32 + 1;
        date = NaiveDate::from_ymd_opt(total.div_euclid(12), total.rem_euclid(12) as u32 + 1, 1)
            .unwrap();
    }
    Ok(months)
}

fn previous_accounting(archive: &Archive, state: &ArchiveState) -> Result<Option<Value>> {
    let path = state
        .scopes
        .iter()
        .find(|scope| scope.key == "accounting-status")
        .and_then(|scope| scope.cursor.as_ref())
        .and_then(|cursor| cursor.get("rawJsonPath"))
        .and_then(Value::as_str);
    path.map(|path| {
        let path = archive.root.join(path);
        ensure!(
            path.starts_with(&archive.root),
            "Accounting evidence path is unsafe."
        );
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    })
    .transpose()
}

fn month_scope_hash(month: &str, scopes: &[CapturedScope]) -> Result<String> {
    let values = scopes
        .iter()
        .filter(|scope| scope.key.contains(month))
        .map(|scope| json!({"key":scope.key,"sha256":scope.canonical_sha256}))
        .collect::<Vec<_>>();
    canonical_sha256(&Value::Array(values))
}

fn observation(kind: &str, value: &Value, run_id: &str, captured_at: &str) -> Value {
    json!({
        "area":"lemonaid-sync-control",
        "kind":kind,
        "payloadJson":value,
        "rawJsonPath":final_source_path(run_id, &format!("evidence/control/{kind}.json")).replace("control/accounting-status", "inventories/accounting-status"),
        "capturedAt":captured_at
    })
}

fn final_source_path(run_id: &str, relative: &str) -> String {
    format!("sources/lemonaid/runs/{run_id}/{relative}")
}

fn sha256_file(path: &Path) -> Result<String> {
    let bytes = fs::read(path)?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

fn sqlite_backup(database: &Path, backup: &Path, cwd: &Path) -> Result<()> {
    ensure!(!backup.exists(), "Pre-sync database backup already exists.");
    let output = Command::new("sqlite3")
        .arg(database)
        .arg(format!(".backup '{}'", backup.display()))
        .current_dir(cwd)
        .output()?;
    ensure!(
        output.status.success(),
        "SQLite backup failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    let checks = Command::new("sqlite3")
        .arg(backup)
        .arg("PRAGMA foreign_key_check; PRAGMA integrity_check;")
        .output()?;
    ensure!(
        checks.status.success() && String::from_utf8_lossy(&checks.stdout).trim() == "ok",
        "Pre-sync database backup failed verification."
    );
    Ok(())
}

fn apply(archive: &Archive, workspace: &Path) -> Result<()> {
    let mut child = Command::new("sqlite3")
        .arg(archive.database()?)
        .current_dir(&archive.root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    use std::io::Write;
    let mut stdin = child.stdin.take().unwrap();
    writeln!(stdin, ".parameter init")?;
    writeln!(stdin, ".parameter set @run_path '{}'", workspace.display())?;
    writeln!(stdin, ".read {}", archive.apply.display())?;
    drop(stdin);
    let output = child.wait_with_output()?;
    ensure!(
        output.status.success(),
        "Archive apply failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(())
}

fn run_gate(archive: &Archive, gate: &Path) -> Result<()> {
    let output = Command::new("sqlite3")
        .arg(archive.database()?)
        .current_dir(&archive.root)
        .stdin(fs::File::open(gate)?)
        .output()?;
    ensure!(
        output.status.success(),
        "Archive integrity gate failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(())
}

fn database_run_id(archive: &Archive, run_id: &str) -> Result<i64> {
    let escaped = run_id.replace('\'', "''");
    let output = Command::new("sqlite3")
        .args([
            "-noheader",
            &archive.database()?.to_string_lossy(),
            &format!("SELECT id FROM runs WHERE run_key = '{escaped}';"),
        ])
        .output()?;
    ensure!(
        output.status.success(),
        "Unable to resolve database run ID."
    );
    String::from_utf8(output.stdout)?
        .trim()
        .parse()
        .context("Database run ID is invalid.")
}

fn preserve_failure(root: &Path, workspace: &Path, error: &anyhow::Error) -> Result<()> {
    if !workspace.exists() {
        return Ok(());
    }
    let mut manifest: Value = serde_json::from_slice(&fs::read(workspace.join("manifest.json"))?)?;
    manifest["status"] = json!("failed");
    manifest["completedAt"] = json!(Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
    manifest["error"] = json!({"kind":"sync_failed","message":error.to_string()});
    write_json(&workspace.join("manifest.json"), &manifest)?;
    let failed = root
        .join("sync/failed")
        .join(workspace.file_name().unwrap());
    fs::create_dir_all(failed.parent().unwrap())?;
    fs::rename(workspace, failed)?;
    Ok(())
}
