use std::fmt::Write as _;
use std::fs;
use std::io::{self, IsTerminal};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use chrono::NaiveDate;
use clap::{Args, CommandFactory, Parser, Subcommand};
use dialoguer::{Input, MultiSelect, theme::ColorfulTheme};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

use crate::bookkeeping_file::resolve_bookkeeping_file;
use crate::capabilities::{EnabledActions, enabled_actions};
use crate::config::{
    BridgeConfig, DEFAULT_MAX_DOWNLOAD_BYTES, SUPPORTED_CAPABILITIES, config_path, load_config,
    socket_path,
};
use crate::filesystem::{has_mode_0600, is_owned_by_current_user, is_socket};
use crate::install::{HostRestartStatus, InstallOptions, InstallResult, install_bridge};
use crate::protocol::{
    Action, BankStatementPrepareParams, DocumentPdfParams, EmptyParams, HOST_BUILD_VERSION,
    InvoiceAttachmentDownloadParams, InvoiceInventoryParams, InvoiceListParams,
    InvoicePdfDownloadParams, MAX_SOCKET_RESPONSE_BYTES, NATIVE_PROTOCOL_VERSION,
    PayrollFileDownloadParams, PayrollInventoryParams, PayrollRecordParams, ReceiptListParams,
    RecordDownloadParams, RecordParams, ReportParams, ReportPdfParams, document_types,
    payroll_record_types, report_pdf_types, sign_request,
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
    /// Show enabled capabilities and operations
    Capabilities(OutputArgs),
    /// Verify the Chrome connection and Lemonaid session
    Doctor(OutputArgs),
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
struct OutputArgs {
    /// Print machine-readable JSON
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct InstallArgs {
    /// Finnish Business ID for the only company this bridge may access
    #[arg(long)]
    business_id: Option<String>,
    /// Enable a capability (repeatable)
    #[arg(long = "capability")]
    capabilities: Vec<String>,
    /// Allow upload files below this directory (repeatable)
    #[arg(long = "upload-root")]
    upload_roots: Vec<PathBuf>,
    /// Allow downloads into this directory or its children (repeatable)
    #[arg(long = "export-root")]
    export_roots: Vec<PathBuf>,
    /// Maximum bytes accepted for one download
    #[arg(long)]
    max_download_bytes: Option<u64>,
    /// Print machine-readable JSON
    #[arg(long)]
    json: bool,
}

trait InstallPrompts {
    fn required_text(&mut self, label: &str, default: Option<&str>) -> Result<String>;
    fn capabilities(&mut self, defaults: &[String]) -> Result<Vec<String>>;
    fn paths(&mut self, label: &str, defaults: &[PathBuf], required: bool) -> Result<Vec<PathBuf>>;
    fn positive_u64(&mut self, label: &str, default: u64) -> Result<u64>;
}

struct TerminalInstallPrompts {
    theme: ColorfulTheme,
}

impl TerminalInstallPrompts {
    fn new() -> Self {
        Self {
            theme: ColorfulTheme::default(),
        }
    }
}

impl InstallPrompts for TerminalInstallPrompts {
    fn required_text(&mut self, label: &str, default: Option<&str>) -> Result<String> {
        let mut input = Input::<String>::with_theme(&self.theme).with_prompt(label);
        if let Some(default) = default.filter(|value| !value.is_empty()) {
            input = input.default(default.to_owned());
        }
        input
            .interact_text()
            .with_context(|| format!("Unable to read {label}."))
    }

    fn capabilities(&mut self, defaults: &[String]) -> Result<Vec<String>> {
        let selected = SUPPORTED_CAPABILITIES
            .iter()
            .map(|capability| defaults.iter().any(|value| value == capability))
            .collect::<Vec<_>>();
        loop {
            let selection = MultiSelect::with_theme(&self.theme)
                .with_prompt("Capabilities (Space toggles, Enter confirms)")
                .items(SUPPORTED_CAPABILITIES)
                .defaults(&selected)
                .interact_opt()
                .context("Unable to read capabilities.")?
                .context("Installation cancelled.")?;
            if !selection.is_empty() {
                return Ok(selection
                    .into_iter()
                    .map(|index| SUPPORTED_CAPABILITIES[index].to_owned())
                    .collect());
            }
            eprintln!("Select at least one capability.");
        }
    }

    fn paths(&mut self, label: &str, defaults: &[PathBuf], required: bool) -> Result<Vec<PathBuf>> {
        let rendered = defaults
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
            .join(";");
        loop {
            let mut input = Input::<String>::with_theme(&self.theme)
                .with_prompt(label)
                .allow_empty(true);
            if !rendered.is_empty() {
                input = input.default(rendered.clone());
            }
            let value = input
                .interact_text()
                .with_context(|| format!("Unable to read {label}."))?;
            let paths = path_list(&value, defaults);
            if !required || !paths.is_empty() {
                return Ok(paths);
            }
            eprintln!("At least one folder is required by the selected capabilities.");
        }
    }

    fn positive_u64(&mut self, label: &str, default: u64) -> Result<u64> {
        Input::<u64>::with_theme(&self.theme)
            .with_prompt(label)
            .default(default)
            .interact_text()
            .with_context(|| format!("Unable to read {label}."))
    }
}

fn path_list(value: &str, defaults: &[PathBuf]) -> Vec<PathBuf> {
    if value == "-" {
        return Vec::new();
    }
    if value.trim().is_empty() {
        return defaults.to_vec();
    }
    value
        .split(';')
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .collect()
}

fn interactive_install_options<P: InstallPrompts>(
    args: InstallArgs,
    previous: Option<&BridgeConfig>,
    prompts: &mut P,
) -> Result<InstallOptions> {
    let business_id = match args.business_id {
        Some(value) => value,
        None => prompts.required_text(
            "Finnish Business ID",
            previous.map(|config| config.business_id.as_str()),
        )?,
    };
    let capabilities = if args.capabilities.is_empty() {
        let defaults = previous
            .map(|config| config.capabilities.clone())
            .unwrap_or_else(|| vec!["profile.read".to_owned()]);
        prompts.capabilities(&defaults)?
    } else {
        args.capabilities
    };
    let upload_roots = if args.upload_roots.is_empty() {
        prompts.paths(
            "Upload roots separated by semicolons (- clears)",
            previous.map_or(&[], |config| config.upload_roots.as_slice()),
            capabilities
                .iter()
                .any(|value| value == "bank-statements.write"),
        )?
    } else {
        args.upload_roots
    };
    let export_roots = if args.export_roots.is_empty() {
        prompts.paths(
            "Export roots separated by semicolons (- clears)",
            previous.map_or(&[], |config| config.export_roots.as_slice()),
            capabilities.iter().any(|value| value == "files.download"),
        )?
    } else {
        args.export_roots
    };
    let max_download_default = previous
        .map(|config| config.max_download_bytes)
        .unwrap_or(DEFAULT_MAX_DOWNLOAD_BYTES);
    let max_download_bytes = match args.max_download_bytes {
        Some(value) => value,
        None => prompts.positive_u64("Maximum download bytes", max_download_default)?,
    };
    ensure!(
        max_download_bytes > 0,
        "Maximum download bytes must be positive."
    );

    Ok(InstallOptions {
        business_id,
        capabilities,
        upload_roots,
        export_roots,
        max_download_bytes,
    })
}

fn install_options(args: InstallArgs) -> Result<(InstallOptions, bool)> {
    let json_output = args.json;
    let needs_interaction = args.business_id.is_none() || args.capabilities.is_empty();
    if !needs_interaction {
        return Ok((
            InstallOptions {
                business_id: args.business_id.expect("checked Business ID"),
                capabilities: args.capabilities,
                upload_roots: args.upload_roots,
                export_roots: args.export_roots,
                max_download_bytes: args
                    .max_download_bytes
                    .unwrap_or(DEFAULT_MAX_DOWNLOAD_BYTES),
            },
            json_output,
        ));
    }
    ensure!(
        !json_output,
        "Interactive installation cannot be combined with --json. Supply --business-id and at least one --capability."
    );
    ensure!(
        io::stdin().is_terminal() && io::stderr().is_terminal(),
        "Incomplete install settings require an interactive terminal. Supply --business-id and at least one --capability."
    );
    let previous = load_config().ok().map(|(config, _)| config);
    let mut prompts = TerminalInstallPrompts::new();
    let options = interactive_install_options(args, previous.as_ref(), &mut prompts)?;
    Ok((options, false))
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DoctorResult {
    connected: bool,
    business_id: String,
    company_name: Option<String>,
    customer_key: String,
    customer_id: String,
    portal_version: String,
    main_script: String,
    extension_build_id: String,
    capabilities: Vec<String>,
    protocol_version: Option<u8>,
    host_version: Option<String>,
    extension_version: Option<String>,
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
            let (options, json_output) = install_options(args)?;
            let result = install_bridge(options)?;
            if json_output {
                print_json(&serde_json::to_value(&result)?)?;
            } else {
                print!("{}", format_install(&result, ReportRenderer::auto()));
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
    match command {
        Command::Capabilities(args) => {
            let actions = enabled_actions(&config.capabilities);
            if args.json {
                print_json(&json!({
                    "businessId": config.business_id,
                    "capabilities": config.capabilities,
                    "supportedCapabilities": SUPPORTED_CAPABILITIES,
                    "operations": actions,
                    "readOnly": !config.capabilities.iter().any(|capability| capability.ends_with(".write")),
                }))?;
            } else {
                print!(
                    "{}",
                    format_capabilities(&config.capabilities, &actions, ReportRenderer::auto())
                );
            }
            return Ok(());
        }
        Command::Doctor(args) => {
            let result = request_host(&config.hmac_secret, Action::Doctor(EmptyParams {})).await?;
            let doctor: DoctorResult = serde_json::from_value(result.clone())?;
            validate_doctor(&config.business_id, &config.capabilities, &doctor)?;
            if args.json {
                print_json(&result)?;
            } else {
                print!("{}", format_doctor(doctor, ReportRenderer::auto()));
            }
            return Ok(());
        }
        _ => {}
    }
    let action = match command {
        Command::Install(_)
        | Command::Skill(_)
        | Command::ConfigPath
        | Command::Capabilities(_)
        | Command::Doctor(_) => unreachable!(),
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
            if character.is_control()
                || matches!(
                    character,
                    '\u{061c}'
                        | '\u{200e}'
                        | '\u{200f}'
                        | '\u{202a}'..='\u{202e}'
                        | '\u{2066}'..='\u{2069}'
                )
            {
                '\u{fffd}'
            } else {
                character
            }
        })
        .collect()
}

fn validate_doctor(
    business_id: &str,
    capabilities: &[String],
    doctor: &DoctorResult,
) -> Result<()> {
    let protocol = doctor
        .protocol_version
        .map_or_else(|| "unknown".into(), |value| value.to_string());
    ensure!(
        doctor.protocol_version == Some(NATIVE_PROTOCOL_VERSION),
        "Running native host protocol {protocol} is incompatible with CLI protocol \
         {NATIVE_PROTOCOL_VERSION}. Reload Lemonaid Agent Bridge in chrome://extensions or \
         restart Chrome."
    );
    ensure!(
        doctor.host_version.as_deref() == Some(HOST_BUILD_VERSION),
        "Running native host version {} differs from CLI version {HOST_BUILD_VERSION}. Reload \
         Lemonaid Agent Bridge in chrome://extensions or restart Chrome.",
        doctor.host_version.as_deref().unwrap_or("unknown")
    );
    ensure!(
        doctor.extension_version.as_deref() == Some(HOST_BUILD_VERSION),
        "Running extension version {} differs from CLI version {HOST_BUILD_VERSION}. Reload \
         Lemonaid Agent Bridge in chrome://extensions or restart Chrome.",
        doctor.extension_version.as_deref().unwrap_or("unknown")
    );
    ensure!(
        doctor.connected
            && doctor.business_id == business_id
            && doctor.capabilities == capabilities,
        "Running native host company scope differs from the local config. Reload Lemonaid Agent \
         Bridge in chrome://extensions or restart Chrome."
    );
    Ok(())
}

#[derive(Clone, Copy)]
struct ReportRenderer {
    styled: bool,
}

impl ReportRenderer {
    fn auto() -> Self {
        Self {
            styled: io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none(),
        }
    }

    #[cfg(test)]
    fn plain() -> Self {
        Self { styled: false }
    }

    #[cfg(test)]
    fn styled() -> Self {
        Self { styled: true }
    }

    fn paint(self, text: &str, style: &str) -> String {
        if self.styled {
            format!("\x1b[{style}m{text}\x1b[0m")
        } else {
            text.to_owned()
        }
    }

    fn write_title(self, output: &mut String, title: &str) {
        writeln!(output, "{}", self.paint(title, "1;38;2;45;174;135")).unwrap();
    }

    fn write_heading(self, output: &mut String, title: &str) {
        output.push('\n');
        writeln!(output, "{}", self.paint(title, "1;36")).unwrap();
        if !self.styled {
            writeln!(output, "{}", "-".repeat(title.chars().count())).unwrap();
        }
    }

    fn write_rows(self, output: &mut String, rows: &[ReportRow]) {
        let label_width = rows
            .iter()
            .map(|row| row.label.chars().count())
            .max()
            .unwrap_or_default();
        for row in rows {
            let label = format!("{:<label_width$}", row.label);
            if self.styled {
                writeln!(
                    output,
                    "  {} {}  {}",
                    self.paint(row.status.icon(), row.status.icon_style()),
                    self.paint(&label, row.status.label_style()),
                    self.paint(&row.value, "38;2;150;150;150"),
                )
                .unwrap();
            } else {
                writeln!(output, "  {} {label}  {}", row.status.marker(), row.value).unwrap();
            }
        }
    }

    fn write_section(self, output: &mut String, title: &str, rows: &[ReportRow]) {
        self.write_heading(output, title);
        self.write_rows(output, rows);
    }

    fn write_steps(self, output: &mut String, steps: &[&str]) {
        for (index, step) in steps.iter().enumerate() {
            let number = format!("{}.", index + 1);
            if self.styled {
                writeln!(
                    output,
                    "  {}  {}",
                    self.paint(&number, "1;38;2;45;174;135"),
                    self.paint(step, "38;2;150;150;150"),
                )
                .unwrap();
            } else {
                writeln!(output, "  {number} {step}").unwrap();
            }
        }
    }
}

#[derive(Clone, Copy)]
enum ReportStatus {
    Ok,
    Warning,
    Error,
    Info,
}

impl ReportStatus {
    fn marker(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Warning | Self::Error => "!!",
            Self::Info => "..",
        }
    }

    fn icon(self) -> &'static str {
        match self {
            Self::Ok => "✓",
            Self::Warning => "!",
            Self::Error => "✗",
            Self::Info => "·",
        }
    }

    fn icon_style(self) -> &'static str {
        match self {
            Self::Ok => "1;32",
            Self::Warning => "1;33",
            Self::Error => "1;31",
            Self::Info => "1;90",
        }
    }

    fn label_style(self) -> &'static str {
        match self {
            Self::Ok | Self::Warning | Self::Error => "37",
            Self::Info => "90",
        }
    }
}

