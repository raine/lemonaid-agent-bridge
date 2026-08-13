use std::process::Command;

use tempfile::tempdir;

fn lemonaid() -> Command {
    Command::new(env!("CARGO_BIN_EXE_lemonaid"))
}

#[test]
fn config_path_prints_the_resolved_path_without_loading_it() {
    let temporary = tempdir().unwrap();
    let config = temporary.path().join("missing config.json");
    let output = lemonaid()
        .arg("config-path")
        .env("LEMONAID_AGENT_BRIDGE_CONFIG", &config)
        .output()
        .unwrap();

    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap(),
        format!("{}\n", config.display())
    );
    assert!(output.stderr.is_empty());
}
