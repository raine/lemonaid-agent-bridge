use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::PathBuf;

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};

use crate::filesystem::{
    current_user_uid, has_mode_0600, is_owned_by_current_user, is_regular_file,
};

pub const EXTENSION_ID: &str = "ilcnbdgdhdnfijgoacbafncnclbgejme";
pub const EXTENSION_ORIGIN: &str = "chrome-extension://ilcnbdgdhdnfijgoacbafncnclbgejme/";
pub const HOST_NAME: &str = "app.lemonaid_agent_bridge";
#[cfg(test)]
pub const PORTAL_ORIGIN: &str = "https://lemonaid.lemontree.fi";
pub const DEFAULT_MAX_FILE_BYTES: u64 = 25 * 1024 * 1024;
pub const DEFAULT_MAX_DOWNLOAD_BYTES: u64 = 1024 * 1024 * 1024;
pub const SUPPORTED_CAPABILITIES: [&str; 11] = [
    "profile.read",
    "accounting.read",
    "receipts.read",
    "receipts.write",
    "receipts.attachments.write",
    "invoices.read",
    "reports.read",
    "documents.read",
    "payroll.read",
    "files.download",
    "bank-statements.write",
];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BridgeConfig {
    pub business_id: String,
    pub extension_build_id: String,
    pub capabilities: Vec<String>,
    pub upload_roots: Vec<PathBuf>,
    pub export_roots: Vec<PathBuf>,
    #[serde(default)]
    pub extension_directory: Option<PathBuf>,
    pub max_file_bytes: u64,
    pub max_download_bytes: u64,
    pub hmac_secret: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicBridgeConfig<'a> {
    business_id: &'a str,
    extension_build_id: &'a str,
    capabilities: &'a [String],
    max_file_bytes: u64,
    max_download_bytes: u64,
}

impl BridgeConfig {
    pub fn validate(self) -> Result<Self> {
        ensure!(
            is_lower_hex(&self.hmac_secret, 64),
            "Lemonaid Agent Bridge config has no valid request secret."
        );
        validate_business_id(&self.business_id)?;
        ensure!(
            is_lower_hex(&self.extension_build_id, 64),
            "Lemonaid Agent Bridge config has no valid extension build ID."
        );
        let unique: HashSet<_> = self.capabilities.iter().collect();
        ensure!(
            !self.capabilities.is_empty()
                && unique.len() == self.capabilities.len()
                && self
                    .capabilities
                    .iter()
                    .all(|value| SUPPORTED_CAPABILITIES.contains(&value.as_str())),
            "Lemonaid Agent Bridge config has invalid capabilities."
        );
        let pdf_writes = self.capabilities.iter().any(|capability| {
            matches!(
                capability.as_str(),
                "bank-statements.write" | "receipts.write" | "receipts.attachments.write"
            )
        });
        ensure!(
            pdf_writes != self.upload_roots.is_empty(),
            "PDF preparation requires approved upload folders, and those folders require a PDF preparation capability."
        );
        ensure!(
            self.upload_roots.iter().all(|root| root.is_absolute()),
            "Approved statement folders must use absolute paths."
        );
        let downloads = self
            .capabilities
            .iter()
            .any(|capability| capability == "files.download");
        ensure!(
            downloads != self.export_roots.is_empty(),
            "Downloads require approved download folders, and those folders require files.download."
        );
        ensure!(
            self.export_roots.iter().all(|root| root.is_absolute()),
            "Approved download folders must use absolute paths."
        );
        ensure!(
            self.extension_directory
                .as_ref()
                .is_none_or(|directory| directory.is_absolute()),
            "The extension directory must use an absolute path."
        );
        ensure!(
            self.max_file_bytes == DEFAULT_MAX_FILE_BYTES && self.max_download_bytes > 0,
            "Lemonaid Agent Bridge config has invalid transfer limits."
        );
        Ok(self)
    }

