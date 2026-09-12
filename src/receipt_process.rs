//! Async pipe ownership for the two receipt workers. A slot is held until reaping,
//! even when the request drops its pipes or the operating system delays exit.
use std::process::Stdio;
use std::time::Duration;

use anyhow::{Context, Result};
use tokio::process::{ChildStdin, ChildStdout, Command};
use tokio::sync::{Semaphore, oneshot};
use tokio::time::Instant;

pub(crate) static FILE_SLOT: Semaphore = Semaphore::const_new(1);
pub(crate) static PDF_SLOT: Semaphore = Semaphore::const_new(1);
pub(crate) const REAP_GRACE: Duration = Duration::from_secs(2);
const STOPPING_ERROR: &str = "Receipt worker is still stopping. Wait for cleanup; if it persists, inspect the bridge before restarting it. Do not automatically retry.";

pub(crate) struct Process {
    pub stdin: Option<ChildStdin>,
    pub stdout: ChildStdout,
    pub deadline: Instant,
    cancel: oneshot::Sender<()>,
    done: oneshot::Receiver<std::io::Result<std::process::ExitStatus>>,
}

impl Process {
    pub fn spawn(
        mut command: Command,
        slot: &'static Semaphore,
        timeout: Duration,
    ) -> Result<Self> {
        let permit = slot.try_acquire().context(STOPPING_ERROR)?;
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("Unable to start receipt worker.")?;
        let stdin = child
            .stdin
            .take()
            .context("Receipt worker stdin unavailable.")?;
        let stdout = child
            .stdout
            .take()
            .context("Receipt worker stdout unavailable.")?;
        let deadline = Instant::now() + timeout;
        let (cancel, cancelled) = oneshot::channel();
        let (finished, done) = oneshot::channel();
        tokio::spawn(async move {
            let mut status = tokio::select! {
                status = child.wait() => status,
                _ = cancelled => {
                    let _ = child.start_kill();
                    child.wait().await
                }
                _ = tokio::time::sleep_until(deadline) => {
                    let _ = child.start_kill();
                    child.wait().await
                }
            };
            // A wait error is not evidence of exit. Retain cleanup ownership
            // unless the OS confirms that there is no longer a child to reap.
            while status
                .as_ref()
                .is_err_and(|error| error.raw_os_error() != Some(libc::ECHILD))
            {
                let _ = child.start_kill();
                tokio::time::sleep(Duration::from_millis(100)).await;
                status = child.wait().await;
            }
            drop(permit);
            let _ = finished.send(status);
        });
        Ok(Self {
            stdin: Some(stdin),
            stdout,
            deadline,
            cancel,
            done,
        })
    }

    pub async fn stop(self) -> Result<std::process::ExitStatus> {
        let Self {
            stdin,
            stdout,
            cancel,
            done,
            ..
        } = self;
        drop(stdin);
        drop(stdout);
        drop(cancel);
        tokio::time::timeout(REAP_GRACE, done)
            .await
            .context(STOPPING_ERROR)?
            .context("Receipt worker supervisor closed.")?
            .context("Unable to reap receipt worker. Inspect the bridge before restarting it; do not automatically retry.")
    }

    pub async fn wait(self) -> Result<std::process::ExitStatus> {
        let Self {
            stdin,
            stdout,
            cancel,
            done,
            deadline,
        } = self;
        drop(stdin);
        drop(stdout);
        let result = tokio::time::timeout_at(deadline, done)
            .await
            .context("Receipt worker exceeded its time limit.")?
            .context("Receipt worker supervisor closed.")?
            .context("Unable to reap receipt worker. Inspect the bridge before restarting it; do not automatically retry.");
        drop(cancel);
        result
    }
}

pub(crate) fn command(flag: &str) -> Result<Command> {
    let mut command = Command::new(std::env::current_exe()?);
    command.arg(flag).env_clear();
    Ok(command)
}

pub(crate) async fn shutdown() {
    // A delayed OS exit keeps its supervisor and slot, without delaying shutdown forever.
    let _ = tokio::time::timeout(REAP_GRACE, async {
        let _file = FILE_SLOT.acquire().await;
        let _pdf = PDF_SLOT.acquire().await;
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn occupied_cleanup_slot_refuses_more_workers() {
        static SLOT: Semaphore = Semaphore::const_new(1);
        let command = || {
            let mut command = Command::new("/bin/sleep");
            command.arg("30");
            command
        };
        let process = Process::spawn(command(), &SLOT, Duration::from_secs(5)).unwrap();
        assert!(Process::spawn(command(), &SLOT, Duration::from_secs(5)).is_err());
        drop(process);
        // Dropping a request does not release capacity before the supervisor reaps.
        assert!(Process::spawn(command(), &SLOT, Duration::from_secs(5)).is_err());
        let permit = tokio::time::timeout(REAP_GRACE, SLOT.acquire())
            .await
            .unwrap()
            .unwrap();
        drop(permit);
        Process::spawn(command(), &SLOT, Duration::from_secs(5))
            .unwrap()
            .stop()
            .await
            .unwrap();
    }
}
