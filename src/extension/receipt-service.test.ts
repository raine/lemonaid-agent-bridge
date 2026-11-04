import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { receiptIntent, receiptSnapshot } from "./receipt-fixtures.js";
import { ReceiptService } from "./receipt-service.js";
import { decodeFirestoreValue, type LemonaidApi } from "./lemonaid-api.js";
import type { TabRegistry } from "./tab-registry.js";
import type { StaticBridgeConfig } from "./background-types.js";
import { BridgeSession } from "./session.js";
import { buildReceiptCommit, type WireDocument } from "./receipt-record.js";

const originalFetch = globalThis.fetch;
const originalChrome = globalThis.chrome;
afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.chrome = originalChrome;
});
// Firestore readback returns normalized UTC timestamps with trailing fractional
// zeros removed, unlike the `.000Z` text produced by Date#toISOString.
function normalizeServerTimestamps(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeServerTimestamps);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).length === 1 &&
      typeof record.timestampValue === "string"
    ) {
      const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(
        record.timestampValue,
      );
      if (!match) return record;
      const fraction = (match[2] || "").replace(/0+$/, "");
      return {
        ...record,
        timestampValue: `${match[1]}${fraction ? `.${fraction}` : ""}Z`,
      };
    }
    return Object.fromEntries(
      Object.entries(record).map(([key, entry]) => [
        key,
        normalizeServerTimestamps(entry),
      ]),
    );
  }
  return value;
}
function harness(attachment = false, bankStatement = false) {
  const config = {
    nativeProtocolVersion: 2,
    extensionBuildId: "a".repeat(64),
  } as StaticBridgeConfig;
  const session = new BridgeSession(config);
  session.configure(
    {
      businessId: "1234567-8",
      capabilities: [
        "receipts.read",
        "receipts.write",
        "receipts.attachments.write",
        "bank-statements.write",
      ],
      extensionBuildId: config.extensionBuildId,
      maxFileBytes: 25 * 1024 * 1024,
      maxDownloadBytes: 1024,
    },
    2,
    "0.1.2",
  );
  const bytes = new TextEncoder().encode("%PDF-offline synthetic transfer");
  const intent = receiptIntent();
  intent.file.size = bytes.length;
  intent.file.sha256 = createHash("sha256").update(bytes).digest("hex");
  intent.file.md5 = createHash("md5").update(bytes).digest("base64");
  const snapshot = receiptSnapshot();
  if (attachment) {
    const base = buildReceiptCommit(intent, snapshot, {
      receipt: "existing-1",
      original: "AAAAAAAAAAAAAAAAAAAA",
      folder: "folder-1",
      history: "old-history",
    });
    snapshot.rawRecord = {
      ...base.expected,
      updateTime: "2026-09-12T09:00:00Z",
    };
    snapshot.record = {
      id: "existing-1",
      fields: Object.fromEntries(
        Object.entries(base.expected.fields).map(([key, value]) => [
          key,
          decodeFirestoreValue(value),
        ]),
      ),
    };
    snapshot.category = bankStatement ? "bank" : "purchase";
    if (bankStatement) {
      snapshot.rawRecord.fields.maksutapa = { integerValue: "47" };
      snapshot.rawRecord.fields.p = { integerValue: "260701" };
      snapshot.record.fields.maksutapa = 47;
      snapshot.record.fields.p = 260701;
      intent.statementMonth = "2026-07";
      intent.file.fileName = "additional.pdf";
    }
    intent.recordId = "existing-1";
    intent.date = null;
    intent.amount = null;
    intent.paymentSource = null;
    intent.note = null;
    intent.allowExistingAttachments = true;
  }

  const auth = {
    uid: "user-1",
    token: `x.${btoa(JSON.stringify({ sub: "user-1", clientid: "customer-1", asiakasavain: "key-1", exp: Date.now() / 1000 + 3600 }))}.secret`,
    appCheckToken: null,
    mainScript: "main.js",
  };
  const storage: Record<string, unknown> = {};
  const documents = new Map<string, WireDocument>();
  const calls: { url: string; init: RequestInit }[] = [];
  let snapshots = 0;
  const controls = {
    failUpload: false,
    loseCommit: false,
    wrongReadback: false,
    wrongHistory: false,
    missingReceipt: false,
    commitRejected: false,
    historyIntegerMismatch: false,
    changeAfterUpload: false,
    failJournal: false,
    failRemove: false,
    holdUpload: false,
    release: (() => {}) as () => void,
  };
  globalThis.chrome = {
    scripting: {
      executeScript: async () => [
        { documentId: "doc-1", result: "https://lemonaid.lemontree.fi" },
      ],
    },
    storage: {
      local: {
        get: async () => structuredClone(storage),
        set: async (data: Record<string, unknown>) => {
          if (controls.failJournal) throw new Error("Journal unavailable");
          Object.assign(storage, structuredClone(data));
        },
        remove: async (key: string) => {
          if (controls.failRemove)
            throw new Error("SECRET cleanup token=session");
          delete storage[key];
        },
      },
    },
  } as unknown as typeof chrome;
  const tabs = {
    receiptTab: () => 7,
    requestAuth: async (tab: number, document: string) => {
      expect(tab).toBe(7);
      expect(document).toBe("doc-1");
      return auth;
    },
  } as unknown as TabRegistry;
  const api = {
    receiptSaveSnapshot: async () => {
      snapshots++;
      const copy = structuredClone(snapshot);
      if (
        controls.changeAfterUpload &&
        calls.some((call) => call.url.includes("firebasestorage"))
      )
        copy.records = [{ id: "concurrent", fields: { sum: 1.23 } }];
      return copy;
    },
  } as unknown as LemonaidApi;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init: RequestInit = {},
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push({ url, init });
    expect(init.redirect).toBe("error");
    expect(init.credentials).toBe("omit");
    if (url.includes("firebasestorage")) {
      expect(storage.receiptSaveOperation).toBeDefined();
      expect(init.body).toBeInstanceOf(Blob);
      const body = await (init.body as Blob).text();
      expect(body).toContain(new TextDecoder().decode(bytes));
      if (controls.holdUpload)
        await new Promise<void>((resolve, reject) => {
          controls.release = resolve;
          init.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        });
      if (controls.failUpload) throw new Error("network failed");
      return Response.json({
        name: new URL(url).searchParams.get("name"),
        bucket: "eu-lemonaid.appspot.com",
        size: String(bytes.length),
        md5Hash: intent.file.md5,
        downloadTokens: "SECRET-DO-NOT-OUTPUT",
      });
    }
    if (url.endsWith(":commit")) {
      if (controls.commitRejected) return new Response("", { status: 409 });
      const { writes } = JSON.parse(init.body as string) as {
        writes: { update: WireDocument }[];
      };
      for (const write of writes)
        documents.set(
          write.update.name,
          normalizeServerTimestamps({
            ...write.update,
            updateTime: "2026-09-12T10:00:00Z",
          }) as WireDocument,
        );
      if (controls.loseCommit) throw new Error("lost response");
      return Response.json({
        commitTime: "2026-09-12T10:00:00Z",
        writeResults: writes.map(() => ({
          updateTime: "2026-09-12T10:00:00Z",
        })),
      });
    }
    const name = url.split("/v1/")[1]!;
    // The portal forbids reading kuitit-realtimedb folder mappings. Any such
    // request is a contract violation, never a readback the bridge depends on.
    if (name.includes("/avaimet/")) return new Response("", { status: 403 });
    if (
      controls.missingReceipt &&
      name.includes("/kuitit/") &&
      !name.includes("/historia/")
    )
      return new Response("", { status: 404 });
    const document = structuredClone(documents.get(name));
    if (!document) return new Response("", { status: 404 });
    if (controls.wrongHistory && name.includes("/historia/"))
      document.fields.selite = { stringValue: "different-history" };
    if (controls.historyIntegerMismatch && name.includes("/historia/"))
      document.fields.paivitykset = {
        mapValue: {
          fields: {
            audit: {
              arrayValue: { values: [{ integerValue: "9007199254740993" }] },
            },
          },
        },
      };
    if (controls.wrongReadback) document.fields.sum = { integerValue: "99" };
    return Response.json(document);
  }) as typeof fetch;
  let service = new ReceiptService(session, tabs, api);
  const run = (
    value = intent,
    data?: Uint8Array,
  ): Promise<Record<string, unknown>> =>
    service.run(
      bankStatement
        ? value.confirmed
          ? "bank-statements.append"
          : "bank-statements.append.preview"
        : attachment
          ? "receipts.attach"
          : "receipts.create",
      value as unknown as Record<string, unknown>,
      data,
    ) as Promise<Record<string, unknown>>;
  const confirm = async () => {
    const preview = await run();
    return {
      ...intent,
      confirmed: true,
      authorization: bankStatement ? null : (preview.authorization as string),
    };
  };
  return {
    intent,
    bytes,
    snapshot,
    session,
    controls,
    calls,
    storage,
    documents,
    run,
    confirm,
    get snapshots() {
      return snapshots;
    },
    clear: () => service.clear(),
    restart: () => {
      service = new ReceiptService(session, tabs, api);
    },
  };
}

