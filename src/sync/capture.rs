use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::client::BridgeClient;
use crate::protocol::Action;

pub async fn capture(client: &BridgeClient<'_>, action: Action, path: &Path) -> Result<Value> {
    let value = client.request(action).await?;
    write_json(path, &value)?;
    Ok(value)
}

pub fn write_json(path: &Path, value: &Value) -> Result<()> {
    let parent = path.parent().context("Evidence path has no parent.")?;
    fs::create_dir_all(parent)?;
    let temporary = temporary_path(path);
    let mut output = File::create(&temporary)?;
    serde_json::to_writer_pretty(&mut output, value)?;
    output.write_all(b"\n")?;
    output.sync_all()?;
    fs::rename(&temporary, path)?;
    File::open(parent)?.sync_all()?;
    Ok(())
}

pub fn validate_inventory(
    value: &Value,
    business_id: &str,
    expected_category: Option<&str>,
) -> Result<usize> {
    ensure!(
        value.get("businessId").and_then(Value::as_str) == Some(business_id),
        "Captured inventory belongs to another company."
    );
    if let Some(category) = expected_category {
        ensure!(
            value.get("category").and_then(Value::as_str) == Some(category),
            "Captured receipt category differs from the request."
        );
    }
    ensure!(
        value.get("truncated").and_then(Value::as_bool) == Some(false),
        "Lemonaid inventory is truncated or has no completeness flag."
    );
    let count = value
        .get("count")
        .and_then(Value::as_u64)
        .context("Lemonaid inventory has no count.")?;
    let results = value
        .get("results")
        .and_then(Value::as_array)
        .context("Lemonaid inventory has no results array.")?;
    ensure!(
        count == results.len() as u64,
        "Lemonaid inventory count differs from its results array."
    );
    Ok(count as usize)
}

pub fn collection_count(value: &Value) -> u64 {
    if let Some(count) = value.get("count").and_then(Value::as_u64) {
        return count;
    }
    [
        "calculations",
        "payrolls",
        "employments",
        "taxcards",
        "files",
    ]
    .iter()
    .filter_map(|key| value.get(*key))
    .map(|collection| collection.get("count").and_then(Value::as_u64).unwrap_or(0))
    .sum()
}

pub fn verify_download(result: &Value, directory: &Path) -> Result<VerifiedDownload> {
    let path = PathBuf::from(
        result
            .get("path")
            .and_then(Value::as_str)
            .context("Download response has no path.")?,
    );
    let canonical_directory = directory.canonicalize()?;
    let canonical_path = path.canonicalize()?;
    ensure!(
        canonical_path.starts_with(&canonical_directory),
        "Downloaded file escaped its run directory."
    );
    let bytes = fs::read(&canonical_path)?;
    ensure!(!bytes.is_empty(), "Downloaded file is empty.");
    let digest = hex::encode(Sha256::digest(&bytes));
    ensure!(
        result.get("sha256").and_then(Value::as_str) == Some(digest.as_str()),
        "Downloaded bytes do not match the bridge SHA-256."
    );
    ensure!(
        result.get("size").and_then(Value::as_u64) == Some(bytes.len() as u64),
        "Downloaded bytes do not match the bridge size."
    );
    let media_type = result
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or("application/octet-stream")
        .to_owned();
    let magic_type = magic_type(&bytes).to_owned();
    ensure!(magic_type != "html", "Downloaded content is HTML.");
    Ok(VerifiedDownload {
        path: canonical_path,
        original_name: path
            .file_name()
            .and_then(|name| name.to_str())
            .context("Downloaded filename is invalid.")?
            .to_owned(),
        sha256: digest,
        byte_size: bytes.len() as u64,
        media_type,
        magic_type,
    })
}

fn magic_type(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(b"%PDF-") {
        "pdf"
    } else if bytes.starts_with(b"PK\x03\x04") {
        "zip"
    } else if bytes.starts_with(b"{") || bytes.starts_with(b"[") {
        "json"
    } else {
        let prefix = String::from_utf8_lossy(&bytes[..bytes.len().min(256)]).to_lowercase();
        if prefix.contains("<html") || prefix.contains("<!doctype html") {
            "html"
        } else {
            "binary"
        }
    }
}

fn temporary_path(path: &Path) -> PathBuf {
    path.with_file_name(format!(
        ".{}.tmp-{}",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("file"),
        std::process::id()
    ))
}

pub struct VerifiedDownload {
    pub path: PathBuf,
    pub original_name: String,
    pub sha256: String,
    pub byte_size: u64,
    pub media_type: String,
    pub magic_type: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn monthly_inventory_requires_complete_matching_results() {
        let complete = json!({
            "businessId":"1234567-8",
            "category":"all",
            "truncated":false,
            "count":1,
            "results":[{"id":"record-1"}]
        });
        assert_eq!(
            validate_inventory(&complete, "1234567-8", Some("all")).unwrap(),
            1
        );

        for key in ["truncated", "count", "results"] {
            let mut incomplete = complete.clone();
            incomplete.as_object_mut().unwrap().remove(key);
            assert!(validate_inventory(&incomplete, "1234567-8", Some("all")).is_err());
        }
        let mut mismatched = complete;
        mismatched["count"] = json!(2);
        assert!(validate_inventory(&mismatched, "1234567-8", Some("all")).is_err());
    }
}
