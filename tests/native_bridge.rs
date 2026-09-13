#![cfg(unix)]

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use lemonaid_agent_bridge::bridge::{
    Action, BridgeConfig, EmptyParams, NativeMessageDecoder, ReceiptListParams,
    SignedBridgeRequest, encode_native_message, sign_request,
};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::Sha256;
use tempfile::TempDir;

const SECRET: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ORIGIN: &str = "chrome-extension://ilcnbdgdhdnfijgoacbafncnclbgejme/";
const CLOSED_ERROR: &str = "The Chrome connection to Lemonaid Agent Bridge closed.";

struct HostProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: ChildStdout,
    socket_path: PathBuf,
    _directory: TempDir,
}

impl HostProcess {
    fn spawn() -> Self {
        Self::spawn_with_receipts(false)
    }

    fn spawn_with_receipts(receipts: bool) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let config_path = directory.path().join("config.json");
        let config = BridgeConfig {
            business_id: "1234567-8".into(),
            extension_build_id: "b".repeat(64),
            capabilities: if receipts {
                vec![
                    "profile.read".into(),
                    "receipts.read".into(),
                    "receipts.write".into(),
                    "receipts.attachments.write".into(),
                ]
            } else {
                vec!["profile.read".into(), "bank-statements.write".into()]
            },
            upload_roots: vec![directory.path().to_owned()],
            export_roots: vec![],
            extension_directory: None,
            max_file_bytes: 25 * 1024 * 1024,
            max_download_bytes: 1024 * 1024 * 1024,
            hmac_secret: SECRET.into(),
        };
        fs::write(&config_path, serde_json::to_vec(&config).unwrap()).unwrap();
        fs::set_permissions(&config_path, fs::Permissions::from_mode(0o600)).unwrap();

