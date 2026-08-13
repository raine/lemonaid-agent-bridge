import { describe, expect, test } from "bun:test";

import contract from "../../bridge-contract.json";
import manifest from "./manifest.json";
import { actionCapabilities } from "./policy.js";
import { BridgeSession, requiresExtensionReload } from "./session.js";
import type { StaticBridgeConfig } from "./background-types.js";

const staticConfig: StaticBridgeConfig = {
  portalOrigin: "https://lemonaid.lemontree.fi",
  firestoreOrigin: "https://firestore.googleapis.com",
  functionsOrigin: "https://europe-west1-eu-lemonaid.cloudfunctions.net",
  tokenOrigin: "https://securetoken.googleapis.com",
  payrollOrigin: "https://secure.salaxy.com",
  firebaseProjectId: "eu-lemonaid",
  nativeHostName: "app.lemonaid_agent_bridge",
  nativeProtocolVersion: 2,
  extensionVersion: "0.1.0",
  extensionBuildId: "a".repeat(64),
  expectedPortalVersion: "1.0.710",
  expectedMainScript: "/main-AV6PP6NU.js",
  maxResults: 2000,
  maxApiResponseBytes: 16 * 1024 * 1024,
};

describe("capability-scoped bridge contract", () => {
  test("keeps manifest identity and actions aligned", () => {
    expect(manifest.key).toBeTruthy();
    expect(manifest.content_scripts[0]?.matches).toEqual([
      "https://lemonaid.lemontree.fi/*",
    ]);
    expect(actionCapabilities as Record<string, readonly string[]>).toEqual(
      contract.actions,
    );
    expect(contract.readOnly).toBe(false);
    expect(actionCapabilities["bank-statements.prepare"]).toEqual([
      "bank-statements.write",
    ]);
  });

  test("rejects company and capability expansion from the native host", () => {
    const session = new BridgeSession(staticConfig);
    expect(() =>
      session.configure(
        {
          businessId: "1234567-8",
          extensionBuildId: "a".repeat(64),
          capabilities: ["profile.read"],
          maxFileBytes: 25 * 1024 * 1024,
          maxDownloadBytes: 1024 * 1024 * 1024,
        },
        2,
        "0.1.0",
      ),
    ).not.toThrow();
    expect(() =>
      session.configure(
        {
          businessId: "1234567-8",
          extensionBuildId: "a".repeat(64),
          capabilities: ["receipts.write"],
          maxFileBytes: 25 * 1024 * 1024,
          maxDownloadBytes: 1024 * 1024 * 1024,
        },
        2,
        "0.1.0",
      ),
    ).toThrow();
  });

  test("detects a valid extension build mismatch", () => {
    expect(
      requiresExtensionReload(
        { extensionBuildId: "b".repeat(64) },
        staticConfig,
      ),
    ).toBe(true);
    expect(
      requiresExtensionReload(
        { extensionBuildId: "a".repeat(64) },
        staticConfig,
      ),
    ).toBe(false);
    expect(
      requiresExtensionReload({ extensionBuildId: "invalid" }, staticConfig),
    ).toBe(false);
  });
});
