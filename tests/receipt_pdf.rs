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

#[test]
fn parser_pipe_wrapper_kills_reaps_and_joins_on_timeout_and_early_exit() {
    use lemonaid_agent_bridge::receipt_pdf::inspect_child;
    use std::time::{Duration, Instant};
    let child = Command::new("/bin/sleep")
        .arg("30")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let pid = child.id();
    let started = Instant::now();
    assert!(inspect_child(&vec![0; 1024 * 1024], child, Duration::from_millis(50)).is_err());
    assert!(started.elapsed() < Duration::from_secs(2));
    // A killed and reaped child no longer exists, rather than remaining a zombie.
    assert_eq!(unsafe { libc::kill(pid as i32, 0) }, -1);
    for executable in ["/usr/bin/false", "/usr/bin/true"] {
        let child = Command::new(executable)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        assert!(inspect_child(&vec![0; 1024 * 1024], child, Duration::from_secs(1)).is_err());
    }
    let child = Command::new(env!("CARGO_BIN_EXE_lemonaid"))
        .arg("--internal-receipt-pdf")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    assert_eq!(
        inspect_child(&pdf(2), child, Duration::from_secs(12)).unwrap(),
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
    ALLOCATOR.enable_budget();
    let bytes = vec![0u8; 513 * 1024 * 1024];
    std::hint::black_box(bytes);
}

#[test]
fn parser_heap_exhaustion_is_contained_and_next_parse_succeeds() {
    use lemonaid_agent_bridge::receipt_pdf::inspect_child;
    use std::time::Duration;
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "heap_exhaustion_fixture", "--ignored"])
        .env("RECEIPT_TEST_HEAP_CHILD", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let pid = child.id();
    assert!(inspect_child(&vec![0; 1024 * 1024], child, Duration::from_secs(2)).is_err());
    let mut diagnostic = String::new();
    std::io::Read::read_to_string(&mut stderr, &mut diagnostic).unwrap();
    assert!(diagnostic.contains("memory allocation"), "{diagnostic}");
    assert_eq!(unsafe { libc::kill(pid as i32, 0) }, -1);
    assert!(inspect(&pdf(1)).status.success());
}
