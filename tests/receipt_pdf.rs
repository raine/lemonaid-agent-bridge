use std::io::Write;
use std::process::{Command, Stdio};

use lopdf::{Document, dictionary};

fn pdf(pages: usize) -> Vec<u8> {
    let mut doc = Document::with_version("1.4");
    let root_pages = doc.new_object_id();
    let children: Vec<lopdf::Object> = (0..pages)
        .map(|_| {
            doc.add_object(dictionary! {
                "Type" => "Page", "Parent" => root_pages,
                "MediaBox" => vec![0.into(), 0.into(), 100.into(), 100.into()]
            })
            .into()
        })
        .collect();
    doc.objects.insert(
        root_pages,
        dictionary! {"Type"=>"Pages", "Kids"=>children, "Count"=>pages as i64}.into(),
    );
    let catalog = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>root_pages});
    doc.trailer.set("Root", catalog);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    bytes
}
fn inspect(bytes: &[u8]) -> std::process::Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_lemonaid"))
        .arg("--internal-receipt-pdf")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(bytes).unwrap();
    child.wait_with_output().unwrap()
}
#[test]
fn isolated_parser_handles_synthetic_pdf_and_refuses_malformed_or_excessive_pages() {
    let result = inspect(&pdf(2));
    assert!(result.status.success(), "{:?}", result.stderr);
    assert_eq!(result.stdout, b"2\n");
    assert!(result.stderr.is_empty());
    for bytes in [b"%PDF-1.4 malformed".to_vec(), pdf(0), pdf(101)] {
        let result = inspect(&bytes);
        assert!(!result.status.success());
        assert!(result.stdout.is_empty());
        assert!(result.stderr.is_empty());
    }
}

#[test]
fn isolated_parser_refuses_encryption_and_interactive_catalogs() {
    for password in ["", "secret"] {
        let mut doc = Document::load_mem(&pdf(1)).unwrap();
        doc.trailer.set(
            "ID",
            vec![
                lopdf::Object::string_literal("synthetic-id"),
                lopdf::Object::string_literal("synthetic-id"),
            ],
        );
        let encryption = lopdf::EncryptionState::try_from(lopdf::EncryptionVersion::V1 {
            document: &doc,
            owner_password: "owner",
            user_password: password,
            permissions: lopdf::Permissions::all(),
        })
        .unwrap();
        doc.encrypt(&encryption).unwrap();
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        assert!(!inspect(&bytes).status.success());
    }
    let mut doc = Document::load_mem(&pdf(1)).unwrap();
    doc.catalog_mut().unwrap().set("AcroForm", dictionary! {});
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    assert!(!inspect(&bytes).status.success());
}

#[test]
fn isolated_parser_refuses_large_compressed_page_content_and_cyclic_tree() {
    let mut doc = Document::load_mem(&pdf(1)).unwrap();
    let mut stream = lopdf::Stream::new(dictionary! {}, vec![b' '; 33 * 1024 * 1024]);
    stream.compress().unwrap();
    let content = doc.add_object(stream);
    let page = doc.get_pages()[&1];
    doc.get_dictionary_mut(page)
        .unwrap()
        .set("Contents", content);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    assert!(bytes.len() < 100_000);
    assert!(!inspect(&bytes).status.success());
    let mut doc = Document::load_mem(&pdf(1)).unwrap();
    let pages = doc
        .catalog()
        .unwrap()
        .get(b"Pages")
        .unwrap()
        .as_reference()
        .unwrap();
    doc.get_dictionary_mut(pages)
        .unwrap()
        .set("Kids", vec![lopdf::Object::Reference(pages)]);
    let mut bytes = Vec::new();
    doc.save_to(&mut bytes).unwrap();
    assert!(!inspect(&bytes).status.success());
}