        let mut child = Command::new(env!("CARGO_BIN_EXE_lemonaid"))
            .args(["native-host", ORIGIN])
            .env("LEMONAID_AGENT_BRIDGE_CONFIG", &config_path)
            .env("TMPDIR", directory.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let socket_path = directory
            .path()
            .join(format!("lemonaid-agent-bridge-{}.sock", unsafe {
                libc::geteuid()
            }));
        let mut host = Self {
            child,
            stdin: Some(stdin),
            stdout,
            socket_path,
            _directory: directory,
        };

        let ready = host.read_native();
        assert_eq!(ready["type"], "host_ready");
        assert_eq!(ready["protocolVersion"], 2);
        assert_eq!(ready["hostVersion"], env!("CARGO_PKG_VERSION"));
        host.send_native(&json!({"type": "tab_ready", "tabId": 7}));
        wait_for_path(&host.socket_path);
        assert_eq!(
            fs::symlink_metadata(&host.socket_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        host
    }

    fn send_native(&mut self, message: &Value) {
        let stdin = self.stdin.as_mut().expect("native input is open");
        stdin
            .write_all(&encode_native_message(message).unwrap())
            .unwrap();
        stdin.flush().unwrap();
    }

    fn read_native(&mut self) -> Value {
        use std::os::fd::AsRawFd;
        let mut poll = libc::pollfd {
            fd: self.stdout.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        assert_eq!(
            unsafe { libc::poll(&mut poll, 1, 15000) },
            1,
            "native output timed out"
        );
        let mut header = [0_u8; 4];
        self.stdout.read_exact(&mut header).unwrap();
        let size = u32::from_le_bytes(header) as usize;
        let mut body = vec![0_u8; size];
        self.stdout.read_exact(&mut body).unwrap();

        let mut decoder = NativeMessageDecoder::default();
        assert!(decoder.push(&header[..2]).unwrap().is_empty());
        let mut messages = decoder.push(&header[2..]).unwrap();
        messages.extend(decoder.push(&body).unwrap());
        decoder.finish().unwrap();
        assert_eq!(messages.len(), 1);
        messages.pop().unwrap()
    }

    fn request(&self, request: &SignedBridgeRequest) -> UnixStream {
        self.request_value(&serde_json::to_value(request).unwrap())
    }

    fn request_value(&self, request: &Value) -> UnixStream {
        let mut stream = UnixStream::connect(&self.socket_path).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        serde_json::to_writer(&mut stream, request).unwrap();
        stream.write_all(b"\n").unwrap();
        stream
    }

    fn close_input(&mut self) {
        drop(self.stdin.take());
    }

    fn wait_for_exit(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                assert!(status.success(), "native host exited with {status}");
                return;
            }
            assert!(Instant::now() < deadline, "native host did not exit");
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for HostProcess {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[test]
fn native_bridge_routes_signed_requests_across_real_transports() {
    let mut host = HostProcess::spawn();

    let successful = sign_request(SECRET, Action::Doctor(EmptyParams {})).unwrap();
    let mut success_socket = host.request(&successful);
    let command = host.read_native();
    assert_eq!(
        command,
        json!({
            "type": "command",
            "id": successful.id,
            "action": "doctor",
            "params": {},
        })
    );
    host.send_native(&json!({
        "type": "result",
        "id": successful.id,
        "ok": true,
        "data": {"status": "ready"},
    }));
    assert_eq!(
        read_socket_response(&mut success_socket),
        json!({"ok": true, "data": {"status": "ready"}})
    );

    let malformed = signed_value(
        "receipts.list",
        json!({"from":"2026-01-01","to":"2026-01-31","category":"all","maxResults":0}),
        "b".repeat(32),
    );
    assert_eq!(
        read_socket_response(&mut host.request_value(&malformed)),
        json!({"ok": false, "error": "Result limit must be between 1 and 2000."})
    );

    let authenticated = sign_request(SECRET, Action::Doctor(EmptyParams {})).unwrap();
    let mut tampered = serde_json::to_value(authenticated).unwrap();
    tampered["params"] = json!({"unexpected": true});
    assert_eq!(
        read_socket_response(&mut host.request_value(&tampered)),
        json!({
            "ok": false,
            "error": "Local bridge request authentication failed."
        })
    );

    let disabled = sign_request(
        SECRET,
        Action::ReceiptsList(ReceiptListParams {
            from: "2026-01-01".into(),
            to: "2026-01-31".into(),
            category: "all".into(),
            max_results: 1,
        }),
    )
    .unwrap();
    assert_eq!(
        read_socket_response(&mut host.request(&disabled)),
        json!({
            "ok": false,
            "error": "Action requires disabled capabilities: receipts.read."
        })
    );

    let replayed = sign_request(SECRET, Action::Doctor(EmptyParams {})).unwrap();
    let mut first_socket = host.request(&replayed);
    assert_eq!(host.read_native()["id"], replayed.id);
    host.send_native(&json!({
        "type": "result",
        "id": replayed.id,
        "ok": true,
        "data": null,
    }));
    assert_eq!(
        read_socket_response(&mut first_socket),
        json!({"ok": true, "data": null})
    );
    assert_eq!(
        read_socket_response(&mut host.request(&replayed)),
        json!({
            "ok": false,
            "error": "Local bridge request nonce was already used."
        })
    );

    let interrupted = sign_request(SECRET, Action::Doctor(EmptyParams {})).unwrap();
    let mut interrupted_socket = host.request(&interrupted);
    assert_eq!(host.read_native()["id"], interrupted.id);
    host.close_input();
    assert_eq!(
        read_socket_response(&mut interrupted_socket),
        json!({"ok": false, "error": CLOSED_ERROR})
    );
    host.wait_for_exit();
    assert!(!host.socket_path.exists());
}

#[test]
fn extension_protocol_rejection_reaches_local_clients() {
    let mut host = HostProcess::spawn();
    host.send_native(&json!({
        "type": "host_rejected",
        "error": "Native host protocol 2 is incompatible with extension protocol 1.",
    }));
    thread::sleep(Duration::from_millis(20));
    let request = sign_request(SECRET, Action::Doctor(EmptyParams {})).unwrap();

    assert_eq!(
        read_socket_response(&mut host.request(&request)),
        json!({
            "ok": false,
            "error": "Native host protocol 2 is incompatible with extension protocol 1."
        })
    );
    host.close_input();
    host.wait_for_exit();
}

#[test]
fn signed_restart_finishes_the_socket_response_and_native_host() {
    let mut host = HostProcess::spawn();
    let restart = sign_request(SECRET, Action::HostRestart(EmptyParams {})).unwrap();
    let mut socket = host.request(&restart);

    assert_eq!(
        read_socket_response(&mut socket),
        json!({"ok": true, "data": {"restarting": true}})
    );
    assert_eq!(host.read_native(), json!({"type": "host_restart"}));
    host.close_input();
    host.wait_for_exit();
    assert!(!host.socket_path.exists());
}

fn read_socket_response(stream: &mut UnixStream) -> Value {
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).unwrap();
    assert!(!line.is_empty());
    serde_json::from_str(&line).unwrap()
}

fn wait_for_path(path: &Path) {
    let deadline = Instant::now() + Duration::from_secs(3);
    while !path.exists() {
        assert!(Instant::now() < deadline, "socket was not created");
        thread::sleep(Duration::from_millis(10));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WireRequest<'a> {
    version: u8,
    id: &'a str,
    issued_at: u64,
    nonce: &'a str,
    action: &'a str,
    params: &'a Value,
}

fn signed_value(action: &str, params: Value, nonce: String) -> Value {
    let issued_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let wire = WireRequest {
        version: 1,
        id: "22222222-2222-4222-8222-222222222222",
        issued_at,
        nonce: &nonce,
        action,
        params: &params,
    };
    let key = hex::decode(SECRET).unwrap();
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).unwrap();
    mac.update(&serde_json::to_vec(&wire).unwrap());
    json!({
        "version": wire.version,
        "id": wire.id,
        "issuedAt": wire.issued_at,
        "nonce": wire.nonce,
        "action": wire.action,
        "params": wire.params,
        "mac": hex::encode(mac.finalize().into_bytes()),
    })
}

fn receipt_pdf(size: Option<usize>) -> Vec<u8> {
    use lopdf::{Document, Stream, dictionary};
    let mut doc = Document::with_version("1.4");
    let pages = doc.new_object_id();
    let page = doc.add_object(dictionary! {"Type"=>"Page", "Parent"=>pages, "MediaBox"=>vec![0.into(),0.into(),100.into(),100.into()]});
    doc.objects.insert(
        pages,
        dictionary! {"Type"=>"Pages", "Kids"=>vec![page.into()], "Count"=>1}.into(),
    );
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>pages});
    doc.trailer.set("Root", catalog);
    let mut bytes = Vec::new();
    if let Some(size) = size {
        let padding = doc.new_object_id();
        let mut length = size - 1000;
        for _ in 0..4 {
            doc.objects.insert(
                padding,
                Stream::new(dictionary! {}, vec![b' '; length]).into(),
            );
            bytes.clear();
            doc.save_to(&mut bytes).unwrap();
            if bytes.len() == size {
                break;
            }
            length = (length as isize + size as isize - bytes.len() as isize) as usize;
        }
        assert_eq!(bytes.len(), size);
    } else {
        doc.save_to(&mut bytes).unwrap();
    }
    bytes
}

impl HostProcess {
    fn cli(&self, arguments: &[&str]) -> Child {
        Command::new(env!("CARGO_BIN_EXE_lemonaid"))
            .args(arguments)
            .env(
                "LEMONAID_AGENT_BRIDGE_CONFIG",
                self._directory.path().join("config.json"),
            )
            .env("TMPDIR", self._directory.path())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    }

    fn assert_no_native(&self) {
        use std::os::fd::AsRawFd;
        let mut poll = libc::pollfd {
            fd: self.stdout.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        assert_eq!(
            unsafe { libc::poll(&mut poll, 1, 100) },
            0,
            "unexpected native forwarding"
        );
    }

    fn finish_receipt(&mut self, id: &Value) {
        self.send_native(&json!({"type":"result", "id":id, "ok":true,
            "data":{"authorization":"11111111-1111-4111-8111-111111111111", "file":{}}}));
    }
}

fn cli_result(mut child: Child, success: bool) -> std::process::Output {
    let deadline = Instant::now() + Duration::from_secs(20);
    while child.try_wait().unwrap().is_none() {
        if Instant::now() >= deadline {
            child.kill().unwrap();
            child.wait().unwrap();
            panic!("isolated CLI failed to complete");
        }
        thread::sleep(Duration::from_millis(5));
    }
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.success(), success, "{:?}", output);
    output
}

#[test]
fn isolated_receipt_cli_previews_transfers_full_size_and_recovers_after_rejection() {
    use base64::Engine;
    use sha2::Digest;
    let mut host = HostProcess::spawn_with_receipts(true);
    let path = host._directory.path().join("receipt.pdf");
    fs::write(&path, receipt_pdf(None)).unwrap();
    let file = path.to_str().unwrap();
    let create = [
        "receipts",
        "create",
        "--file",
        file,
        "--date",
        "2026-09-12",
        "--amount",
        "1.23",
        "--payment-source",
        "company",
    ];
    let cli = host.cli(&create);
    let preview = host.read_native();
    assert_eq!(preview["type"], "command");
    assert_eq!(preview["params"]["file"]["pages"], 1);
    assert!(preview["params"].get("filePath").is_none());
    host.assert_no_native();
    host.finish_receipt(&preview["id"]);
    let output = cli_result(cli, true);
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["file"]["filePath"],
        file
    );

    // Rewriting the same inode must bind the confirmed intent to new bytes.
    let bytes = receipt_pdf(Some(25 * 1024 * 1024));
    fs::write(&path, &bytes).unwrap();
    let args: Vec<_> = create
        .into_iter()
        .chain([
            "--yes",
            "--authorization",
            "11111111-1111-4111-8111-111111111111",
        ])
        .collect();
    let cli = host.cli(&args);
    let start = host.read_native();
    assert_eq!(start["type"], "receipt_start");
    assert_ne!(start["sha256"], preview["params"]["file"]["sha256"]);
    assert_eq!(start["sha256"], start["params"]["file"]["sha256"]);
    assert_eq!(start["sha256"], hex::encode(Sha256::digest(&bytes)));
    assert_eq!(
        start["params"]["file"]["md5"],
        base64::engine::general_purpose::STANDARD.encode(md5::Md5::digest(&bytes))
    );
    let mut transferred = Vec::new();
    for index in 0..start["chunkCount"].as_u64().unwrap() {
        let chunk = host.read_native();
        assert_eq!(chunk["type"], "receipt_chunk");
        assert_eq!(chunk["index"], index);
        transferred.extend(
            base64::engine::general_purpose::STANDARD
                .decode(chunk["data"].as_str().unwrap())
                .unwrap(),
        );
    }
    assert_eq!(transferred, bytes);
    assert_eq!(
        host.read_native(),
        json!({"type":"receipt_end", "id":start["id"]})
    );
    host.finish_receipt(&start["id"]);
    cli_result(cli, true);

    for bytes in [b"not a PDF".as_slice(), b"%PDF-1.4 malformed"] {
        fs::write(&path, bytes).unwrap();
        cli_result(host.cli(&create), false);
        host.assert_no_native();
    }
    fs::write(&path, receipt_pdf(None)).unwrap();
    let cli = host.cli(&[
        "receipts",
        "attach",
        "--file",
        file,
        "--id",
        "11111111-1111-4111-8111-111111111111",
    ]);
    let preview = host.read_native();
    assert_eq!(preview["action"], "receipts.attach");
    assert_eq!(preview["type"], "command");
    host.finish_receipt(&preview["id"]);
    cli_result(cli, true);
    host.assert_no_native();
    host.close_input();
    host.wait_for_exit();
}

#[test]
fn bank_statement_append_preview_is_metadata_only_and_confirmation_carries_target() {
    let mut host = HostProcess::spawn();
    let path = host._directory.path().join("additional.pdf");
    let bytes = receipt_pdf(None);
    fs::write(&path, &bytes).unwrap();
    let file = path.to_str().unwrap();
    let base = [
        "bank-statements",
        "append",
        "--id",
        "statement-1",
        "--file",
        file,
        "--month",
        "2026-07",
    ];
    let cli = host.cli(&base);
    let preview = host.read_native();
    assert_eq!(preview["type"], "command");
    assert_eq!(preview["action"], "bank-statements.append.preview");
    assert_eq!(preview["params"]["recordId"], "statement-1");
    assert_eq!(
        preview["params"]["file"]["canonicalPath"],
        fs::canonicalize(&path).unwrap().to_str().unwrap()
    );
    assert!(preview["params"]["file"]["sha256"].is_string());
    host.assert_no_native();
    host.send_native(&json!({"type":"result", "id":preview["id"], "ok":true,
        "data":{"dryRun":true,"activeAttachmentCount":2}}));
    let output = cli_result(cli, true);
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["activeAttachmentCount"],
        2
    );

