use std::sync::{Arc, Mutex};

use anyhow::{Context, Result, ensure};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio::time::Instant;

/// Cancellation and queue insertion share a lock, so cancellation fences even a
/// dispatch resuming on another runtime thread after its request has finished.
#[derive(Clone)]
pub(super) struct Fence {
    cancelled: Arc<Mutex<bool>>,
    deadline: Instant,
}

impl Fence {
    pub fn new(deadline: Instant) -> Self {
        Self {
            cancelled: Arc::new(Mutex::new(false)),
            deadline,
        }
    }

    pub fn deadline(&self) -> Instant {
        self.deadline
    }

    pub fn cancel(&self) {
        *self.cancelled.lock().unwrap() = true;
    }
}

pub(super) struct Forwarder {
    native: mpsc::Sender<Value>,
    fence: Fence,
}

impl Forwarder {
    pub fn new(native: mpsc::Sender<Value>, fence: Fence) -> Self {
        Self { native, fence }
    }

    pub async fn send(&self, message: Value) -> Result<()> {
        let permit = tokio::time::timeout_at(self.fence.deadline, self.native.reserve())
            .await
            .context("Lemonaid Agent Bridge timed out.")?
            .context("Chrome native output closed.")?;
        let cancelled = self.fence.cancelled.lock().unwrap();
        ensure!(
            !*cancelled && Instant::now() < self.fence.deadline,
            "Lemonaid Agent Bridge request cancelled or timed out."
        );
        permit.send(message);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Duration;

    #[tokio::test]
    async fn cancellation_fences_late_sends_and_waiting_queue_capacity() {
        let (sender, mut receiver) = mpsc::channel(1);
        let fence = Fence::new(Instant::now() + Duration::from_secs(5));
        let native = Forwarder::new(sender, fence.clone());
        native.send(json!("first")).await.unwrap();
        let sending = tokio::spawn(async move { native.send(json!("stale")).await });
        tokio::task::yield_now().await;
        fence.cancel();
        assert_eq!(receiver.recv().await.unwrap(), json!("first"));
        assert!(sending.await.unwrap().is_err());
        assert!(receiver.try_recv().is_err());
    }

    #[tokio::test]
    async fn expired_deadline_blocks_without_runtime_timeout_poll() {
        let (sender, mut receiver) = mpsc::channel(1);
        let native = Forwarder::new(sender, Fence::new(Instant::now()));
        assert!(native.send(json!("stale")).await.is_err());
        assert!(receiver.try_recv().is_err());
    }
}
