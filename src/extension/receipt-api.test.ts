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
    const record = document("receipt-1");
    record.name =
      "projects/eu-lemonaid/databases/(default)/documents/customers/key-1/tositteet/receipt-1";
    const h = harness([record]);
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
      "/customers/key-1/tositteet/receipt-1",
    );
  });
});

describe("bank statement append inspection", () => {
  function bankDocument(overrides: Record<string, unknown> = {}) {
    const value: ReturnType<typeof document> & {
      fields: Record<string, unknown>;
    } = document("statement-1", "customer-1", 260701);
    value.name =
      "projects/eu-lemonaid/databases/(default)/documents/customers/key-1/tositteet/statement-1";
    value.fields = {
      ...value.fields,
      avain: { stringValue: "statement-1" },
      type: { stringValue: "tosite" },
      maksutapa: { integerValue: "47" },
      kuvakansio: { stringValue: "folder-1" },
      alkuperaiset: {
        mapValue: {
          fields: {
            original1: {
              mapValue: {
                fields: {
                  avain: { stringValue: "original1" },
                  kuvakansio: { stringValue: "folder-1" },
                  nimi: { stringValue: "existing.pdf" },
                  fileEnding: { stringValue: "pdf" },
                  kasitelty: { booleanValue: true },
                },
              },
            },
          },
        },
      },
      kuvat: {
        mapValue: {
          fields: {
            original1_1: {
              mapValue: {
                fields: {
                  avain: { stringValue: "original1_1" },
                  alkuperaisenAvain: { stringValue: "original1" },
                  jarjestys: { integerValue: "1" },
                  poistettu: { booleanValue: false },
                  type: { stringValue: "jpg" },
                },
              },
            },
          },
        },
      },
      ...overrides,
    };
    return value;
  }
  const params = (fileName = "new.pdf") => ({
    recordId: "statement-1",
    statementMonth: "2026-07",
    file: {
      canonicalPath: "/approved/new.pdf",
      fileName,
      size: 123,
      sha256: "a".repeat(64),
    },
  });

  test("returns metadata-only active attachment inventory from the exact target", async () => {
    const h = harness([bankDocument()]);
    const preview = await h.api.inspectBankStatementTarget(auth, params());
    expect(preview).toMatchObject({
      dryRun: true,
      canonicalPath: "/approved/new.pdf",
      fileName: "new.pdf",
      size: 123,
      recordId: "statement-1",
      statementMonth: "2026-07",
      activeAttachmentCount: 1,
    });
    expect(h.calls.every((call) => call.method === "GET")).toBe(true);
  });

  test("lists receipts and checks statement duplicates in the customer-key collection", async () => {
    const h = harness([bankDocument()]);
    const listing = await h.api.listReceipts(auth, {
      from: "2026-07-01",
      to: "2026-07-31",
      category: "bank",
      maxResults: 2,
    });
    expect(listing.count).toBe(1);
    await expect(
      h.api.assertStatementNotDuplicate(auth, "2026-07", "existing.pdf"),
    ).rejects.toThrow("already contains");
    await expect(
      h.api.assertStatementNotDuplicate(auth, "2026-07", "new.pdf"),
    ).resolves.toBeDefined();
    const queries = h.calls.filter((call) => call.url.endsWith(":runQuery"));
    expect(queries).toHaveLength(3);
    for (const query of queries) {
      expect(query.url).toEndWith("/customers/key-1:runQuery");
      expect(JSON.parse(query.body)).toEqual({
        structuredQuery: {
          from: [{ collectionId: "tositteet" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "haku.ar126p6" },
              op: "GREATER_THAN",
              value: { integerValue: "-9999" },
            },
          },
          orderBy: [
            { field: { fieldPath: "haku.ar126p6" }, direction: "DESCENDING" },
          ],
          limit: 3,
        },
      });
    }
  });

  test("reads the receipt and history from the same customer-key collection", async () => {
    const h = harness([bankDocument()]);
    const receipt = await h.api.receipt(auth, { recordId: "statement-1" });
    expect((receipt.record as { id: string }).id).toBe("statement-1");
    expect(h.calls.at(-2)?.url).toEndWith(
      "/customers/key-1/tositteet/statement-1",
    );
    expect(h.calls.at(-1)?.url).toEndWith(
      "/customers/key-1/tositteet/statement-1:runQuery",
    );
    expect(JSON.parse(h.calls.at(-1)!.body).structuredQuery.from).toEqual([
      { collectionId: "historia" },
    ]);
  });

  test("rejects a bank statement response outside the exact target", async () => {
    const record = bankDocument();
    record.name = record.name.replace("key-1", "other-key");
    await expect(
      harness([record]).api.inspectBankStatementTarget(auth, params()),
    ).rejects.toThrow("exact company and target");
  });

  test("rejects duplicate names, month/category/deletion/lock and malformed inventory", async () => {
    await expect(
      harness([bankDocument()]).api.inspectBankStatementTarget(
        auth,
        params("existing.pdf"),
      ),
    ).rejects.toThrow("already has");
    await expect(
      harness([bankDocument()]).api.inspectBankStatementTarget(auth, {
        ...params(),
        statementMonth: "2026-08",
      }),
    ).rejects.toThrow("month");
    for (const fields of [
      { maksutapa: { integerValue: "1" } },
      { poistettu: { booleanValue: true } },
      { lukittu: { booleanValue: true } },
      { alkuperaiset: { stringValue: "broken" } },
    ])
      await expect(
        harness([bankDocument(fields)]).api.inspectBankStatementTarget(
          auth,
          params(),
        ),
      ).rejects.toThrow();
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
