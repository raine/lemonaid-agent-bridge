use serde::ser::{Serialize, SerializeMap, Serializer};

use crate::protocol::Action;

pub const ACTION_CAPABILITIES: [(&str, &[&str]); 23] = [
    ("doctor", &[]),
    ("receipts.create", &["receipts.read", "receipts.write"]),
    (
        "receipts.attach",
        &["receipts.read", "receipts.attachments.write"],
    ),
    ("profile.get", &["profile.read"]),
    ("accounting.status", &["accounting.read"]),
    ("receipts.list", &["receipts.read"]),
    ("receipts.get", &["receipts.read"]),
    (
        "receipts.pdf.download",
        &["receipts.read", "files.download"],
    ),
    ("invoices.list", &["invoices.read"]),
    ("invoices.inventory", &["invoices.read"]),
    ("invoices.get", &["invoices.read"]),
    (
        "invoices.pdf.download",
        &["invoices.read", "files.download"],
    ),
    (
        "invoices.attachment.download",
        &["invoices.read", "files.download"],
    ),
    ("reports.get", &["reports.read"]),
    ("reports.pdf.download", &["reports.read", "files.download"]),
    ("documents.list", &["documents.read"]),
    (
        "documents.pdf.download",
        &["documents.read", "files.download"],
    ),
    ("payroll.inventory", &["payroll.read"]),
    ("payroll.record.get", &["payroll.read"]),
    ("payroll.file.download", &["payroll.read", "files.download"]),
    ("bank-statements.prepare", &["bank-statements.write"]),
    ("bank-statements.append.preview", &["bank-statements.write"]),
    ("bank-statements.append", &["bank-statements.write"]),
];

pub fn required_capabilities(action: &Action) -> &'static [&'static str] {
    match action {
        Action::HostRestart(_) | Action::Doctor(_) => &[],
        Action::ReceiptCreate(_) => &["receipts.read", "receipts.write"],
        Action::ReceiptAttach(_) => &["receipts.read", "receipts.attachments.write"],
        Action::ProfileGet(_) => &["profile.read"],
        Action::AccountingStatus(_) => &["accounting.read"],
        Action::ReceiptsList(_) | Action::ReceiptsGet(_) => &["receipts.read"],
        Action::ReceiptsPdfDownload(_) => &["receipts.read", "files.download"],
        Action::InvoicesList(_) | Action::InvoicesInventory(_) | Action::InvoicesGet(_) => {
            &["invoices.read"]
        }
        Action::InvoicesPdfDownload(_) | Action::InvoicesAttachmentDownload(_) => {
            &["invoices.read", "files.download"]
        }
        Action::ReportsGet(_) => &["reports.read"],
        Action::ReportsPdfDownload(_) => &["reports.read", "files.download"],
        Action::DocumentsList(_) => &["documents.read"],
        Action::DocumentsPdfDownload(_) => &["documents.read", "files.download"],
        Action::PayrollInventory(_) | Action::PayrollRecordGet(_) => &["payroll.read"],
        Action::PayrollFileDownload(_) => &["payroll.read", "files.download"],
        Action::BankStatementPrepare(_)
        | Action::BankStatementAppendPreview(_)
        | Action::BankStatementAppend(_) => &["bank-statements.write"],
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct EnabledActions(Vec<(&'static str, bool)>);

impl EnabledActions {
    pub(crate) fn iter(&self) -> impl Iterator<Item = (&'static str, bool)> + '_ {
        self.0.iter().copied()
    }
}

impl Serialize for EnabledActions {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (action, enabled) in &self.0 {
            map.serialize_entry(action, enabled)?;
        }
        map.end()
    }
}

pub fn enabled_actions(capabilities: &[String]) -> EnabledActions {
    EnabledActions(
        ACTION_CAPABILITIES
            .iter()
            .map(|(action, required)| {
                let enabled = required
                    .iter()
                    .all(|item| capabilities.iter().any(|capability| capability == item));
                (*action, enabled)
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, BTreeSet};

    use super::*;

    #[test]
    fn policy_matches_contract_and_config() {
        let contract: serde_json::Value =
            serde_json::from_str(include_str!("../bridge-contract.json")).unwrap();
        let fixture: BTreeMap<String, Vec<String>> =
            serde_json::from_value(contract["actions"].clone()).unwrap();
        let native: BTreeMap<String, Vec<String>> = ACTION_CAPABILITIES
            .iter()
            .map(|(action, capabilities)| {
                (
                    (*action).to_owned(),
                    capabilities
                        .iter()
                        .map(|value| (*value).to_owned())
                        .collect(),
                )
            })
            .collect();
        assert_eq!(native, fixture);

        let configured: BTreeSet<_> = crate::config::SUPPORTED_CAPABILITIES.into_iter().collect();
        let required: BTreeSet<_> = ACTION_CAPABILITIES
            .iter()
            .flat_map(|(_, capabilities)| capabilities.iter().copied())
            .collect();
        assert_eq!(configured, required);
    }
}
