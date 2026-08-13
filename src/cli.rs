use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use chrono::NaiveDate;
use clap::{Args, CommandFactory, Parser, Subcommand};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

use crate::bookkeeping_file::resolve_bookkeeping_file;
use crate::capabilities::enabled_actions;
use crate::config::{SUPPORTED_CAPABILITIES, config_path, load_config, socket_path};
use crate::filesystem::{has_mode_0600, is_owned_by_current_user, is_socket};
use crate::install::{InstallOptions, install_bridge};
use crate::protocol::{
    Action, BankStatementPrepareParams, DocumentPdfParams, EmptyParams,
    InvoiceAttachmentDownloadParams, InvoiceInventoryParams, InvoiceListParams,
    InvoicePdfDownloadParams, MAX_SOCKET_RESPONSE_BYTES, PayrollFileDownloadParams,
    PayrollInventoryParams, PayrollRecordParams, ReceiptListParams, RecordDownloadParams,
    RecordParams, ReportParams, ReportPdfParams, document_types, payroll_record_types,
    report_pdf_types, sign_request,
};
use crate::skill::{self, CodingAgentArg};

const HELP_AFTER: &str = "Commands that contact Lemonaid require their configured capability. Bank statement preparation is a dry run unless --yes is present. The configured signed-in Lemonaid tab must remain open in Chrome.";

#[derive(Parser)]
#[command(
    name = "lemonaid",
    version,
    about = "Access Lemonaid through the local agent bridge",
    after_help = HELP_AFTER
)]
pub struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand)]
enum Command {
    /// Configure the company and register the Chrome native host
    Install(InstallArgs),
    /// Print or install the coding-agent skill
    Skill(SkillCommand),
    /// Print the private configuration file path
    ConfigPath,
    /// Show enabled read capabilities and operations
    Capabilities,
    /// Verify Chrome, authentication, company scope, and a Firestore read
    Doctor,
    /// Read the active Lemonaid user and company profile
    Profile,
    /// Read monthly accounting status
    Accounting {
        #[command(subcommand)]
        command: AccountingCommand,
    },
    /// Read purchase, sales, bank, and payroll records
    Receipts {
        #[command(subcommand)]
        command: ReceiptsCommand,
    },
    /// Read outgoing invoices
    Invoices {
        #[command(subcommand)]
        command: InvoicesCommand,
    },
    /// Read structured bookkeeping reports and account drilldowns
    Reports {
        #[command(subcommand)]
        command: ReportsCommand,
    },
    /// Read financial statements and company minutes
    Documents {
        #[command(subcommand)]
        command: DocumentsCommand,
    },
    /// Read the embedded payroll backend and its files
    Payroll {
        #[command(subcommand)]
        command: PayrollCommand,
    },
    /// Prepare a bank statement in Lemonaid's own upload form
    BankStatements {
        #[command(subcommand)]
        command: BankStatementsCommand,
    },
}

