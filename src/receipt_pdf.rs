#[doc(hidden)]
pub use crate::receipt_allocator::ReceiptAllocator;

use anyhow::{Context, Result, bail, ensure};
use lopdf::{Document, Object, ObjectId};
use std::collections::HashSet;
use std::io::{Read, Write};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

const MAX_BYTES: usize = 25 * 1024 * 1024;

/// Parse untrusted PDFs in a resource-limited process, without filesystem access to the PDF.
pub fn inspect(bytes: &[u8]) -> Result<usize> {
    if cfg!(test) {
        return parse(bytes);
    }
    let child = Command::new(std::env::current_exe()?)
        .arg("--internal-receipt-pdf")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    inspect_child(bytes, child, Duration::from_secs(12))
}

/// Run the parser pipe lifecycle. The caller must supply piped stdin/stdout.
#[doc(hidden)]
pub fn inspect_child(bytes: &[u8], child: Child, timeout: Duration) -> Result<usize> {
    struct Guard {
        child: Child,
        writer: Option<std::thread::JoinHandle<std::io::Result<()>>>,
    }
    impl Drop for Guard {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
            if let Some(writer) = self.writer.take() {
                let _ = writer.join();
            }
        }
    }
    let mut guard = Guard {
        child,
        writer: None,
    };
    let mut input = guard
        .child
        .stdin
        .take()
        .context("PDF parser stdin unavailable.")?;
    let bytes = bytes.to_vec();
    guard.writer = Some(std::thread::spawn(move || input.write_all(&bytes)));
    let start = Instant::now();
    loop {
        if let Some(status) = guard.child.try_wait()? {
            let transferred = guard
                .writer
                .take()
                .unwrap()
                .join()
                .map_err(|_| anyhow::anyhow!("PDF input writer failed."))?;
            ensure!(
                status.success(),
                "PDF is malformed, encrypted, unsupported, or exceeds parser resource limits."
            );
            transferred.context("PDF input transfer did not complete.")?;
            let mut output = String::new();
            guard
                .child
                .stdout
                .take()
                .context("PDF parser stdout unavailable.")?
                .take(32)
                .read_to_string(&mut output)?;
            let pages: usize = output
                .trim()
                .parse()
                .context("Invalid PDF parser result.")?;
            ensure!(
                (1..=100).contains(&pages),
                "PDF must contain 1 to 100 pages."
            );
            return Ok(pages);
        }
        if start.elapsed() > timeout {
            bail!("PDF parser exceeded its time limit; nothing uploaded.");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

pub fn worker() -> Result<()> {
    ReceiptAllocator.enable_budget();
    // Limits apply only to the parser process, before reading untrusted bytes.
    unsafe {
        for (resource, limit) in [(libc::RLIMIT_CPU, 8), (libc::RLIMIT_CORE, 0)] {
            let bound = libc::rlimit {
                rlim_cur: limit,
                rlim_max: limit,
            };
            ensure!(
                libc::setrlimit(resource, &bound) == 0,
                "Cannot restrict PDF parser."
            );
        }
    }
    let mut bytes = Vec::new();
    std::io::stdin()
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    println!("{}", parse(&bytes)?);
    Ok(())
}

fn parse(bytes: &[u8]) -> Result<usize> {
    ensure!(
        bytes.len() <= MAX_BYTES && bytes.starts_with(b"%PDF-"),
        "Invalid PDF input."
    );
    let header = bytes
        .split(|byte| *byte == b'\r' || *byte == b'\n')
        .next()
        .unwrap_or_default();
    ensure!(
        matches!(
            header,
            b"%PDF-1.0"
                | b"%PDF-1.1"
                | b"%PDF-1.2"
                | b"%PDF-1.3"
                | b"%PDF-1.4"
                | b"%PDF-1.5"
                | b"%PDF-1.6"
                | b"%PDF-1.7"
                | b"%PDF-2.0"
        ),
        "Unsupported PDF header."
    );
    let doc = Document::load_mem(bytes)?;
    ensure!(
        !doc.is_encrypted() && doc.encryption_state.is_none(),
        "Encrypted PDFs are unsupported."
    );
    ensure!(doc.objects.len() <= 100_000, "Too many PDF objects.");
    let catalog = doc.catalog()?;
    ensure!(
        !catalog.has(b"AcroForm") && !catalog.has(b"OpenAction") && !catalog.has(b"AA"),
        "Interactive PDF unsupported."
    );
    let mut visited = HashSet::new();
    let pages = walk(
        &doc,
        catalog.get(b"Pages")?.as_reference()?,
        &mut visited,
        0,
    )?;
    ensure!((1..=100).contains(&pages), "Unsupported PDF page count.");
    Ok(pages)
}
fn walk(
    doc: &Document,
    id: ObjectId,
    visited: &mut HashSet<ObjectId>,
    depth: usize,
) -> Result<usize> {
    ensure!(
        depth <= 32 && visited.insert(id) && visited.len() <= 1000,
        "Invalid PDF page tree."
    );
    let node = doc.get_dictionary(id)?;
    match node.get(b"Type")?.as_name()? {
        b"Pages" => {
            let kids = node.get(b"Kids")?.as_array()?;
            ensure!(
                !kids.is_empty() && kids.len() <= 100,
                "Invalid PDF page children."
            );
            let mut count = 0;
            for kid in kids {
                count += walk(doc, kid.as_reference()?, visited, depth + 1)?;
            }
            ensure!(
                node.get(b"Count")?.as_i64()? == count as i64,
                "PDF page count mismatch."
            );
            Ok(count)
        }
        b"Page" => {
            ensure!(!node.has(b"AA"), "Active PDF page unsupported.");
            if let Ok(contents) = node.get(b"Contents") {
                let items = match contents {
                    Object::Array(items) => items.clone(),
                    other => vec![other.clone()],
                };
                for item in items {
                    let stream = doc.get_object(item.as_reference()?)?.as_stream()?;
                    let content = if stream.dict.has(b"Filter") {
                        stream.decompressed_content()?
                    } else {
                        stream.content.clone()
                    };
                    ensure!(content.len() <= 32 * 1024 * 1024, "PDF content too large.");
                    lopdf::content::Content::decode(&content)?;
                }
            }
            Ok(1)
        }
        _ => bail!("Invalid PDF page type."),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use lopdf::dictionary;
    pub(crate) fn fixture(count: i64) -> Vec<u8> {
        let mut doc = Document::with_version("1.4");
        let pages = doc.new_object_id();
        let page = doc.add_object(dictionary! {"Type"=>"Page", "Parent"=>pages, "MediaBox"=>vec![0.into(),0.into(),100.into(),100.into()]});
        doc.objects.insert(
            pages,
            dictionary! {"Type"=>"Pages", "Kids"=>vec![page.into()], "Count"=>count}.into(),
        );
        let root = doc.add_object(dictionary! {"Type"=>"Catalog", "Pages"=>pages});
        doc.trailer.set("Root", root);
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();
        bytes
    }
    #[test]
    fn validate_real_page_tree_and_reject_header_only_or_false_count() {
        assert_eq!(parse(&fixture(1)).unwrap(), 1);
        assert!(parse(&fixture(2)).is_err());
        assert!(parse(b"%PDF-1.4 malformed").is_err());
    }
}