    pub fn public(&self) -> PublicBridgeConfig<'_> {
        PublicBridgeConfig {
            business_id: &self.business_id,
            extension_build_id: &self.extension_build_id,
            capabilities: &self.capabilities,
            max_file_bytes: self.max_file_bytes,
            max_download_bytes: self.max_download_bytes,
        }
    }
}

pub fn validate_business_id(value: &str) -> Result<&str> {
    ensure!(
        value.len() == 9
            && value.as_bytes().get(7) == Some(&b'-')
            && value
                .bytes()
                .enumerate()
                .all(|(index, byte)| index == 7 || byte.is_ascii_digit()),
        "Business ID must use the Finnish 1234567-8 format."
    );
    Ok(value)
}

pub fn default_config_path() -> Result<PathBuf> {
    let home = dirs::home_dir().context("The current user has no home directory.")?;
    if cfg!(target_os = "macos") {
        Ok(home.join("Library/Application Support/Lemonaid Agent Bridge/config.json"))
    } else if cfg!(target_os = "linux") {
        let root = env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        Ok(root.join("lemonaid-agent-bridge/config.json"))
    } else {
        bail!("Lemonaid Agent Bridge supports macOS and Linux.")
    }
}

pub fn config_path() -> Result<PathBuf> {
    env::var_os("LEMONAID_AGENT_BRIDGE_CONFIG")
        .map(PathBuf::from)
        .map_or_else(default_config_path, Ok)
}

pub fn socket_path() -> PathBuf {
    std::env::temp_dir().join(format!("lemonaid-agent-bridge-{}.sock", current_user_uid()))
}

pub fn load_config() -> Result<(BridgeConfig, PathBuf)> {
    let path = config_path()?;
    let metadata = fs::symlink_metadata(&path)
        .with_context(|| format!("Unable to read config metadata: {}", path.display()))?;
    ensure!(
        is_regular_file(&metadata) && has_mode_0600(&metadata),
        "Config must be a regular file with 0600 permissions: {}",
        path.display()
    );
    ensure!(
        is_owned_by_current_user(&metadata),
        "Config must be owned by the current user: {}",
        path.display()
    );
    let bytes =
        fs::read(&path).with_context(|| format!("Unable to read config: {}", path.display()))?;
    let config: BridgeConfig = serde_json::from_slice(&bytes)
        .context("Lemonaid Agent Bridge config is not valid JSON.")?;
    Ok((config.validate()?, path))
}

pub fn is_lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> BridgeConfig {
        BridgeConfig {
            business_id: "1234567-8".into(),
            extension_build_id: "b".repeat(64),
            capabilities: vec!["profile.read".into()],
            upload_roots: vec![],
            export_roots: vec![],
            extension_directory: None,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_download_bytes: DEFAULT_MAX_DOWNLOAD_BYTES,
            hmac_secret: "a".repeat(64),
        }
    }

    #[test]
    fn reads_configs_without_an_extension_directory() {
        let value = serde_json::to_value(config()).unwrap();
        let mut object = value.as_object().unwrap().clone();
        object.remove("extensionDirectory");
        let parsed: BridgeConfig =
            serde_json::from_value(serde_json::Value::Object(object)).unwrap();
        assert_eq!(parsed.extension_directory, None);
    }

    #[test]
    fn validates_company_and_capabilities() {
        assert!(config().validate().is_ok());
        let mut invalid = config();
        invalid.business_id = "123".into();
        assert!(invalid.validate().is_err());
        for capability in ["receipts.write", "receipts.attachments.write"] {
            let mut receipt = config();
            receipt.capabilities = vec!["receipts.read".into(), capability.into()];
            assert!(receipt.clone().validate().is_err());
            receipt.upload_roots = vec![PathBuf::from("/approved")];
            assert!(receipt.validate().is_ok());
        }
        let mut statement_write = config();
        statement_write.capabilities = vec!["bank-statements.write".into()];
        statement_write.upload_roots = vec![PathBuf::from("/approved")];
        assert!(statement_write.validate().is_ok());

        let mut missing_root = config();
        missing_root.capabilities = vec!["bank-statements.write".into()];
        assert!(missing_root.validate().is_err());
    }
}
