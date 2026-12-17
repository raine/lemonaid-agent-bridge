pub mod template;

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

use crate::config::BridgeConfig;

const BOOTSTRAP_MARKER: &str = ".lemonaid-bootstrap.json";

pub struct ArchiveLock {
    file: File,
}

impl Drop for ArchiveLock {
    fn drop(&mut self) {
        unsafe {
            libc::flock(self.file.as_raw_fd(), libc::LOCK_UN);
        }
    }
}

pub fn validate_root(path: &Path, config: &BridgeConfig) -> Result<PathBuf> {
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("Unable to inspect archive path: {}", path.display()))?;
    ensure!(
        metadata.is_dir() && !metadata.file_type().is_symlink(),
        "The archive path must be a real directory."
    );
    let root = path.canonicalize()?;
    let approved = config.export_roots.iter().any(|candidate| {
        candidate
            .canonicalize()
            .is_ok_and(|candidate| root.starts_with(candidate))
    });
    ensure!(
        approved,
        "The archive must live inside an approved download and archive folder."
    );
    Ok(root)
}

pub fn lock(root: &Path) -> Result<ArchiveLock> {
    let path = root.join(".lemonaid-sync.lock");
    if path.exists() {
        let metadata = fs::symlink_metadata(&path)?;
        ensure!(
            metadata.is_file() && !metadata.file_type().is_symlink(),
            "The Lemonaid synchronization lock path is unsafe: {}",
            path.display()
        );
    }
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)?;
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
    ensure!(
        result == 0,
        "Another Lemonaid synchronization owns this archive: {}",
        path.display()
    );
    file.set_len(0)?;
    writeln!(
        file,
        "pid={} started_at={}",
        std::process::id(),
        chrono::Utc::now()
    )?;
    file.sync_all()?;
    Ok(ArchiveLock { file })
}

pub fn is_empty_archive(root: &Path) -> Result<bool> {
    if root.join(BOOTSTRAP_MARKER).is_file() {
        let allowed = [
            ".gitignore",
            ".lemonaid-bootstrap.json",
            ".lemonaid-sync.lock",
            "README.md",
            "archive.json",
            "bookkeeping.sqlite",
            "exports",
            "manifests",
            "objects",
            "sources",
            "sync",
            "system",
        ];
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            ensure!(
                allowed.contains(&name.as_ref()),
                "The partial archive bootstrap contains an unknown path: {name}"
            );
            ensure!(
                !entry.file_type()?.is_symlink(),
                "The partial archive bootstrap contains an unsafe path: {name}"
            );
        }
        return Ok(true);
    }
    if root.join("archive.json").exists() {
        return Ok(false);
    }
    let mut entries = fs::read_dir(root)?;
    let only_lock =
        entries.all(|entry| entry.is_ok_and(|entry| entry.file_name() == ".lemonaid-sync.lock"));
    ensure!(only_lock, "A new archive requires an empty directory.");
    Ok(true)
}

pub fn initialize(root: &Path, business_id: &str, company_name: Option<&str>) -> Result<()> {
    let marker = root.join(BOOTSTRAP_MARKER);
    let expected_marker = json!({"version":1,"businessId":business_id});
    if marker.exists() {
        let existing: Value = serde_json::from_slice(&fs::read(&marker)?)?;
        ensure!(
            existing == expected_marker,
            "The partial archive bootstrap belongs to another company."
        );
    } else {
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&marker)?;
        serde_json::to_writer_pretty(&mut output, &expected_marker)?;
        std::io::Write::write_all(&mut output, b"\n")?;
        output.sync_all()?;
    }
    template::materialize(root, business_id, company_name)?;
    let database = root.join("bookkeeping.sqlite");
    let initialized = Command::new("sqlite3")
        .arg(&database)
        .arg("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='metadata';")
        .output()?;
    ensure!(
        initialized.status.success(),
        "Unable to inspect bootstrap database."
    );
    if String::from_utf8(initialized.stdout)?.trim() != "1" {
        initialize_database(root, &database)?;
    }
    let business_sql = format!(
        "INSERT INTO metadata(key,value) VALUES('company_business_id',{}) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value;",
        sql_quote(business_id)
    );
    let output = Command::new("sqlite3")
        .arg(&database)
        .arg(business_sql)
        .current_dir(root)
        .output()?;
    ensure!(
        output.status.success(),
        "Unable to record archive company identity."
    );
    fs::remove_file(marker)?;
    File::open(root)?.sync_all()?;
    Ok(())
}