describe("request-based receipt saving without DOM", () => {
  test("preview sends no PDF or write; authorized success requires exact receipt/history readbacks from the atomic batch", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    expect(h.calls).toHaveLength(0);
    expect(h.storage).toEqual({});
    const result = await h.run(confirmed, h.bytes);
    expect(result.saved).toBe(true);
    expect(result.originalUploaded).toBe(true);
    expect(result.receiptCommitted).toBe(true);
    expect(result.processingVerified).toBe(false);
    expect(h.calls.filter((call) => call.init.method === "POST")).toHaveLength(
      2,
    );
    // Only the exact receipt and its unique history are read back.
    expect(h.calls.filter((call) => call.init.method !== "POST")).toHaveLength(
      2,
    );
    expect(
      h.calls.filter((call) => call.url.includes("/avaimet/")),
    ).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(JSON.stringify(result)).not.toContain(".secret");
    expect(h.storage).toEqual({});
    await expect(h.run(confirmed, h.bytes)).rejects.toThrow("Preview expired");
  });
  test("hash mismatch and journal persistence failure prevent every consequential request", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    await expect(
      h.run(confirmed, new Uint8Array(h.bytes.length)),
    ).rejects.toThrow("bytes changed");
    const next = await h.confirm();
    h.controls.failJournal = true;
    const failed = await h.run(next, h.bytes);
    expect(failed.saved).toBe(false);
    expect(h.calls).toHaveLength(0);
  });
  test("post-upload inventory race refuses commit and retains fence across restart", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.changeAfterUpload = true;
    const result = await h.run(confirmed, h.bytes);
    expect(result.saved).toBe(false);
    expect(result.originalUploaded).toBe(true);
    expect(h.calls).toHaveLength(1);
    h.restart();
    const blocked = await h.run();
    expect(blocked.saved).toBe(false);
    expect(h.calls).toHaveLength(1);
  });
  test("lost commit acknowledgement is unknown then reconciled read-only without resubmission", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.loseCommit = true;
    const unknown = await h.run(confirmed, h.bytes);
    expect(unknown.saved).toBeNull();
    expect(unknown.receiptCommitted).toBeNull();
    h.restart();
    const reconciled = await h.run();
    expect(reconciled.saved).toBe(true);
    expect(h.calls.filter((call) => call.url.endsWith(":commit"))).toHaveLength(
      1,
    );
    expect(
      h.calls.filter((call) => call.url.includes("firebasestorage")),
    ).toHaveLength(1);
  });
  test("committed save accepts server-normalized timestamp readback", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    const result = await h.run(confirmed, h.bytes);
    expect(result.saved).toBe(true);
    expect(h.storage).toEqual({});
    const timestamps = [...h.documents.values()]
      .flatMap((document) => Object.values(document.fields))
      .filter(
        (value): value is { timestampValue: string } =>
          !!value &&
          typeof value === "object" &&
          typeof value.timestampValue === "string",
      );
    expect(timestamps.length).toBeGreaterThan(0);
    for (const value of timestamps)
      expect(value.timestampValue).not.toMatch(/\.0+Z$/);
  });
  test("persisted-journal read-only reconciliation accepts server-normalized timestamps", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.loseCommit = true;
    const unknown = await h.run(confirmed, h.bytes);
    expect(unknown.saved).toBeNull();
    expect(h.storage.receiptSaveOperation).toBeDefined();
    h.restart();
    const reconciled = await h.run();
    expect(reconciled.saved).toBe(true);
    expect(reconciled.next).toContain("Reconciled a previous save by readback");
    expect(h.storage).toEqual({});
    expect(h.calls.filter((call) => call.url.endsWith(":commit"))).toHaveLength(
      1,
    );
    expect(
      h.calls.filter((call) => call.url.includes("firebasestorage")),
    ).toHaveLength(1);
  });
  test("acknowledged commit plus wrong readback never claims saved and retains fence", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.wrongReadback = true;
    const result = await h.run(confirmed, h.bytes);
    expect(result.saved).toBeNull();
    expect(result.receiptCommitted).toBe(true);
    expect(h.storage.receiptSaveOperation).toBeDefined();
  });
  test("acknowledged commit reconciles read-only from receipt/history without resubmitting", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.wrongReadback = true;
    const result = await h.run(confirmed, h.bytes);
    expect(result.saved).toBeNull();
    expect(result.receiptCommitted).toBe(true);
    const uploads = h.calls.filter((call) =>
      call.url.includes("firebasestorage"),
    ).length;
    const commits = h.calls.filter((call) =>
      call.url.endsWith(":commit"),
    ).length;
    h.controls.wrongReadback = false;
    h.restart();
    const reconciled = await h.run();
    expect(reconciled.saved).toBe(true);
    expect(reconciled.next).toContain("Reconciled a previous save by readback");
    expect(h.storage).toEqual({});
    expect(
      h.calls.filter((call) => call.url.includes("firebasestorage")),
    ).toHaveLength(uploads);
    expect(h.calls.filter((call) => call.url.endsWith(":commit"))).toHaveLength(
      commits,
    );
  });
  test("missing receipt readback refuses a saved claim without clearing the fence", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.missingReceipt = true;
    const result = await h.run(confirmed, h.bytes);
    expect(result.saved).toBeNull();
    expect(result.receiptCommitted).toBe(true);
    expect(h.storage.receiptSaveOperation).toBeDefined();
    h.restart();
    const retry = await h.run();
    expect(retry.saved).toBeNull();
    expect(h.calls.filter((call) => call.url.endsWith(":commit"))).toHaveLength(
      1,
    );
    expect(
      h.calls.filter((call) => call.url.includes("firebasestorage")),
    ).toHaveLength(1);
  });
  test("mismatched unique history readback refuses a saved claim and retains the fence", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.wrongHistory = true;
    const result = await h.run(confirmed, h.bytes);
    expect(result.saved).toBeNull();
    expect(result.receiptCommitted).toBe(true);
    expect(h.storage.receiptSaveOperation).toBeDefined();
    h.restart();
    const retry = await h.run();
    expect(retry.saved).toBeNull();
    expect(h.calls.filter((call) => call.url.endsWith(":commit"))).toHaveLength(
      1,
    );
  });
  test("disconnect aborts stalled transfer and a new service cannot start another upload", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.holdUpload = true;
    const pending = h.run(confirmed, h.bytes);
    while (!h.calls.length)
      await new Promise((resolve) => setTimeout(resolve, 1));
    await expect(h.run()).rejects.toThrow("unresolved");
    h.clear();
    const result = await pending;
    expect(result.saved).toBe(false);
    expect(result.originalUploaded).toBeNull();
    h.restart();
    await h.run();
    h.controls.release();
    expect(h.calls).toHaveLength(1);
  });
  test("upload failure does not retry, commit or disclose credentials", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.failUpload = true;
    const result = await h.run(confirmed, h.bytes);
    expect(result.saved).toBe(false);
    expect(h.calls).toHaveLength(1);
    expect(result.originalUploaded).toBeNull();
  });
  test("capability revocation before confirmation sends nothing", async () => {
    const h = harness();
    const confirmed = await h.confirm();
    h.session.clear();
    await expect(h.run(confirmed, h.bytes)).rejects.toThrow();
    expect(h.calls).toHaveLength(0);
  });
});

