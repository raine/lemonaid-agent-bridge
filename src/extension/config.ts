interface LemonaidBridgeStaticConfig {
  portalOrigin: string;
  firestoreOrigin: string;
  functionsOrigin: string;
  tokenOrigin: string;
  payrollOrigin: string;
  firebaseProjectId: string;
  nativeHostName: string;
  nativeProtocolVersion: number;
  extensionVersion: string;
  extensionBuildId: string;
  maxResults: number;
  maxApiResponseBytes: number;
}

var _LEMONAID_AGENT_BRIDGE_STATIC_CONFIG: LemonaidBridgeStaticConfig;

_LEMONAID_AGENT_BRIDGE_STATIC_CONFIG = Object.freeze({
  portalOrigin: "https://lemonaid.lemontree.fi",
  firestoreOrigin: "https://firestore.googleapis.com",
  functionsOrigin: "https://europe-west1-eu-lemonaid.cloudfunctions.net",
  tokenOrigin: "https://securetoken.googleapis.com",
  payrollOrigin: "https://secure.salaxy.com",
  firebaseProjectId: "eu-lemonaid",
  nativeHostName: "app.lemonaid_agent_bridge",
  nativeProtocolVersion: 2,
  extensionVersion: "0.1.0",
  extensionBuildId: "__LEMONAID_EXTENSION_BUILD_ID__",
  maxResults: 2000,
  maxApiResponseBytes: 16 * 1024 * 1024,
});
