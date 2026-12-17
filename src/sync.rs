mod capture;
mod derive;
pub(crate) mod plan;

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, ensure};
use chrono::{Datelike, NaiveDate, Utc};
use clap::Args;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::archive;
use crate::client::BridgeClient;
use crate::config::BridgeConfig;
use crate::protocol::{
    Action, DocumentPdfParams, EmptyParams, InvoiceInventoryParams, InvoiceListParams,
    PayrollFileDownloadParams, PayrollInventoryParams, PayrollRecordParams, ReceiptListParams,
    RecordDownloadParams, RecordParams, ReportParams,
};

use self::capture::{
    VerifiedDownload, capture, collection_count, validate_inventory, verify_download, write_json,
};
use self::derive::{MonthlyReports, canonical_sha256, derive_ledger, report_accounts};
use self::plan::{
    Archive, ArchiveState, FiscalYear, PreviousRecord, baseline_months, fiscal_years_from_profile,
    has_scope, select_incremental_months, should_capture_ledger_year,
};

#[derive(Args)]
pub struct SyncArgs {
    /// Provider-neutral bookkeeping archive root, or an existing empty directory
    #[arg(long, value_name = "PATH")]
    archive: PathBuf,
    /// Print machine-readable JSON
    #[arg(long)]
    json: bool,
}

pub async fn run(args: SyncArgs, config: &BridgeConfig) -> Result<()> {
    progress("checking archive");
    required_capabilities(config)?;
    let root = archive::validate_root(&args.archive, config)?;
    let _lock = archive::lock(&root)?;
    let empty = archive::is_empty_archive(&root)?;
    let mut existing_archive = if empty {
        None
    } else {
        let archive = Archive::load(&root)?;
        ensure!(
            archive.config.company.business_id == config.business_id,
            "Archive and bridge Business IDs differ."
        );
        recover_committed_publications(&archive)?;
        run_gate(&archive, &archive.integrity)?;
        Some(archive)
    };
    let client = BridgeClient::new(&config.hmac_secret);

    progress("checking Lemonaid connection and company");
    let doctor = client.request(Action::Doctor(EmptyParams {})).await?;
    validate_doctor(&doctor, config)?;
    let profile = client.request(Action::ProfileGet(EmptyParams {})).await?;
    ensure_business_id(&profile, &config.business_id)?;
    let profile_years = fiscal_years_from_profile(&profile)?;
    if empty {
        let company_name = profile
            .pointer("/customer/fields/nimi")
            .and_then(Value::as_str);
        archive::initialize(&root, &config.business_id, company_name)?;
    }

    let mut archive = match existing_archive.take() {
        Some(archive) => archive,
        None => Archive::load(&root)?,
    };
    ensure!(
        archive.config.company.business_id == config.business_id,
        "Archive and bridge Business IDs differ."
    );
    if empty {
        run_gate(&archive, &archive.integrity)?;
    }
    let initial_state = archive.state()?;
    progress("backing up archive database");
    let backup = archive.root.join("manifests/bookkeeping-pre-sync.sqlite");
    sqlite_backup(&archive.database()?, &backup, &archive.root)?;
    let baseline = !initial_state.baseline_complete;
    let previous_accounting = previous_accounting(&archive, &initial_state)?;
    let portal_version = doctor
        .get("extensionVersion")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
        .to_owned();
    let mut summaries = Vec::new();

    progress("catalog: capturing inventories");
    let catalog_result = preserve_unit_failure(
        &archive,
        execute_catalog(
            &archive,
            &initial_state,
            config,
            &client,
            &doctor,
            &profile,
            &profile_years,
            &portal_version,
        ),
    )
    .await;
    let catalog = publish_after_partial_failure(catalog_result, &archive, &summaries)?;
    progress("catalog: complete");
    summaries.push(catalog);
    archive = Archive::load(&root)?;
    let mut state = archive.state()?;
    let accounting = load_latest_accounting(&archive, &state)?;
    let today = Utc::now().date_naive();
    let months = if baseline {
        baseline_months(&profile_years, today)?
    } else {
        select_incremental_months(today, &state, &accounting, previous_accounting.as_ref())
    };

    let month_count = months.len();
    for (index, month) in months.into_iter().enumerate() {
        progress(&format!(
            "records {month}: starting ({}/{month_count})",
            index + 1
        ));
        let key = format!("records:{month}");
        if baseline && has_scope(&state, &key) {
            continue;
        }
        let result = preserve_unit_failure(
            &archive,
            execute_records(&archive, &state, config, &client, &month, &portal_version),
        )
        .await;
        let summary = publish_after_partial_failure(result, &archive, &summaries)?;
        progress(&format!("records {month}: complete"));
        summaries.push(summary);
        state = archive.state()?;
    }

    let today_text = today.format("%Y-%m-%d").to_string();
    let mut ledger_years = state
        .fiscal_years
        .iter()
        .filter(|year| should_capture_ledger_year(&state, year, baseline, &today_text))
        .cloned()
        .collect::<Vec<_>>();
    ledger_years.sort_by(|left, right| left.starts_on.cmp(&right.starts_on));
    for year in ledger_years {
        progress(&format!(
            "ledger {} to {}: starting",
            year.starts_on, year.ends_on
        ));
        let result = preserve_unit_failure(
            &archive,
            execute_ledger(&archive, &state, config, &client, &year, &portal_version),
        )
        .await;
        let summary = publish_after_partial_failure(result, &archive, &summaries)?;
        progress(&format!(
            "ledger {} to {}: complete",
            year.starts_on, year.ends_on
        ));
        summaries.push(summary);
        state = archive.state()?;
    }

    if baseline {
        let before = staging_workspaces(&root)?;
        let summary = match execute_baseline_completion(&archive, &state, config, &portal_version) {
            Ok(summary) => summary,
            Err(error) => {
                for workspace in staging_workspaces(&root)?.difference(&before) {
                    if !recover_committed_workspace(&archive, workspace)? {
                        preserve_failure(&root, workspace, &error)?;
                    }
                }
                return publish_after_partial_failure(Err(error), &archive, &summaries);
            }
        };
        summaries.push(summary);
    }
    progress("publishing portable outputs");
    publish_outputs(
        &archive,
        summaries.last().and_then(|value| value["runId"].as_str()),
    )?;
    let result = json!({
        "ok": true,
        "archive": archive.root,
        "bootstrapped": empty,
        "units": summaries,
    });
    if args.json {
        println!("{}", serde_json::to_string_pretty(&result)?);
    } else {
        println!("lemonaid sync");
        println!("  archive   {}", archive.root.display());
        println!(
            "  bootstrap {}",
            if empty { "complete" } else { "existing" }
        );
        println!(
            "  units     {} complete",
            result["units"].as_array().map_or(0, Vec::len)
        );
    }
    progress("complete");
    Ok(())
}

fn progress(message: &str) {
    eprintln!("lemonaid sync: {message}");
}

