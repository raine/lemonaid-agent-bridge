use super::forward::Forwarder;
use anyhow::{Result, ensure};
use base64::Engine;
use md5::Md5;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::config::BridgeConfig;
use crate::protocol::ReceiptSaveParams;
use crate::receipt_file::ReceiptFile;

use super::statement::FILE_CHUNK_BYTES;

pub async fn send(
    id: &str,
    action: &str,
    params: &ReceiptSaveParams,
    config: &BridgeConfig,
    native: &Forwarder,
) -> Result<()> {
    params.validate(action == "receipts.attach")?;
    let file = ReceiptFile::prepare(
        &config.upload_roots,
        config.max_file_bytes.min(25 * 1024 * 1024),
        &params.file_path,
    )
    .await?;
    send_prepared(id, action, params, file, native).await
}

pub async fn send_bank_append(
    id: &str,
    action: &str,
    params: &crate::protocol::BankStatementAppendParams,
    config: &BridgeConfig,
    native: &Forwarder,
) -> Result<()> {
    let canonical_path = std::fs::canonicalize(&params.file_path)?;
    let file = ReceiptFile::prepare(
        &config.upload_roots,
        config.max_file_bytes.min(25 * 1024 * 1024),
        &params.file_path,
    )
    .await?;
    let intent = json!({
        "date": null,
        "amount": null,
        "paymentSource": null,
        "note": null,
        "recordId": params.record_id,
        "statementMonth": params.statement_month,
        "confirmed": params.confirmed,
        "authorization": null,
        "allowDuplicate": false,
        "allowExistingAttachments": true,
        "canonicalPath": canonical_path,
    });
    send_intent(id, action, intent, params.confirmed, file, native).await
}

async fn send_prepared(
    id: &str,
    action: &str,
    params: &ReceiptSaveParams,
    file: ReceiptFile,
    native: &Forwarder,
) -> Result<()> {
    let mut intent = serde_json::to_value(params)?;
    intent.as_object_mut().unwrap().remove("filePath");
    send_intent(id, action, intent, params.confirmed, file, native).await
}

async fn send_intent(
    id: &str,
    action: &str,
    mut intent: serde_json::Value,
    confirmed: bool,
    mut file: ReceiptFile,
    native: &Forwarder,
) -> Result<()> {
    let result = async {
        ensure!(file.bytes.starts_with(b"%PDF-"), "File has no PDF header.");
        let pages = crate::receipt_pdf::inspect(&file.bytes).await?;
        let sha256 = hex::encode(Sha256::digest(&file.bytes));
        let md5 = base64::engine::general_purpose::STANDARD.encode(Md5::digest(&file.bytes));
        let canonical_path = intent
            .as_object_mut()
            .and_then(|value| value.remove("canonicalPath"));
        intent["file"] = json!({
            "canonicalPath": canonical_path,
            "fileName": file.file_name, "size": file.size, "sha256": sha256, "md5": md5, "pages": pages,
        });
        file.ensure_path_identity().await?;
        if !confirmed {
            return Ok::<_, anyhow::Error>(json!({"type":"command", "id":id, "action":action, "params":intent}));
        }
        native.send(json!({
            "type":"receipt_start", "id":id, "action":action, "params":intent,
            "fileName":file.file_name, "mimeType":"application/pdf", "size":file.size,
            "sha256":sha256, "chunkCount":file.bytes.len().div_ceil(FILE_CHUNK_BYTES),
        })).await?;
        for (index, chunk) in file.bytes.chunks(FILE_CHUNK_BYTES).enumerate() {
            native.send(json!({"type":"receipt_chunk", "id":id, "index":index,
                "data":base64::engine::general_purpose::STANDARD.encode(chunk)})).await?;
        }
        file.ensure_path_identity().await?;
        Ok(json!({"type":"receipt_end", "id":id}))
    }.await;
    let closed = file.close().await;
    let message = result?;
    closed?;
    native.send(message).await
}

#[cfg(test)]
mod tests {
    use super::super::forward::Fence;
    use super::*;
    use std::path::Path;
    use std::time::Duration;
    use tokio::sync::mpsc;
    use tokio::time::Instant;