#[derive(Args)]
struct InstallArgs {
    /// Finnish Business ID for the only company this bridge may access
    #[arg(long)]
    business_id: String,
    /// Enable a read capability (repeatable)
    #[arg(long = "capability", required = true)]
    capabilities: Vec<String>,
    /// Allow upload files below this directory (repeatable)
    #[arg(long = "upload-root")]
    upload_roots: Vec<PathBuf>,
    /// Allow downloads into this directory or its children (repeatable)
    #[arg(long = "export-root")]
    export_roots: Vec<PathBuf>,
    /// Print machine-readable JSON
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct SkillCommand {
    #[command(subcommand)]
    command: Option<SkillSubcommand>,
}

#[derive(Subcommand)]
enum SkillSubcommand {
    /// Install the lemonaid skill for coding agents
    Install(SkillInstallArgs),
}

#[derive(Args)]
struct SkillInstallArgs {
    /// Target a coding agent (default: all detected)
    #[arg(long = "agent", value_enum)]
    agent: Vec<CodingAgentArg>,
}

#[derive(Subcommand)]
enum AccountingCommand {
    /// Read the configured company's per-month accounting status document
    Status,
}

#[derive(Subcommand)]
enum ReceiptsCommand {
    /// List records in a bounded date range
    List(ReceiptListArgs),
    /// Read one record by its Lemonaid ID
    Get(RecordArgs),
    /// Download one receipt and its pages as a checksum-verified PDF
    Download(RecordDownloadArgs),
}

#[derive(Args)]
struct ReceiptListArgs {
    #[arg(long, value_parser = parse_date)]
    from: String,
    #[arg(long, value_parser = parse_date)]
    to: String,
    #[arg(long, default_value = "all", value_parser = parse_receipt_category)]
    category: String,
    #[arg(long, default_value_t = 200, value_parser = clap::value_parser!(u16).range(1..=2000))]
    max_results: u16,
}

#[derive(Subcommand)]
enum InvoicesCommand {
    /// List invoices in a bounded date range
    List(InvoiceListArgs),
    /// Inventory customers, products, recurring invoices, and settings
    Inventory(InvoiceInventoryArgs),
    /// Read one invoice by its Lemonaid ID
    Get(RecordArgs),
    /// Download one exact invoice version as a checksum-verified PDF
    Download(InvoiceDownloadArgs),
    /// Download one attachment from an exact invoice version
    AttachmentDownload(InvoiceAttachmentDownloadArgs),
}

#[derive(Args)]
struct InvoiceListArgs {
    #[arg(long, value_parser = parse_date)]
    from: String,
    #[arg(long, value_parser = parse_date)]
    to: String,
    #[arg(long, default_value_t = 200, value_parser = clap::value_parser!(u16).range(1..=2000))]
    max_results: u16,
}

#[derive(Args)]
struct InvoiceInventoryArgs {
    #[arg(long, default_value_t = 2000, value_parser = clap::value_parser!(u16).range(1..=2000))]
    max_results: u16,
}

#[derive(Args)]
struct InvoiceDownloadArgs {
    #[arg(long)]
    id: String,
    #[arg(long)]
    version: String,
    /// Existing directory below an approved export root
    #[arg(long, value_name = "DIRECTORY")]
    output: PathBuf,
}

#[derive(Args)]
struct InvoiceAttachmentDownloadArgs {
    #[arg(long)]
    id: String,
    #[arg(long)]
    version: String,
    #[arg(long)]
    attachment: String,
    /// Existing directory below an approved export root
    #[arg(long, value_name = "DIRECTORY")]
    output: PathBuf,
}

#[derive(Args)]
struct RecordArgs {
    #[arg(long)]
    id: String,
}

#[derive(Args)]
struct RecordDownloadArgs {
    #[arg(long)]
    id: String,
    /// Existing directory below an approved export root
    #[arg(long, value_name = "DIRECTORY")]
    output: PathBuf,
}

#[derive(Subcommand)]
enum ReportsCommand {
    /// Fetch one structured report for a bounded date range
    Get(ReportArgs),
    /// Download a portal report as a checksum-verified PDF
    Download(ReportDownloadArgs),
}

#[derive(Subcommand)]
enum DocumentsCommand {
    /// List fiscal years, document availability, and signature histories
    List,
    /// Download one portal company document as a checksum-verified PDF
    Download(DocumentDownloadArgs),
}

#[derive(Args)]
struct DocumentDownloadArgs {
    #[arg(long)]
    fiscal_year: String,
    #[arg(long = "type", value_parser = parse_document_type)]
    document_type: String,
    #[arg(long, default_value = "fi", value_parser = ["fi", "en"])]
    language: String,
    /// Existing directory below an approved export root
    #[arg(long, value_name = "DIRECTORY")]
    output: PathBuf,
}

#[derive(Subcommand)]
enum PayrollCommand {
    /// List calculations, payrolls, employments, tax cards, files, and settings
    Inventory(PayrollInventoryArgs),
    /// Read one payroll backend record after verifying inventory membership
    Get(PayrollRecordArgs),
    /// Download one inventoried payroll backend file
    Download(PayrollDownloadArgs),
}

#[derive(Args)]
struct PayrollInventoryArgs {
    #[arg(long, default_value_t = 2000, value_parser = clap::value_parser!(u16).range(1..=2000))]
    max_results: u16,
}

#[derive(Args)]
struct PayrollRecordArgs {
    #[arg(long = "type", value_parser = parse_payroll_record_type)]
    record_type: String,
    #[arg(long)]
    id: String,
}

#[derive(Args)]
struct PayrollDownloadArgs {
    #[arg(long)]
    id: String,
    /// Existing directory below an approved export root
    #[arg(long, value_name = "DIRECTORY")]
    output: PathBuf,
}

#[derive(Subcommand)]
enum BankStatementsCommand {
    /// Validate or prepare one PDF statement for a monthly record
    Prepare(BankStatementPrepareArgs),
}

#[derive(Args)]
struct BankStatementPrepareArgs {
    #[arg(long)]
    file: PathBuf,
    #[arg(long, value_parser = parse_month)]
    month: String,
    /// Perform the browser preparation after validating the preview
    #[arg(long)]
    yes: bool,
}

#[derive(Args)]
struct ReportArgs {
    #[arg(long = "type", value_parser = parse_report_type)]
    report_type: String,
    #[arg(long, value_parser = parse_date)]
    from: String,
    #[arg(long, value_parser = parse_date)]
    to: String,
    #[arg(long, default_value = "fi", value_parser = ["fi", "en"])]
    language: String,
    #[arg(long = "account")]
    accounts: Vec<String>,
    #[arg(long = "full-history-account")]
    full_history_accounts: Vec<String>,
}

#[derive(Args)]
struct ReportDownloadArgs {
    #[arg(long = "type", value_parser = parse_pdf_report_type)]
    report_type: String,
    #[arg(long, value_parser = parse_date)]
    from: String,
    #[arg(long, value_parser = parse_date)]
    to: String,
    #[arg(long, default_value = "fi", value_parser = ["fi", "en"])]
    language: String,
    /// Existing directory below an approved export root
    #[arg(long, value_name = "DIRECTORY")]
    output: PathBuf,
}

pub async fn run() -> Result<()> {
    let cli = Cli::parse();
    let Some(command) = cli.command else {
        Cli::command().print_help()?;
        println!();
        return Ok(());
    };

    match command {
        Command::Install(args) => {
            let result = install_bridge(InstallOptions {
                business_id: args.business_id,
                capabilities: args.capabilities,
                upload_roots: args.upload_roots,
                export_roots: args.export_roots,
            })?;
            if args.json {
                print_json(&serde_json::to_value(result)?)?;
            } else {
                println!("Lemonaid Agent Bridge installed.");
                println!("extension files: {}", result.extension_path.display());
                println!("extension ID: {}", result.extension_id);
                println!("config: {}", result.config_path.display());
                println!(
                    "native host manifest: {}",
                    result.native_host_manifest.display()
                );
            }
            return Ok(());
        }
        Command::Skill(args) => {
            match args.command {
                None => skill::print(),
                Some(SkillSubcommand::Install(args)) => skill::install(&args.agent)?,
            }
            return Ok(());
        }
        Command::ConfigPath => {
            println!("{}", config_path()?.display());
            return Ok(());
        }
        _ => {}
    }

    let (config, _) = load_config()?;
    let action = match command {
        Command::Install(_) | Command::Skill(_) | Command::ConfigPath => unreachable!(),
        Command::Capabilities => {
            print_json(&json!({
                "businessId": config.business_id,
                "capabilities": config.capabilities,
                "supportedCapabilities": SUPPORTED_CAPABILITIES,
                "operations": enabled_actions(&config.capabilities),
                "readOnly": !config.capabilities.iter().any(|capability| capability.ends_with(".write")),
            }))?;
            return Ok(());
        }
        Command::Doctor => Action::Doctor(EmptyParams {}),
        Command::Profile => Action::ProfileGet(EmptyParams {}),
        Command::Accounting { command } => match command {
            AccountingCommand::Status => Action::AccountingStatus(EmptyParams {}),
        },
        Command::Receipts { command } => match command {
            ReceiptsCommand::List(args) => {
                ensure!(args.from <= args.to, "--from must be on or before --to.");
                Action::ReceiptsList(ReceiptListParams {
                    from: args.from,
                    to: args.to,
                    category: args.category,
                    max_results: args.max_results,
                })
            }
            ReceiptsCommand::Get(args) => Action::ReceiptsGet(RecordParams { record_id: args.id }),
            ReceiptsCommand::Download(args) => Action::ReceiptsPdfDownload(RecordDownloadParams {
                record_id: args.id,
                output: args.output,
            }),
        },
        Command::Invoices { command } => match command {
            InvoicesCommand::List(args) => {
                ensure!(args.from <= args.to, "--from must be on or before --to.");
                Action::InvoicesList(InvoiceListParams {
                    from: args.from,
                    to: args.to,
                    max_results: args.max_results,
                })
            }
            InvoicesCommand::Inventory(args) => Action::InvoicesInventory(InvoiceInventoryParams {
                max_results: args.max_results,
            }),
            InvoicesCommand::Get(args) => Action::InvoicesGet(RecordParams { record_id: args.id }),
            InvoicesCommand::Download(args) => {
                Action::InvoicesPdfDownload(InvoicePdfDownloadParams {
                    record_id: args.id,
                    version_id: args.version,
                    output: args.output,
                })
            }
            InvoicesCommand::AttachmentDownload(args) => {
                Action::InvoicesAttachmentDownload(InvoiceAttachmentDownloadParams {
                    record_id: args.id,
                    version_id: args.version,
                    attachment_id: args.attachment,
                    output: args.output,
                })
            }
        },
        Command::Reports { command } => match command {
            ReportsCommand::Get(args) => {
                ensure!(args.from <= args.to, "--from must be on or before --to.");
                Action::ReportsGet(ReportParams {
                    report_type: args.report_type,
                    from: args.from,
                    to: args.to,
                    language: args.language,
                    accounts: args.accounts,
                    full_history_accounts: args.full_history_accounts,
                })
            }
            ReportsCommand::Download(args) => {
                ensure!(args.from <= args.to, "--from must be on or before --to.");
                Action::ReportsPdfDownload(ReportPdfParams {
                    report_type: args.report_type,
                    from: args.from,
                    to: args.to,
                    language: args.language,
                    output: args.output,
                })
            }
        },
        Command::Documents { command } => match command {
            DocumentsCommand::List => Action::DocumentsList(EmptyParams {}),
            DocumentsCommand::Download(args) => Action::DocumentsPdfDownload(DocumentPdfParams {
                fiscal_year_id: args.fiscal_year,
                document_type: args.document_type,
                language: args.language,
                output: args.output,
            }),
        },
        Command::BankStatements { command } => match command {
            BankStatementsCommand::Prepare(args) => {
                let statement = resolve_bookkeeping_file(
                    &config.upload_roots,
                    config.max_file_bytes,
                    &args.file,
                )?;
                if !args.yes {
                    print_json(&json!({
                        "dryRun": true,
                        "statement": {
                            "fileName": statement.file_name,
                            "filePath": statement.path,
                            "mimeType": "application/pdf",
                            "size": statement.size,
                            "month": args.month,
                        },
                        "next": "Repeat the command with --yes after checking the file and statement month."
                    }))?;
                    return Ok(());
                }
                Action::BankStatementPrepare(BankStatementPrepareParams {
                    file_path: statement.path,
                    statement_month: args.month,
                    confirmed: true,
                })
            }
        },
        Command::Payroll { command } => match command {
            PayrollCommand::Inventory(args) => Action::PayrollInventory(PayrollInventoryParams {
                max_results: args.max_results,
            }),
            PayrollCommand::Get(args) => Action::PayrollRecordGet(PayrollRecordParams {
                record_type: args.record_type,
                record_id: args.id,
            }),
            PayrollCommand::Download(args) => {
                Action::PayrollFileDownload(PayrollFileDownloadParams {
                    file_id: args.id,
                    output: args.output,
                })
            }
        },
    };
    print_json(&request_host(&config.hmac_secret, action).await?)
}

fn parse_date(value: &str) -> std::result::Result<String, String> {
    if value.len() != 10
        || value.as_bytes().get(4) != Some(&b'-')
        || value.as_bytes().get(7) != Some(&b'-')
    {
        return Err("must use YYYY-MM-DD".into());
    }
    NaiveDate::parse_from_str(value, "%Y-%m-%d")
        .map(|_| value.to_owned())
        .map_err(|_| "must be a calendar date".into())
}

fn parse_month(value: &str) -> std::result::Result<String, String> {
    parse_date(&format!("{value}-01"))
        .map(|_| value.to_owned())
        .map_err(|_| "must use YYYY-MM".into())
}

fn parse_receipt_category(value: &str) -> std::result::Result<String, String> {
    if [
        "all",
        "purchase",
        "sales",
        "bank",
        "payroll",
        "purchase-invoice",
        "payment",
    ]
    .contains(&value)
    {
        Ok(value.to_owned())
    } else {
        Err("must be all, purchase, sales, bank, payroll, purchase-invoice, or payment".into())
    }
}

fn parse_report_type(value: &str) -> std::result::Result<String, String> {
    if [
        "income",
        "balance",
        "gross-income",
        "official-income",
        "official-balance",
    ]
    .contains(&value)
    {
        Ok(value.to_owned())
    } else {
        Err("unsupported report type".into())
    }
}

fn parse_pdf_report_type(value: &str) -> std::result::Result<String, String> {
    if report_pdf_types().contains(&value) {
        Ok(value.to_owned())
    } else {
        Err("unsupported PDF report type".into())
    }
}

fn parse_document_type(value: &str) -> std::result::Result<String, String> {
    if document_types().contains(&value) {
        Ok(value.to_owned())
    } else {
        Err("unsupported company document type".into())
    }
}

fn parse_payroll_record_type(value: &str) -> std::result::Result<String, String> {
    if payroll_record_types().contains(&value) {
        Ok(value.to_owned())
    } else {
        Err("unsupported payroll record type".into())
    }
}

async fn request_host(secret: &str, action: Action) -> Result<Value> {
    let target = socket_path();
    let metadata = match fs::symlink_metadata(&target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            bail!("Open or reload the configured signed-in Lemonaid tab in Chrome.")
        }
        Err(error) => return Err(error.into()),
    };
    ensure!(
        is_socket(&metadata) && has_mode_0600(&metadata) && is_owned_by_current_user(&metadata),
        "The local bridge socket failed its ownership and permission checks."
    );