#[allow(clippy::too_many_arguments)]
async fn execute_catalog(
    archive: &Archive,
    state: &ArchiveState,
    config: &BridgeConfig,
    client: &BridgeClient<'_>,
    doctor: &Value,
    profile: &Value,
    fiscal_years: &[FiscalYear],
    portal_version: &str,
) -> Result<Value> {
    let unit = "catalog";
    let (run_id, workspace, started_at) = prepare_workspace(archive, unit, state)?;
    write_json(&workspace.join("evidence/control/doctor.json"), doctor)?;
    write_json(&workspace.join("evidence/control/profile.json"), profile)?;
    let accounting = capture(
        client,
        Action::AccountingStatus(EmptyParams {}),
        &workspace.join("evidence/inventories/accounting-status.json"),
    )
    .await?;
    let documents = capture(
        client,
        Action::DocumentsList(EmptyParams {}),
        &workspace.join("evidence/inventories/documents.json"),
    )
    .await?;
    let invoice_inventory = capture(
        client,
        Action::InvoicesInventory(InvoiceInventoryParams { max_results: 2000 }),
        &workspace.join("evidence/inventories/invoices.json"),
    )
    .await?;
    let payroll = capture(
        client,
        Action::PayrollInventory(PayrollInventoryParams { max_results: 2000 }),
        &workspace.join("evidence/inventories/payroll.json"),
    )
    .await?;
    for value in [&accounting, &documents, &invoice_inventory, &payroll] {
        ensure_business_id(value, &config.business_id)?;
    }
    validate_accounting_status(&accounting)?;
    validate_documents_inventory(&documents)?;
    validate_invoice_inventory(&invoice_inventory)?;
    validate_payroll_inventory(&payroll)?;
    progress(&format!(
        "catalog: {} company documents, {} invoice references, {} payroll records",
        documents.get("count").and_then(Value::as_u64).unwrap(),
        invoice_inventory_count(&invoice_inventory)?,
        collection_count(&payroll)
    ));
    let mut scopes = vec![
        scope(
            "accounting-status",
            None,
            None,
            &accounting,
            accounting
                .pointer("/status/fields")
                .and_then(Value::as_object)
                .unwrap()
                .len(),
            "evidence/inventories/accounting-status.json",
            &started_at,
        )?,
        scope(
            "documents",
            None,
            None,
            &documents,
            documents.get("count").and_then(Value::as_u64).unwrap() as usize,
            "evidence/inventories/documents.json",
            &started_at,
        )?,
        scope(
            "invoice-inventory",
            None,
            None,
            &invoice_inventory,
            invoice_inventory_count(&invoice_inventory)?,
            "evidence/inventories/invoices.json",
            &started_at,
        )?,
        scope(
            "payroll-inventory",
            None,
            None,
            &payroll,
            collection_count(&payroll) as usize,
            "evidence/inventories/payroll.json",
            &started_at,
        )?,
    ];
    let mut files = Vec::new();
    let mut hashes = state.files.iter().map(|file| file.sha256.clone()).collect();
    let mut records = derive_company_document_records(
        archive,
        state,
        client,
        &workspace,
        &run_id,
        &started_at,
        &documents,
        &mut files,
        &mut hashes,
    )
    .await?;
    records.extend(
        derive_payroll_records(
            archive,
            state,
            client,
            &workspace,
            &run_id,
            &started_at,
            &payroll,
            &mut files,
            &mut hashes,
        )
        .await?,
    );
    let end = validate_catalog_end_controls(
        client,
        &workspace,
        &config.business_id,
        &accounting,
        &documents,
        &invoice_inventory,
        &payroll,
    )
    .await?;
    scopes[0] = scopes[0].clone().with_end(
        &end.accounting,
        end.accounting
            .pointer("/status/fields")
            .and_then(Value::as_object)
            .unwrap()
            .len(),
        "evidence/end/accounting-status.json".into(),
    )?;
    scopes[1] = scopes[1].clone().with_end(
        &end.documents,
        end.documents.get("count").and_then(Value::as_u64).unwrap() as usize,
        "evidence/end/documents.json".into(),
    )?;
    scopes[2] = scopes[2].clone().with_end(
        &end.invoices,
        invoice_inventory_count(&end.invoices)?,
        "evidence/end/invoice-inventory.json".into(),
    )?;
    scopes[3] = scopes[3].clone().with_end(
        &end.payroll,
        collection_count(&end.payroll) as usize,
        "evidence/end/payroll.json".into(),
    )?;
    let today = Utc::now().date_naive().format("%Y-%m-%d").to_string();
    let mut authorization_warnings = Vec::new();
    let years = fiscal_years
        .iter()
        .map(|year| {
            let authorize_ledger = state
                .fiscal_years
                .iter()
                .find(|existing| existing.provider_id == year.provider_id)
                .map_or(state.authorize_new_ledger_years, |existing| {
                    existing.ledger_authorized
                });
            if !authorize_ledger && !year.locked && year.starts_on <= today {
                authorization_warnings.push(json!({
                    "checkName":"ledger-authorization",
                    "scope":format!("ledger:{}_{}", year.starts_on, year.ends_on),
                    "status":"warning",
                    "details":format!("Fiscal year {} requires archive-owned ledger authorization.", year.label)
                }));
            }
            json!({
                "providerId": year.provider_id,
                "label": year.label,
                "startsOn": year.starts_on,
                "endsOn": year.ends_on,
                "locked": year.locked,
                "authorizeLedger": authorize_ledger,
                "evidencePath": final_source_path(&run_id, "evidence/control/profile.json")
            })
        })
        .collect();
    finalize_unit(UnitData {
        archive,
        state,
        workspace: &workspace,
        run_id: &run_id,
        unit,
        started_at: &started_at,
        portal_version,
        business_id: &config.business_id,
        records,
        files,
        ledger: None,
        scopes,
        fiscal_years: years,
        observations: vec![
            observation("doctor", doctor, &run_id, &started_at),
            observation("profile", profile, &run_id, &started_at),
            observation("accounting-status", &accounting, &run_id, &started_at),
        ],
        baseline_complete: false,
        warnings: authorization_warnings,
    })
}

async fn execute_records(
    archive: &Archive,
    state: &ArchiveState,
    config: &BridgeConfig,
    client: &BridgeClient<'_>,
    month: &str,
    portal_version: &str,
) -> Result<Value> {
    let unit = format!("records:{month}");
    let (run_id, workspace, started_at) = prepare_workspace(archive, &unit, state)?;
    let (from, to) = month_bounds(month)?;
    let receipt_relative = format!("evidence/receipts/{month}-all.json");
    let receipts = capture(
        client,
        Action::ReceiptsList(ReceiptListParams {
            from: from.clone(),
            to: to.clone(),
            category: "all".into(),
            max_results: 2000,
        }),
        &workspace.join(&receipt_relative),
    )
    .await?;
    let receipt_count = validate_inventory(&receipts, &config.business_id, Some("all"))?;
    let invoice_relative = format!("evidence/invoices/{month}.json");
    let invoices = capture(
        client,
        Action::InvoicesList(InvoiceListParams {
            from: from.clone(),
            to: to.clone(),
            max_results: 2000,
        }),
        &workspace.join(&invoice_relative),
    )
    .await?;
    let invoice_count = validate_inventory(&invoices, &config.business_id, None)?;
    progress(&format!(
        "records {month}: {receipt_count} receipts, {invoice_count} outgoing invoices"
    ));
    let mut lists = BTreeMap::new();
    lists.insert((month.to_owned(), "all".to_owned()), receipts.clone());
    let mut files = Vec::new();
    let mut hashes = state.files.iter().map(|file| file.sha256.clone()).collect();
    let mut records = derive_receipt_records(
        archive,
        state,
        client,
        &workspace,
        &run_id,
        &started_at,
        &lists,
        &mut files,
        &mut hashes,
    )
    .await?;
    let receipt_ids = inventory_ids(&receipts)?;
    append_absent_month_records(
        &mut records,
        state,
        month,
        "Lemonaid",
        &["receipt"],
        &receipt_ids,
        &started_at,
    );
    records.extend(
        derive_invoice_records(
            archive,
            state,
            client,
            &workspace,
            &run_id,
            &started_at,
            &invoices,
        )
        .await?,
    );
    let invoice_ids = inventory_ids(&invoices)?;
    append_absent_month_records(
        &mut records,
        state,
        month,
        "Lemonaid",
        &["outgoing-invoice"],
        &invoice_ids,
        &started_at,
    );
    let receipts_end = capture(
        client,
        Action::ReceiptsList(ReceiptListParams {
            from: from.clone(),
            to: to.clone(),
            category: "all".into(),
            max_results: 2000,
        }),
        &workspace.join(format!("evidence/end/receipts/{month}-all.json")),
    )
    .await?;
    let invoices_end = capture(
        client,
        Action::InvoicesList(InvoiceListParams {
            from: from.clone(),
            to: to.clone(),
            max_results: 2000,
        }),
        &workspace.join(format!("evidence/end/invoices/{month}.json")),
    )
    .await?;
    let receipt_end_count = validate_inventory(&receipts_end, &config.business_id, Some("all"))?;
    let invoice_end_count = validate_inventory(&invoices_end, &config.business_id, None)?;
    ensure_stable(&receipts, &receipts_end, &format!("receipts {month}"))?;
    ensure_stable(&invoices, &invoices_end, &format!("invoices {month}"))?;
    let mut scopes = vec![
        scope(
            &format!("receipts:{month}:all"),
            Some(&from),
            Some(&to),
            &receipts,
            receipt_count,
            &receipt_relative,
            &started_at,
        )?
        .with_end(
            &receipts_end,
            receipt_end_count,
            format!("evidence/end/receipts/{month}-all.json"),
        )?,
        scope(
            &format!("invoices:{month}"),
            Some(&from),
            Some(&to),
            &invoices,
            invoice_count,
            &invoice_relative,
            &started_at,
        )?
        .with_end(
            &invoices_end,
            invoice_end_count,
            format!("evidence/end/invoices/{month}.json"),
        )?,
    ];
    let unit_hash = canonical_sha256(&json!({
        "receipts": canonical_sha256(&receipts)?,
        "invoices": canonical_sha256(&invoices)?,
    }))?;
    scopes.push(CapturedScope {
        key: unit.clone(),
        period_start: Some(from),
        period_end: Some(to),
        count: receipt_count + invoice_count,
        canonical_sha256: unit_hash,
        evidence_relative: receipt_relative,
        captured_at: started_at.clone(),
        end_count: None,
        end_canonical_sha256: None,
        end_evidence_relative: None,
        locked_at_capture: None,
    });
    let warnings = if invoice_count > 0 {
        vec![json!({
            "checkName":"invoice-representations", "scope":unit,
            "status":"warning",
            "details":format!("{invoice_count} outgoing invoice records captured. PDF versions and attachments are not captured because representation selection is unverified.")
        })]
    } else {
        vec![]
    };
    finalize_unit(UnitData {
        archive,
        state,
        workspace: &workspace,
        run_id: &run_id,
        unit: &unit,
        started_at: &started_at,
        portal_version,
        business_id: &config.business_id,
        records,
        files,
        ledger: None,
        scopes,
        fiscal_years: vec![],
        observations: vec![],
        baseline_complete: false,
        warnings,
    })
}

