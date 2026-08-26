use std::collections::HashSet;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use rand::RngCore;
use serde::Serialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::bookkeeping_file::resolve_upload_root;
use crate::config::{
    BridgeConfig, DEFAULT_MAX_DOWNLOAD_BYTES, DEFAULT_MAX_FILE_BYTES, EXTENSION_ID,
    EXTENSION_ORIGIN, HOST_NAME, SUPPORTED_CAPABILITIES, default_config_path, socket_path,
    validate_business_id,
};
use crate::filesystem::{has_mode_0600, is_owned_by_current_user, is_socket, resolve_export_root};
use crate::protocol::{Action, EmptyParams, sign_request};

const EXTENSION_FILES: [(&str, &[u8]); 4] = [
    (
        "background.js",
        include_bytes!("../assets/extension/background.js"),
    ),
    ("config.js", include_bytes!("../assets/extension/config.js")),
    (
        "content.js",
        include_bytes!("../assets/extension/content.js"),
    ),
    (
        "manifest.json",
        include_bytes!("../assets/extension/manifest.json"),
    ),
];
const EXTENSION_BUILD_ID_PLACEHOLDER: &str = "__LEMONAID_EXTENSION_BUILD_ID__";
const COMPILED_EXTENSION_BUILD_ID_PLACEHOLDER: &str = "__LEMONAID_COMPILED_EXTENSION_BUILD_ID__";

pub struct InstallOptions {
    pub business_id: String,
    pub capabilities: Vec<String>,
    pub upload_roots: Vec<PathBuf>,
    pub export_roots: Vec<PathBuf>,
    pub extension_directory: Option<PathBuf>,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HostRestartStatus {
    NotRunning,
    Requested,
    ManualRequired,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub config_path: PathBuf,
    pub extension_id: &'static str,
    pub extension_path: PathBuf,
    pub native_host_manifest: PathBuf,
    pub host_restart: HostRestartStatus,
}

pub fn install_bridge(options: InstallOptions) -> Result<InstallResult> {
    validate_business_id(&options.business_id)?;
    ensure!(
        !options.capabilities.is_empty(),
        "Installation requires at least one --capability."
    );
    let capabilities = unique(options.capabilities);
    ensure!(
        capabilities
            .iter()
            .all(|value| SUPPORTED_CAPABILITIES.contains(&value.as_str())),
        "Supported capabilities: {}.",
        SUPPORTED_CAPABILITIES.join(", ")
    );
    let upload_roots = unique(
        options
            .upload_roots
            .iter()
            .map(|root| resolve_upload_root(root))
            .collect::<Result<Vec<_>>>()?,
    );
    let export_roots = unique(
        options
            .export_roots
            .iter()
            .map(|root| resolve_export_root(root))
            .collect::<Result<Vec<_>>>()?,
    );

    let config_path = default_config_path()?;
    let support_directory = config_path
        .parent()
        .context("Config path has no parent directory.")?;
    let legacy_extension_directory = support_directory.join("extension");
    let requested_extension_directory = match options.extension_directory {
        Some(directory) => directory,
        None => match reusable_extension_directory(&config_path) {
            Some(directory) => directory,
            None if is_managed_extension_directory(&legacy_extension_directory) => {
                legacy_extension_directory
            }
            None => default_extension_directory()?,
        },
    };
    let manifest_directory = chrome_manifest_directory()?;
    let native_host_manifest = manifest_directory.join(format!("{HOST_NAME}.json"));
    let executable = env::current_exe()
        .context("Unable to locate the Lemonaid executable.")?
        .canonicalize()
        .context("Unable to resolve the Lemonaid executable path.")?;

    fs::create_dir_all(support_directory)?;
    fs::set_permissions(support_directory, fs::Permissions::from_mode(0o700))?;
    let extension_path = prepare_extension_directory(&requested_extension_directory)?;
    let extension_build_id = extension_build_id();
    for (name, contents) in EXTENSION_FILES {
        let rendered = render_extension_file(name, contents, &extension_build_id)?;
        write_atomic(&extension_path.join(name), &rendered, 0o600)?;
    }

    let config = BridgeConfig {
        business_id: options.business_id,
        extension_build_id,
        capabilities,
        upload_roots,
        export_roots,
        extension_directory: Some(extension_path.clone()),
        max_file_bytes: DEFAULT_MAX_FILE_BYTES,
        max_download_bytes: DEFAULT_MAX_DOWNLOAD_BYTES,
        hmac_secret: reusable_secret(&config_path).unwrap_or_else(random_secret),
    }
    .validate()?;
    write_json(&config_path, &serde_json::to_vec_pretty(&config)?, 0o600)?;

    fs::create_dir_all(&manifest_directory)?;
    let manifest = json!({
        "name": HOST_NAME,
        "description": "Lemonaid Agent Bridge native host",
        "path": executable,
        "type": "stdio",
        "allowed_origins": [EXTENSION_ORIGIN],
    });
    write_json(
        &native_host_manifest,
        &serde_json::to_vec_pretty(&manifest)?,
        0o600,
    )?;

    let host_restart = restart_active_host_at(&config_path, &socket_path());
    Ok(InstallResult {
        config_path,
        extension_id: EXTENSION_ID,
        extension_path,
        native_host_manifest,
        host_restart,
    })
}

fn default_extension_directory() -> Result<PathBuf> {
    let home = dirs::home_dir().context("The current user has no home directory.")?;
    if cfg!(target_os = "macos") {
        Ok(home.join("Applications/Lemonaid Agent Bridge Extension"))
    } else if cfg!(target_os = "linux") {
        Ok(home.join("lemonaid-agent-bridge-extension"))
    } else {
        bail!("Lemonaid Agent Bridge supports macOS and Linux.")
    }
}

fn prepare_extension_directory(path: &Path) -> Result<PathBuf> {
    ensure!(
        path.is_absolute(),
        "The extension directory must use an absolute path."
    );
    if path.exists() {
        let empty = fs::read_dir(path)
            .with_context(|| format!("Unable to read extension directory: {}", path.display()))?
            .next()
            .is_none();
        ensure!(
            empty || is_managed_extension_directory(path),
            "The extension directory contains unrelated files. Choose an empty directory."
        );
    }
    fs::create_dir_all(path)
        .with_context(|| format!("Unable to create extension directory: {}", path.display()))?;
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("Unable to inspect extension directory: {}", path.display()))?;
    ensure!(
        metadata.is_dir() && !metadata.file_type().is_symlink(),
        "The extension directory must be a directory, not a symlink."
    );
    ensure!(
        is_owned_by_current_user(&metadata),
        "The extension directory must be owned by the current user."
    );
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    path.canonicalize()
        .context("Unable to resolve the extension directory.")
}