    let timeout = if action.download_output().is_some() {
        Duration::from_secs(610)
    } else {
        Duration::from_secs(125)
    };
    let request = sign_request(secret, action)?;
    tokio::time::timeout(timeout, async {
        let mut socket = UnixStream::connect(&target).await.map_err(|error| {
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
            ) {
                anyhow::anyhow!("Open or reload the configured signed-in Lemonaid tab in Chrome.")
            } else {
                error.into()
            }
        })?;
        let mut encoded = serde_json::to_vec(&request)?;
        encoded.push(b'\n');
        socket.write_all(&encoded).await?;
        let response = read_host_response(&mut socket).await?;
        ensure!(
            response.get("ok") == Some(&Value::Bool(true)),
            "{}",
            sanitize_terminal_text(
                response
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("Lemonaid Agent Bridge request failed.")
            )
        );
        Ok::<_, anyhow::Error>(response.get("data").cloned().unwrap_or(Value::Null))
    })
    .await
    .map_err(|_| anyhow::anyhow!("Lemonaid Agent Bridge request timed out."))?
}

async fn read_host_response(stream: &mut UnixStream) -> Result<Value> {
    let mut input = Vec::new();
    loop {
        let mut chunk = [0_u8; 8192];
        let count = stream.read(&mut chunk).await?;
        if count == 0 {
            ensure!(
                !input.is_empty(),
                "Lemonaid Agent Bridge returned no response."
            );
            break;
        }
        input.extend_from_slice(&chunk[..count]);
        if let Some(newline) = input.iter().position(|byte| *byte == b'\n') {
            ensure!(
                newline <= MAX_SOCKET_RESPONSE_BYTES,
                "Lemonaid Agent Bridge response is too large."
            );
            input.truncate(newline);
            break;
        }
        ensure!(
            input.len() <= MAX_SOCKET_RESPONSE_BYTES,
            "Lemonaid Agent Bridge response is too large."
        );
    }
    serde_json::from_slice(&input).context("Lemonaid Agent Bridge returned invalid JSON.")
}