async fn derive_invoice_records(
    archive: &Archive,
    state: &ArchiveState,
    client: &BridgeClient<'_>,
    workspace: &Path,
    run_id: &str,
    observed_at: &str,
    inventory: &Value,
) -> Result<Vec<Value>> {
    let mut records = Vec::new();
    for listed in inventory
        .get("results")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let id = listed
            .get("id")
            .and_then(Value::as_str)
            .context("Outgoing invoice list record has no stable ID.")?;
        let relative = format!("evidence/details/invoices/{id}.json");
        let detail = capture(
            client,
            Action::InvoicesGet(RecordParams {
                record_id: id.to_owned(),
            }),
            &workspace.join(&relative),
        )
        .await?;
        let hash = canonical_sha256(&detail)?;
        let previous = previous_record(state, "Lemonaid", "outgoing-invoice", id);
        let changed = previous_hash(archive, previous)?.as_deref() != Some(hash.as_str());
        let previous_source = previous.and_then(|record| record.sanitized_source_path.clone());
        let (detail_metadata, source_path) = if changed {
            (detail, Some(final_source_path(run_id, &relative)))
        } else {
            fs::remove_file(workspace.join(&relative))?;
            (Value::Null, previous_source)
        };
        records.push(json!({
            "sourceSystem":"Lemonaid", "category":"outgoing-invoice",
            "portalRecordId":id, "observedAt":observed_at,
            "changed":changed,
            "state":"present", "canonicalSha256":hash,
            "listMetadata":listed, "detailMetadata":detail_metadata,
            "fileSha256":null,
            "sanitizedSourcePath":source_path
        }));
    }
    Ok(records)
}

async fn execute_ledger(
    archive: &Archive,
    state: &ArchiveState,
    config: &BridgeConfig,
    client: &BridgeClient<'_>,
    year: &FiscalYear,
    portal_version: &str,
) -> Result<Value> {
    let unit = format!("ledger:{}_{}", year.starts_on, year.ends_on);
    let (run_id, workspace, started_at) = prepare_workspace(archive, &unit, state)?;
    let directory = format!("evidence/reports/{}_{}", year.starts_on, year.ends_on);
    fs::create_dir_all(workspace.join(&directory))?;
    progress(&format!("{unit}: discovering monthly accounts"));
    let mut months = Vec::new();
    let mut income_union = BTreeSet::new();
    let mut balance_union = BTreeSet::new();
    for month in months_between(&year.starts_on, &year.ends_on)? {
        let (month_from, month_to) = month_bounds(&month)?;
        let from = month_from.max(year.starts_on.clone());
        let to = month_to.min(year.ends_on.clone());
        let income_path = format!("{directory}/{month}-income.json");
        let balance_path = format!("{directory}/{month}-balance.json");
        let income = capture(
            client,
            report_action("income", &from, &to, vec![]),
            &workspace.join(&income_path),
        )
        .await?;
        let balance = capture(
            client,
            report_action("balance", &from, &to, vec![]),
            &workspace.join(&balance_path),
        )
        .await?;
        let (income_accounts, balance_accounts) =
            report_accounts(&income, &balance, &year.accounts);
        income_union.extend(income_accounts);
        balance_union.extend(balance_accounts);
        months.push((month, from, to, income_path, balance_path));
    }
    let income_accounts = income_union.into_iter().collect::<Vec<_>>();
    let balance_accounts = balance_union.into_iter().collect::<Vec<_>>();
    progress(&format!(
        "{unit}: capturing drilldowns for {} income and {} balance accounts",
        income_accounts.len(),
        balance_accounts.len()
    ));
    let (fy_income, fy_income_path) = capture_report_batches(
        client,
        "income",
        &year.starts_on,
        &year.ends_on,
        &income_accounts,
        &workspace,
        &format!("{directory}/full-income.json"),
    )
    .await?;
    let (fy_balance, fy_balance_path) = capture_report_batches(
        client,
        "balance",
        &year.starts_on,
        &year.ends_on,
        &balance_accounts,
        &workspace,
        &format!("{directory}/full-balance.json"),
    )
    .await?;
    let mut ledger_months = Vec::new();
    for (month, from, to, _, _) in months {
        let (income, income_path) = capture_report_batches(
            client,
            "income",
            &from,
            &to,
            &income_accounts,
            &workspace,
            &format!("{directory}/{month}-income-drilldown.json"),
        )
        .await?;
        let (balance, balance_path) = capture_report_batches(
            client,
            "balance",
            &from,
            &to,
            &balance_accounts,
            &workspace,
            &format!("{directory}/{month}-balance-drilldown.json"),
        )
        .await?;
        ledger_months.push(MonthlyReports {
            period_start: from,
            period_end: to,
            income_accounts: income_accounts.clone(),
            balance_accounts: balance_accounts.clone(),
            income,
            balance,
            income_raw_path: final_source_path(&run_id, &income_path),
            balance_raw_path: final_source_path(&run_id, &balance_path),
            income_fallback: Some(fy_income.clone()),
            balance_fallback: Some(fy_balance.clone()),
            income_fallback_raw_path: Some(final_source_path(&run_id, &fy_income_path)),
            balance_fallback_raw_path: Some(final_source_path(&run_id, &fy_balance_path)),
        });
    }
    progress(&format!("{unit}: checking end controls"));
    let (end_income, end_income_path) = capture_report_batches(
        client,
        "income",
        &year.starts_on,
        &year.ends_on,
        &income_accounts,
        &workspace,
        &format!("evidence/end/reports/{}-income.json", year.provider_id),
    )
    .await?;
    let (end_balance, end_balance_path) = capture_report_batches(
        client,
        "balance",
        &year.starts_on,
        &year.ends_on,
        &balance_accounts,
        &workspace,
        &format!("evidence/end/reports/{}-balance.json", year.provider_id),
    )
    .await?;
    ensure_report_stable(&fy_income, &end_income, "full-year income report")?;
    ensure_report_stable(&fy_balance, &end_balance, "full-year balance report")?;
    let month_count = ledger_months.len();
    let ledger = derive_ledger(&ledger_months, year)?;
    let ledger_value = json!({
        "fiscalYearProviderId": year.provider_id,
        "fiscalYear": year.label,
        "accounts": ledger.accounts,
        "segments": ledger.segments,
        "rows": ledger.rows,
    });
    let rows = ledger_value["rows"].as_array().map_or(0, Vec::len);
    let segments = ledger_value["segments"].as_array().map_or(0, Vec::len);
    let accounts = ledger_value["accounts"].as_array().map_or(0, Vec::len);
    progress(&format!(
        "{unit}: derived {rows} ledger rows across {accounts} accounts"
    ));
    let scope_value = canonical_sha256(&ledger_value)?;
    ensure!(
        segments == accounts * month_count,
        "Ledger segment coverage is incomplete."
    );
    let ledger_scope = CapturedScope {
        key: unit.clone(),
        period_start: Some(year.starts_on.clone()),
        period_end: Some(year.ends_on.clone()),
        count: rows,
        canonical_sha256: scope_value,
        evidence_relative: fy_income_path.clone(),
        captured_at: started_at.clone(),
        end_count: None,
        end_canonical_sha256: None,
        end_evidence_relative: None,
        locked_at_capture: Some(year.locked),
    };
    let income_control = scope(
        &format!("{unit}:income-control"),
        Some(&year.starts_on),
        Some(&year.ends_on),
        &fy_income,
        report_row_count(&fy_income)?,
        &fy_income_path,
        &started_at,
    )?
    .with_end(&end_income, report_row_count(&end_income)?, end_income_path)?;
    let balance_control = scope(
        &format!("{unit}:balance-control"),
        Some(&year.starts_on),
        Some(&year.ends_on),
        &fy_balance,
        report_row_count(&fy_balance)?,
        &fy_balance_path,
        &started_at,
    )?
    .with_end(
        &end_balance,
        report_row_count(&end_balance)?,
        end_balance_path,
    )?;
    finalize_unit(UnitData {
        archive,
        state,
        workspace: &workspace,
        run_id: &run_id,
        unit: &unit,
        started_at: &started_at,
        portal_version,
        business_id: &config.business_id,
        records: vec![],
        files: vec![],
        ledger: Some(ledger_value),
        scopes: vec![ledger_scope, income_control, balance_control],
        fiscal_years: vec![],
        observations: vec![],
        baseline_complete: false,
        warnings: vec![json!({
            "checkName":"ledger-monthly-coverage", "scope":unit, "status":"pass",
            "details":format!("{segments} account-period segments supplied {rows} rows across {accounts} accounts.")
        })],
    })
}