#[tokio::test]
async fn parser_pipe_supervision_and_heap_recovery() {
    use lemonaid_agent_bridge::receipt_pdf::inspect_command;
    use std::time::{Duration, Instant};
    use tokio::process::Command;
    let root = tempfile::tempdir().unwrap();
    for cancel in [false, false, true] {
        let pid_file = root.path().join("pid");
        let mut command = Command::new("/usr/bin/python3");
        command.arg("-c").arg("import os,sys,time; open(sys.argv[1], 'w').write(str(os.getpid())); sys.stdout.write('1\\n'); sys.stdout.flush(); time.sleep(30)").arg(&pid_file);
        let started = Instant::now();
        let task = tokio::spawn(async move {
            inspect_command(&vec![0; 1024 * 1024], command, Duration::from_millis(600)).await
        });
        if cancel {
            while !pid_file.exists() {
                assert!(started.elapsed() < Duration::from_secs(2));
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
        } else {
            assert!(task.await.unwrap().is_err());
        }
        let pid: i32 = std::fs::read_to_string(&pid_file).unwrap().parse().unwrap();
        while unsafe { libc::kill(pid, 0) } == 0 {
            assert!(started.elapsed() < Duration::from_secs(2));
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let mut status = 0;
        assert_eq!(
            unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) },
            -1
        );
        assert_eq!(
            std::io::Error::last_os_error().raw_os_error(),
            Some(libc::ECHILD)
        );
        std::fs::remove_file(pid_file).unwrap();
    }
    for executable in ["/usr/bin/false", "/usr/bin/true"] {
        assert!(
            inspect_command(
                &vec![0; 1024 * 1024],
                Command::new(executable),
                Duration::from_secs(1)
            )
            .await
            .is_err()
        );
    }
    parser_heap_exhaustion_is_contained().await;
    let mut command = Command::new(env!("CARGO_BIN_EXE_lemonaid"));
    command.arg("--internal-receipt-pdf");
    let mut document = Document::load_mem(&pdf(2)).unwrap();
    document.add_object(lopdf::Stream::new(
        dictionary! {},
        vec![b' '; 24 * 1024 * 1024],
    ));
    let mut bytes = Vec::new();
    document.save_to(&mut bytes).unwrap();
    assert_eq!(
        inspect_command(&bytes, command, Duration::from_secs(12))
            .await
            .unwrap(),
        2
    );
}

#[global_allocator]
static ALLOCATOR: lemonaid_agent_bridge::receipt_pdf::ReceiptAllocator =
    lemonaid_agent_bridge::receipt_pdf::ReceiptAllocator;

#[test]
#[ignore]
fn heap_exhaustion_fixture() {
    if std::env::var_os("RECEIPT_TEST_HEAP_CHILD").is_none() {
        return;
    }
    let no_core = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    assert_eq!(unsafe { libc::setrlimit(libc::RLIMIT_CORE, &no_core) }, 0);
    if let Some(root) = std::env::var_os("RECEIPT_TEST_HEAP_OUTPUT") {
        use std::os::fd::AsRawFd;
        let root = std::path::PathBuf::from(root);
        let stderr = std::fs::File::create(root.join("stderr")).unwrap();
        assert_eq!(
            unsafe { libc::dup2(stderr.as_raw_fd(), libc::STDERR_FILENO) },
            libc::STDERR_FILENO
        );
        std::fs::write(root.join("pid"), std::process::id().to_string()).unwrap();
    }
    ALLOCATOR.enable_budget();
    let bytes = vec![0u8; 513 * 1024 * 1024];
    std::hint::black_box(bytes);
}

async fn parser_heap_exhaustion_is_contained() {
    use lemonaid_agent_bridge::receipt_pdf::inspect_command;
    use std::time::Duration;
    let root = tempfile::tempdir().unwrap();
    let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "heap_exhaustion_fixture", "--ignored", "--quiet"])
        .env("RECEIPT_TEST_HEAP_CHILD", "1")
        .env("RECEIPT_TEST_HEAP_OUTPUT", root.path());
    assert!(
        inspect_command(&vec![0; 1024 * 1024], command, Duration::from_secs(2))
            .await
            .is_err()
    );
    let diagnostic = std::fs::read_to_string(root.path().join("stderr")).unwrap();
    assert!(diagnostic.contains("memory allocation"), "{diagnostic}");
    let pid: i32 = std::fs::read_to_string(root.path().join("pid"))
        .unwrap()
        .parse()
        .unwrap();
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    assert!(inspect(&pdf(1)).status.success());
}