test("bank statement duplicate refusal preserves the actionable filename without uploading", async () => {
  const h = harness(true, true);
  const originals = h.snapshot.record!.fields.alkuperaiset as Record<
    string,
    { nimi: string }
  >;
  h.intent.file.fileName = Object.values(originals)[0]!.nimi;
  await expect(h.run()).rejects.toThrow(
    `already has an attachment named ${h.intent.file.fileName}`,
  );
  expect(h.calls).toHaveLength(0);
});

test("a target outside the verified save layout refuses before upload", async () => {
  const h = harness(true, true);
  h.snapshot.rawRecord!.name =
    "projects/eu-lemonaid/databases/(default)/documents/customers/key-1/tositteet/existing-1";
  await expect(h.run()).rejects.toThrow("storage path is not supported");
  expect(h.calls).toHaveLength(0);
});

test("bank statement append previews without transfer then uploads and atomically saves additively", async () => {
  const h = harness(true, true);
  const original = structuredClone(h.snapshot.rawRecord!);
  const preview = await h.run();
  expect(preview).not.toHaveProperty("saved");
  const confirmed = { ...h.intent, confirmed: true };
  expect(h.calls).toHaveLength(0);
  const result = await h.run(confirmed, h.bytes);
  expect(result).toMatchObject({
    saved: true,
    originalUploaded: true,
    receiptCommitted: true,
    recordId: "existing-1",
  });
  expect(
    h.calls.filter((call) => call.url.includes("firebasestorage")),
  ).toHaveLength(1);
  expect(h.calls.filter((call) => call.url.endsWith(":commit"))).toHaveLength(
    1,
  );
  const saved = [...h.documents.values()].find((value) =>
    value.name.endsWith("/kuitit/existing-1"),
  )!;
  for (const key of ["sum", "selite", "maksutapa", "kuvakansio"])
    expect(saved.fields[key]).toEqual(original.fields[key]);
  expect(
    Object.keys(
      (saved.fields.alkuperaiset!.mapValue as { fields: object }).fields,
    ),
  ).toHaveLength(2);
});