fn execute_baseline_completion(
    archive: &Archive,
    state: &ArchiveState,
    config: &BridgeConfig,
    portal_version: &str,
) -> Result<Value> {
    let unit = "baseline-complete";
    let (run_id, workspace, started_at) = prepare_workspace(archive, unit, state)?;
    let relative = "evidence/control/baseline.json";
    let evidence = json!({
        "companyBusinessId": config.business_id,
        "completedAt": Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
    });
    write_json(&workspace.join(relative), &evidence)?;
    finalize_unit(UnitData {
        archive,
        state,
        workspace: &workspace,
        run_id: &run_id,
        unit,
        started_at: &started_at,
        portal_version,
        business_id: &config.business_id,
        records: vec![],
        files: vec![],
        ledger: None,
        scopes: vec![scope(
            "baseline-complete",
            None,
            None,
            &evidence,
            1,
            relative,
            &started_at,
        )?],
        fiscal_years: vec![],
        observations: vec![],
        baseline_complete: true,
        warnings: vec![],
    })
}

struct UnitData<'a> {
    archive: &'a Archive,
    state: &'a ArchiveState,
    workspace: &'a Path,
    run_id: &'a str,
    unit: &'a str,
    started_at: &'a str,
    portal_version: &'a str,
    business_id: &'a str,
    records: Vec<Value>,
    files: Vec<Value>,
    ledger: Option<Value>,
    scopes: Vec<CapturedScope>,
    fiscal_years: Vec<Value>,
    observations: Vec<Value>,
    baseline_complete: bool,
    warnings: Vec<Value>,
}

fn finalize_unit(data: UnitData<'_>) -> Result<Value> {
    let completed_at = Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let ledger = data.ledger.unwrap_or_else(|| {
        json!({
            "fiscalYearProviderId":null, "fiscalYear":null,
            "accounts":[], "segments":[], "rows":[]
        })
    });
    let ledger_rows = ledger["rows"].as_array().map_or(0, Vec::len);
    let ledger_segments = ledger["segments"].as_array().map_or(0, Vec::len);
    let ledger_accounts = ledger["accounts"].as_array().map_or(0, Vec::len);
    let versioned = data
        .records
        .iter()
        .filter(|record| record.get("changed").and_then(Value::as_bool) == Some(true))
        .count();
    write_json(
        &data.workspace.join("derived/records.json"),
        &json!({"records":data.records}),
    )?;
    write_json(
        &data.workspace.join("derived/files.json"),
        &json!({"files":data.files}),
    )?;
    write_json(&data.workspace.join("derived/ledger.json"), &ledger)?;
    let inventories = data
        .scopes
        .iter()
        .map(|scope| scope.inventory_json(data.run_id))
        .collect::<Vec<_>>();
    let scopes = data
        .scopes
        .iter()
        .map(|scope| scope.scope_json(data.run_id))
        .collect::<Vec<_>>();
    let totals = data
        .scopes
        .iter()
        .flat_map(|scope| scope.control_totals(data.started_at, &completed_at, data.run_id))
        .collect::<Vec<_>>();
    let mut validations = vec![json!({
        "checkName":"company-scope", "scope":"Lemonaid", "status":"pass",
        "details":format!("Business ID {} matched archive, bridge, doctor, and profile.", data.business_id)
    })];
    validations.extend(data.warnings);
    let controls = json!({
        "run": {"runKey":data.run_id,"startedAt":data.started_at,"completedAt":completed_at,
            "portalVersion":data.portal_version,"companyId":data.business_id,
            "notes":format!("Lemonaid synchronization unit {}.", data.unit)},
        "counts":{"records":data.records.len(),"files":data.files.len(),"ledgerRows":ledger_rows,"segments":ledger_segments},
        "fiscalYears":data.fiscal_years,
        "baselineComplete":data.baseline_complete,
        "inventories":inventories,"controlTotals":totals,"validations":validations,
        "observations":data.observations,"scopes":scopes
    });
    write_json(&data.workspace.join("derived/controls.json"), &controls)?;
    let manifest_scopes = data
        .scopes
        .iter()
        .map(|scope| scope.manifest_json(data.run_id))
        .collect::<Vec<_>>();
    write_json(
        &data.workspace.join("manifest.json"),
        &json!({
            "runId":data.run_id,"source":"Lemonaid","mode":sync_mode(data.state),"status":"staging",
            "startedAt":data.started_at,"completedAt":null,
            "previousCompletedRun":data.state.latest_run.as_ref().map(|run|run.id.to_string()),
            "portalVersion":data.portal_version,"companyBusinessId":data.business_id,
            "databaseRunId":null,"error":null,"scopes":manifest_scopes
        }),
    )?;
    progress(&format!("{}: applying archive transaction", data.unit));
    let database_run_id = apply(data.archive, data.workspace)?;
    progress(&format!("{}: verifying archive", data.unit));
    run_gate(data.archive, &data.archive.integrity)?;
    let mut manifest: Value =
        serde_json::from_slice(&fs::read(data.workspace.join("manifest.json"))?)?;
    manifest["databaseRunId"] = json!(database_run_id);
    manifest["completedAt"] = json!(completed_at);
    manifest["status"] = json!("complete");
    write_json(&data.workspace.join("manifest.json"), &manifest)?;
    let final_directory = data
        .archive
        .root
        .join("sources/lemonaid/runs")
        .join(data.run_id);
    fs::rename(data.workspace, &final_directory)?;
    File::open(final_directory.parent().unwrap())?.sync_all()?;
    Ok(json!({
        "runId":data.run_id,"databaseRunId":database_run_id,"unit":data.unit,
        "records":{"observed":data.records.len(),"versioned":versioned},
        "files":{"published":data.files.len()},
        "ledger":{"accounts":ledger_accounts,"segments":ledger_segments,"rows":ledger_rows},
        "runPath":final_directory.strip_prefix(&data.archive.root)?.to_string_lossy()
    }))
}

