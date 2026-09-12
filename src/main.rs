#[global_allocator]
static ALLOCATOR: lemonaid_agent_bridge::receipt_pdf::ReceiptAllocator =
    lemonaid_agent_bridge::receipt_pdf::ReceiptAllocator;

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--internal-receipt-pdf") {
        std::process::exit(if lemonaid_agent_bridge::receipt_pdf::worker().is_ok() {
            0
        } else {
            1
        });
    }
    if std::env::args().nth(1).as_deref() == Some("--internal-receipt-file") {
        std::process::exit(if lemonaid_agent_bridge::receipt_file::worker().is_ok() {
            0
        } else {
            1
        });
    }
    run();
}

#[tokio::main]
async fn run() {
    let arguments = std::env::args().skip(1).collect::<Vec<_>>();
    let json_sync = arguments.first().is_some_and(|value| value == "sync")
        && arguments.iter().any(|value| value == "--json");
    if let Err(error) = lemonaid_agent_bridge::run(arguments).await {
        if json_sync {
            println!(
                "{}",
                serde_json::json!({
                    "ok": false,
                    "error": {"kind": "sync_failed", "message": error.to_string()}
                })
            );
        } else {
            eprintln!("{error}");
        }
        std::process::exit(1);
    }
}
