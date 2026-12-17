import { afterEach, describe, expect, test } from "bun:test";
import type { StaticBridgeConfig } from "./background-types.js";
import { LemonaidApi } from "./lemonaid-api.js";
import { BridgeSession } from "./session.js";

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
  extensionVersion: "0.1.4",
  extensionBuildId: "a".repeat(64),
  maxResults: 4,
  maxApiResponseBytes: 16 * 1024 * 1024,
};
const auth = {
  uid: "user-1",
  token: "synthetic-token",
  appCheckToken: null,
  mainScript: "main.js",
};
const companyParent = "customers/key-1";
const customerTypeahead = `${companyParent}/customer-laskut-typeahead-asiakas/key-1_laskut_typeahead_asiakas`;
const productTypeahead = `${companyParent}/customer-laskut-typeahead-tuote/key-1_laskut_typeahead_tuote`;
const settingsPath = `${companyParent}/customer-invoices-settings/key-1`;

function document(path: string) {
  return {
    name: `projects/eu-lemonaid/databases/(default)/documents/${path}`,
    fields: { nimi: { stringValue: "Synthetic record" } },
  };
}

function harness(
  options: {
    denied?: string;
    missingOptional?: boolean;
    customerCount?: number;
    wrongCompany?: boolean;
  } = {},
) {
  const session = new BridgeSession(config);
  session.configure(
    {
      businessId: "1234567-8",
      extensionBuildId: config.extensionBuildId,
      capabilities: ["invoices.read"],
      maxFileBytes: 1024,
      maxDownloadBytes: 1024,
    },
    2,
    "0.1.4",
  );
  const calls: {
    path: string;
    method: string;
    query: { from: { collectionId: string }[]; limit: number } | null;
  }[] = [];
  globalThis.fetch = (async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const path = new URL(url).pathname.split("/documents/")[1]!;
    const query =
      typeof init?.body === "string"
        ? JSON.parse(init.body).structuredQuery
        : null;
    calls.push({ path, method: init?.method || "GET", query });
    const collection = query?.from[0]?.collectionId;
    const target = collection || path;
    if (target === options.denied)
      return Response.json(
        { error: { message: "Synthetic denial" } },
        { status: 403 },
      );
    if (path === "kayttajat/user-1")
      return Response.json({
        fields: {
          asiakasAvain: { stringValue: "key-1" },
          asiakasId: { stringValue: "numeric-id-1" },
        },
      });
    if (path === companyParent)
      return Response.json({
        fields: {
          ytunnus: {
            stringValue: options.wrongCompany ? "8765432-1" : "1234567-8",
          },
        },
      });
    if (path === `${companyParent}:runQuery`) {
      const records =
        collection === "lasku-asiakkaat"
          ? Array.from({ length: options.customerCount ?? 1 }, (_, i) =>
              document(`${companyParent}/${collection}/customer-${i}`),
            )
          : [document(`${companyParent}/${collection}/record-1`)];
      return Response.json(records.map((document) => ({ document })));
    }
    if (
      path === `${companyParent}/customer-laskut-toistuvat/record-1:runQuery` &&
      collection === "historia"
    )
      return Response.json([
        {
          document: document(
            `${companyParent}/customer-laskut-toistuvat/record-1/historia/history-1`,
          ),
        },
      ]);
    if ([settingsPath, customerTypeahead, productTypeahead].includes(path))
      return options.missingOptional
        ? Response.json(
            { error: { message: "Synthetic missing" } },
            { status: 404 },
          )
        : Response.json(document(path));
    throw new Error("Unexpected invoice API request");
  }) as typeof fetch;
  return { api: new LemonaidApi(config, session), calls };
}

describe("invoice inventory", () => {
  test("uses customer-key collections and typeahead documents with bounded queries", async () => {
    const h = harness();
    const result = await h.api.invoiceInventory(auth, { maxResults: 2 });
    expect(h.calls.filter((call) => call.query)).toEqual([
      ...["lasku-asiakkaat", "lasku-tuotteet", "customer-laskut-toistuvat"].map(
        (collectionId) => ({
          path: `${companyParent}:runQuery`,
          method: "POST",
          query: { from: [{ collectionId }], limit: 3 },
        }),
      ),
      {
        path: `${companyParent}/customer-laskut-toistuvat/record-1:runQuery`,
        method: "POST",
        query: { from: [{ collectionId: "historia" }], limit: 4 },
      },
    ]);
    expect(
      h.calls.filter((call) => call.method === "GET").map((call) => call.path),
    ).toEqual([
      "kayttajat/user-1",
      companyParent,
      settingsPath,
      customerTypeahead,
      productTypeahead,
    ]);
    expect(result.customerKey).toBe("key-1");
    expect(result.customerId).toBe("numeric-id-1");
    for (const key of ["customers", "products", "recurringInvoices"])
      expect(result[key]).toMatchObject({ count: 1, truncated: false });
    expect(result.settings).not.toBeNull();
    expect(result.customerTypeahead).not.toBeNull();
    expect(result.productTypeahead).not.toBeNull();
    expect(h.calls.some((call) => call.path.startsWith("laskut/"))).toBe(false);
  });

  test.each([
    "lasku-asiakkaat",
    "lasku-tuotteet",
    "customer-laskut-toistuvat",
    "historia",
    settingsPath,
    customerTypeahead,
    productTypeahead,
  ])(
    "preserves denial of %s without fallback or incomplete success",
    async (denied) => {
      const h = harness({ denied });
      expect((await h.api.doctor(auth)).connected).toBe(true);
      await expect(
        h.api.invoiceInventory(auth, { maxResults: 2 }),
      ).rejects.toThrow("403");
      expect(h.calls.some((call) => call.path.startsWith("laskut/"))).toBe(
        false,
      );
    },
  );

  test("allows missing optional documents and a genuinely empty collection", async () => {
    const h = harness({ missingOptional: true, customerCount: 0 });
    const result = await h.api.invoiceInventory(auth, { maxResults: 2 });
    expect(result.customers).toEqual({
      count: 0,
      truncated: false,
      results: [],
    });
    expect(result.settings).toBeNull();
    expect(result.customerTypeahead).toBeNull();
    expect(result.productTypeahead).toBeNull();
  });

  test("preserves sentinel-based truncation", async () => {
    const h = harness({ customerCount: 3 });
    const result = await h.api.invoiceInventory(auth, { maxResults: 2 });
    expect(result.customers).toMatchObject({ count: 2, truncated: true });
  });

  test("rejects a mismatched company before inventory requests", async () => {
    const h = harness({ wrongCompany: true });
    await expect(
      h.api.invoiceInventory(auth, { maxResults: 2 }),
    ).rejects.toThrow("does not match");
    expect(h.calls).toHaveLength(2);
  });
});
