use std::fs;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

use crate::config::socket_path;
use crate::filesystem::{has_mode_0600, is_owned_by_current_user, is_socket};
use crate::protocol::{Action, MAX_SOCKET_RESPONSE_BYTES, sign_request};

pub struct BridgeClient<'a> {
    secret: &'a str,
}

impl<'a> BridgeClient<'a> {
    pub fn new(secret: &'a str) -> Self {
        Self { secret }
    }

    pub async fn request(&self, action: Action) -> Result<Value> {
        let target = socket_path();
        let metadata = match fs::symlink_metadata(&target) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                bail!("Open or reload the configured signed-in Lemonaid tab in Chrome.")
            }
            Err(error) => return Err(error.into()),
        };
        ensure!(
            is_socket(&metadata) && has_mode_0600(&metadata) && is_owned_by_current_user(&metadata),
            "The local bridge socket failed its ownership and permission checks."
        );

        let timeout = if action.download_output().is_some() {
            Duration::from_secs(610)
        } else {
            Duration::from_secs(125)
        };
        let request = sign_request(self.secret, action)?;
        tokio::time::timeout(timeout, async {
            let mut socket = UnixStream::connect(&target).await.map_err(|error| {
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                ) {
                    anyhow::anyhow!(
                        "Open or reload the configured signed-in Lemonaid tab in Chrome."
                    )
                } else {
                    error.into()
                }
            })?;
            let mut encoded = serde_json::to_vec(&request)?;
            encoded.push(b'\n');
            socket.write_all(&encoded).await?;
            let response = read_host_response(&mut socket).await?;
            ensure!(
                response.get("ok") == Some(&Value::Bool(true)),
                "{}",
                sanitize_terminal_text(
                    response
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("Lemonaid Agent Bridge request failed.")
                )
            );
            Ok::<_, anyhow::Error>(response.get("data").cloned().unwrap_or(Value::Null))
        })
        .await
        .map_err(|_| anyhow::anyhow!("Lemonaid Agent Bridge request timed out."))?
    }
}

async fn read_host_response(stream: &mut UnixStream) -> Result<Value> {
    let mut input = Vec::new();
    loop {
        let mut chunk = [0_u8; 8192];
        let count = stream.read(&mut chunk).await?;
        if count == 0 {
            ensure!(
                !input.is_empty(),
                "Lemonaid Agent Bridge returned no response."
            );
            break;
        }
        input.extend_from_slice(&chunk[..count]);
        if let Some(newline) = input.iter().position(|byte| *byte == b'\n') {
            ensure!(
                newline <= MAX_SOCKET_RESPONSE_BYTES,
                "Lemonaid Agent Bridge response is too large."
            );
            input.truncate(newline);
            break;
        }
        ensure!(
            input.len() <= MAX_SOCKET_RESPONSE_BYTES,
            "Lemonaid Agent Bridge response is too large."
        );
    }
    serde_json::from_slice(&input).context("Lemonaid Agent Bridge returned invalid JSON.")
}

pub fn sanitize_terminal_text(text: &str) -> String {
    text.chars()
        .map(|character| {
            if character.is_control()
                || matches!(
                    character,
                    '\u{061c}'
                        | '\u{200e}'
                        | '\u{200f}'
                        | '\u{202a}'..='\u{202e}'
                        | '\u{2066}'..='\u{2069}'
                )
            {
                '\u{fffd}'
            } else {
                character
            }
        })
        .collect()
}
