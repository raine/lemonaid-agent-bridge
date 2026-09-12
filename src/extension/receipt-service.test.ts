import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ReceiptService } from "./receipt-service.js";
import {
  receiptDomInMainWorld,
  type ReceiptDomRequest,
  type ReceiptDomSnapshot,
} from "./receipt-dom.js";
import { receiptObserverInMainWorld } from "./receipt-observer.js";
import type { ReceiptIntent, ReceiptSnapshot } from "./receipt-policy.js";
import type { BridgeSession } from "./session.js";
import type { TabRegistry } from "./tab-registry.js";
import type { LemonaidApi } from "./lemonaid-api.js";

const originalChrome = globalThis.chrome;
const originalNow = Date.now;
afterEach(() => {
  globalThis.chrome = originalChrome;
  Date.now = originalNow;
});

function harness(attachment = false) {
  const bytes = new TextEncoder().encode(
    "%PDF-1.4 synthetic structural fixture",
  );
  const today = new Date().toISOString().slice(0, 10);
  const intent: ReceiptIntent = {
    date: attachment ? null : today,
    amount: attachment ? null : "1,23",
    paymentSource: attachment ? null : "company",
    note: attachment ? null : "purchase note",
    recordId: attachment ? "receipt-1" : null,
    confirmed: false,
    authorization: null,
    allowDuplicate: false,
    allowExistingAttachments: attachment,
    file: {
      fileName: "synthetic.pdf",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      md5: createHash("md5").update(bytes).digest("base64"),
    },
  };
  const snapshot: ReceiptSnapshot = {
    company: {
      businessId: "1234567-8",
      customerId: "customer-1",
      customerKey: "key-1",
      companyName: "Example Oy",
    },
    ...(attachment
      ? {
          category: "purchase-invoice",
          record: {
            id: "receipt-1",
            fields: {
              localPvm: { year: 2026, month: 9, day: 12 },
              sum: 1.23,
              maksutapa: 1,
              selite: "preserve note",
              kuvakansio: "folder-1",
              alkuperaiset: { old: { avain: "old" } },
              kuvat: {
                oldPage: { alkuperaisenAvain: "old", poistettu: false },
              },
            },
          },
        }
      : { complete: true, queriedMonths: 1, records: [] }),
  };
  const events: string[] = [];
  const authPins: { tabId: number; documentId: string }[] = [];
  let path = "/tositteet/osto";
  let documentId = "initial-document";
  let generation = 0;
  let uploaded = false;
  let filled = false;
  let snapshotCalls = 0;
  let onSnapshot: ((call: number) => Promise<void> | void) | null = null;
  let onUpload: (() => void) | null = null;
  let visibleCompany = true;
  let complete = true;
  let parseError = false;
  let redirect = false;
  let targetChanged = false;
  let wrongDocument = false;
  let clock = originalNow();
  const state = (): ReceiptDomSnapshot => ({
    path,
    companyName: "Example Oy",
    errors: parseError,
    fileInputs: 1,
    editable: true,
    fields: attachment
      ? [
          { control: "tositteenPvm", value: "12.09.2026", disabled: false },
          { control: "summa", value: "1,23", disabled: false },
          { control: "lisatiedot", value: "preserve note", disabled: false },
        ]
      : filled
        ? [
            {
              control: "pvm",
              value: `${today.slice(8, 10)}.${today.slice(5, 7)}.${today.slice(0, 4)}`,
              disabled: false,
            },
            { control: "summa", value: "1,23", disabled: false },
            { control: "lisatiedot", value: "purchase note", disabled: false },
          ]
        : [],
    choices:
      attachment || filled
        ? [{ text: "Yrityksen tililtä", selected: true }]
        : [],
    previews: [
      ...(attachment && path.includes("muokkaus")
        ? [{ source: "blob:old", loaded: true, pages: "1 / 2" }]
        : []),
      ...(uploaded && !parseError
        ? [{ source: "blob:new", loaded: true, pages: "1 / 2" }]
        : []),
    ],
  });
  globalThis.chrome = {
    scripting: {
      executeScript: async (request: {
        func: unknown;
        args?: unknown[];
        target: { tabId: number; documentIds?: string[] };
      }) => {
        if (
          request.target.documentIds &&
          request.target.documentIds[0] !== documentId
        )
          throw new Error("Document mismatch");
        if (request.func === receiptDomInMainWorld) {
          const args = request.args![0] as ReceiptDomRequest;
          events.push(args.command);
          if (!visibleCompany) throw new Error("Visible company mismatch");
          if (args.path !== path) throw new Error("Exact route mismatch");
          if (args.command === "edit")
            path = `/tositteet/muokkaus/${intent.recordId}`;
          if (args.command === "upload") {
            uploaded = true;
            if (!attachment) path = "/tositteet/osto/luo";
            onUpload?.();
          }
          if (args.command === "fields") filled = true;
          return [{ documentId, result: state() }];
        }
        if (request.func === receiptObserverInMainWorld) {
          events.push(`observer:${String(request.args![0])}`);
          return [
            {
              documentId,
              result: {
                complete: uploaded && complete,
                error: null,
                objectName: uploaded ? "customer-1/folder-1/new.pdf" : null,
              },
            },
          ];
        }
        if (wrongDocument && uploaded) documentId = "unexpected-document";
        return [
          {
            documentId,
            result: { path, origin: "https://lemonaid.lemontree.fi" },
          },
        ];
      },
    },
    tabs: {
      update: async () => {
        events.push("navigate");
        documentId = `prepared-document-${++generation}`;
        path =
          attachment && !redirect
            ? `/tositteet/osto/${intent.recordId}`
            : "/tositteet/osto";
        if (redirect) clock += 31_000;
      },
    },
  } as unknown as typeof chrome;
  const config = { businessId: "1234567-8" };
  const session = {
    optionalConfig: config,
    requireCapabilities: (...caps: string[]) => {
      events.push(`capabilities:${caps.join(",")}`);
    },
  } as unknown as BridgeSession;
  const tabs = {
    receiptTab: () => 1,
    requestAuth: async (tabId: number, doc: string) => {
      authPins.push({ tabId, documentId: doc });
      return {};
    },
  } as unknown as TabRegistry;
  const api = {
    receiptPreparationSnapshot: async () => {
      snapshotCalls++;
      await onSnapshot?.(snapshotCalls);
      const value = structuredClone(snapshot);
      if (targetChanged && snapshotCalls >= 4 && value.record)
        value.record.fields.selite = "concurrent remote edit";
      return value;
    },
  } as unknown as LemonaidApi;
  Date.now = () => clock;
  const service = new ReceiptService(session, tabs, api);
  const action = attachment
    ? "receipts.attachment.prepare"
    : "receipts.prepare";
  return {
    service,
    intent,
    bytes,
    events,
    authPins,
    snapshot,
    set onSnapshot(value: typeof onSnapshot) {
      onSnapshot = value;
    },
    set onUpload(value: typeof onUpload) {
      onUpload = value;
    },
    set visibleCompany(value: boolean) {
      visibleCompany = value;
    },
    set complete(value: boolean) {
      complete = value;
    },
    set parseError(value: boolean) {
      parseError = value;
    },
    set redirect(value: boolean) {
      redirect = value;
    },
    set targetChanged(value: boolean) {
      targetChanged = value;
    },
    set wrongDocument(value: boolean) {
      wrongDocument = value;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    preview: () => service.run(action, { ...intent }),
    prepare: (authorization: string, changes: Partial<ReceiptIntent> = {}) =>
      service.run(
        action,
        { ...intent, confirmed: true, authorization, ...changes },
        bytes,
      ),
  };
}
async function authorize(h: ReturnType<typeof harness>): Promise<string> {
  const preview = (await h.preview()) as { authorization: string };
  return preview.authorization;
}

describe("offline extension receipt workflow", () => {
  test.each([false, true])(
    "previews without navigation, upload, edit, or field changes (attachment=%s)",
    async (attachment) => {
      const h = harness(attachment);
      const preview = (await h.preview()) as {
        dryRun: boolean;
        saved: boolean;
        authorization: string;
      };
      expect(preview.dryRun).toBe(true);
      expect(preview.saved).toBe(false);
      expect(preview.authorization).toBeTruthy();
      expect(
        h.events.filter((event) => !event.startsWith("capabilities:")),
      ).toEqual(["inspect"]);
      expect(h.authPins).toEqual([
        { tabId: 1, documentId: "initial-document" },
      ]);
    },
  );
  test.each([false, true])(
    "prepares through one visible upload with pinned auth and no save (attachment=%s)",
    async (attachment) => {
      const h = harness(attachment);
      const token = await authorize(h);
      const result = (await h.prepare(token)) as {
        prepared: boolean;
        saved: boolean;
      };
      expect(result.prepared).toBe(true);
      expect(result.saved).toBe(false);
      expect(h.events.filter((event) => event === "upload")).toHaveLength(1);
      expect(h.events.filter((event) => event === "fields")).toHaveLength(
        attachment ? 0 : 1,
      );
      expect(h.events).not.toContain("save");
      expect(
        h.authPins
          .slice(2)
          .every(
            (pin) =>
              pin.tabId === 1 && pin.documentId === "prepared-document-1",
          ),
      ).toBe(true);
      expect(h.events.at(-1)).toBe("observer:stop");
      await expect(h.preview()).rejects.toThrow("unresolved");
    },
  );
  test("rejects an edited local file and company-menu mismatch before any upload", async () => {
    const h = harness();
    const token = await authorize(h);
    await expect(
      h.prepare(token, { file: { ...h.intent.file, sha256: "b".repeat(64) } }),
    ).rejects.toThrow("changed");
    h.visibleCompany = false;
    await expect(h.preview()).rejects.toThrow("company");
    expect(h.events).not.toContain("navigate");
    expect(h.events).not.toContain("upload");
  });
  test("blocks overlap and fences delayed work after disconnect", async () => {
    const h = harness();
    let release: (() => void) | undefined;
    h.onSnapshot = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    const pending = h.preview();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.service.busy).toBe(true);
    await expect(h.preview()).rejects.toThrow("unresolved");
    h.service.clear();
    release!();
    await expect(pending).rejects.toThrow("lifetime");
    expect(h.events).not.toContain("upload");
    expect(h.events).not.toContain("navigate");
  });
  test("does not perform late mutations after authorization recheck stalls", async () => {
    const h = harness();
    const token = await authorize(h);
    h.onSnapshot = (call) => {
      if (call === 3) h.advance(100_000);
    };
    await expect(h.prepare(token)).rejects.toThrow("lifetime");
    expect(h.events).not.toContain("upload");
    expect(h.events).not.toContain("fields");
  });
  test("returns no success for stalled upload and does not retry", async () => {
    const h = harness();
    const token = await authorize(h);
    h.complete = false;
    h.onUpload = () => h.advance(100_000);
    await expect(h.prepare(token)).rejects.toThrow(
      "Upload may have reached storage",
    );
    expect(h.events.filter((event) => event === "upload")).toHaveLength(1);
    expect(h.events).not.toContain("fields");
    expect(h.events.at(-1)).toBe("observer:stop");
  });
  test("rejects silent target redirects without clicking another record or uploading", async () => {
    const h = harness(true);
    const token = await authorize(h);
    h.redirect = true;
    await expect(h.prepare(token)).rejects.toThrow("Exact receipt route");
    expect(h.events).not.toContain("edit");
    expect(h.events).not.toContain("upload");
  });
  test("rejects document replacement and concurrent remote edits after upload", async () => {
    for (const cause of ["wrongDocument", "targetChanged"] as const) {
      const h = harness(true);
      const token = await authorize(h);
      h[cause] = true;
      await expect(h.prepare(token)).rejects.toThrow(
        "Upload may have reached storage",
      );
      expect(h.events.filter((event) => event === "upload")).toHaveLength(1);
    }
  });
});