fn initialize_database(root: &Path, database: &Path) -> Result<()> {
    let mut child = Command::new("sqlite3")
        .arg(database)
        .current_dir(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("Unable to start SQLite for archive initialization.")?;
    std::io::Write::write_all(
        child
            .stdin
            .as_mut()
            .context("SQLite stdin is unavailable.")?,
        template::SCHEMA_SQL,
    )?;
    let output = child.wait_with_output()?;
    ensure!(
        output.status.success(),
        "Archive schema initialization failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    );
    Ok(())
}

fn sql_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_json(path: &Path, value: &Value) {
        fs::write(
            path,
            format!("{}\n", serde_json::to_string_pretty(value).unwrap()),
        )
        .unwrap();
    }

    #[test]
    fn initializes_and_resumes_the_embedded_archive_template() {
        let temporary = tempfile::tempdir().unwrap();
        initialize(temporary.path(), "1234567-8", Some("Example Oy")).unwrap();

        let archive = crate::sync::plan::Archive::load(temporary.path()).unwrap();
        let state = archive.state().unwrap();
        assert_eq!(state.contract_version, 2);
        assert_eq!(state.archive_schema_version, 1);
        assert_eq!(state.company_business_id, "1234567-8");
        assert!(!state.baseline_complete);
        assert!(!temporary.path().join(BOOTSTRAP_MARKER).exists());

        fs::write(
            temporary.path().join(BOOTSTRAP_MARKER),
            b"{\"businessId\":\"1234567-8\",\"version\":1}",
        )
        .unwrap();
        assert!(is_empty_archive(temporary.path()).unwrap());
        initialize(temporary.path(), "1234567-8", Some("Example Oy")).unwrap();
        assert!(!temporary.path().join(BOOTSTRAP_MARKER).exists());
        archive.state().unwrap();

        let output = Command::new("python3")
            .arg(temporary.path().join("system/publish-outputs.py"))
            .args(["--archive", &temporary.path().to_string_lossy()])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            temporary
                .path()
                .join("exports/record-versions.jsonl")
                .is_file()
        );
        assert!(
            !temporary
                .path()
                .join("exports/record-versions.json")
                .exists()
        );
        assert!(
            !temporary
                .path()
                .join("exports/record-versions.json.jsonl")
                .exists()
        );
    }

    #[test]
    fn template_state_query_roundtrips_locked_ledger_capture_metadata() {
        let temporary = tempfile::tempdir().unwrap();
        initialize(temporary.path(), "1234567-8", Some("Example Oy")).unwrap();
        let archive = crate::sync::plan::Archive::load(temporary.path()).unwrap();
        let sql = "BEGIN IMMEDIATE;
            INSERT INTO runs(run_key,source_system,started_at,completed_at,status,company_id)
            VALUES('locked-ledger-fixture','Lemonaid','2026-09-30T12:00:00Z',
                   '2026-09-30T12:01:00Z','complete','1234567-8');
            INSERT INTO fiscal_years(provider_record_id,label,starts_on,ends_on,locked,captured_at)
            VALUES('fy-2026','2026','2025-10-01','2026-09-30',1,'2026-09-30T12:01:00Z');
            INSERT INTO ledger_sync_authorizations(
                fiscal_year_id,source_system,contract_version,authorized_at,evidence
            ) VALUES(1,'Lemonaid',2,'2026-08-26T12:00:00Z','fixture/profile.json');
            INSERT INTO sync_scopes(
                source_system,scope_key,last_successful_run_id,last_checked_at,
                source_state_hash,cursor_json
            ) VALUES(
                'Lemonaid','ledger:2025-10-01_2026-09-30',1,'2026-09-30T12:01:00Z',
                'fixture-digest','{\"lockedAtCapture\":true}'
            );
            COMMIT;";
        let output = Command::new("sqlite3")
            .arg(archive.database().unwrap())
            .arg(sql)
            .current_dir(temporary.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );

        let state = archive.state().unwrap();
        let scope = state
            .scopes
            .iter()
            .find(|scope| scope.key == "ledger:2025-10-01_2026-09-30")
            .unwrap();
        assert_eq!(scope.cursor.as_ref().unwrap()["lockedAtCapture"], true);
    }

    #[test]
    fn stale_lock_files_do_not_block_a_new_owner() {
        let temporary = tempfile::tempdir().unwrap();
        fs::write(temporary.path().join(".lemonaid-sync.lock"), "stale\n").unwrap();
        let first = lock(temporary.path()).unwrap();
        assert!(lock(temporary.path()).is_err());
        drop(first);
        lock(temporary.path()).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn bootstrap_rejects_symlinked_directories() {
        use std::os::unix::fs::symlink;

        let temporary = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        symlink(outside.path(), temporary.path().join("system")).unwrap();
        assert!(
            initialize(temporary.path(), "1234567-8", Some("Example Oy"))
                .unwrap_err()
                .to_string()
                .contains("unsafe")
        );
        assert!(fs::read_dir(outside.path()).unwrap().next().is_none());
    }

    #[test]
    fn applies_a_contract_v2_unit_to_the_generic_archive() {
        let temporary = tempfile::tempdir().unwrap();
        initialize(temporary.path(), "1234567-8", Some("Example Oy")).unwrap();
        let archive = crate::sync::plan::Archive::load(temporary.path()).unwrap();
        let run_id = "20260826T120000000Z-lemonaid-catalog";
        let workspace = temporary.path().join("sync/staging").join(run_id);
        fs::create_dir_all(workspace.join("derived")).unwrap();
        write_json(
            &workspace.join("manifest.json"),
            &json!({"runId":run_id,"companyBusinessId":"1234567-8"}),
        );
        write_json(
            &workspace.join("derived/records.json"),
            &json!({"records":[]}),
        );
        write_json(&workspace.join("derived/files.json"), &json!({"files":[]}));
        write_json(
            &workspace.join("derived/ledger.json"),
            &json!({"fiscalYearProviderId":null,"accounts":[],"segments":[],"rows":[]}),
        );
        write_json(
            &workspace.join("derived/controls.json"),
            &json!({
                "run":{"runKey":run_id,"startedAt":"2026-08-26T12:00:00Z",
                    "completedAt":"2026-08-26T12:01:00Z","portalVersion":"0.1.0",
                    "companyId":"1234567-8","notes":"fixture"},
                "counts":{"records":0,"files":0,"ledgerRows":0,"segments":0},
                "baselineComplete":true,
                "fiscalYears":[{"providerId":"fy-1","label":"2026",
                    "startsOn":"2025-10-01","endsOn":"2026-09-30","locked":false,
                    "authorizeLedger":true,"evidencePath":"fixture/profile.json"}],
                "inventories":[],"controlTotals":[],"validations":[],
                "observations":[],"scopes":[]
            }),
        );
        let mut child = Command::new("sqlite3")
            .arg(archive.database().unwrap())
            .current_dir(temporary.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let input = format!(
            ".parameter init\n.parameter set @run_path 'sync/staging/{run_id}'\n.read system/apply/lemonaid-run.sql\n"
        );
        std::io::Write::write_all(child.stdin.as_mut().unwrap(), input.as_bytes()).unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let state = archive.state().unwrap();
        assert!(state.baseline_complete);
        assert_eq!(state.fiscal_years.len(), 1);
        assert!(state.fiscal_years[0].ledger_authorized);
    }
}