fn sanitize_terminal_text(text: &str) -> String {
    text.chars()
        .map(|character| {
            if character.is_control() {
                '\u{fffd}'
            } else {
                character
            }
        })
        .collect()
}

fn print_json(value: &Value) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bounded_read_and_confirmed_write_commands() {
        assert!(Cli::try_parse_from(["lemonaid", "profile"]).is_ok());
        assert!(
            Cli::try_parse_from([
                "lemonaid",
                "receipts",
                "list",
                "--from",
                "2026-01-01",
                "--to",
                "2026-01-31",
                "--category",
                "bank",
            ])
            .is_ok()
        );
        assert!(Cli::try_parse_from(["lemonaid", "receipts", "create"]).is_err());
        assert!(Cli::try_parse_from(["lemonaid", "invoices", "send"]).is_err());
        assert!(
            Cli::try_parse_from([
                "lemonaid",
                "receipts",
                "download",
                "--id",
                "receipt-id",
                "--output",
                "/tmp/export",
            ])
            .is_ok()
        );
        assert!(
            Cli::try_parse_from([
                "lemonaid",
                "payroll",
                "get",
                "--type",
                "calculation",
                "--id",
                "066d8241-20d4-48a7-b458-843d6f04d296",
            ])
            .is_ok()
        );
        assert!(
            Cli::try_parse_from([
                "lemonaid",
                "documents",
                "download",
                "--fiscal-year",
                "fiscal-year-2025",
                "--type",
                "annual-meeting-minutes",
                "--output",
                "/tmp/export",
            ])
            .is_ok()
        );
        assert!(
            Cli::try_parse_from([
                "lemonaid",
                "invoices",
                "attachment-download",
                "--id",
                "invoice-id",
                "--version",
                "version-id",
                "--attachment",
                "attachment-id",
                "--output",
                "/tmp/export",
            ])
            .is_ok()
        );
        assert!(
            Cli::try_parse_from([
                "lemonaid",
                "reports",
                "download",
                "--type",
                "general-ledger",
                "--from",
                "2025-10-01",
                "--to",
                "2026-09-30",
                "--output",
                "/tmp/export",
            ])
            .is_ok()
        );
        assert!(
            Cli::try_parse_from([
                "lemonaid",
                "bank-statements",
                "prepare",
                "--file",
                "/tmp/statement.pdf",
                "--month",
                "2026-07",
                "--yes",
            ])
            .is_ok()
        );
    }

    #[test]
    fn every_command_help_includes_a_description() {
        fn assert_described(mut command: clap::Command, path: &str) {
            let description = command
                .get_about()
                .unwrap_or_else(|| panic!("{path} has no description"))
                .to_string();
            let help = command.render_help().to_string();
            assert!(help.contains(&description));
            for subcommand in command.get_subcommands().cloned().collect::<Vec<_>>() {
                assert_described(subcommand, path);
            }
        }
        assert_described(Cli::command(), "lemonaid");
    }
}
