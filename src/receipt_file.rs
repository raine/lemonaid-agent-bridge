//! Filesystem-capable receipt worker. It never receives credentials or native pipes.
//! Control frames are u32-LE lengths followed by bounded JSON. The initial reply
//! is followed by exactly `size` raw snapshot bytes; each `C` input byte requests
//! one identity-check reply against the retained canonical path and inode.
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::receipt_process::{self, Process};

pub const MAX_BYTES: u64 = 25 * 1024 * 1024;
const MAX_CONTROL: usize = 64 * 1024;
const FILE_TIMEOUT: Duration = Duration::from_secs(45);
const FILE_DEADLINE_ERROR: &str = "Receipt preparation/transfer exceeded the total 45-second file-worker limit (including PDF parsing and transfer to Chrome); no browser upload was started. Do not automatically retry.";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    roots: Vec<PathBuf>,
    path: PathBuf,
    max_bytes: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    file_name: String,
    size: u64,
}

type Reply = std::result::Result<Snapshot, String>;
type CheckReply = std::result::Result<(), String>;

pub struct ReceiptFile {
    pub file_name: String,
    pub size: u64,
    pub bytes: Vec<u8>,
    process: Process,
}

impl ReceiptFile {
    pub async fn prepare(roots: &[PathBuf], max_bytes: u64, path: &Path) -> Result<Self> {
        Self::prepare_command(
            roots,
            max_bytes,
            path,
            receipt_process::command("--internal-receipt-file")?,
            FILE_TIMEOUT,
        )
        .await
    }

    #[doc(hidden)]
    pub async fn prepare_command(
        roots: &[PathBuf],
        max_bytes: u64,
        path: &Path,
        command: tokio::process::Command,
        timeout: Duration,
    ) -> Result<Self> {
        Self::prepare_process(
            Process::spawn(command, &receipt_process::FILE_SLOT, timeout)?,
            roots,
            max_bytes,
            path,
        )
        .await
    }

    async fn prepare_process(
        mut process: Process,
        roots: &[PathBuf],
        max_bytes: u64,
        path: &Path,
    ) -> Result<Self> {
        let max_bytes = max_bytes.min(MAX_BYTES);
        let prepared = tokio::time::timeout_at(process.deadline, async {
            let request = serde_json::to_vec(&Request {
                roots: roots.to_vec(),
                path: path.to_owned(),
                max_bytes,
            })?;
            ensure!(
                request.len() <= MAX_CONTROL,
                "Receipt file request is too large."
            );
            process
                .stdin
                .as_mut()
                .unwrap()
                .write_u32_le(request.len() as u32)
                .await?;
            process.stdin.as_mut().unwrap().write_all(&request).await?;
            let header: Reply = read_reply(&mut process).await?;
            let header = header.map_err(anyhow::Error::msg)?;
            ensure!(
                (1..=max_bytes).contains(&header.size),
                "Invalid receipt snapshot size."
            );
            ensure!(
                !header.file_name.is_empty() && !header.file_name.contains('/'),
                "Invalid receipt filename."
            );
            let mut bytes = vec![0; header.size as usize];
            process
                .stdout
                .read_exact(&mut bytes)
                .await
                .context("Incomplete receipt snapshot.")?;
            Ok::<_, anyhow::Error>((header, bytes))
        })
        .await
        .context(FILE_DEADLINE_ERROR)
        .and_then(|result| {
            ensure!(
                tokio::time::Instant::now() < process.deadline,
                FILE_DEADLINE_ERROR
            );
            result
        });
        match prepared {
            Ok((header, bytes)) => Ok(Self {
                file_name: header.file_name,
                size: header.size,
                bytes,
                process,
            }),
            Err(error) => {
                let _ = process.stop().await;
                Err(error)
            }
        }
    }

    pub async fn ensure_path_identity(&mut self) -> Result<()> {
        let checked = tokio::time::timeout_at(self.process.deadline, async {
            self.process.stdin.as_mut().unwrap().write_all(b"C").await?;
            let reply: CheckReply = read_reply(&mut self.process).await?;
            reply.map_err(anyhow::Error::msg)
        })
        .await
        .context(FILE_DEADLINE_ERROR)?;
        ensure!(
            tokio::time::Instant::now() < self.process.deadline,
            FILE_DEADLINE_ERROR
        );
        checked
    }

    pub async fn close(self) -> Result<()> {
        self.process.stop().await?;
        Ok(())
    }
}

async fn read_reply<T: serde::de::DeserializeOwned>(process: &mut Process) -> Result<T> {
    let size = process
        .stdout
        .read_u32_le()
        .await
        .context("Receipt file worker closed its output.")? as usize;
    ensure!(
        (1..=MAX_CONTROL).contains(&size),
        "Invalid receipt worker reply size."
    );
    let mut bytes = vec![0; size];
    process.stdout.read_exact(&mut bytes).await?;
    serde_json::from_slice(&bytes).context("Invalid receipt worker reply.")
}

fn write_reply(output: &mut impl Write, reply: &impl Serialize) -> Result<()> {
    let bytes = serde_json::to_vec(reply)?;
    ensure!(
        bytes.len() <= MAX_CONTROL,
        "Receipt worker reply too large."
    );
    output.write_all(&(bytes.len() as u32).to_le_bytes())?;
    output.write_all(&bytes)?;
    output.flush()?;
    Ok(())
}

pub fn worker() -> Result<()> {
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    let mut length = [0; 4];
    input.read_exact(&mut length)?;
    let length = u32::from_le_bytes(length) as usize;
    ensure!(
        (1..=MAX_CONTROL).contains(&length),
        "Invalid receipt file request size."
    );
    let mut request = vec![0; length];
    input.read_exact(&mut request)?;
    let request: Request = serde_json::from_slice(&request)?;
    let file = match crate::bookkeeping_file::resolve_bookkeeping_file(
        &request.roots,
        request.max_bytes.min(MAX_BYTES),
        &request.path,
    ) {
        Ok(file) => file,
        Err(error) => {
            write_reply(&mut output, &Reply::Err(error.to_string()))?;
            return Ok(());
        }
    };
    write_reply(
        &mut output,
        &Reply::Ok(Snapshot {
            file_name: file.file_name.clone(),
            size: file.size,
        }),
    )?;
    output.write_all(file.bytes())?;
    output.flush()?;
    let mut command = [0];
    while input.read(&mut command)? != 0 {
        ensure!(command == *b"C", "Invalid receipt file command.");
        let reply: CheckReply = file
            .ensure_path_identity()
            .map_err(|error| error.to_string());
        write_reply(&mut output, &reply)?;
    }
    Ok(())
}