    let args: Vec<_> = base.into_iter().chain(["--yes"]).collect();
    let cli = host.cli(&args);
    let start = host.read_native();
    assert_eq!(start["type"], "receipt_start");
    assert_eq!(start["action"], "bank-statements.append");
    assert_eq!(start["params"]["recordId"], "statement-1");
    for _ in 0..start["chunkCount"].as_u64().unwrap() {
        assert_eq!(host.read_native()["type"], "receipt_chunk");
    }
    assert_eq!(host.read_native()["type"], "receipt_end");
    host.send_native(&json!({"type":"result", "id":start["id"], "ok":true,
        "data":{"saved":true,"recordId":"statement-1"}}));
    let output = cli_result(cli, true);
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["saved"],
        true
    );
    host.close_input();
    host.wait_for_exit();
}

#[test]
fn native_runtime_cancels_a_real_blocked_open_then_routes_doctor_and_later_preview() {
    use std::os::unix::fs::OpenOptionsExt;
    let mut host = HostProcess::spawn_with_receipts(true);
    let path = host._directory.path().join("blocked.pdf");
    let fifo = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let request = signed_value(
        "receipts.create",
        json!({"filePath":path, "date":"2026-09-12", "amount":"1.23", "paymentSource":"company", "confirmed":false, "allowDuplicate":false, "allowExistingAttachments":false}),
        "d".repeat(32),
    );
    let mut socket = host.request_value(&request);
    host.assert_no_native();
    host.send_native(
        &json!({"type":"result", "id":request["id"], "ok":false, "error":"synthetic cancellation"}),
    );
    assert_eq!(
        read_socket_response(&mut socket)["error"],
        "synthetic cancellation"
    );
    let release = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(&path)
        .unwrap();
    drop(release);
    host.assert_no_native();
    let doctor = sign_request(SECRET, Action::Doctor(EmptyParams {})).unwrap();
    let mut socket = host.request(&doctor);
    assert_eq!(host.read_native()["id"], doctor.id);
    host.send_native(&json!({"type":"result", "id":doctor.id, "ok":true, "data":{}}));
    assert_eq!(read_socket_response(&mut socket)["ok"], true);
    fs::remove_file(&path).unwrap();
    fs::write(&path, receipt_pdf(None)).unwrap();
    let request = signed_value("receipts.create", request["params"].clone(), "e".repeat(32));
    let mut socket = host.request_value(&request);
    let preview = host.read_native();
    assert_eq!(preview["type"], "command");
    host.finish_receipt(&preview["id"]);
    assert_eq!(read_socket_response(&mut socket)["ok"], true);
    host.assert_no_native();
    host.close_input();
    host.wait_for_exit();
}

#[test]
fn native_shutdown_cancels_receipt_preparation_without_waiting_for_fifo_release() {
    let mut host = HostProcess::spawn_with_receipts(true);
    let path = host._directory.path().join("blocked.pdf");
    let fifo = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
    assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
    let request = signed_value(
        "receipts.create",
        json!({"filePath":path, "date":"2026-09-12", "amount":"1.23", "paymentSource":"company", "confirmed":false, "allowDuplicate":false, "allowExistingAttachments":false}),
        "f".repeat(32),
    );
    let mut socket = host.request_value(&request);
    host.assert_no_native();
    host.close_input();
    assert_eq!(read_socket_response(&mut socket)["error"], CLOSED_ERROR);
    host.wait_for_exit();
    let mut output = Vec::new();
    host.stdout.read_to_end(&mut output).unwrap();
    assert!(output.is_empty());
}