fn sync_mode(state: &ArchiveState) -> &'static str {
    if state.baseline_complete {
        "incremental"
    } else {
        "baseline-import"
    }
}

fn prepare_workspace(
    archive: &Archive,
    unit: &str,
    state: &ArchiveState,
) -> Result<(String, PathBuf, String)> {
    let now = Utc::now();
    let slug = unit.replace([':', '_'], "-");
    let run_id = format!("{}-lemonaid-{}", now.format("%Y%m%dT%H%M%S%3fZ"), slug);
    ensure!(
        run_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'),
        "Invalid run ID."
    );
    let workspace = archive.root.join("sync/staging").join(&run_id);
    for directory in [
        "evidence/control",
        "evidence/inventories",
        "evidence/receipts",
        "evidence/invoices",
        "evidence/details/receipts",
        "evidence/details/invoices",
        "evidence/details/payroll",
        "evidence/end/receipts",
        "evidence/end/invoices",
        "evidence/download-results",
        "downloads",
        "derived",
    ] {
        fs::create_dir_all(workspace.join(directory))?;
    }
    let started_at = now.to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    write_json(
        &workspace.join("manifest.json"),
        &json!({
            "runId":run_id,"source":"Lemonaid","mode":sync_mode(state),"status":"staging",
            "startedAt":started_at,"completedAt":null,
            "previousCompletedRun":state.latest_run.as_ref().map(|run|run.id.to_string()),
            "portalVersion":null,"companyBusinessId":archive.config.company.business_id,
            "databaseRunId":null,"error":null,"scopes":[]
        }),
    )?;
    Ok((run_id, workspace, started_at))
}

fn load_latest_accounting(archive: &Archive, state: &ArchiveState) -> Result<Value> {
    previous_accounting(archive, state)?.context("Catalog unit produced no accounting evidence.")
}

fn recover_committed_publications(archive: &Archive) -> Result<()> {
    let staging = archive.root.join("sync/staging");
    if !staging.exists() {
        return Ok(());
    }
    let mut workspaces = fs::read_dir(&staging)?
        .map(|entry| Ok(entry?.path()))
        .collect::<Result<Vec<_>>>()?;
    workspaces.sort();
    for workspace in workspaces {
        if !recover_committed_workspace(archive, &workspace)? {
            preserve_interrupted_workspace(&archive.root, &workspace)?;
        }
    }
    Ok(())
}

fn preserve_interrupted_workspace(root: &Path, workspace: &Path) -> Result<()> {
    let failed = root.join("sync/failed").join(
        workspace
            .file_name()
            .context("Staging workspace has no name.")?,
    );
    ensure!(
        !failed.exists(),
        "Interrupted workspace conflicts with preserved failed evidence."
    );
    fs::create_dir_all(failed.parent().unwrap())?;
    fs::rename(workspace, &failed)?;
    File::open(failed.parent().unwrap())?.sync_all()?;
    Ok(())
}

fn recover_committed_workspace(archive: &Archive, workspace: &Path) -> Result<bool> {
    ensure!(
        workspace.is_dir(),
        "Archive staging contains a non-directory path."
    );
    let run_id = workspace
        .file_name()
        .and_then(|value| value.to_str())
        .context("Staging workspace has no run ID.")?;
    ensure!(
        run_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'),
        "Staging run ID is invalid."
    );
    let escaped = run_id.replace('\'', "''");
    let output = Command::new("sqlite3")
        .args([
            "-noheader",
            &archive.database()?.to_string_lossy(),
            &format!(
                "SELECT id || char(9) || completed_at FROM runs WHERE run_key='{escaped}' AND status='complete';"
            ),
        ])
        .output()?;
    ensure!(
        output.status.success(),
        "Unable to inspect staged publication."
    );
    let text = String::from_utf8(output.stdout)?;
    let Some((database_run_id, completed_at)) = text.trim().split_once('\t') else {
        return Ok(false);
    };
    let mut manifest: Value = serde_json::from_slice(&fs::read(workspace.join("manifest.json"))?)?;
    ensure!(
        manifest.get("runId").and_then(Value::as_str) == Some(run_id),
        "Staging manifest run ID differs from its directory."
    );
    manifest["databaseRunId"] = json!(database_run_id.parse::<i64>()?);
    manifest["completedAt"] = json!(completed_at);
    manifest["status"] = json!("complete");
    write_json(&workspace.join("manifest.json"), &manifest)?;
    let final_directory = archive.root.join("sources/lemonaid/runs").join(run_id);
    ensure!(
        !final_directory.exists(),
        "A staged run conflicts with published source evidence."
    );
    fs::rename(workspace, &final_directory)?;
    File::open(final_directory.parent().unwrap())?.sync_all()?;
    Ok(true)
}

fn publish_after_partial_failure<T>(
    result: Result<T>,
    archive: &Archive,
    summaries: &[Value],
) -> Result<T> {
    match result {
        Ok(value) => Ok(value),
        Err(error) => {
            if let Some(run_id) = summaries.last().and_then(|value| value["runId"].as_str()) {
                if let Err(publication_error) = publish_outputs(archive, Some(run_id)) {
                    return Err(error.context(format!(
                        "Portable output publication also failed: {publication_error}"
                    )));
                }
            }
            Err(error)
        }
    }
}

fn publish_outputs(archive: &Archive, run_id: Option<&str>) -> Result<()> {
    let mut command = Command::new("python3");
    command
        .arg(&archive.publish_outputs)
        .args(["--archive", &archive.root.to_string_lossy()]);
    if let Some(run_id) = run_id {
        command.args(["--run-id", run_id]);
    }
    let output = command.current_dir(&archive.root).output()?;
    ensure!(
        output.status.success(),
        "Output publication failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(())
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
    end_count: Option<usize>,
    end_canonical_sha256: Option<String>,
    end_evidence_relative: Option<String>,
    locked_at_capture: Option<bool>,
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
        let mut cursor = json!({
            "periodStart":self.period_start,
            "periodEnd":self.period_end,
            "rawJsonPath":self.source_path(run_id)
        });
        if let Some(locked) = self.locked_at_capture {
            cursor["lockedAtCapture"] = json!(locked);
        }
        json!({
            "key":self.key,
            "canonicalSha256":self.canonical_sha256,
            "cursorJson":cursor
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
            "endCanonicalSha256":self.end_canonical_sha256
        })
    }

    fn control_totals(&self, started_at: &str, completed_at: &str, run_id: &str) -> Vec<Value> {
        let section = self.key.split(':').next().unwrap_or(&self.key);
        let mut values = vec![
            json!({"section":section,"scopeKey":self.key,"measuredAt":started_at,"measurementPhase":"start","recordCount":self.count,"amountCents":null,"sourceEvidence":self.source_path(run_id)}),
        ];
        if let (Some(count), Some(relative)) =
            (self.end_count, self.end_evidence_relative.as_deref())
        {
            values.push(json!({"section":section,"scopeKey":self.key,"measuredAt":completed_at,"measurementPhase":"end","recordCount":count,"amountCents":null,"sourceEvidence":final_source_path(run_id, relative)}));
        }
        values
    }

    fn with_end(mut self, value: &Value, count: usize, evidence_relative: String) -> Result<Self> {
        self.end_count = Some(count);
        self.end_canonical_sha256 = Some(canonical_sha256(value)?);
        self.end_evidence_relative = Some(evidence_relative);
        Ok(self)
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
        end_count: None,
        end_canonical_sha256: None,
        end_evidence_relative: None,
        locked_at_capture: None,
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
        item.get("category")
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
        let source_category = "receipt";
        let previous = previous_record(state, "Lemonaid", source_category, &id);
        let previous_hash = previous_hash(archive, previous)?;
        let changed = previous_hash.as_deref() != Some(hash.as_str());
        let previous_source = previous.and_then(|record| record.sanitized_source_path.clone());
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
        let (detail_metadata, source_path) = if changed {
            (detail, Some(final_source_path(run_id, &relative)))
        } else {
            fs::remove_file(workspace.join(&relative))?;
            (Value::Null, previous_source)
        };
        records.push(json!({
            "sourceSystem":"Lemonaid",
            "category":source_category,
            "portalRecordId":id,
            "observedAt":observed_at,
            "state":"present",
            "changed":changed,
            "canonicalSha256":hash,
            "listMetadata":item,
            "detailMetadata":detail_metadata,
            "sanitizedSourcePath":source_path,
            "fileSha256":file_sha256
        }));
    }
    Ok(records)
}