    // A synthetic filesystem gate stands in for an OS call that can return late.
    const WORKER: &str = r#"
import sys, os, struct, json, time
root, block, data = sys.argv[1:]
block = int(block)
open(root + '/pid', 'w').write(str(os.getpid()))
def gate(n):
    if block == n:
        open(root + '/blocked', 'w').close()
        while not os.path.exists(root + '/release'): time.sleep(.005)
def reply(value):
    b = json.dumps(value).encode()
    sys.stdout.buffer.write(struct.pack('<I', len(b)) + b)
    sys.stdout.buffer.flush()
n = struct.unpack('<I', sys.stdin.buffer.read(4))[0]
sys.stdin.buffer.read(n)
gate(0)
data = open(data, 'rb').read()
reply({'Ok': {'file_name': 'receipt.pdf', 'size': len(data)}})
sys.stdout.buffer.write(data)
sys.stdout.buffer.flush()
for n in (1, 2):
    if sys.stdin.buffer.read(1) != b'C': sys.exit(1)
    gate(n)
    reply({'Ok': None})
sys.stdin.buffer.read()
"#;

    fn command(root: &Path, block: usize) -> tokio::process::Command {
        command_with_bytes(root, block, &crate::receipt_pdf::tests::fixture(1))
    }

    fn command_with_bytes(root: &Path, block: usize, bytes: &[u8]) -> tokio::process::Command {
        let snapshot = root.join("snapshot.pdf");
        std::fs::write(&snapshot, bytes).unwrap();
        let mut command = tokio::process::Command::new("/usr/bin/python3");
        command
            .arg("-c")
            .arg(WORKER)
            .arg(root)
            .arg(block.to_string())
            .arg(snapshot);
        command
    }

    async fn blocked(root: &Path) {
        tokio::time::timeout(Duration::from_secs(3), async {
            while !root.join("blocked").exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
    }

    async fn reaped(root: &Path) {
        crate::receipt_process::shutdown().await;
        let pid: i32 = std::fs::read_to_string(root.join("pid"))
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(
            unsafe { libc::kill(pid, 0) },
            -1,
            "worker must be killed and reaped"
        );
        let mut status = 0;
        assert_eq!(
            unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) },
            -1
        );
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
    }

    fn params() -> ReceiptSaveParams {
        ReceiptSaveParams {
            file_path: "/synthetic/receipt.pdf".into(),
            date: Some("2026-09-12".into()),
            amount: Some("1.23".into()),
            payment_source: Some("company".into()),
            note: None,
            record_id: None,
            confirmed: true,
            authorization: Some(uuid::Uuid::new_v4().to_string()),
            allow_duplicate: false,
            allow_existing_attachments: false,
        }
    }

