#[tokio::main]
async fn main() {
    let arguments = std::env::args().skip(1).collect();
    if let Err(error) = lemonaid_agent_bridge::run(arguments).await {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