test("attachment saves only additive originals/pages with exact version and existing notes preserved", async () => {
  const h = harness(true);
  const original = structuredClone(h.snapshot.rawRecord!);
  const confirmed = await h.confirm();
  const result = await h.run(confirmed, h.bytes);
  expect(result.saved).toBe(true);
  const commit = h.calls.find((call) => call.url.endsWith(":commit"))!;
  const body = JSON.parse(commit.init.body as string) as {
    writes: {
      update: WireDocument;
      currentDocument: unknown;
      updateMask?: { fieldPaths: string[] };
    }[];
  };
  expect(body.writes).toHaveLength(3);
  expect(body.writes[0]!.currentDocument).toEqual({
    updateTime: original.updateTime,
  });
  expect(body.writes[0]!.updateMask!.fieldPaths).not.toContain("selite");
  for (const key of [
    "selite",
    "sum",
    "summa",
    "type",
    "maksutapa",
    "pvm",
    "localPvm",
    "haku",
  ])
    expect(body.writes[0]!.update.fields[key]).toEqual(original.fields[key]);
  expect(h.calls.filter((call) => call.init.method !== "POST")).toHaveLength(2);
});

test.each(["x", "m", "w", "b", "maksutiedot"])(
  "workflow transition %s refuses attachment before upload",
  async (key) => {
    const h = harness(true);
    h.snapshot.record!.fields[key] = true;
    await expect(h.run()).rejects.toThrow("workflow transition");
    expect(h.calls).toHaveLength(0);
  },
);

