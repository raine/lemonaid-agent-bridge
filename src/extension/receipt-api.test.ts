import { afterEach, describe, expect, test } from "bun:test";
import { LemonaidApi, assertReceiptAuthClaims } from "./lemonaid-api.js";
import { BridgeSession } from "./session.js";
import type { StaticBridgeConfig } from "./background-types.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const config: StaticBridgeConfig = {
  portalOrigin: "https://lemonaid.lemontree.fi",
  firestoreOrigin: "https://firestore.googleapis.com",
  functionsOrigin: "https://europe-west1-eu-lemonaid.cloudfunctions.net",
  tokenOrigin: "https://securetoken.googleapis.com",
  payrollOrigin: "https://secure.salaxy.com",
  firebaseProjectId: "eu-lemonaid",
  nativeHostName: "app.lemonaid_agent_bridge",
  nativeProtocolVersion: 2,
  extensionVersion: "0.1.2",
  extensionBuildId: "a".repeat(64),
  maxResults: 3,
  maxApiResponseBytes: 16 * 1024 * 1024,
};
function document(id: string, customer = "customer-1", p = 260912) {
  return {
    name: `projects/eu-lemonaid/databases/(default)/documents/kuitit/${customer}/kuitit/${id}`,
    fields: {
      p: { integerValue: String(p) },
      sum: { doubleValue: 1.23 },
      poistettu: { booleanValue: false },
    },
  };
}
function harness(records: ReturnType<typeof document>[]) {
  const session = new BridgeSession(config);
  session.configure(
    {
      businessId: "1234567-8",
      extensionBuildId: "a".repeat(64),
      capabilities: ["receipts.read", "receipts.write"],
      maxFileBytes: 25 * 1024 * 1024,
      maxDownloadBytes: 1024,
    },
    2,
    "0.1.2",
  );
  const calls: { url: string; method: string; body: string }[] = [];
  let businessId = "1234567-8";
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({
      url,
      method: init?.method || "GET",
      body: typeof init?.body === "string" ? init.body : "",
    });
    let result: unknown;
    if (url.endsWith("/kayttajat/user-1"))
      result = {
        name: "projects/eu-lemonaid/databases/(default)/documents/kayttajat/user-1",
        fields: {
          asiakasAvain: { stringValue: "key-1" },
          asiakasId: { stringValue: "customer-1" },
        },
      };
    else if (url.endsWith("/customers/key-1"))
      result = {
        name: "projects/eu-lemonaid/databases/(default)/documents/customers/key-1",
        fields: {
          nimi: { stringValue: "Example Oy" },
          ytunnus: { stringValue: businessId },
        },
      };
    else if (url.endsWith(":runQuery"))
      result = records.map((document) => ({ document }));
    else result = records[0];
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return {
    api: new LemonaidApi(config, session),
    calls,
    set businessId(value: string) {
      businessId = value;
    },
  };
}
const auth = {
  uid: "user-1",
  token: `e30.${Buffer.from(JSON.stringify({ sub: "user-1", clientid: "customer-1", asiakasavain: "key-1", exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.synthetic`,
  appCheckToken: null,
  mainScript: "main.js",
};
describe("read-only receipt preview evidence", () => {
  test("queries the entire indexed month before filtering the exact duplicate date", async () => {
    const h = harness([
      document("same-day"),
      document("other-day", "customer-1", 260911),
    ]);
    const snapshot = await h.api.receiptSaveSnapshot(auth, {
      date: "2026-09-12",
      recordId: null,
    });
    expect(snapshot.complete).toBe(true);
    expect(snapshot.queriedMonths).toBe(1);
    expect(
      (snapshot.records as { id: string }[]).map((record) => record.id),
    ).toEqual(["same-day"]);
    expect(
      h.calls.every(
        (call) => call.method === "GET" || call.url.endsWith(":runQuery"),
      ),
    ).toBe(true);
    expect(
      h.calls.find((call) => call.url.endsWith(":runQuery"))?.body,
    ).toContain('"limit":3');
  });
  test("fails closed when the query was full even if few rows match the duplicate date", async () => {
    const h = harness([
      document("one"),
      document("two", "customer-1", 260911),
      document("three", "customer-1", 260910),
    ]);
    await expect(
      h.api.receiptSaveSnapshot(auth, {
        date: "2026-09-12",
        recordId: null,
      }),
    ).rejects.toThrow("incomplete");
  });
  test("rejects wrong company and exact-record response identity", async () => {
    const h = harness([document("receipt-1", "other-company")]);
    await expect(
      h.api.receiptSaveSnapshot(auth, {
        date: null,
        recordId: "receipt-1",
      }),
    ).rejects.toThrow("exact company");
    await expect(
      h.api.receiptSaveSnapshot(auth, {
        date: "2026-09-12",
        recordId: null,
      }),
    ).rejects.toThrow("outside");
    h.businessId = "8765432-1";
    await expect(
      h.api.receiptSaveSnapshot(auth, {
        date: null,
        recordId: "receipt-1",
      }),
    ).rejects.toThrow("does not match");
  });
  test("reads only the exact target for an attachment and preserves original document fields", async () => {
    const h = harness([document("receipt-1")]);
    const result = await h.api.receiptSaveSnapshot(auth, {
      date: null,
      recordId: "receipt-1",
    });
    expect((result.record as { id: string; fields: { sum: number } }).id).toBe(
      "receipt-1",
    );
    expect((result.record as { fields: { sum: number } }).fields.sum).toBe(
      1.23,
    );
    expect(h.calls.every((call) => call.method === "GET")).toBe(true);
    expect(h.calls.at(-1)?.url).toEndWith(
      "/kuitit/customer-1/kuitit/receipt-1",
    );
  });
});

describe("receipt Auth scope", () => {
  test.each([
    { clientid: "another-customer" },
    { asiakasavain: "another-key" },
    { sub: "another-user" },
    { euid: "impersonated" },
    { exp: 1 },
    { clientid: null },
  ])("rejects stale, mismatched or impersonated claims %j", (change) => {
    const token = `x.${btoa(JSON.stringify({ sub: auth.uid, clientid: "customer-1", asiakasavain: "key-1", exp: Date.now() / 1000 + 600, ...change }))}.x`;
    expect(() =>
      assertReceiptAuthClaims({ ...auth, token }, "customer-1", "key-1"),
    ).toThrow("claims");
  });
  test("does not substitute a matching company display name for stable identity", () => {
    expect(() =>
      assertReceiptAuthClaims(auth, "same-name-different-id", "key-1"),
    ).toThrow();
    expect(() =>
      assertReceiptAuthClaims(
        { ...auth, token: "missing" },
        "customer-1",
        "key-1",
      ),
    ).toThrow();
  });
});