struct ReportRow {
    status: ReportStatus,
    label: String,
    value: String,
}

impl ReportRow {
    fn new(status: ReportStatus, label: impl Into<String>, value: impl Into<String>) -> Self {
        let label = label.into();
        let value = value.into();
        Self {
            status,
            label: sanitize_terminal_text(&label),
            value: sanitize_terminal_text(&value),
        }
    }
}

fn format_install(result: &InstallResult, renderer: ReportRenderer) -> String {
    let mut output = String::new();
    renderer.write_title(&mut output, "lemonaid install");
    renderer.write_section(
        &mut output,
        "Installation",
        &[
            ReportRow::new(
                ReportStatus::Ok,
                "config file",
                result.config_path.to_string_lossy(),
            ),
            ReportRow::new(
                ReportStatus::Ok,
                "extension files",
                result.extension_path.to_string_lossy(),
            ),
            ReportRow::new(ReportStatus::Info, "extension id", result.extension_id),
            ReportRow::new(
                ReportStatus::Ok,
                "native host",
                result.native_host_manifest.to_string_lossy(),
            ),
            ReportRow::new(
                match result.host_restart {
                    HostRestartStatus::Requested => ReportStatus::Ok,
                    HostRestartStatus::NotRunning => ReportStatus::Info,
                    HostRestartStatus::ManualRequired => ReportStatus::Warning,
                },
                "active host",
                match result.host_restart {
                    HostRestartStatus::Requested => "restart requested",
                    HostRestartStatus::NotRunning => "starts on demand",
                    HostRestartStatus::ManualRequired => "extension reload required",
                },
            ),
        ],
    );
    renderer.write_heading(&mut output, "Next steps");
    renderer.write_steps(
        &mut output,
        &[
            "In chrome://extensions, load or reload the unpacked extension.",
            "Open or reload the configured Lemonaid tab.",
            "Run lemonaid doctor.",
        ],
    );
    output
}