test("definite commit rejection is not saved and never resubmitted", async () => {
  const h = harness(true);
  const confirmed = await h.confirm();
  h.controls.commitRejected = true;
  const result = await h.run(confirmed, h.bytes);
  expect(result.saved).toBe(false);
  expect(result.receiptCommitted).toBe(false);
  expect(result.originalUploaded).toBe(true);
  h.restart();
  const blocked = await h.run();
  expect(blocked.saved).toBe(false);
  expect(h.calls.filter((call) => call.url.endsWith(":commit"))).toHaveLength(
    1,
  );
});

test("malformed journal fails closed without disclosing its contents", async () => {
  const h = harness();
  h.storage.receiptSaveOperation = { id: "SECRET/session?token=secret" };
  await expect(h.run()).rejects.toThrow("journal is malformed");
  expect(h.calls).toHaveLength(0);
});

test("arbitrary transport diagnostics are not emitted", async () => {
  const h = harness();
  const confirmed = await h.confirm();
  globalThis.fetch = (() =>
    Promise.reject(
      new Error("SECRET/session?token=secret PDF bytes Authorization"),
    )) as unknown as typeof fetch;
  const result = await h.run(confirmed, h.bytes);
  expect(result.saved).toBe(false);
  expect(JSON.stringify(result)).not.toContain("SECRET");
});

