use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path};

use anyhow::{Context, Result, ensure};
use serde_json::json;

pub const SCHEMA_SQL: &[u8] = include_bytes!("../../archive-template/system/schema.sql");

const ASSETS: &[(&str, &[u8], bool)] = &[
    (
        ".gitignore",
        include_bytes!("../../archive-template/.gitignore"),
        false,
    ),
    (
        "README.md",
        include_bytes!("../../archive-template/README.md"),
        false,
    ),
    ("system/schema.sql", SCHEMA_SQL, false),
    (
        "system/apply/lemonaid-run.sql",
        include_bytes!("../../archive-template/system/apply/lemonaid-run.sql"),
        false,
    ),
    (
        "system/queries/lemonaid-sync-state.sql",
        include_bytes!("../../archive-template/system/queries/lemonaid-sync-state.sql"),
        false,
    ),
    (
        "system/queries/integrity.sql",
        include_bytes!("../../archive-template/system/queries/integrity.sql"),
        false,
    ),
    (
        "system/publish-outputs.py",
        include_bytes!("../../archive-template/system/publish-outputs.py"),
        true,
    ),
    (
        "system/schemas/run-manifest.schema.json",
        include_bytes!("../../archive-template/system/schemas/run-manifest.schema.json"),
        false,
    ),
];

pub fn materialize(root: &Path, business_id: &str, company_name: Option<&str>) -> Result<()> {
    for (relative, bytes, executable) in ASSETS {
        let relative = Path::new(relative);
        if let Some(parent) = relative.parent() {
            ensure_directory(root, parent)?;
        }
        let path = root.join(relative);
        create_or_verify_file(&path, bytes)?;
        if *executable {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&path, fs::Permissions::from_mode(0o755))?;
            }
        }
    }
    for directory in [
        "sources/lemonaid/runs",
        "objects/sha256",
        "sync/staging",
        "sync/failed",
        "exports",
        "manifests",
    ] {
        ensure_directory(root, Path::new(directory))?;
    }
    let config = json!({
        "archiveType": "provider-neutral-company-bookkeeping",
        "schemaVersion": 1,
        "company": {"name": company_name, "businessId": business_id},
        "database": "bookkeeping.sqlite",
        "syncContracts": {"lemonaid": {
            "version": 2,
            "stateQuery": "system/queries/lemonaid-sync-state.sql",
            "apply": "system/apply/lemonaid-run.sql",
            "integrity": "system/queries/integrity.sql",
            "publishOutputs": "system/publish-outputs.py"
        }}
    });
    create_or_verify_file(
        &root.join("archive.json"),
        format!("{}\n", serde_json::to_string_pretty(&config)?).as_bytes(),
    )?;
    Ok(())
}

fn ensure_directory(root: &Path, relative: &Path) -> Result<()> {
    let mut current = root.to_owned();
    for component in relative.components() {
        let Component::Normal(name) = component else {
            anyhow::bail!("Archive bootstrap directory is unsafe.");
        };
        current.push(name);
        match fs::symlink_metadata(&current) {
            Ok(metadata) => ensure!(
                metadata.is_dir() && !metadata.file_type().is_symlink(),
                "Archive bootstrap directory is unsafe: {}",
                current.display()
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir(&current)?;
            }
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

fn create_or_verify_file(path: &Path, bytes: &[u8]) -> Result<()> {
    if path.exists() {
        let metadata = fs::symlink_metadata(path)?;
        ensure!(
            metadata.is_file() && !metadata.file_type().is_symlink(),
            "Archive bootstrap asset is unsafe: {}",
            path.display()
        );
        ensure!(
            fs::read(path)? == bytes,
            "Archive bootstrap asset differs: {}",
            path.display()
        );
        return Ok(());
    }
    let mut output = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .with_context(|| format!("Unable to create archive asset: {}", path.display()))?;
    output.write_all(bytes)?;
    output.sync_all()?;
    Ok(())
}