fn format_capabilities(
    capabilities: &[String],
    actions: &EnabledActions,
    renderer: ReportRenderer,
) -> String {
    let mut output = String::new();
    renderer.write_title(&mut output, "lemonaid capabilities");
    let capability_rows = SUPPORTED_CAPABILITIES
        .iter()
        .map(|capability| {
            let enabled = capabilities.iter().any(|item| item == capability);
            ReportRow::new(
                if enabled {
                    ReportStatus::Ok
                } else {
                    ReportStatus::Info
                },
                *capability,
                if enabled { "enabled" } else { "disabled" },
            )
        })
        .collect::<Vec<_>>();
    renderer.write_section(&mut output, "Capabilities", &capability_rows);

    let operation_rows = actions
        .iter()
        .map(|(action, enabled)| {
            ReportRow::new(
                if enabled {
                    ReportStatus::Ok
                } else {
                    ReportStatus::Info
                },
                action,
                if enabled { "enabled" } else { "disabled" },
            )
        })
        .collect::<Vec<_>>();
    renderer.write_section(&mut output, "Operations", &operation_rows);
    output
}

fn format_doctor(doctor: DoctorResult, renderer: ReportRenderer) -> String {
    let mut output = String::new();
    renderer.write_title(&mut output, "lemonaid doctor");
    renderer.write_section(
        &mut output,
        "Connection",
        &[
            ReportRow::new(
                if doctor.connected {
                    ReportStatus::Ok
                } else {
                    ReportStatus::Error
                },
                "Chrome bridge",
                if doctor.connected {
                    "connected"
                } else {
                    "disconnected"
                },
            ),
            ReportRow::new(ReportStatus::Ok, "Lemonaid session", "authenticated"),
            ReportRow::new(
                ReportStatus::Ok,
                "native protocol",
                doctor
                    .protocol_version
                    .map_or_else(|| "unknown".into(), |value| value.to_string()),
            ),
            ReportRow::new(
                ReportStatus::Ok,
                "host version",
                doctor.host_version.as_deref().unwrap_or("unknown"),
            ),
            ReportRow::new(
                ReportStatus::Ok,
                "extension version",
                doctor.extension_version.as_deref().unwrap_or("unknown"),
            ),
        ],
    );
    renderer.write_section(
        &mut output,
        "Company",
        &[
            ReportRow::new(
                ReportStatus::Info,
                "name",
                doctor.company_name.as_deref().unwrap_or("unknown"),
            ),
            ReportRow::new(ReportStatus::Info, "business id", doctor.business_id),
            ReportRow::new(ReportStatus::Info, "customer key", doctor.customer_key),
            ReportRow::new(ReportStatus::Info, "customer id", doctor.customer_id),
        ],
    );

    let capability_rows = doctor
        .capabilities
        .into_iter()
        .map(|capability| ReportRow::new(ReportStatus::Ok, capability, "enabled"))
        .collect::<Vec<_>>();
    renderer.write_section(&mut output, "Capabilities", &capability_rows);
    renderer.write_section(
        &mut output,
        "Portal probe",
        &[
            ReportRow::new(ReportStatus::Ok, "company scope", "resolved"),
            ReportRow::new(ReportStatus::Info, "portal version", doctor.portal_version),
            ReportRow::new(ReportStatus::Info, "main script", doctor.main_script),
            ReportRow::new(
                ReportStatus::Info,
                "extension build",
                doctor.extension_build_id,
            ),
        ],
    );
    output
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
    fn parses_install_without_flags_for_interactive_use() {
        let cli = Cli::try_parse_from(["lemonaid", "install"]).unwrap();
        let Some(Command::Install(args)) = cli.command else {
            panic!()
        };
        assert!(args.business_id.is_none());
        assert!(args.capabilities.is_empty());
        assert!(args.max_download_bytes.is_none());
    }

    #[derive(Default)]
    struct RememberingPrompts {
        capability_defaults: Vec<String>,
    }

    impl InstallPrompts for RememberingPrompts {
        fn required_text(&mut self, _label: &str, default: Option<&str>) -> Result<String> {
            Ok(default.unwrap_or_default().to_owned())
        }

        fn capabilities(&mut self, defaults: &[String]) -> Result<Vec<String>> {
            self.capability_defaults = defaults.to_vec();
            Ok(defaults.to_vec())
        }

        fn paths(
            &mut self,
            _label: &str,
            defaults: &[PathBuf],
            _required: bool,
        ) -> Result<Vec<PathBuf>> {
            Ok(defaults.to_vec())
        }

        fn positive_u64(&mut self, _label: &str, default: u64) -> Result<u64> {
            Ok(default)
        }
    }

    #[test]
    fn interactive_install_remembers_existing_settings() {
        let previous = BridgeConfig {
            business_id: "1234567-8".to_owned(),
            extension_build_id: "b".repeat(64),
            capabilities: vec!["profile.read".to_owned(), "files.download".to_owned()],
            upload_roots: vec![PathBuf::from("/uploads")],
            export_roots: vec![PathBuf::from("/exports")],
            max_file_bytes: 25 * 1024 * 1024,
            max_download_bytes: 512 * 1024 * 1024,
            hmac_secret: "a".repeat(64),
        };
        let args = InstallArgs {
            business_id: None,
            capabilities: Vec::new(),
            upload_roots: Vec::new(),
            export_roots: Vec::new(),
            max_download_bytes: None,
            json: false,
        };
        let mut prompts = RememberingPrompts::default();

        let options = interactive_install_options(args, Some(&previous), &mut prompts).unwrap();

        assert_eq!(options.business_id, previous.business_id);
        assert_eq!(options.capabilities, previous.capabilities);
        assert_eq!(options.upload_roots, previous.upload_roots);
        assert_eq!(options.export_roots, previous.export_roots);
        assert_eq!(options.max_download_bytes, previous.max_download_bytes);
        assert_eq!(prompts.capability_defaults, previous.capabilities);
    }

    #[test]
    fn interactive_folder_lists_can_be_cleared() {
        assert!(path_list("-", &[PathBuf::from("/previous")]).is_empty());
        assert_eq!(
            path_list("/one;/two with spaces", &[]),
            vec![PathBuf::from("/one"), PathBuf::from("/two with spaces")]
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

    fn doctor_result() -> DoctorResult {
        DoctorResult {
            connected: true,
            business_id: "1234567-8".into(),
            company_name: Some("Example Oy".into()),
            customer_key: "customer-key".into(),
            customer_id: "customer-id".into(),
            portal_version: "2026.08".into(),
            main_script: "main.js".into(),
            extension_build_id: "a".repeat(64),
            capabilities: vec!["profile.read".into()],
            protocol_version: Some(NATIVE_PROTOCOL_VERSION),
            host_version: Some(HOST_BUILD_VERSION.into()),
            extension_version: Some(HOST_BUILD_VERSION.into()),
        }
    }

    #[test]
    fn renders_plain_capabilities_as_a_scannable_status_report() {
        let configured = vec!["profile.read".into(), "bank-statements.write".into()];
        let output = format_capabilities(
            &configured,
            &enabled_actions(&configured),
            ReportRenderer::plain(),
        );

        assert!(output.starts_with("lemonaid capabilities\n\nCapabilities\n------------\n"));
        assert!(
            output
                .lines()
                .any(|line| line.starts_with("  ok profile.read") && line.ends_with("enabled"))
        );
        assert!(
            output
                .lines()
                .any(|line| line.starts_with("  .. accounting.read") && line.ends_with("disabled"))
        );
        assert!(output.contains("\nOperations\n----------\n"));
        assert!(
            output
                .lines()
                .any(|line| line.starts_with("  ok doctor") && line.ends_with("enabled"))
        );
        assert!(
            output
                .lines()
                .any(|line| line.starts_with("  .. invoices.list") && line.ends_with("disabled"))
        );
        assert!(!output.contains("\x1b["));
    }

    #[test]
    fn renders_styled_doctor_connection_company_and_probe() {
        let output = format_doctor(doctor_result(), ReportRenderer::styled());

        assert!(output.starts_with(
            "\x1b[1;38;2;45;174;135mlemonaid doctor\x1b[0m\n\n\x1b[1;36mConnection\x1b[0m\n"
        ));
        assert!(output.contains("\x1b[1;32m✓\x1b[0m"));
        assert!(output.contains("\x1b[1;90m·\x1b[0m"));
        assert!(output.contains("Example Oy"));
        assert!(output.contains("1234567-8"));
        assert!(output.contains("\x1b[38;2;150;150;150mresolved\x1b[0m"));
    }

    #[test]
    fn renders_failed_doctor_check_in_red() {
        let mut doctor = doctor_result();
        doctor.connected = false;
        let output = format_doctor(doctor, ReportRenderer::styled());

        assert!(output.contains("\x1b[1;31m✗\x1b[0m"));
        assert!(output.contains("\x1b[38;2;150;150;150mdisconnected\x1b[0m"));
    }

    #[test]
    fn rejects_stale_doctor_identity_and_scope() {
        let mut doctor = doctor_result();
        assert!(validate_doctor("1234567-8", &["profile.read".into()], &doctor).is_ok());

        doctor.protocol_version = Some(NATIVE_PROTOCOL_VERSION + 1);
        assert!(
            validate_doctor("1234567-8", &["profile.read".into()], &doctor)
                .unwrap_err()
                .to_string()
                .contains("protocol")
        );
        doctor.protocol_version = Some(NATIVE_PROTOCOL_VERSION);
        doctor.business_id = "7654321-0".into();
        assert!(
            validate_doctor("1234567-8", &["profile.read".into()], &doctor)
                .unwrap_err()
                .to_string()
                .contains("company scope")
        );
    }

    #[test]
    fn renders_install_paths_and_next_steps_in_plain_text() {
        let result = InstallResult {
            config_path: "/support/config.json".into(),
            extension_id: "extension-id",
            extension_path: "/support/extension".into(),
            native_host_manifest: "/chrome/native-host.json".into(),
            host_restart: HostRestartStatus::Requested,
        };
        let output = format_install(&result, ReportRenderer::plain());

        assert!(
            output.starts_with("lemonaid install\n\nInstallation\n------------\n  ok config file")
        );
        assert!(output.contains("/support/config.json"));
        assert!(output.contains("  .. extension id     extension-id\n"));
        assert!(output.contains("Next steps\n----------\n"));
        assert!(output.ends_with("  3. Run lemonaid doctor.\n"));
        assert!(!output.contains("\x1b["));
    }

    #[test]
    fn parses_json_output_for_human_facing_reports() {
        let capabilities = Cli::try_parse_from(["lemonaid", "capabilities", "--json"]).unwrap();
        assert!(matches!(
            capabilities.command,
            Some(Command::Capabilities(OutputArgs { json: true }))
        ));

        let doctor = Cli::try_parse_from(["lemonaid", "doctor", "--json"]).unwrap();
        assert!(matches!(
            doctor.command,
            Some(Command::Doctor(OutputArgs { json: true }))
        ));
    }
}