fn is_managed_extension_directory(path: &Path) -> bool {
    let Ok(actual) = fs::read(path.join("manifest.json")) else {
        return false;
    };
    let Ok(actual): Result<serde_json::Value, _> = serde_json::from_slice(&actual) else {
        return false;
    };
    let expected = EXTENSION_FILES
        .iter()
        .find(|(name, _)| *name == "manifest.json")
        .and_then(|(_, contents)| serde_json::from_slice::<serde_json::Value>(contents).ok());
    let recognized_manifest = expected.is_some_and(|expected| {
        actual.get("name") == expected.get("name") && actual.get("key") == expected.get("key")
    });
    let recognized_files = fs::read_dir(path).is_ok_and(|entries| {
        for entry in entries {
            let Ok(entry) = entry else {
                return false;
            };
            let name = entry.file_name();
            if name != ".DS_Store"
                && !EXTENSION_FILES
                    .iter()
                    .any(|(expected, _)| name == *expected)
            {
                return false;
            }
        }
        true
    });
    recognized_manifest && recognized_files
}

fn chrome_manifest_directory() -> Result<PathBuf> {
    let home = dirs::home_dir().context("The current user has no home directory.")?;
    if cfg!(target_os = "macos") {
        Ok(home.join("Library/Application Support/Google/Chrome/NativeMessagingHosts"))
    } else if cfg!(target_os = "linux") {
        let root = env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        Ok(root.join("google-chrome/NativeMessagingHosts"))
    } else {
        bail!("The installer supports Google Chrome on macOS and Linux.")
    }
}

