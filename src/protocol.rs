use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Result, bail, ensure};
use chrono::NaiveDate;
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;

use crate::config::is_lower_hex;

pub const SIGNED_REQUEST_VERSION: u8 = 1;
pub const NATIVE_PROTOCOL_VERSION: u8 = 2;
pub const HOST_BUILD_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const MAX_NATIVE_INPUT_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_NATIVE_OUTPUT_BYTES: usize = 1024 * 1024;
pub const MAX_SOCKET_REQUEST_BYTES: usize = 128 * 1024;
pub const MAX_SOCKET_RESPONSE_BYTES: usize = MAX_NATIVE_INPUT_BYTES;
pub const REQUEST_MAX_AGE_MS: u64 = 30_000;
pub const HOST_READY_MESSAGE: &str = "host_ready";
pub const HOST_RESTART_MESSAGE: &str = "host_restart";
pub const COMMAND_MESSAGE: &str = "command";
pub const TAB_READY_MESSAGE: &str = "tab_ready";
pub const TAB_UNAVAILABLE_MESSAGE: &str = "tab_unavailable";
pub const HOST_REJECTED_MESSAGE: &str = "host_rejected";
pub const RESULT_MESSAGE: &str = "result";
pub const DOWNLOAD_START_MESSAGE: &str = "download_start";
pub const DOWNLOAD_CHUNK_MESSAGE: &str = "download_chunk";
pub const DOWNLOAD_END_MESSAGE: &str = "download_end";
pub const DOWNLOAD_CHUNK_BYTES: usize = 480 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct WireBridgeRequest {
    version: u8,
    id: String,
    issued_at: u64,
    nonce: String,
    action: String,
    params: Value,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeRequest {
    pub version: u8,
    pub id: String,
    pub issued_at: u64,
    pub nonce: String,
    pub action: Action,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedBridgeRequest {
    pub version: u8,
    pub id: String,
    pub issued_at: u64,
    pub nonce: String,
    pub action: String,
    pub params: Value,
    pub mac: String,
}

impl From<&SignedBridgeRequest> for WireBridgeRequest {
    fn from(value: &SignedBridgeRequest) -> Self {
        Self {
            version: value.version,
            id: value.id.clone(),
            issued_at: value.issued_at,
            nonce: value.nonce.clone(),
            action: value.action.clone(),
            params: value.params.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct EmptyParams {}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReceiptListParams {
    pub from: String,
    pub to: String,
    pub category: String,
    pub max_results: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvoiceListParams {
    pub from: String,
    pub to: String,
    pub max_results: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvoiceInventoryParams {
    pub max_results: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordParams {
    pub record_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordDownloadParams {
    pub record_id: String,
    pub output: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvoicePdfDownloadParams {
    pub record_id: String,
    pub version_id: String,
    pub output: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InvoiceAttachmentDownloadParams {
    pub record_id: String,
    pub version_id: String,
    pub attachment_id: String,
    pub output: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReportParams {
    pub report_type: String,
    pub from: String,
    pub to: String,
    pub language: String,
    pub accounts: Vec<String>,
    pub full_history_accounts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReportPdfParams {
    pub report_type: String,
    pub from: String,
    pub to: String,
    pub language: String,
    pub output: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentPdfParams {
    pub fiscal_year_id: String,
    pub document_type: String,
    pub language: String,
    pub output: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PayrollInventoryParams {
    pub max_results: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PayrollRecordParams {
    pub record_type: String,
    pub record_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PayrollFileDownloadParams {
    pub file_id: String,
    pub output: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BankStatementPrepareParams {
    pub file_path: PathBuf,
    pub statement_month: String,
    pub confirmed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BankStatementAppendParams {
    pub record_id: String,
    pub file_path: PathBuf,
    pub statement_month: String,
    pub confirmed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReceiptSaveParams {
    pub file_path: PathBuf,
    pub date: Option<String>,
    pub amount: Option<String>,
    pub payment_source: Option<String>,
    pub note: Option<String>,
    pub record_id: Option<String>,
    pub confirmed: bool,
    pub authorization: Option<String>,
    pub allow_duplicate: bool,
    pub allow_existing_attachments: bool,
}

pub fn receipt_minor_units(value: &str) -> Result<u32> {
    let parts: Vec<_> = value.split(['.', ',']).collect();
    ensure!(
        parts.len() <= 2
            && !parts[0].is_empty()
            && parts[0].len() <= 6
            && parts[0].bytes().all(|b| b.is_ascii_digit())
            && (parts.len() == 1
                || (!parts[1].is_empty()
                    && parts[1].len() <= 2
                    && parts[1].bytes().all(|b| b.is_ascii_digit()))),
        "Amount must be positive, at most 999999.99, with at most two decimal places (point or comma)."
    );
    let whole: u32 = parts[0].parse()?;
    let fraction = if parts.len() == 1 {
        0
    } else {
        parts[1].parse::<u32>()? * if parts[1].len() == 1 { 10 } else { 1 }
    };
    let minor = whole * 100 + fraction;
    ensure!(
        (1..=99_999_999).contains(&minor),
        "Amount must be between 0.01 and 999999.99."
    );
    Ok(minor)
}

impl ReceiptSaveParams {
    pub fn validate(&self, attachment: bool) -> Result<()> {
        ensure!(self.file_path.is_absolute(), "PDF path must be absolute.");
        ensure!(
            self.confirmed == self.authorization.is_some(),
            "Preparation requires both --yes and the preview --authorization token."
        );
        if let Some(token) = &self.authorization {
            ensure!(
                uuid::Uuid::parse_str(token).is_ok(),
                "Invalid preview authorization token."
            );
        }
        if attachment {
            validate_record_id(self.record_id.as_deref().unwrap_or_default())?;
            ensure!(
                self.date.is_none()
                    && self.amount.is_none()
                    && self.payment_source.is_none()
                    && self.note.is_none()
                    && !self.allow_duplicate,
                "Attachment preparation only adds a PDF; note and accounting field editing is unsupported."
            );
        } else {
            ensure!(
                self.record_id.is_none() && !self.allow_existing_attachments,
                "Unexpected attachment options."
            );
            validate_date(self.date.as_deref().unwrap_or_default())?;
            receipt_minor_units(self.amount.as_deref().unwrap_or_default())?;
            ensure!(
                matches!(self.payment_source.as_deref(), Some("personal" | "company")),
                "Payment source must be personal or company."
            );
            ensure!(
                self.note.as_ref().is_none_or(|note| note.len() <= 4000),
                "Note exceeds 4000 bytes."
            );
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    HostRestart(EmptyParams),
    Doctor(EmptyParams),
    ProfileGet(EmptyParams),
    AccountingStatus(EmptyParams),
    ReceiptsList(ReceiptListParams),
    ReceiptsGet(RecordParams),
    ReceiptsPdfDownload(RecordDownloadParams),
    InvoicesList(InvoiceListParams),
    InvoicesInventory(InvoiceInventoryParams),
    InvoicesGet(RecordParams),
    InvoicesPdfDownload(InvoicePdfDownloadParams),
    InvoicesAttachmentDownload(InvoiceAttachmentDownloadParams),
    ReportsGet(ReportParams),
    ReportsPdfDownload(ReportPdfParams),
    DocumentsList(EmptyParams),
    DocumentsPdfDownload(DocumentPdfParams),
    PayrollInventory(PayrollInventoryParams),
    PayrollRecordGet(PayrollRecordParams),
    PayrollFileDownload(PayrollFileDownloadParams),
    BankStatementPrepare(BankStatementPrepareParams),
    BankStatementAppendPreview(BankStatementAppendParams),
    BankStatementAppend(BankStatementAppendParams),
    ReceiptCreate(ReceiptSaveParams),
    ReceiptAttach(ReceiptSaveParams),
}

impl Action {
    pub fn name(&self) -> &'static str {
        match self {
            Self::HostRestart(_) => "host.restart",
            Self::Doctor(_) => "doctor",
            Self::ProfileGet(_) => "profile.get",
            Self::AccountingStatus(_) => "accounting.status",
            Self::ReceiptsList(_) => "receipts.list",
            Self::ReceiptsGet(_) => "receipts.get",
            Self::ReceiptsPdfDownload(_) => "receipts.pdf.download",
            Self::InvoicesList(_) => "invoices.list",
            Self::InvoicesInventory(_) => "invoices.inventory",
            Self::InvoicesGet(_) => "invoices.get",
            Self::InvoicesPdfDownload(_) => "invoices.pdf.download",
            Self::InvoicesAttachmentDownload(_) => "invoices.attachment.download",
            Self::ReportsGet(_) => "reports.get",
            Self::ReportsPdfDownload(_) => "reports.pdf.download",
            Self::DocumentsList(_) => "documents.list",
            Self::DocumentsPdfDownload(_) => "documents.pdf.download",
            Self::PayrollInventory(_) => "payroll.inventory",
            Self::PayrollRecordGet(_) => "payroll.record.get",
            Self::PayrollFileDownload(_) => "payroll.file.download",
            Self::BankStatementPrepare(_) => "bank-statements.prepare",
            Self::BankStatementAppendPreview(_) => "bank-statements.append.preview",
            Self::BankStatementAppend(_) => "bank-statements.append",
            Self::ReceiptCreate(_) => "receipts.create",
            Self::ReceiptAttach(_) => "receipts.attach",
        }
    }

    pub fn params(&self) -> Value {
        match self {
            Self::HostRestart(params)
            | Self::Doctor(params)
            | Self::ProfileGet(params)
            | Self::AccountingStatus(params)
            | Self::DocumentsList(params) => serde_json::to_value(params),
            Self::ReceiptsList(params) => serde_json::to_value(params),
            Self::ReceiptsGet(params) | Self::InvoicesGet(params) => serde_json::to_value(params),
            Self::ReceiptsPdfDownload(params) => serde_json::to_value(params),
            Self::InvoicesPdfDownload(params) => serde_json::to_value(params),
            Self::InvoicesAttachmentDownload(params) => serde_json::to_value(params),
            Self::InvoicesList(params) => serde_json::to_value(params),
            Self::InvoicesInventory(params) => serde_json::to_value(params),
            Self::ReportsGet(params) => serde_json::to_value(params),
            Self::ReportsPdfDownload(params) => serde_json::to_value(params),
            Self::DocumentsPdfDownload(params) => serde_json::to_value(params),
            Self::PayrollInventory(params) => serde_json::to_value(params),
            Self::PayrollRecordGet(params) => serde_json::to_value(params),
            Self::PayrollFileDownload(params) => serde_json::to_value(params),
            Self::BankStatementPrepare(params) => serde_json::to_value(params),
            Self::BankStatementAppendPreview(params) | Self::BankStatementAppend(params) => {
                serde_json::to_value(params)
            }
            Self::ReceiptCreate(params) | Self::ReceiptAttach(params) => {
                serde_json::to_value(params)
            }
        }
        .expect("action parameters serialize")
    }

    pub fn extension_params(&self) -> Value {
        let mut params = self.params();
        if self.download_output().is_some() {
            params
                .as_object_mut()
                .expect("action parameters are objects")
                .remove("output");
        }
        params
    }

    pub fn download_output(&self) -> Option<&PathBuf> {
        match self {
            Self::ReceiptsPdfDownload(params) => Some(&params.output),
            Self::InvoicesPdfDownload(params) => Some(&params.output),
            Self::InvoicesAttachmentDownload(params) => Some(&params.output),
            Self::ReportsPdfDownload(params) => Some(&params.output),
            Self::DocumentsPdfDownload(params) => Some(&params.output),
            Self::PayrollFileDownload(params) => Some(&params.output),
            _ => None,
        }
    }

    fn parse(name: &str, params: Value) -> Result<Self> {
        fn decode<T: serde::de::DeserializeOwned>(params: Value) -> Result<T> {
            serde_json::from_value(params)
                .map_err(|_| anyhow::anyhow!("Local bridge action parameters are invalid."))
        }

        match name {
            "host.restart" => Ok(Self::HostRestart(decode(params)?)),
            "doctor" => Ok(Self::Doctor(decode(params)?)),
            "profile.get" => Ok(Self::ProfileGet(decode(params)?)),
            "accounting.status" => Ok(Self::AccountingStatus(decode(params)?)),
            "receipts.list" => {
                let params: ReceiptListParams = decode(params)?;
                validate_range(&params.from, &params.to)?;
                ensure!(
                    [
                        "all",
                        "purchase",
                        "sales",
                        "bank",
                        "payroll",
                        "purchase-invoice",
                        "payment",
                    ]
                    .contains(&params.category.as_str()),
                    "Unsupported receipt category."
                );
                validate_result_limit(params.max_results)?;
                Ok(Self::ReceiptsList(params))
            }
            "receipts.get" => Ok(Self::ReceiptsGet(validated_record(decode(params)?)?)),
            "receipts.pdf.download" => {
                let params: RecordDownloadParams = decode(params)?;
                validate_output(&params.output)?;
                validated_record(RecordParams {
                    record_id: params.record_id.clone(),
                })?;
                Ok(Self::ReceiptsPdfDownload(params))
            }
            "invoices.list" => {
                let params: InvoiceListParams = decode(params)?;
                validate_range(&params.from, &params.to)?;
                validate_result_limit(params.max_results)?;
                Ok(Self::InvoicesList(params))
            }
            "invoices.inventory" => {
                let params: InvoiceInventoryParams = decode(params)?;
                validate_result_limit(params.max_results)?;
                Ok(Self::InvoicesInventory(params))
            }
            "invoices.get" => Ok(Self::InvoicesGet(validated_record(decode(params)?)?)),
            "invoices.pdf.download" => {
                let params: InvoicePdfDownloadParams = decode(params)?;
                validate_record_id(&params.record_id)?;
                validate_record_id(&params.version_id)?;
                validate_output(&params.output)?;
                Ok(Self::InvoicesPdfDownload(params))
            }
            "invoices.attachment.download" => {
                let params: InvoiceAttachmentDownloadParams = decode(params)?;
                validate_record_id(&params.record_id)?;
                validate_record_id(&params.version_id)?;
                validate_record_id(&params.attachment_id)?;
                validate_output(&params.output)?;
                Ok(Self::InvoicesAttachmentDownload(params))
            }
            "reports.get" => {
                let params: ReportParams = decode(params)?;
                validate_range(&params.from, &params.to)?;
                ensure!(
                    [
                        "income",
                        "balance",
                        "gross-income",
                        "official-income",
                        "official-balance",
                    ]
                    .contains(&params.report_type.as_str()),
                    "Unsupported report type."
                );
                ensure!(
                    ["fi", "en"].contains(&params.language.as_str()),
                    "Report language must be fi or en."
                );
                ensure!(
                    params.accounts.len() <= 64 && params.full_history_accounts.len() <= 64,
                    "A report accepts at most 64 account selections."
                );
                for account in params
                    .accounts
                    .iter()
                    .chain(params.full_history_accounts.iter())
                {
                    ensure!(
                        (3..=16).contains(&account.len())
                            && account.bytes().all(|byte| byte.is_ascii_digit()),
                        "Report account identifiers must be numeric."
                    );
                }
                Ok(Self::ReportsGet(params))
            }
            "reports.pdf.download" => {
                let params: ReportPdfParams = decode(params)?;
                validate_range(&params.from, &params.to)?;
                ensure!(
                    report_pdf_types().contains(&params.report_type.as_str()),
                    "Unsupported PDF report type."
                );
                ensure!(
                    ["fi", "en"].contains(&params.language.as_str()),
                    "Report language must be fi or en."
                );
                validate_output(&params.output)?;
                Ok(Self::ReportsPdfDownload(params))
            }
            "documents.list" => Ok(Self::DocumentsList(decode(params)?)),
            "documents.pdf.download" => {
                let params: DocumentPdfParams = decode(params)?;
                validate_record_id(&params.fiscal_year_id)?;
                ensure!(
                    document_types().contains(&params.document_type.as_str()),
                    "Unsupported company document type."
                );
                ensure!(
                    ["fi", "en"].contains(&params.language.as_str()),
                    "Document language must be fi or en."
                );
                validate_output(&params.output)?;
                Ok(Self::DocumentsPdfDownload(params))
            }
            "payroll.inventory" => {
                let params: PayrollInventoryParams = decode(params)?;
                validate_result_limit(params.max_results)?;
                Ok(Self::PayrollInventory(params))
            }
            "payroll.record.get" => {
                let params: PayrollRecordParams = decode(params)?;
                ensure!(
                    payroll_record_types().contains(&params.record_type.as_str()),
                    "Unsupported payroll record type."
                );
                validate_record_id(&params.record_id)?;
                Ok(Self::PayrollRecordGet(params))
            }
            "payroll.file.download" => {
                let params: PayrollFileDownloadParams = decode(params)?;
                validate_record_id(&params.file_id)?;
                validate_output(&params.output)?;
                Ok(Self::PayrollFileDownload(params))
            }
            "receipts.create" | "receipts.attach" => {
                let params: ReceiptSaveParams = decode(params)?;
                let attachment = name == "receipts.attach";
                params.validate(attachment)?;
                Ok(if attachment {
                    Self::ReceiptAttach(params)
                } else {
                    Self::ReceiptCreate(params)
                })
            }
            "bank-statements.prepare" => {
                let params: BankStatementPrepareParams = decode(params)?;
                validate_statement_file(&params.file_path, &params.statement_month)?;
                ensure!(
                    params.confirmed,
                    "Bank statement preparation requires explicit confirmation."
                );
                Ok(Self::BankStatementPrepare(params))
            }
            "bank-statements.append.preview" | "bank-statements.append" => {
                let params: BankStatementAppendParams = decode(params)?;
                validate_record_id(&params.record_id)?;
                validate_statement_file(&params.file_path, &params.statement_month)?;
                let confirmed = name == "bank-statements.append";
                ensure!(
                    params.confirmed == confirmed,
                    if confirmed {
                        "Bank statement append requires --yes to upload and save."
                    } else {
                        "Bank statement append preview cannot be confirmed."
                    }
                );
                Ok(if confirmed {
                    Self::BankStatementAppend(params)
                } else {
                    Self::BankStatementAppendPreview(params)
                })
            }
            _ => bail!("Unsupported local bridge action."),
        }
    }
}

pub fn payroll_record_types() -> [&'static str; 5] {
    ["calculation", "payroll", "employment", "taxcard", "file"]
}

pub fn document_types() -> [&'static str; 3] {
    [
        "financial-statement",
        "board-minutes",
        "annual-meeting-minutes",
    ]
}

pub fn report_pdf_types() -> [&'static str; 8] {
    [
        "income",
        "balance",
        "general-ledger",
        "official-income",
        "official-balance",
        "official-combined",
        "gross-income",
        "combined",
    ]
}

fn validate_result_limit(value: u16) -> Result<()> {
    ensure!(
        (1..=2000).contains(&value),
        "Result limit must be between 1 and 2000."
    );
    Ok(())
}

fn validated_record(params: RecordParams) -> Result<RecordParams> {
    validate_record_id(&params.record_id)?;
    Ok(params)
}

fn validate_statement_file(path: &Path, month: &str) -> Result<()> {
    ensure!(path.is_absolute(), "Bank statement path must be absolute.");
    ensure!(
        month.len() == 7
            && month.as_bytes().get(4) == Some(&b'-')
            && NaiveDate::parse_from_str(&format!("{month}-01"), "%Y-%m-%d").is_ok(),
        "Statement month must use YYYY-MM."
    );
    Ok(())
}

fn validate_record_id(value: &str) -> Result<()> {
    ensure!(
        (1..=160).contains(&value.len())
            && value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')),
        "A valid Lemonaid record ID is required."
    );
    Ok(())
}

fn validate_output(output: &Path) -> Result<()> {
    ensure!(output.is_absolute(), "Download output must be absolute.");
    Ok(())
}

fn validate_range(from: &str, to: &str) -> Result<()> {
    validate_date(from)?;
    validate_date(to)?;
    ensure!(from <= to, "Start date must be on or before end date.");
    Ok(())
}

fn validate_date(value: &str) -> Result<()> {
    ensure!(
        value.len() == 10
            && value.as_bytes().get(4) == Some(&b'-')
            && value.as_bytes().get(7) == Some(&b'-')
            && NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok(),
        "Dates must use YYYY-MM-DD calendar dates."
    );
    Ok(())
}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock predates Unix epoch")
        .as_millis() as u64
}

pub fn sign_request(secret: &str, action: Action) -> Result<SignedBridgeRequest> {
    let mut nonce = [0_u8; 16];
    rand::rng().fill_bytes(&mut nonce);
    let request = WireBridgeRequest {
        version: SIGNED_REQUEST_VERSION,
        id: uuid::Uuid::new_v4().to_string(),
        issued_at: now_millis(),
        nonce: hex::encode(nonce),
        action: action.name().to_owned(),
        params: action.params(),
    };
    let mac = request_mac(secret, &request)?;
    Ok(SignedBridgeRequest {
        version: request.version,
        id: request.id,
        issued_at: request.issued_at,
        nonce: request.nonce,
        action: request.action,
        params: request.params,
        mac,
    })
}

pub fn verify_request(
    secret: &str,
    value: Value,
    seen_nonces: &mut HashMap<String, u64>,
    clock: u64,
) -> Result<BridgeRequest> {
    let signed: SignedBridgeRequest = serde_json::from_value(value)
        .map_err(|_| anyhow::anyhow!("Local bridge request is invalid or expired."))?;
    let valid_id = (16..=64).contains(&signed.id.len())
        && signed
            .id
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b'-');
    ensure!(
        signed.version == SIGNED_REQUEST_VERSION
            && valid_id
            && clock.abs_diff(signed.issued_at) <= REQUEST_MAX_AGE_MS
            && is_lower_hex(&signed.nonce, 32)
            && !signed.action.is_empty()
            && signed.params.is_object()
            && is_lower_hex(&signed.mac, 64),
        "Local bridge request is invalid or expired."
    );
    ensure!(
        !seen_nonces.contains_key(&signed.nonce),
        "Local bridge request nonce was already used."
    );

    let wire = WireBridgeRequest::from(&signed);
    let supplied = hex::decode(&signed.mac).expect("validated request MAC is hex");
    hmac(secret, &wire)?
        .verify_slice(&supplied)
        .map_err(|_| anyhow::anyhow!("Local bridge request authentication failed."))?;

    seen_nonces.insert(signed.nonce.clone(), signed.issued_at);
    seen_nonces.retain(|_, issued_at| clock.saturating_sub(*issued_at) <= REQUEST_MAX_AGE_MS);
    let action = Action::parse(&signed.action, signed.params)?;
    Ok(BridgeRequest {
        version: signed.version,
        id: signed.id,
        issued_at: signed.issued_at,
        nonce: signed.nonce,
        action,
    })
}

fn hmac(secret: &str, request: &WireBridgeRequest) -> Result<Hmac<Sha256>> {
    let key = hex::decode(secret).map_err(|_| anyhow::anyhow!("Invalid request secret."))?;
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).expect("HMAC accepts every key size");
    mac.update(&serde_json::to_vec(request)?);
    Ok(mac)
}

fn request_mac(secret: &str, request: &WireBridgeRequest) -> Result<String> {
    Ok(hex::encode(hmac(secret, request)?.finalize().into_bytes()))
}

pub fn encode_native_message(message: &Value) -> Result<Vec<u8>> {
    let body = serde_json::to_vec(message)?;
    ensure!(
        body.len() <= MAX_NATIVE_OUTPUT_BYTES,
        "Native message exceeds Chrome's 1 MiB host output limit."
    );
    let size = u32::try_from(body.len()).expect("native output limit fits in u32");
    let mut frame = Vec::with_capacity(body.len() + 4);
    frame.extend_from_slice(&size.to_le_bytes());
    frame.extend_from_slice(&body);
    Ok(frame)
}

#[derive(Default)]
pub struct NativeMessageDecoder {
    buffer: Vec<u8>,
}

impl NativeMessageDecoder {
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Value>> {
        self.buffer.extend_from_slice(chunk);
        let mut messages = Vec::new();
        loop {
            if self.buffer.len() < 4 {
                break;
            }
            let size = u32::from_le_bytes(self.buffer[..4].try_into().unwrap()) as usize;
            ensure!(
                size <= MAX_NATIVE_INPUT_BYTES,
                "Chrome native message exceeds the input limit."
            );
            if self.buffer.len() < size + 4 {
                break;
            }
            let body = self.buffer[4..size + 4].to_vec();
            self.buffer.drain(..size + 4);
            messages.push(serde_json::from_slice(&body)?);
        }
        Ok(messages)
    }

    pub fn finish(&self) -> Result<()> {
        if self.buffer.is_empty() {
            Ok(())
        } else {
            bail!("Chrome native message ended before its frame was complete.")
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const SECRET: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn purchase_params() -> ReceiptSaveParams {
        ReceiptSaveParams {
            file_path: PathBuf::from("/approved/receipt.pdf"),
            date: Some("2026-09-12".into()),
            amount: Some("12,34".into()),
            payment_source: Some("personal".into()),
            note: None,
            record_id: None,
            confirmed: false,
            authorization: None,
            allow_duplicate: false,
            allow_existing_attachments: false,
        }
    }

    #[test]
    fn bank_statement_append_requires_stable_target_and_valid_month() {
        assert!(validate_record_id("record_1-safe").is_ok());
        assert!(validate_record_id("wrong/scope").is_err());
        assert!(validate_statement_file(Path::new("/approved/file.pdf"), "2026-07").is_ok());
        assert!(validate_statement_file(Path::new("relative.pdf"), "2026-07").is_err());
        assert!(validate_statement_file(Path::new("/approved/file.pdf"), "2026-13").is_err());
    }

    #[test]
    fn receipt_amounts_use_strict_minor_units() {
        for (value, expected) in [
            ("0.01", 1),
            ("0,01", 1),
            ("1", 100),
            ("12.3", 1230),
            ("999999,99", 99_999_999),
        ] {
            assert_eq!(receipt_minor_units(value).unwrap(), expected);
        }
        for value in [
            "0",
            "-1",
            "+1",
            "1.001",
            "1,001",
            "1,2.3",
            "1.2,3",
            "1,",
            ".01",
            " 1",
            "1e2",
            "1000000",
            "999999.999",
            "NaN",
        ] {
            assert!(receipt_minor_units(value).is_err(), "{value}");
        }
    }

    #[test]
    fn receipt_preparation_requires_preview_token_and_separate_typed_controls() {
        let mut params = purchase_params();
        assert!(params.validate(false).is_ok());
        params.confirmed = true;
        assert!(params.validate(false).is_err());
        params.authorization = Some(uuid::Uuid::new_v4().to_string());
        assert!(params.validate(false).is_ok());
        params.date = Some("2026-02-29".into());
        assert!(params.validate(false).is_err());
        params.date = Some("2024-02-29".into());
        assert!(params.validate(false).is_ok());
        params.record_id = Some("receipt-1".into());
        assert!(params.validate(false).is_err());
        assert!(params.validate(true).is_err());
        params.date = None;
        params.amount = None;
        params.payment_source = None;
        assert!(params.validate(true).is_ok());
        params.note = Some("must not edit notes".into());
        assert!(params.validate(true).is_err());
        params.note = None;
        params.allow_duplicate = true;
        assert!(params.validate(true).is_err());
        params.allow_duplicate = false;
        params.allow_existing_attachments = true;
        assert!(params.validate(true).is_ok());
    }

    #[test]
    fn authenticates_typed_read_request_once() {
        let signed = sign_request(
            SECRET,
            Action::ReceiptsList(ReceiptListParams {
                from: "2026-07-01".into(),
                to: "2026-07-31".into(),
                category: "bank".into(),
                max_results: 100,
            }),
        )
        .unwrap();
        let clock = signed.issued_at;
        let mut seen = HashMap::new();
        assert!(
            verify_request(
                SECRET,
                serde_json::to_value(&signed).unwrap(),
                &mut seen,
                clock,
            )
            .is_ok()
        );
        assert!(
            verify_request(
                SECRET,
                serde_json::to_value(signed).unwrap(),
                &mut seen,
                clock,
            )
            .is_err()
        );
    }

    #[test]
    fn signs_download_output_but_hides_it_from_the_extension() {
        let action = Action::ReportsPdfDownload(ReportPdfParams {
            report_type: "general-ledger".into(),
            from: "2025-10-01".into(),
            to: "2026-09-30".into(),
            language: "fi".into(),
            output: PathBuf::from("/approved/archive/reports"),
        });
        assert_eq!(
            action.download_output(),
            Some(&PathBuf::from("/approved/archive/reports"))
        );
        assert!(action.params().get("output").is_some());
        assert!(action.extension_params().get("output").is_none());
    }

    #[test]
    fn rejects_unsupported_and_unbounded_actions() {
        for (action, params) in [
            ("receipts.create", json!({})),
            (
                "receipts.list",
                json!({
                    "from": "2026-01-01",
                    "to": "2026-01-31",
                    "category": "all",
                    "maxResults": 2001
                }),
            ),
        ] {
            let request = WireBridgeRequest {
                version: SIGNED_REQUEST_VERSION,
                id: "11111111-1111-4111-8111-111111111111".into(),
                issued_at: 1_720_000_000_000,
                nonce: "0123456789abcdef0123456789abcdef".into(),
                action: action.into(),
                params,
            };
            let value = json!({
                "version": request.version,
                "id": request.id,
                "issuedAt": request.issued_at,
                "nonce": request.nonce,
                "action": request.action,
                "params": request.params,
                "mac": request_mac(SECRET, &request).unwrap(),
            });
            assert!(
                verify_request(SECRET, value, &mut HashMap::new(), request.issued_at,).is_err()
            );
        }
    }

    #[test]
    fn decodes_fragmented_native_frames() {
        let frame = encode_native_message(&json!({"type": "result", "ok": true})).unwrap();
        let mut decoder = NativeMessageDecoder::default();
        assert!(decoder.push(&frame[..2]).unwrap().is_empty());
        assert_eq!(
            decoder.push(&frame[2..]).unwrap(),
            vec![json!({"type": "result", "ok": true})]
        );
    }
}
