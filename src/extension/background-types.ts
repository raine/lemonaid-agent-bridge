export interface StaticBridgeConfig {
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
  expectedPortalVersion: string;
  expectedMainScript: string;
  maxResults: number;
  maxApiResponseBytes: number;
}

export interface NativeHostIdentity {
  protocolVersion: number;
  hostVersion: string;
}

export interface RuntimeBridgeConfig {
  businessId: string;
  extensionBuildId: string;
  capabilities: string[];
  maxFileBytes: number;
  maxDownloadBytes: number;
}

export interface Auth {
  uid: string;
  token: string;
  appCheckToken: string | null;
  mainScript: string;
}

export interface NativeMessage {
  type?: string;
  id?: string;
  action?: string;
  params?: Record<string, unknown>;
  config?: unknown;
  protocolVersion?: number;
  hostVersion?: string;
  error?: string;
  statementMonth?: unknown;
  fileName?: unknown;
  mimeType?: unknown;
  size?: unknown;
  sha256?: unknown;
  chunkCount?: unknown;
  index?: unknown;
  data?: unknown;
}