fn restart_active_host_at(config_path: &Path, target: &Path) -> HostRestartStatus {
    let metadata = match fs::symlink_metadata(target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return HostRestartStatus::NotRunning;
        }
        Err(_) => return HostRestartStatus::ManualRequired,
    };
    if !is_socket(&metadata) || !has_mode_0600(&metadata) || !is_owned_by_current_user(&metadata) {
        return HostRestartStatus::ManualRequired;
    }
    let Some(secret) = reusable_secret(config_path) else {
        return HostRestartStatus::ManualRequired;
    };
    let Ok(request) = sign_request(&secret, Action::HostRestart(EmptyParams {})) else {
        return HostRestartStatus::ManualRequired;
    };
    let mut stream = match UnixStream::connect(target) {
        Ok(stream) => stream,
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
            ) =>
        {
            return HostRestartStatus::NotRunning;
        }
        Err(_) => return HostRestartStatus::ManualRequired,
    };
    let timeout = Some(Duration::from_secs(2));
    if stream.set_read_timeout(timeout).is_err() || stream.set_write_timeout(timeout).is_err() {
        return HostRestartStatus::ManualRequired;
    }
    if serde_json::to_writer(&mut stream, &request).is_err()
        || stream.write_all(b"\n").is_err()
        || stream.flush().is_err()
    {
        return HostRestartStatus::ManualRequired;
    }
    let mut response = String::new();
    if BufReader::new(stream).read_line(&mut response).is_err() {
        return HostRestartStatus::ManualRequired;
    }
    let Ok(response) = serde_json::from_str::<serde_json::Value>(&response) else {
        return HostRestartStatus::ManualRequired;
    };
    if response.get("ok") == Some(&serde_json::Value::Bool(true)) {
        HostRestartStatus::Requested
    } else {
        HostRestartStatus::ManualRequired
    }
}

fn reusable_extension_directory(path: &Path) -> Option<PathBuf> {
    let value: serde_json::Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let directory = PathBuf::from(value.get("extensionDirectory")?.as_str()?);
    directory.is_absolute().then_some(directory)
}

fn reusable_secret(path: &Path) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
    let secret = value.get("hmacSecret")?.as_str()?;
    crate::config::is_lower_hex(secret, 64).then(|| secret.to_owned())
}

fn random_secret() -> String {
    let mut secret = [0_u8; 32];
    rand::rng().fill_bytes(&mut secret);
    hex::encode(secret)
}

fn extension_build_id() -> String {
    let mut hasher = Sha256::new();
    for (name, contents) in EXTENSION_FILES {
        if name == "config.js" {
            continue;
        }
        hasher.update((name.len() as u64).to_le_bytes());
        hasher.update(name.as_bytes());
        hasher.update((contents.len() as u64).to_le_bytes());
        hasher.update(contents);
    }
    hex::encode(hasher.finalize())
}

fn render_extension_config(contents: &[u8], build_id: &str) -> Result<Vec<u8>> {
    ensure!(
        crate::config::is_lower_hex(build_id, 64),
        "Generated extension build ID is invalid."
    );
    let source = std::str::from_utf8(contents).context("Extension config is not UTF-8.")?;
    ensure!(
        source.matches(EXTENSION_BUILD_ID_PLACEHOLDER).count() == 1,
        "Extension config has no unique build ID placeholder."
    );
    Ok(source
        .replace(EXTENSION_BUILD_ID_PLACEHOLDER, build_id)
        .into_bytes())
}

fn render_extension_file(name: &str, contents: &[u8], build_id: &str) -> Result<Vec<u8>> {
    match name {
        "config.js" => render_extension_config(contents, build_id),
        "background.js" => {
            let source = std::str::from_utf8(contents)
                .context("Extension background script is not UTF-8.")?;
            ensure!(
                source
                    .matches(COMPILED_EXTENSION_BUILD_ID_PLACEHOLDER)
                    .count()
                    == 1,
                "Extension background script has no unique compiled build ID placeholder."
            );
            Ok(source
                .replace(COMPILED_EXTENSION_BUILD_ID_PLACEHOLDER, build_id)
                .into_bytes())
        }
        _ => Ok(contents.to_vec()),
    }
}

fn unique<T: Eq + std::hash::Hash + Clone>(values: Vec<T>) -> Vec<T> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter(|value| seen.insert(value.clone()))
        .collect()
}

fn write_json(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    let mut contents = bytes.to_vec();
    contents.push(b'\n');
    write_atomic(path, &contents, mode)
}

