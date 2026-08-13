use serde_json::Value;

use crate::config::{EXTENSION_ID, EXTENSION_ORIGIN, HOST_NAME, PORTAL_ORIGIN};
use crate::protocol::{
    DOWNLOAD_CHUNK_BYTES, DOWNLOAD_CHUNK_MESSAGE, DOWNLOAD_END_MESSAGE, DOWNLOAD_START_MESSAGE,
    HOST_BUILD_VERSION, NATIVE_PROTOCOL_VERSION, SIGNED_REQUEST_VERSION,
};

fn contract() -> Value {
    serde_json::from_str(include_str!("../bridge-contract.json")).unwrap()
}

#[test]
fn native_constants_match_the_bridge_contract() {
    let contract = contract();
    assert_eq!(
        u64::from(SIGNED_REQUEST_VERSION),
        contract["versions"]["signedRequest"]
    );
    assert_eq!(
        u64::from(NATIVE_PROTOCOL_VERSION),
        contract["versions"]["nativeProtocol"]
    );
    assert_eq!(HOST_BUILD_VERSION, contract["versions"]["host"]);
    assert_eq!(HOST_NAME, contract["identity"]["nativeHostName"]);
    assert_eq!(EXTENSION_ID, contract["identity"]["extensionId"]);
    assert_eq!(
        EXTENSION_ORIGIN,
        format!("chrome-extension://{EXTENSION_ID}/")
    );
    assert_eq!(PORTAL_ORIGIN, contract["origins"]["portal"]);
    assert_eq!(contract["readOnly"], false);
    assert_eq!(
        DOWNLOAD_CHUNK_BYTES as u64,
        contract["limits"]["downloadChunkBytes"]
    );
    let extension_messages = contract["nativeMessaging"]["extensionToHost"]
        .as_array()
        .unwrap();
    for message in [
        DOWNLOAD_START_MESSAGE,
        DOWNLOAD_CHUNK_MESSAGE,
        DOWNLOAD_END_MESSAGE,
    ] {
        assert!(extension_messages.iter().any(|value| value == message));
    }
}
