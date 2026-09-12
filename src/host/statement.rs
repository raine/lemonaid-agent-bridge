use super::forward::Forwarder;
use anyhow::Result;
use base64::Engine;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::bookkeeping_file::{PDF_MIME_TYPE, resolve_bookkeeping_file};
use crate::config::BridgeConfig;
use crate::protocol::BankStatementPrepareParams;

pub const FILE_CHUNK_BYTES: usize = 480 * 1024;

pub async fn transfer(
    id: &str,
    params: &BankStatementPrepareParams,
    config: &BridgeConfig,
    native: &Forwarder,
) -> Result<()> {
    let statement = resolve_bookkeeping_file(
        &config.upload_roots,
        config.max_file_bytes,
        &params.file_path,
    )?;
    let chunk_count = statement.bytes().len().div_ceil(FILE_CHUNK_BYTES);
    let sha256 = hex::encode(Sha256::digest(statement.bytes()));
    statement.ensure_path_identity()?;

    native
        .send(json!({
            "type": "statement_start",
            "id": id,
            "statementMonth": params.statement_month,
            "fileName": statement.file_name,
            "mimeType": PDF_MIME_TYPE,
            "size": statement.size,
            "sha256": sha256,
            "chunkCount": chunk_count,
        }))
        .await?;
    for (index, chunk) in statement.bytes().chunks(FILE_CHUNK_BYTES).enumerate() {
        native
            .send(json!({
                "type": "statement_chunk",
                "id": id,
                "index": index,
                "data": base64::engine::general_purpose::STANDARD.encode(chunk),
            }))
            .await?;
    }
    statement.ensure_path_identity()?;
    native
        .send(json!({"type": "statement_end", "id": id}))
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::forward::Fence;
    use std::fs;
    use std::time::Duration;
    use tokio::sync::mpsc;
    use tokio::time::Instant;

    use tempfile::tempdir;

    use super::*;

    #[tokio::test]
    async fn transfers_the_pdf_snapshot_with_its_hash() {
        let temporary = tempdir().unwrap();
        let approved = temporary.path().join("approved");
        fs::create_dir(&approved).unwrap();
        let statement = approved.join("statement.pdf");
        let original = vec![b'a'; FILE_CHUNK_BYTES + 17];
        fs::write(&statement, &original).unwrap();
        let params = BankStatementPrepareParams {
            file_path: statement.clone(),
            statement_month: "2026-07".into(),
            confirmed: true,
        };
        let config = BridgeConfig {
            business_id: "1234567-8".into(),
            extension_build_id: "b".repeat(64),
            capabilities: vec!["bank-statements.write".into()],
            upload_roots: vec![approved],
            export_roots: vec![],
            extension_directory: None,
            max_file_bytes: original.len() as u64,
            max_download_bytes: 1024 * 1024,
            hmac_secret: "a".repeat(64),
        };
        let (sender, mut receiver) = mpsc::channel(1);

        let sender = Forwarder::new(sender, Fence::new(Instant::now() + Duration::from_secs(5)));
        let transfer =
            tokio::spawn(
                async move { super::transfer("request-id", &params, &config, &sender).await },
            );
        let start = receiver.recv().await.unwrap();
        let mut transferred = Vec::new();
        while let Some(message) = receiver.recv().await {
            match message["type"].as_str().unwrap() {
                "statement_chunk" => transferred.extend(
                    base64::engine::general_purpose::STANDARD
                        .decode(message["data"].as_str().unwrap())
                        .unwrap(),
                ),
                "statement_end" => break,
                message_type => panic!("unexpected message type: {message_type}"),
            }
        }

        transfer.await.unwrap().unwrap();
        assert_eq!(transferred, original);
        assert_eq!(start["statementMonth"], "2026-07");
        assert_eq!(start["sha256"], hex::encode(Sha256::digest(&transferred)));
        assert_eq!(start["chunkCount"], 2);
    }
}