test("adjacent int64 difference in nested history refuses saved claim", async () => {
  const h = harness(true);
  h.snapshot.rawRecord!.fields.paivitykset = {
    mapValue: {
      fields: {
        audit: {
          arrayValue: { values: [{ integerValue: "9007199254740992" }] },
        },
      },
    },
  };
  const confirmed = await h.confirm();
  h.controls.historyIntegerMismatch = true;
  const result = await h.run(confirmed, h.bytes);
  expect(result.saved).toBeNull();
  expect(result.receiptCommitted).toBe(true);
  expect(h.storage.receiptSaveOperation).toBeDefined();
});

test.each([
  "original",
  "folder",
  "receipt",
  "history",
  "sha256",
  "binding-file",
  "binding-amount",
  "phase",
  "outcome",
  "page-association",
])(
  "reconciliation refuses changed journal %s without clearing fence",
  async (change) => {
    const h = harness();
    const confirmed = await h.confirm();
    h.controls.loseCommit = true;
    await h.run(confirmed, h.bytes);
    const journal = h.storage.receiptSaveOperation as {
      ids: Record<string, string>;
      sha256: string;
      binding: string;
      phase: string;
      receiptCommitted: boolean | null;
      plan: { expected: WireDocument };
    };
    if (["original", "folder", "receipt", "history"].includes(change))
      journal.ids[change] = "different-valid-id";
    else if (change === "sha256") journal.sha256 = "b".repeat(64);
    else if (change.startsWith("binding-")) {
      const binding = JSON.parse(journal.binding) as {
        intent: { amount: string; file: { sha256: string } };
      };
      if (change === "binding-file")
        binding.intent.file.sha256 = "b".repeat(64);
      else binding.intent.amount = "9.99";
      const { canonical } = await import("./receipt-policy.js");
      journal.binding = canonical(binding);
    } else if (change === "phase") journal.phase = "uploaded";
    else if (change === "outcome") journal.receiptCommitted = true;
    else journal.plan.expected.fields.kuvat = { mapValue: { fields: {} } };
    const callCount = h.calls.length;
    h.restart();
    await expect(h.run()).rejects.toThrow("journal is malformed");
    expect(h.storage.receiptSaveOperation).toBeDefined();
    expect(h.calls).toHaveLength(callCount);
  },
);

test("journal cleanup errors after verification are sanitized and retain fence", async () => {
  const h = harness();
  const confirmed = await h.confirm();
  h.controls.failRemove = true;
  const result = await h.run(confirmed, h.bytes);
  expect(result.saved).toBeNull();
  expect(result.receiptCommitted).toBe(true);
  expect(JSON.stringify(result)).not.toContain("SECRET");
  expect(h.storage.receiptSaveOperation).toBeDefined();
  h.restart();
  const retry = await h.run();
  expect(retry.saved).toBeNull();
  expect(JSON.stringify(retry)).not.toContain("SECRET");
  expect(h.calls.filter((call) => call.url.endsWith(":commit"))).toHaveLength(
    1,
  );
});