fn write_atomic(path: &Path, contents: &[u8], mode: u32) -> Result<()> {
    let parent = path
        .parent()
        .context("Output path has no parent directory.")?;
    fs::create_dir_all(parent)?;
    let mut suffix = [0_u8; 8];
    rand::rng().fill_bytes(&mut suffix);
    let temporary = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("lemonaid"),
        hex::encode(suffix)
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(mode)
        .open(&temporary)?;
    file.write_all(contents)?;
    file.sync_all()?;
    drop(file);
    fs::set_permissions(&temporary, fs::Permissions::from_mode(mode))?;
    fs::rename(&temporary, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::os::unix::net::UnixListener;

    use tempfile::tempdir;

    use super::*;

    #[test]
    fn de_duplicates_capabilities_without_reordering() {
        assert_eq!(
            unique(vec!["a".to_owned(), "b".to_owned(), "a".to_owned()]),
            vec!["a".to_owned(), "b".to_owned()]
        );
    }

    #[test]
    fn renders_a_stable_extension_build_id() {
        let build_id = extension_build_id();
        assert!(crate::config::is_lower_hex(&build_id, 64));
        let rendered = render_extension_config(
            EXTENSION_FILES
                .iter()
                .find(|(name, _)| *name == "config.js")
                .unwrap()
                .1,
            &build_id,
        )
        .unwrap();
        let rendered = String::from_utf8(rendered).unwrap();
        assert!(rendered.contains(&build_id));
        assert!(!rendered.contains(EXTENSION_BUILD_ID_PLACEHOLDER));

        let rendered = render_extension_file(
            "background.js",
            EXTENSION_FILES
                .iter()
                .find(|(name, _)| *name == "background.js")
                .unwrap()
                .1,
            &build_id,
        )
        .unwrap();
        let rendered = String::from_utf8(rendered).unwrap();
        assert!(rendered.contains(&build_id));
        assert!(!rendered.contains(COMPILED_EXTENSION_BUILD_ID_PLACEHOLDER));
    }

    #[test]
    fn prepares_only_empty_or_managed_extension_directories() {
        let temporary = tempdir().unwrap();
        let empty = temporary.path().join("extension");
        let prepared = prepare_extension_directory(&empty).unwrap();
        assert_eq!(prepared, empty.canonicalize().unwrap());

        let manifest = EXTENSION_FILES
            .iter()
            .find(|(name, _)| *name == "manifest.json")
            .unwrap()
            .1;
        fs::write(empty.join("manifest.json"), manifest).unwrap();
        fs::write(empty.join(".DS_Store"), b"").unwrap();
        assert!(is_managed_extension_directory(&empty));
        assert!(prepare_extension_directory(&empty).is_ok());

        fs::write(empty.join("unrelated.txt"), b"unrelated").unwrap();
        assert!(!is_managed_extension_directory(&empty));
        assert!(prepare_extension_directory(&empty).is_err());
    }

    #[test]
    fn reads_a_saved_absolute_extension_directory() {
        let temporary = tempdir().unwrap();
        let config = temporary.path().join("config.json");
        fs::write(&config, br#"{"extensionDirectory":"/visible/extension"}"#).unwrap();
        assert_eq!(
            reusable_extension_directory(&config),
            Some(PathBuf::from("/visible/extension"))
        );

        fs::write(&config, br#"{"extensionDirectory":"relative"}"#).unwrap();
        assert_eq!(reusable_extension_directory(&config), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_default_extension_directory_is_visible() {
        assert_eq!(
            default_extension_directory().unwrap(),
            dirs::home_dir()
                .unwrap()
                .join("Applications/Lemonaid Agent Bridge Extension")
        );
    }

    #[test]
    fn requests_restart_from_an_active_owned_host() {
        let temporary = tempdir().unwrap();
        let config_path = temporary.path().join("config.json");
        let socket_path = temporary.path().join("bridge.sock");
        let secret = "a".repeat(64);
        fs::write(
            &config_path,
            serde_json::to_vec(&json!({ "hmacSecret": secret })).unwrap(),
        )
        .unwrap();
        fs::set_permissions(&config_path, fs::Permissions::from_mode(0o600)).unwrap();
        let listener = UnixListener::bind(&socket_path).unwrap();
        fs::set_permissions(&socket_path, fs::Permissions::from_mode(0o600)).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = String::new();
            BufReader::new(stream.try_clone().unwrap())
                .read_line(&mut request)
                .unwrap();
            let request: serde_json::Value = serde_json::from_str(&request).unwrap();
            assert_eq!(request["action"], "host.restart");
            assert!(request["mac"].as_str().is_some_and(|mac| mac.len() == 64));
            stream.write_all(b"{\"ok\":true}\n").unwrap();
        });

        assert_eq!(
            restart_active_host_at(&config_path, &socket_path),
            HostRestartStatus::Requested
        );
        server.join().unwrap();
    }
}