#[allow(clippy::too_many_arguments)]
async fn derive_company_document_records(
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
    for item in inventory
        .get("documents")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let fiscal_year_id = item
            .get("fiscalYearId")
            .and_then(Value::as_str)
            .context("Company document has no fiscal-year provider ID.")?;
        for (document_type, language, availability_key) in [
            ("financial-statement", "fi", "financialStatement"),
            ("board-minutes", "fi", "boardMinutes"),
            ("annual-meeting-minutes", "fi", "annualMeetingMinutes"),
            ("annual-meeting-minutes", "en", "annualMeetingMinutes"),
        ] {
            let available = item
                .pointer(&format!("/availability/{availability_key}"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let id = format!("{fiscal_year_id}:{document_type}:{language}");
            let category = format!("company-document:{document_type}:{language}");
            let canonical = json!({
                "fiscalYearId": fiscal_year_id,
                "documentType": document_type,
                "language": language,
                "available": available,
                "inventory": item,
            });
            let hash = canonical_sha256(&canonical)?;
            let previous = previous_record(state, "Lemonaid", &category, &id);
            let changed = previous_hash(archive, previous)?.as_deref() != Some(hash.as_str());
            let mut file_sha256 = previous.and_then(|record| record.file_sha256.clone());
            if available && changed {
                let directory = workspace.join(format!(
                    "downloads/documents/{fiscal_year_id}/{document_type}/{language}"
                ));
                fs::create_dir_all(&directory)?;
                let result_relative = format!(
                    "evidence/download-results/documents/{fiscal_year_id}-{document_type}-{language}.json"
                );
                let result = capture(
                    client,
                    Action::DocumentsPdfDownload(DocumentPdfParams {
                        fiscal_year_id: fiscal_year_id.to_owned(),
                        document_type: document_type.to_owned(),
                        language: language.to_owned(),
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
                    "company-document",
                    Some(fiscal_year_id),
                    &verified,
                    files,
                    file_hashes,
                )?;
            }
            records.push(json!({
                "sourceSystem":"Lemonaid",
                "category":category,
                "portalRecordId":id,
                "observedAt":observed_at,
                "state":if available {"present"} else {"absent"},
                "changed":changed,
                "canonicalSha256":hash,
                "listMetadata":item,
                "detailMetadata":canonical,
                "sanitizedSourcePath":final_source_path(run_id, "evidence/inventories/documents.json"),
                "fileSha256":file_sha256
            }));
        }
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
    let mut present = BTreeSet::new();
    let payroll_categories = [
        "payroll-calculation-records",
        "payroll-records",
        "payroll-employment-records",
        "payroll-taxcard-records",
        "payroll-file-records",
    ];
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
            present.insert((category.to_owned(), id.to_owned()));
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
            let previous_source = previous.and_then(|record| record.sanitized_source_path.clone());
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
            let (detail_metadata, source_path) = if changed {
                (detail, Some(final_source_path(run_id, &relative)))
            } else {
                fs::remove_file(workspace.join(&relative))?;
                (Value::Null, previous_source)
            };
            records.push(json!({
                "sourceSystem":"salaxy",
                "category":category,
                "portalRecordId":id,
                "observedAt":observed_at,
                "state":"present",
                "changed":changed,
                "canonicalSha256":hash,
                "listMetadata":item,
                "detailMetadata":detail_metadata,
                "sanitizedSourcePath":source_path,
                "fileSha256":file_sha256
            }));
        }
    }
    records.extend(
        state
            .records
            .iter()
            .filter(|record| record.source_system == "salaxy")
            .filter(|record| payroll_categories.contains(&record.category.as_str()))
            .filter(|record| record.state.as_deref() != Some("absent"))
            .filter(|record| {
                !present.contains(&(record.category.clone(), record.portal_record_id.clone()))
            })
            .map(|record| absent_record(record, observed_at)),
    );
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
            "fiscalYearProviderId":fiscal_year,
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

fn inventory_ids(inventory: &Value) -> Result<BTreeSet<String>> {
    inventory
        .get("results")
        .and_then(Value::as_array)
        .context("Complete inventory has no results array.")?
        .iter()
        .map(|item| {
            item.get("id")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .context("Inventory record has no stable ID.")
        })
        .collect()
}

fn append_absent_month_records(
    records: &mut Vec<Value>,
    state: &ArchiveState,
    month: &str,
    source_system: &str,
    categories: &[&str],
    present_ids: &BTreeSet<String>,
    observed_at: &str,
) {
    records.extend(
        state
            .records
            .iter()
            .filter(|record| record.source_system == source_system)
            .filter(|record| categories.contains(&record.category.as_str()))
            .filter(|record| record.state.as_deref() != Some("absent"))
            .filter(|record| record_month(record).as_deref() == Some(month))
            .filter(|record| !present_ids.contains(&record.portal_record_id))
            .map(|record| absent_record(record, observed_at)),
    );
}

fn record_month(record: &PreviousRecord) -> Option<String> {
    record.record_month.clone()
}

fn absent_record(record: &PreviousRecord, observed_at: &str) -> Value {
    json!({
        "sourceSystem":record.source_system,
        "category":record.category,
        "portalRecordId":record.portal_record_id,
        "observedAt":observed_at,
        "state":"absent",
        "changed":false,
        "canonicalSha256":record.canonical_sha256,
        "listMetadata":null,
        "detailMetadata":null,
        "sanitizedSourcePath":record.sanitized_source_path,
        "fileSha256":record.file_sha256
    })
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
    let path = archive.root.join(relative).canonicalize()?;
    ensure!(
        path.starts_with(&archive.root) && path.is_file(),
        "Previous evidence path is unsafe."
    );
    let value: Value = serde_json::from_slice(&fs::read(path)?)?;
    Ok(Some(canonical_sha256(&value)?))
}

struct CatalogEndControls {
    accounting: Value,
    documents: Value,
    invoices: Value,
    payroll: Value,
}

async fn validate_catalog_end_controls(
    client: &BridgeClient<'_>,
    workspace: &Path,
    business_id: &str,
    accounting: &Value,
    documents: &Value,
    invoices_inventory: &Value,
    payroll: &Value,
) -> Result<CatalogEndControls> {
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
    validate_accounting_status(&end_accounting)?;
    validate_documents_inventory(&end_documents)?;
    validate_invoice_inventory(&end_invoice_inventory)?;
    validate_payroll_inventory(&end_payroll)?;
    ensure_stable(accounting, &end_accounting, "accounting status")?;
    ensure_stable(documents, &end_documents, "company documents")?;
    ensure_stable(
        invoices_inventory,
        &end_invoice_inventory,
        "invoice inventory",
    )?;
    ensure_stable(payroll, &end_payroll, "payroll inventory")?;
    Ok(CatalogEndControls {
        accounting: end_accounting,
        documents: end_documents,
        invoices: end_invoice_inventory,
        payroll: end_payroll,
    })
}

fn ensure_stable(start: &Value, end: &Value, scope: &str) -> Result<()> {
    ensure!(
        canonical_sha256(start)? == canonical_sha256(end)?,
        "Lemonaid {scope} changed during capture."
    );
    Ok(())
}

fn ensure_report_stable(start: &Value, end: &Value, scope: &str) -> Result<()> {
    let mut start = start.clone();
    let mut end = end.clone();
    if let Some(value) = start.as_object_mut() {
        value.remove("syncAssembly");
    }
    if let Some(value) = end.as_object_mut() {
        value.remove("syncAssembly");
    }
    ensure_stable(&start, &end, scope)
}

fn report_row_count(value: &Value) -> Result<usize> {
    Ok(value
        .pointer("/report/r")
        .and_then(Value::as_array)
        .context("Report has no rows.")?
        .len())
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

fn validate_accounting_status(value: &Value) -> Result<()> {
    ensure!(
        value
            .pointer("/status/fields")
            .and_then(Value::as_object)
            .is_some(),
        "Accounting status has no month fields."
    );
    Ok(())
}

fn validate_documents_inventory(value: &Value) -> Result<()> {
    let count = value
        .get("count")
        .and_then(Value::as_u64)
        .context("Company document inventory has no count.")?;
    let documents = value
        .get("documents")
        .and_then(Value::as_array)
        .context("Company document inventory has no documents array.")?;
    ensure!(
        count == documents.len() as u64,
        "Company document inventory count differs from its documents array."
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
        validate_complete_collection(value, collection, "items")?;
    }
    Ok(())
}

fn validate_invoice_inventory(value: &Value) -> Result<()> {
    for collection in ["customers", "products", "recurringInvoices"] {
        validate_complete_collection(value, collection, "results")?;
    }
    Ok(())
}

fn validate_complete_collection(value: &Value, collection: &str, items_key: &str) -> Result<()> {
    let object = value
        .get(collection)
        .and_then(Value::as_object)
        .with_context(|| format!("Inventory has no {collection} collection."))?;
    ensure!(
        object.get("truncated").and_then(Value::as_bool) == Some(false),
        "Inventory collection {collection} is truncated or has no completeness flag."
    );
    let count = object
        .get("count")
        .and_then(Value::as_u64)
        .with_context(|| format!("Inventory collection {collection} has no count."))?;
    let items = object
        .get(items_key)
        .and_then(Value::as_array)
        .with_context(|| format!("Inventory collection {collection} has no {items_key} array."))?;
    ensure!(
        count == items.len() as u64,
        "Inventory collection {collection} count differs from its {items_key} array."
    );
    Ok(())
}

fn invoice_inventory_count(value: &Value) -> Result<usize> {
    ["customers", "products", "recurringInvoices"]
        .iter()
        .map(|key| {
            value
                .pointer(&format!("/{key}/count"))
                .and_then(Value::as_u64)
                .map(|count| count as usize)
                .with_context(|| format!("Invoice inventory collection {key} has no count."))
        })
        .sum()
}

async fn capture_report_batches(
    client: &BridgeClient<'_>,
    report_type: &str,
    from: &str,
    to: &str,
    accounts: &[String],
    workspace: &Path,
    relative: &str,
) -> Result<(Value, String)> {
    if accounts.len() <= 64 {
        let value = capture(
            client,
            report_action(report_type, from, to, accounts.to_vec()),
            &workspace.join(relative),
        )
        .await?;
        return Ok((value, relative.to_owned()));
    }

    let stem = relative
        .strip_suffix(".json")
        .context("Report evidence path must end in .json.")?;
    let mut responses = Vec::new();
    let mut paths = Vec::new();
    for (index, batch) in accounts.chunks(64).enumerate() {
        let path = format!("{stem}-batch-{:03}.json", index + 1);
        responses.push(
            capture(
                client,
                report_action(report_type, from, to, batch.to_vec()),
                &workspace.join(&path),
            )
            .await?,
        );
        paths.push(path);
    }
    let merged = merge_report_batches(&responses, &paths)?;
    let union_path = format!("{stem}-assembled.json");
    write_json(&workspace.join(&union_path), &merged)?;
    Ok((merged, union_path))
}

fn merge_report_batches(responses: &[Value], paths: &[String]) -> Result<Value> {
    ensure!(
        responses.len() == paths.len(),
        "Report batch evidence is incomplete."
    );
    let mut merged = responses
        .first()
        .cloned()
        .context("A batched report produced no responses.")?;
    let rows = merged
        .pointer_mut("/report/r")
        .and_then(Value::as_array_mut)
        .context("Ledger report has no rows.")?;
    rows.clear();
    for response in responses {
        rows.extend(
            response
                .pointer("/report/r")
                .and_then(Value::as_array)
                .context("Ledger report batch has no rows.")?
                .iter()
                .cloned(),
        );
    }
    let accounts = responses
        .iter()
        .flat_map(|response| {
            response
                .get("accounts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .cloned()
        })
        .collect::<Vec<_>>();
    let full_history_accounts = responses
        .iter()
        .flat_map(|response| {
            response
                .get("fullHistoryAccounts")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .cloned()
        })
        .collect::<Vec<_>>();
    merged["accounts"] = json!(accounts);
    merged["fullHistoryAccounts"] = json!(full_history_accounts);
    merged["syncAssembly"] = json!({
        "kind":"account-batch-union",
        "batchEvidence":paths,
        "nonAccountRowsMayRepeat":true
    });
    Ok(merged)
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
        let path = archive.root.join(path).canonicalize()?;
        ensure!(
            path.starts_with(&archive.root) && path.is_file(),
            "Accounting evidence path is unsafe."
        );
        Ok(serde_json::from_slice(&fs::read(path)?)?)
    })
    .transpose()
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
    let temporary = backup.with_extension(format!("tmp-{}", std::process::id()));
    ensure!(
        !temporary.exists(),
        "Temporary database backup already exists."
    );
    let output = Command::new("sqlite3")
        .arg(database)
        .arg(format!(".backup '{}'", temporary.display()))
        .current_dir(cwd)
        .output()?;
    ensure!(
        output.status.success(),
        "SQLite backup failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    let checks = Command::new("sqlite3")
        .arg(&temporary)
        .arg("PRAGMA foreign_key_check; PRAGMA integrity_check;")
        .output()?;
    let verified =
        checks.status.success() && String::from_utf8_lossy(&checks.stdout).trim() == "ok";
    for suffix in ["-shm", "-wal"] {
        let sidecar = PathBuf::from(format!("{}{suffix}", temporary.display()));
        if sidecar.exists() {
            fs::remove_file(sidecar)?;
        }
    }
    ensure!(verified, "Pre-sync database backup failed verification.");
    fs::rename(temporary, backup)?;
    File::open(backup.parent().unwrap())?.sync_all()?;
    Ok(())
}

fn apply(archive: &Archive, workspace: &Path) -> Result<i64> {
    let run_id = workspace
        .file_name()
        .and_then(|value| value.to_str())
        .context("Staging workspace has no run ID.")?;
    ensure!(
        run_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'),
        "Staging run ID is invalid."
    );
    let relative = format!("sync/staging/{run_id}");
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
    writeln!(stdin, ".parameter set @run_path '{relative}'")?;
    stdin.write_all(&fs::read(&archive.apply)?)?;
    drop(stdin);
    let output = child.wait_with_output()?;
    ensure!(
        output.status.success(),
        "Archive apply failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    String::from_utf8(output.stdout)?
        .lines()
        .rev()
        .find_map(|line| line.trim().parse::<i64>().ok())
        .context("Archive apply returned no database run ID.")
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

async fn preserve_unit_failure<T, F>(archive: &Archive, future: F) -> Result<T>
where
    F: Future<Output = Result<T>>,
{
    let before = staging_workspaces(&archive.root)?;
    match future.await {
        Ok(value) => Ok(value),
        Err(error) => {
            for workspace in staging_workspaces(&archive.root)?.difference(&before) {
                if !recover_committed_workspace(archive, workspace)? {
                    preserve_failure(&archive.root, workspace, &error)?;
                }
            }
            Err(error)
        }
    }
}

fn staging_workspaces(root: &Path) -> Result<BTreeSet<PathBuf>> {
    let staging = root.join("sync/staging");
    if !staging.exists() {
        return Ok(BTreeSet::new());
    }
    fs::read_dir(staging)?
        .map(|entry| Ok(entry?.path()))
        .collect()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ledger_scope_persists_lock_status_in_its_archive_cursor() {
        let open = CapturedScope {
            key: "ledger:2025-10-01_2026-09-30".into(),
            period_start: Some("2025-10-01".into()),
            period_end: Some("2026-09-30".into()),
            count: 0,
            canonical_sha256: "digest".into(),
            evidence_relative: "evidence/reports/full-income.json".into(),
            captured_at: "2026-08-26T14:32:36Z".into(),
            end_count: None,
            end_canonical_sha256: None,
            end_evidence_relative: None,
            locked_at_capture: Some(false),
        };
        let locked = CapturedScope {
            locked_at_capture: Some(true),
            ..open.clone()
        };

        assert_eq!(
            open.scope_json("run-open")["cursorJson"]["lockedAtCapture"],
            false
        );
        assert_eq!(
            locked.scope_json("run-locked")["cursorJson"]["lockedAtCapture"],
            true
        );
    }

    #[tokio::test]
    async fn failed_ledger_capture_does_not_commit_a_locked_marker() {
        let temporary = tempfile::tempdir().unwrap();
        crate::archive::initialize(temporary.path(), "1234567-8", Some("Example Oy")).unwrap();
        let archive = Archive::load(temporary.path()).unwrap();
        let sql = "INSERT INTO runs(
                run_key,source_system,started_at,completed_at,status,company_id
            ) VALUES(
                'open-ledger-fixture','Lemonaid','2026-08-26T14:32:00Z',
                '2026-08-26T14:32:36Z','complete','1234567-8'
            );
            INSERT INTO sync_scopes(
                source_system,scope_key,last_successful_run_id,last_checked_at,
                source_state_hash,cursor_json
            ) SELECT 'Lemonaid','ledger:2025-10-01_2026-09-30',id,
                     '2026-08-26T14:32:36Z','fixture-digest',
                     '{\"lockedAtCapture\":false}'
              FROM runs WHERE run_key='open-ledger-fixture';";
        let output = Command::new("sqlite3")
            .arg(archive.database().unwrap())
            .arg(sql)
            .current_dir(temporary.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );

        let state = archive.state().unwrap();
        let result = preserve_unit_failure::<(), _>(&archive, async {
            prepare_workspace(&archive, "ledger:2025-10-01_2026-09-30", &state)?;
            anyhow::bail!("fixture report failure")
        })
        .await;
        assert!(result.is_err());

        let state = archive.state().unwrap();
        let scope = state
            .scopes
            .iter()
            .find(|scope| scope.key == "ledger:2025-10-01_2026-09-30")
            .unwrap();
        assert_eq!(scope.cursor.as_ref().unwrap()["lockedAtCapture"], false);
        let year = FiscalYear {
            provider_id: "year-2026".into(),
            label: "2026".into(),
            starts_on: "2025-10-01".into(),
            ends_on: "2026-09-30".into(),
            locked: true,
            ledger_authorized: true,
            accounts: vec![],
        };
        assert!(should_capture_ledger_year(
            &state,
            &year,
            false,
            "2026-12-17"
        ));
    }

    #[test]
    fn merges_report_batches_without_losing_accounts() {
        let first = json!({"report":{"r":(1000..1064).map(|number| json!({"a":number.to_string()})).collect::<Vec<_>>()}});
        let second = json!({"report":{"r":[{"a":"1064"}]}});
        let merged = merge_report_batches(
            &[first, second],
            &["batch-1.json".into(), "batch-2.json".into()],
        )
        .unwrap();
        assert_eq!(
            merged
                .pointer("/report/r")
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            65
        );
        assert_eq!(merged["syncAssembly"]["batchEvidence"][1], "batch-2.json");
    }

    #[test]
    fn inventory_completeness_fields_are_required() {
        let invoices = json!({
            "customers":{"count":1,"truncated":false,"results":[{}]},
            "products":{"count":0,"truncated":false,"results":[]},
            "recurringInvoices":{"count":0,"truncated":false,"results":[]}
        });
        validate_invoice_inventory(&invoices).unwrap();
        let mut missing_flag = invoices.clone();
        missing_flag["customers"]
            .as_object_mut()
            .unwrap()
            .remove("truncated");
        assert!(validate_invoice_inventory(&missing_flag).is_err());
        let mut wrong_count = invoices;
        wrong_count["customers"]["count"] = json!(2);
        assert!(validate_invoice_inventory(&wrong_count).is_err());
    }

    #[test]
    fn verified_backups_leave_no_live_sidecars() {
        let temporary = tempfile::tempdir().unwrap();
        crate::archive::initialize(temporary.path(), "1234567-8", Some("Example Oy")).unwrap();
        let database = temporary.path().join("bookkeeping.sqlite");
        let backup = temporary.path().join("manifests/backup.sqlite");
        sqlite_backup(&database, &backup, temporary.path()).unwrap();
        assert!(backup.is_file());
        assert!(
            fs::read_dir(temporary.path().join("manifests"))
                .unwrap()
                .all(|entry| {
                    let name = entry.unwrap().file_name();
                    let name = name.to_string_lossy();
                    !name.ends_with("-shm") && !name.ends_with("-wal")
                })
        );
    }

    #[test]
    fn preserves_an_uncommitted_staging_workspace_unchanged() {
        let temporary = tempfile::tempdir().unwrap();
        crate::archive::initialize(temporary.path(), "1234567-8", Some("Example Oy")).unwrap();
        let archive = Archive::load(temporary.path()).unwrap();
        let run_id = "20260826T120000000Z-lemonaid-records";
        let workspace = temporary.path().join("sync/staging").join(run_id);
        fs::create_dir_all(&workspace).unwrap();
        let manifest = br#"{"runId":"20260826T120000000Z-lemonaid-records","status":"staging"}
"#;
        fs::write(workspace.join("manifest.json"), manifest).unwrap();

        recover_committed_publications(&archive).unwrap();
        let preserved = temporary.path().join("sync/failed").join(run_id);
        assert!(!workspace.exists());
        assert_eq!(fs::read(preserved.join("manifest.json")).unwrap(), manifest);
    }

    #[test]
    fn publishes_a_committed_staging_workspace() {
        let temporary = tempfile::tempdir().unwrap();
        crate::archive::initialize(temporary.path(), "1234567-8", Some("Example Oy")).unwrap();
        let archive = Archive::load(temporary.path()).unwrap();
        let run_id = "20260826T120000000Z-lemonaid-catalog";
        let workspace = temporary.path().join("sync/staging").join(run_id);
        fs::create_dir_all(&workspace).unwrap();
        write_json(
            &workspace.join("manifest.json"),
            &json!({"runId":run_id,"status":"staging","databaseRunId":null,"completedAt":null}),
        )
        .unwrap();
        let sql = format!(
            "INSERT INTO runs(run_key,source_system,started_at,completed_at,status,company_id) VALUES('{run_id}','Lemonaid','2026-08-26T12:00:00Z','2026-08-26T12:01:00Z','complete','1234567-8');"
        );
        assert!(
            Command::new("sqlite3")
                .arg(archive.database().unwrap())
                .arg(sql)
                .status()
                .unwrap()
                .success()
        );

        recover_committed_publications(&archive).unwrap();
        let published = temporary.path().join("sources/lemonaid/runs").join(run_id);
        assert!(published.is_dir());
        let manifest: Value =
            serde_json::from_slice(&fs::read(published.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest["status"], "complete");
        assert_eq!(manifest["databaseRunId"], 1);
    }
}
