#[tokio::main]
async fn main() {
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
