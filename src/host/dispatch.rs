use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use super::statement;
use crate::capabilities::required_capabilities;
use crate::config::BridgeConfig;
use crate::protocol::{Action, BridgeRequest, COMMAND_MESSAGE};

pub fn validate(
    request: &BridgeRequest,
    config: &BridgeConfig,
    tab_ready: bool,
    active: bool,
) -> Result<()> {
    let missing: Vec<_> = required_capabilities(&request.action)
        .iter()
        .filter(|required| {
            !config
                .capabilities
                .iter()
                .any(|enabled| enabled == **required)
        })
        .copied()
        .collect();
    ensure!(
        missing.is_empty(),
        "Action requires disabled capabilities: {}.",
        missing.join(", ")
    );
    ensure!(
        tab_ready,
        "Open or reload the configured signed-in Lemonaid tab in Chrome."
    );
    ensure!(!active, "Another Lemonaid Agent Bridge request is active.");
    Ok(())
}

pub async fn send(
    request: BridgeRequest,
    _config: BridgeConfig,
    native: mpsc::Sender<Value>,
) -> Result<()> {
    match &request.action {
        Action::HostRestart(_) => bail!("Host restart must be handled by the runtime."),
        Action::ReceiptPrepare(params) | Action::ReceiptAttachmentPrepare(params) => {
            return super::receipt::send(
                &request.id,
                request.action.name(),
                params,
                &_config,
                &native,
            )
            .await;
        }
        Action::BankStatementPrepare(params) => {
            return statement::transfer(&request.id, params, &_config, &native).await;
        }
        _ => {}
    }
    native
        .send(json!({
            "type": COMMAND_MESSAGE,
            "id": request.id,
            "action": request.action.name(),
            "params": request.action.extension_params(),
        }))
        .await
        .context("Chrome native output closed.")
}

#[cfg(test)]
mod tests {
    use crate::config::{DEFAULT_MAX_DOWNLOAD_BYTES, DEFAULT_MAX_FILE_BYTES};
    use crate::protocol::{EmptyParams, ReceiptListParams};

    use super::*;

    fn config(capabilities: Vec<String>) -> BridgeConfig {
        BridgeConfig {
            business_id: "1234567-8".into(),
            extension_build_id: "b".repeat(64),
            capabilities,
            upload_roots: vec![],
            export_roots: vec![],
            extension_directory: None,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_download_bytes: DEFAULT_MAX_DOWNLOAD_BYTES,
            hmac_secret: "a".repeat(64),
        }
    }

    fn request(action: Action) -> BridgeRequest {
        BridgeRequest {
            version: 1,
            id: "11111111-1111-4111-8111-111111111111".into(),
            issued_at: 0,
            nonce: "a".repeat(32),
            action,
        }
    }

    #[test]
    fn enforces_read_capabilities() {
        let profile = request(Action::ProfileGet(EmptyParams {}));
        assert!(validate(&profile, &config(vec!["profile.read".into()]), true, false).is_ok());
        assert!(validate(&profile, &config(vec!["receipts.read".into()]), true, false).is_err());

        let receipts = request(Action::ReceiptsList(ReceiptListParams {
            from: "2026-01-01".into(),
            to: "2026-01-31".into(),
            category: "all".into(),
            max_results: 100,
        }));
        assert!(
            validate(
                &receipts,
                &config(vec!["receipts.read".into()]),
                true,
                false
            )
            .is_ok()
        );
    }
}