    #[tokio::test]
    async fn stalled_preparation_and_identity_checks_are_contained_and_cannot_forward_late() {
        // Repeated timeouts must free both the process slot and request task.
        for stage in [0, 0, 0, 1, 2] {
            let root = tempfile::tempdir().unwrap();
            let params = params();
            let (sender, mut receiver) = mpsc::channel(8);
            let native =
                Forwarder::new(sender, Fence::new(Instant::now() + Duration::from_secs(5)));
            let cmd = command(root.path(), stage);
            let task = tokio::spawn(async move {
                let file = ReceiptFile::prepare_command(
                    &[],
                    1024 * 1024,
                    &params.file_path,
                    cmd,
                    Duration::from_millis(600),
                )
                .await?;
                send_prepared("timeout", "receipts.create", &params, file, &native).await
            });
            blocked(root.path()).await;
            assert!(task.await.unwrap().is_err());
            reaped(root.path()).await;
            let mut types = Vec::new();
            while let Ok(message) = receiver.try_recv() {
                types.push(message["type"].as_str().unwrap().to_owned());
            }
            assert_eq!(
                types,
                if stage == 2 {
                    vec!["receipt_start", "receipt_chunk"]
                } else {
                    vec![]
                }
            );
        }
        // Both host abortion and a late cooperative completion are fenced. The
        // latter deliberately omits abort to reproduce a syscall returning late.
        for abort in [false, true] {
            for (stage, confirmed) in [(0, false), (1, false), (0, true), (1, true), (2, true)] {
                let root = tempfile::tempdir().unwrap();
                let mut params = params();
                params.confirmed = confirmed;
                let (sender, mut receiver) = mpsc::channel(8);
                let fence = Fence::new(Instant::now() + Duration::from_secs(5));
                let native = Forwarder::new(sender, fence.clone());
                let cmd = command(root.path(), stage);
                let task = tokio::spawn(async move {
                    let file = ReceiptFile::prepare_command(
                        &[],
                        1024 * 1024,
                        &params.file_path,
                        cmd,
                        Duration::from_secs(4),
                    )
                    .await?;
                    send_prepared("cancelled", "receipts.create", &params, file, &native).await
                });
                blocked(root.path()).await;
                while receiver.try_recv().is_ok() {}
                fence.cancel();
                if abort {
                    task.abort();
                }
                std::fs::write(root.path().join("release"), b"").unwrap();
                match task.await {
                    Ok(result) => assert!(result.is_err()),
                    Err(error) => assert!(abort && error.is_cancelled()),
                }
                reaped(root.path()).await;
                assert!(receiver.try_recv().is_err());
            }
        }
        // Native backpressure can exhaust the worker's total budget even when
        // root resolution, parsing and the first identity check all succeed.
        let root = tempfile::tempdir().unwrap();
        let mut document =
            lopdf::Document::load_mem(&crate::receipt_pdf::tests::fixture(1)).unwrap();
        document.add_object(lopdf::Stream::new(
            lopdf::Dictionary::new(),
            vec![b' '; FILE_CHUNK_BYTES],
        ));
        let mut bytes = Vec::new();
        document.save_to(&mut bytes).unwrap();
        assert_eq!(bytes.len().div_ceil(FILE_CHUNK_BYTES), 2);
        let cmd = command_with_bytes(root.path(), 9, &bytes);
        let transfer_params = params();
        let (sender, mut receiver) = mpsc::channel(2);
        let native = Forwarder::new(sender, Fence::new(Instant::now() + Duration::from_secs(5)));
        let task = tokio::spawn(async move {
            let file = ReceiptFile::prepare_command(
                &[],
                1024 * 1024,
                &transfer_params.file_path,
                cmd,
                Duration::from_millis(600),
            )
            .await?;
            send_prepared(
                "backpressure",
                "receipts.create",
                &transfer_params,
                file,
                &native,
            )
            .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            while receiver.len() != 2 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        reaped(root.path()).await;
        assert!(
            !task.is_finished(),
            "the native queue must still hold back the second chunk"
        );
        let mut types = Vec::new();
        while let Some(message) = receiver.recv().await {
            types.push(message["type"].as_str().unwrap().to_owned());
        }
        let error = task.await.unwrap().unwrap_err();
        assert!(
            error
                .to_string()
                .contains("total 45-second file-worker limit")
        );
        assert!(error.to_string().contains("no browser upload was started"));
        assert_eq!(
            types,
            vec!["receipt_start", "receipt_chunk", "receipt_chunk"]
        );
        reaped(root.path()).await;

        let root = tempfile::tempdir().unwrap();
        let mut params = params();
        params.confirmed = false;
        let (sender, mut receiver) = mpsc::channel(8);
        let native = Forwarder::new(sender, Fence::new(Instant::now() + Duration::from_secs(5)));
        let file = ReceiptFile::prepare_command(
            &[],
            1024 * 1024,
            &params.file_path,
            command(root.path(), 9),
            Duration::from_secs(4),
        )
        .await
        .unwrap();
        send_prepared("later", "receipts.create", &params, file, &native)
            .await
            .unwrap();
        assert_eq!(receiver.recv().await.unwrap()["type"], "command");
        assert!(receiver.try_recv().is_err());
        reaped(root.path()).await;
    }
}
