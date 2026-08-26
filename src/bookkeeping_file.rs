use std::fs::{self, File, Metadata};
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};

pub const MIN_UPLOAD_BYTES: u64 = 1;
pub const PDF_MIME_TYPE: &str = "application/pdf";

#[derive(Debug)]
pub struct BookkeepingFile {
    pub path: PathBuf,
    pub file_name: String,
    pub size: u64,
    bytes: Box<[u8]>,
    identity: FileIdentity,
}

#[derive(Debug, PartialEq, Eq)]
struct FileIdentity {
    device: u64,
    inode: u64,
}

impl FileIdentity {
    fn from_metadata(metadata: &Metadata) -> Self {
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
        }
    }
}

impl BookkeepingFile {
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn ensure_path_identity(&self) -> Result<()> {
        let path_identity = FileIdentity::from_metadata(
            &fs::metadata(&self.path)
                .context("Bookkeeping file path changed while reading the file.")?,
        );
        ensure!(
            path_identity == self.identity,
            "Bookkeeping file path changed while reading the file."
        );
        Ok(())
    }
}

pub fn resolve_upload_root(root: &Path) -> Result<PathBuf> {
    ensure!(
        root.is_absolute(),
        "Approved bank-statement folders must use absolute paths."
    );
    let resolved = fs::canonicalize(root).with_context(|| {
        format!(
            "Unable to resolve bank-statement folder: {}",
            root.display()
        )
    })?;
    let metadata = fs::metadata(&resolved)?;
    ensure!(
        metadata.is_dir(),
        "Approved bank-statement path must be a directory: {}",
        root.display()
    );
    fs::read_dir(&resolved)
        .with_context(|| format!("Bank-statement folder must be readable: {}", root.display()))?;
    Ok(resolved)
}

pub fn resolve_bookkeeping_file(
    upload_roots: &[PathBuf],
    max_file_bytes: u64,
    file_path: &Path,
) -> Result<BookkeepingFile> {
    ensure!(
        file_path.is_absolute(),
        "Bookkeeping file path must be absolute."
    );
    let candidate = fs::canonicalize(file_path).with_context(|| {
        format!(
            "Unable to resolve bookkeeping file path: {}",
            file_path.display()
        )
    })?;
    let roots = upload_roots
        .iter()
        .map(|root| resolve_upload_root(root))
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        roots.iter().any(|root| candidate.starts_with(root)),
        "Bookkeeping file path is outside the approved bank-statement folders."
    );
    let mut file = File::open(&candidate).context("Bookkeeping file must be readable.")?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file(),
        "Bookkeeping file path must identify a regular file."
    );
    ensure!(
        (MIN_UPLOAD_BYTES..=max_file_bytes).contains(&metadata.len()),
        "Bookkeeping file size must be between 1 and {} bytes.",
        max_file_bytes
    );
    let identity = FileIdentity::from_metadata(&metadata);
    ensure!(
        identity == FileIdentity::from_metadata(&fs::metadata(&candidate)?),
        "Bookkeeping file changed while opening the file."
    );
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.by_ref()
        .take(max_file_bytes)
        .read_to_end(&mut bytes)
        .context("Unable to read bookkeeping file.")?;
    let final_metadata = file.metadata()?;
    ensure!(
        final_metadata.len() == metadata.len() && bytes.len() as u64 == metadata.len(),
        "Bookkeeping file size changed while reading the file."
    );
    ensure!(
        candidate
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| value.eq_ignore_ascii_case("pdf")),
        "Bank statement type must be PDF."
    );
    let file_name = candidate
        .file_name()
        .and_then(|value| value.to_str())
        .context("Bookkeeping filename is not valid UTF-8.")?
        .to_owned();
    let file = BookkeepingFile {
        path: candidate,
        file_name,
        size: metadata.len(),
        bytes: bytes.into_boxed_slice(),
        identity,
    };
    file.ensure_path_identity()?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use std::os::unix::fs::symlink;

    use tempfile::tempdir;

    use super::*;

    #[test]
    fn accepts_pdf_files_in_approved_roots() {
        let temporary = tempdir().unwrap();
        let approved = temporary.path().join("approved");
        fs::create_dir(&approved).unwrap();
        let statement = approved.join("bank-statement.pdf");
        fs::write(&statement, b"%PDF-1.7\nstatement\n").unwrap();

        let resolved = resolve_bookkeeping_file(&[approved], 1024 * 1024, &statement).unwrap();

        assert_eq!(resolved.path, fs::canonicalize(statement).unwrap());
        assert_eq!(resolved.bytes(), b"%PDF-1.7\nstatement\n");
    }

    #[test]
    fn blocks_symlink_escapes() {
        let temporary = tempdir().unwrap();
        let approved = temporary.path().join("approved");
        let outside = temporary.path().join("outside");
        fs::create_dir(&approved).unwrap();
        fs::create_dir(&outside).unwrap();
        let outside_statement = outside.join("outside.pdf");
        let escaped = approved.join("escaped.pdf");
        fs::write(&outside_statement, b"%PDF-1.7\noutside\n").unwrap();
        symlink(&outside_statement, &escaped).unwrap();

        let error = resolve_bookkeeping_file(&[approved], 1024 * 1024, &escaped).unwrap_err();

        assert!(error.to_string().contains("outside the approved"));
    }

    #[test]
    fn accepts_only_pdf_statements() {
        let temporary = tempdir().unwrap();
        let approved = temporary.path().join("approved");
        fs::create_dir(&approved).unwrap();
        let statement = approved.join("bank-statement.csv");
        fs::write(&statement, b"date,amount\n").unwrap();

        let error = resolve_bookkeeping_file(&[approved], 1024 * 1024, &statement).unwrap_err();

        assert!(error.to_string().contains("must be PDF"));
    }
}
