use anyhow::{Context, Result, ensure};
use base64::Engine;
use md5::Md5;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

use crate::bookkeeping_file::resolve_bookkeeping_file;
use crate::config::BridgeConfig;
use crate::protocol::ReceiptSaveParams;

use super::statement::FILE_CHUNK_BYTES;

pub async fn send(
    id: &str,
    action: &str,
    params: &ReceiptSaveParams,
    config: &BridgeConfig,
    native: &mpsc::Sender<Value>,
) -> Result<()> {
    params.validate(action == "receipts.attach")?;
    let file = resolve_bookkeeping_file(
        &config.upload_roots,
        config.max_file_bytes.min(25 * 1024 * 1024),
        &params.file_path,
    )?;
    ensure!(
        file.bytes().starts_with(b"%PDF-"),
        "File has no PDF header."
    );
    let pages = crate::receipt_pdf::inspect(file.bytes())?;
    let sha256 = hex::encode(Sha256::digest(file.bytes()));
    let md5 = base64::engine::general_purpose::STANDARD.encode(Md5::digest(file.bytes()));
    let mut intent = serde_json::to_value(params)?;
    intent.as_object_mut().unwrap().remove("filePath");
    intent["file"] = json!({
        "fileName": file.file_name, "size": file.size, "sha256": sha256, "md5": md5, "pages": pages,
    });
    file.ensure_path_identity()?;
    if !params.confirmed {
        native
            .send(json!({"type":"command", "id":id, "action":action, "params":intent}))
            .await
            .context("Chrome native output closed.")?;
        return Ok(());
    }
    native
        .send(json!({
            "type":"receipt_start", "id":id, "action":action, "params":intent,
            "fileName":file.file_name, "mimeType":"application/pdf", "size":file.size,
            "sha256":sha256, "chunkCount":file.bytes().len().div_ceil(FILE_CHUNK_BYTES),
        }))
        .await
        .context("Chrome native output closed.")?;
    for (index, chunk) in file.bytes().chunks(FILE_CHUNK_BYTES).enumerate() {
        native
            .send(json!({"type":"receipt_chunk", "id":id, "index":index,
            "data":base64::engine::general_purpose::STANDARD.encode(chunk)}))
            .await
            .context("Chrome native output closed.")?;
    }
    file.ensure_path_identity()?;
    native
        .send(json!({"type":"receipt_end", "id":id}))
        .await
        .context("Chrome native output closed.")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[tokio::test]
    async fn preview_transfers_no_bytes_and_same_inode_rewrites_change_authorized_hash() {
        let temporary = tempdir().unwrap();
        let path = temporary.path().join("receipt.pdf");
        let first = crate::receipt_pdf::tests::fixture(1);
        fs::write(&path, &first).unwrap();
        let config = BridgeConfig {
            business_id: "1234567-8".into(),
            extension_build_id: "b".repeat(64),
            capabilities: vec!["receipts.read".into(), "receipts.write".into()],
            upload_roots: vec![temporary.path().to_path_buf()],
            export_roots: vec![],
            extension_directory: None,
            max_file_bytes: 25 * 1024 * 1024,
            max_download_bytes: 1024,
            hmac_secret: "a".repeat(64),
        };
        let mut params = ReceiptSaveParams {
            file_path: path.clone(),
            date: Some("2026-09-12".into()),
            amount: Some("1.23".into()),
            payment_source: Some("company".into()),
            note: None,
            record_id: None,
            confirmed: false,
            authorization: None,
            allow_duplicate: false,
            allow_existing_attachments: false,
        };
        let (sender, mut receiver) = mpsc::channel(4);
        send("preview", "receipts.create", &params, &config, &sender)
            .await
            .unwrap();
        let preview = receiver.recv().await.unwrap();
        assert_eq!(preview["type"], "command");
        assert!(preview["params"].get("filePath").is_none());
        assert!(receiver.try_recv().is_err());
        let mut second = first.clone();
        second.extend_from_slice(b"\n% synthetic same-inode rewrite\n");
        fs::write(&path, &second).unwrap();
        params.confirmed = true;
        params.authorization = Some(uuid::Uuid::new_v4().to_string());
        send("transfer", "receipts.create", &params, &config, &sender)
            .await
            .unwrap();
        let start = receiver.recv().await.unwrap();
        assert_eq!(start["type"], "receipt_start");
        assert_ne!(preview["params"]["file"]["sha256"], start["sha256"]);
        assert_eq!(start["sha256"], start["params"]["file"]["sha256"]);
        let chunk = receiver.recv().await.unwrap();
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(chunk["data"].as_str().unwrap())
                .unwrap(),
            second
        );
        assert_eq!(receiver.recv().await.unwrap()["type"], "receipt_end");
        fs::write(&path, b"not a pdf").unwrap();
        assert!(
            send("bad", "receipts.create", &params, &config, &sender)
                .await
                .is_err()
        );
    }
}
