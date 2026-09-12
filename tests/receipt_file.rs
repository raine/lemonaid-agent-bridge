use std::os::unix::fs::symlink;
use std::path::Path;
use std::time::Duration;

use lemonaid_agent_bridge::receipt_file::{MAX_BYTES, ReceiptFile};
use tokio::process::Command;

fn worker() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_lemonaid"));
    command.arg("--internal-receipt-file").env_clear();
    command
}

async fn prepare(root: &Path, path: &Path) -> anyhow::Result<ReceiptFile> {
    ReceiptFile::prepare_command(
        &[root.to_owned()],
        MAX_BYTES,
        path,
        worker(),
        Duration::from_secs(5),
    )
    .await
}

#[tokio::test]
async fn real_file_worker_preserves_policy_identity_snapshot_and_full_pipe_transfer() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let path = root.path().join("receipt.pdf");
    let bytes = vec![b'x'; MAX_BYTES as usize];
    std::fs::write(&path, &bytes).unwrap();
    let mut file = prepare(root.path(), &path).await.unwrap();
    assert_eq!(file.bytes, bytes);
    assert_eq!(file.size, MAX_BYTES);
    assert_eq!(file.file_name, "receipt.pdf");
    file.ensure_path_identity().await.unwrap();
    // Same-inode rewrites do not alter the retained snapshot or inode gate.
    std::fs::write(&path, b"%PDF-1.4 replacement contents").unwrap();
    file.ensure_path_identity().await.unwrap();
    assert_eq!(file.bytes, bytes);
    file.close().await.unwrap();
    let file = prepare(root.path(), &path).await.unwrap();
    assert_eq!(file.bytes, b"%PDF-1.4 replacement contents");
    file.close().await.unwrap();

    let link = root.path().join("link.pdf");
    symlink(&path, &link).unwrap();
    let mut file = prepare(root.path(), &link).await.unwrap();
    file.ensure_path_identity().await.unwrap();
    std::fs::rename(&path, root.path().join("old.pdf")).unwrap();
    std::fs::write(&path, b"%PDF-1.4 different inode").unwrap();
    assert!(file.ensure_path_identity().await.is_err());
    file.close().await.unwrap();

    let escaped = outside.path().join("outside.pdf");
    std::fs::write(&escaped, b"%PDF-1.4 outside").unwrap();
    std::fs::remove_file(&link).unwrap();
    symlink(&escaped, &link).unwrap();
    let error = prepare(root.path(), &link).await.err().unwrap();
    assert!(error.to_string().contains("outside the approved"));

    // Every configured root is validated, including unrelated invalid roots.
    let error = ReceiptFile::prepare_command(
        &[root.path().to_owned(), outside.path().join("missing")],
        MAX_BYTES,
        &path,
        worker(),
        Duration::from_secs(5),
    )
    .await
    .err()
    .unwrap();
    assert!(
        error
            .to_string()
            .contains("Unable to resolve bank-statement folder")
    );
    let error = ReceiptFile::prepare_command(
        &[root.path().to_owned(), escaped],
        MAX_BYTES,
        &path,
        worker(),
        Duration::from_secs(5),
    )
    .await
    .err()
    .unwrap();
    assert!(error.to_string().contains("must be a directory"));

    if unsafe { libc::geteuid() } != 0 {
        use std::os::unix::fs::PermissionsExt;
        let unreadable = outside.path().join("unreadable");
        std::fs::create_dir(&unreadable).unwrap();
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o000)).unwrap();
        let result = ReceiptFile::prepare_command(
            &[root.path().to_owned(), unreadable.clone()],
            MAX_BYTES,
            &path,
            worker(),
            Duration::from_secs(5),
        )
        .await;
        std::fs::set_permissions(&unreadable, std::fs::Permissions::from_mode(0o700)).unwrap();
        assert!(
            result
                .err()
                .unwrap()
                .to_string()
                .contains("must be readable")
        );
    }

    for bytes in [vec![], vec![0; MAX_BYTES as usize + 1]] {
        std::fs::write(&path, bytes).unwrap();
        assert!(prepare(root.path(), &path).await.is_err());
    }
    std::fs::write(&path, b"small").unwrap();
    assert!(
        ReceiptFile::prepare_command(
            &[root.path().to_owned()],
            2,
            &path,
            worker(),
            Duration::from_secs(5)
        )
        .await
        .is_err()
    );
    std::fs::rename(&path, root.path().join("receipt.csv")).unwrap();
    assert!(
        prepare(root.path(), &root.path().join("receipt.csv"))
            .await
            .is_err()
    );

    // A FIFO reproduces a real blocked open without protected-folder permissions.
    let fifo = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    assert!(
        ReceiptFile::prepare_command(
            &[root.path().to_owned()],
            MAX_BYTES,
            &path,
            worker(),
            Duration::from_millis(150)
        )
        .await
        .is_err()
    );
    std::fs::remove_file(&path).unwrap();
    std::fs::write(&path, b"%PDF-1.4 later").unwrap();
    prepare(root.path(), &path)
        .await
        .unwrap()
        .close()
        .await
        .unwrap();

    // Reject bounded protocol violations before constructing a snapshot.
    for output in [
        vec![],
        (65537u32).to_le_bytes().to_vec(),
        frame(serde_json::json!({"Ok":{"file_name":"r.pdf","size":MAX_BYTES+1}})),
        frame(serde_json::json!({"Ok":{"file_name":"r.pdf","size":0}})),
        frame(serde_json::json!({"Ok":{"file_name":"r.pdf","size":100}})),
        vec![1, 0, 0, 0, b'!'],
    ] {
        let mut command = Command::new("/usr/bin/python3");
        command
            .arg("-c")
            .arg("import sys,struct; n=struct.unpack('<I', sys.stdin.buffer.read(4))[0]; sys.stdin.buffer.read(n); sys.stdout.buffer.write(bytes.fromhex(sys.argv[1]))")
            .arg(hex::encode(output));
        assert!(
            ReceiptFile::prepare_command(&[], MAX_BYTES, &path, command, Duration::from_secs(2))
                .await
                .is_err()
        );
    }
    let output = frame(serde_json::json!({"Ok":{"file_name":"r.pdf","size":1}}));
    let mut command = Command::new("/usr/bin/python3");
    command.arg("-c").arg("import sys,struct; n=struct.unpack('<I', sys.stdin.buffer.read(4))[0]; sys.stdin.buffer.read(n); sys.stdout.buffer.write(bytes.fromhex(sys.argv[1])+b'x'*100000); sys.stdout.buffer.flush(); sys.stdin.buffer.read()")
        .arg(hex::encode(output));
    let mut file =
        ReceiptFile::prepare_command(&[], MAX_BYTES, &path, command, Duration::from_secs(2))
            .await
            .unwrap();
    assert!(file.ensure_path_identity().await.is_err());
    file.close().await.unwrap();
}

fn frame(value: serde_json::Value) -> Vec<u8> {
    let bytes = serde_json::to_vec(&value).unwrap();
    let mut result = (bytes.len() as u32).to_le_bytes().to_vec();
    result.extend(bytes);
    result
}
