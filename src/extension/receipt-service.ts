import type { ReceiptDomSnapshot } from "./receipt-dom.js";
import { receiptDomInMainWorld } from "./receipt-dom.js";
import {
  receiptObserverInMainWorld,
  type UploadWatch,
} from "./receipt-observer.js";
import {
  assessReceipt,
  canonical,
  minorUnits,
  ReceiptAuthorizations,
  receiptSideEffects,
  validateReceiptIntent,
  type ReceiptIntent,
  type ReceiptSnapshot,
} from "./receipt-policy.js";
import type { LemonaidApi } from "./lemonaid-api.js";
import type { BridgeSession } from "./session.js";
import type { TabRegistry } from "./tab-registry.js";

interface Pin {
  tabId: number;
  documentId: string;
  path: string;
}
const delay = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 250));

export function verifyAttachmentFields(
  dom: ReceiptDomSnapshot,
  snapshot: ReceiptSnapshot,
): void {
  const fields = snapshot.record!.fields;
  const date = fields.localPvm as
    | { year?: number; month?: number; day?: number }
    | undefined;
  const expectedDate =
    date &&
    `${String(date.day).padStart(2, "0")}.${String(date.month).padStart(2, "0")}.${date.year}`;
  const get = (control: string): string | undefined =>
    dom.fields.find((field) => field.control === control)?.value;
  const money = get("summa")?.replace(/\s/g, "").replace(",", ".");
  if (
    !expectedDate ||
    get("tositteenPvm") !== expectedDate ||
    !money ||
    Number(money) !== (fields.sum ?? fields.summa) ||
    get("lisatiedot") !== (fields.selite || "") ||
    dom.errors
  )
    throw new Error(
      "Visible attachment fields do not match the exact authorized transaction, or the form is invalid.",
    );
  const source =
    fields.maksutapa === 1
      ? "Yrityksen tililtä"
      : fields.maksutapa === 2
        ? "Omalla rahalla"
        : null;
  if (
    source &&
    dom.choices.length &&
    (dom.choices.filter((card) => card.selected).length !== 1 ||
      !dom.choices.some((card) => card.selected && card.text === source))
  )
    throw new Error(
      "Visible payment source differs from the authorized transaction.",
    );
  const vat = dom.fields.find((field) => field.control === "alvVahennysoikeus");
  if (
    vat &&
    Number(vat.value.replace(/[%\s]/g, "").replace(",", ".")) !==
      fields.alvVahennysoikeus
  )
    throw new Error(
      "Visible VAT details differ from the authorized transaction.",
    );
}
export function verifyPreparedDom(
  intent: ReceiptIntent,
  before: ReceiptDomSnapshot,
  after: ReceiptDomSnapshot,
): void {
  if (
    after.errors ||
    before.companyName !== after.companyName ||
    after.path !==
      (intent.recordId
        ? `/tositteet/muokkaus/${intent.recordId}`
        : "/tositteet/osto/luo")
  )
    throw new Error(
      "Prepared form has errors or lost company/target identity.",
    );
  const oldSources = new Set(before.previews.map((preview) => preview.source));
  if (
    !before.previews.every((preview) =>
      after.previews.some((next) => canonical(next) === canonical(preview)),
    ) ||
    after.previews.filter(
      (preview) => !oldSources.has(preview.source) && preview.loaded,
    ).length !== 1 ||
    after.previews.length !== before.previews.length + 1
  )
    throw new Error(
      "Expected one new loaded PDF original preview with existing previews preserved.",
    );
  if (intent.recordId) {
    if (
      canonical(before.fields) !== canonical(after.fields) ||
      canonical(before.choices) !== canonical(after.choices)
    )
      throw new Error(
        "Attachment preparation changed existing details or category controls.",
      );
  } else {
    const get = (control: string): string | undefined =>
      after.fields.find((field) => field.control === control && !field.disabled)
        ?.value;
    const date = intent.date!;
    if (
      get("pvm") !==
        `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}` ||
      minorUnits(get("summa")) !== minorUnits(intent.amount) ||
      get("lisatiedot") !== (intent.note || "") ||
      after.choices.filter((card) => card.selected).length !== 1 ||
      !after.choices.some(
        (card) =>
          card.selected &&
          card.text ===
            (intent.paymentSource === "company"
              ? "Yrityksen tililtä"
              : "Omalla rahalla"),
      )
    )
      throw new Error(
        "Requested purchase fields or payment source failed readback.",
      );
  }
}

export class ReceiptService {
  private readonly authorizations = new ReceiptAuthorizations();
  private active = false;
  private cancelled = false;
  private activeConfig: BridgeSession["optionalConfig"] = null;
  private unresolvedDocument: string | null = null;
  constructor(
    private readonly session: BridgeSession,
    private readonly tabs: TabRegistry,
    private readonly api: LemonaidApi,
  ) {}
  get busy(): boolean {
    return this.active;
  }
  clear(): void {
    this.authorizations.clear();
    this.cancelled = true;
  }
  private check(deadline: number): void {
    if (
      this.cancelled ||
      !this.session.optionalConfig ||
      this.activeConfig !== this.session.optionalConfig ||
      Date.now() >= deadline
    )
      throw new Error(
        "Receipt operation lifetime expired. Inspect Chrome; do not retry.",
      );
  }
  private async pin(tabId: number): Promise<Pin> {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () => ({ path: location.pathname, origin: location.origin }),
    });
    const result = results[0];
    if (
      !result?.documentId ||
      result.result?.origin !== "https://lemonaid.lemontree.fi"
    )
      throw new Error("Receipt tab identity is unavailable.");
    return { tabId, documentId: result.documentId, path: result.result.path };
  }
  private async snapshot(
    pin: Pin,
    intent: ReceiptIntent,
  ): Promise<ReceiptSnapshot> {
    const auth = await this.tabs.requestAuth(pin.tabId, pin.documentId);
    return (await this.api.receiptPreparationSnapshot(
      auth,
      intent,
    )) as unknown as ReceiptSnapshot;
  }
  async run(
    action: string,
    params: Record<string, unknown>,
    bytes?: Uint8Array,
    operationDeadline = Date.now() + 90_000,
  ): Promise<unknown> {
    if (this.active)
      throw new Error("Another receipt operation is unresolved.");
    this.active = true;
    this.cancelled = false;
    this.activeConfig = this.session.optionalConfig;
    const deadline = Math.min(operationDeadline, Date.now() + 90_000);
    let watch: UploadWatch | null = null;
    let pin: Pin | null = null;
    let uploaded = false;
    try {
      if (!["receipts.prepare", "receipts.attachment.prepare"].includes(action))
        throw new Error("Unsupported receipt action.");
      const attachment = action === "receipts.attachment.prepare";
      this.session.requireCapabilities(
        "receipts.read",
        attachment ? "receipts.attachments.write" : "receipts.write",
      );
      const intent = validateReceiptIntent(params, attachment);
      pin = await this.pin(this.tabs.receiptTab());
      if (pin.documentId === this.unresolvedDocument)
        throw new Error(
          "A previous preparation is unresolved in this document. Inspect the unsaved form and reload manually before another operation.",
        );
      const snapshot = await this.snapshot(pin, intent);
      this.check(deadline);
      let uploadBaseline: ReceiptDomSnapshot | null = null;
      const dom = async (
        command: "inspect" | "edit" | "upload" | "fields",
        path: string,
        encoded?: string,
      ): Promise<ReceiptDomSnapshot> => {
        this.check(deadline);
        const results = await chrome.scripting.executeScript({
          target: { tabId: pin!.tabId, documentIds: [pin!.documentId] },
          world: "MAIN",
          func: receiptDomInMainWorld,
          args: [
            {
              command,
              company: snapshot.company,
              path,
              deadline,
              watchId: watch?.id || null,
              intent,
              ...(encoded ? { encoded } : {}),
              ...(command === "upload" && uploadBaseline
                ? { baseline: uploadBaseline }
                : {}),
            },
          ],
        });
        if (!results[0]?.result)
          throw new Error("Receipt form lost its pinned document.");
        return results[0].result;
      };
      await dom("inspect", pin.path);
      const assessment = assessReceipt(intent, snapshot);
      if (!intent.confirmed) {
        const token = assessment.blockers.length
          ? null
          : this.authorizations.issue(intent, snapshot, pin.tabId);
        return {
          dryRun: true,
          prepared: false,
          saved: false,
          file: intent.file,
          company: snapshot.company,
          purchase: attachment
            ? null
            : {
                date: intent.date,
                amount: intent.amount,
                paymentSource: intent.paymentSource,
                note: intent.note,
              },
          target: snapshot.record
            ? {
                id: snapshot.record.id,
                category: snapshot.category,
                date: snapshot.record.fields.localPvm,
                amount:
                  snapshot.record.fields.sum ?? snapshot.record.fields.summa,
                paymentSource: snapshot.record.fields.maksutapa,
                payee:
                  snapshot.record.fields.w || snapshot.record.fields.el || null,
                note: snapshot.record.fields.selite || null,
                originals: snapshot.record.fields.alkuperaiset || {},
                record: snapshot.record,
              }
            : null,
          category: snapshot.category || "purchase",
          duplicateSearchComplete: attachment ? null : true,
          duplicates: assessment.duplicates,
          blockers: assessment.blockers,
          authorization: token,
          sideEffects: receiptSideEffects,
          next: "Review the local PDF and these exact details. Repeat unchanged with --yes --authorization TOKEN. Changed override flags require a fresh preview.",
        };
      }
      this.authorizations.consume(intent, snapshot, pin.tabId);
      if (assessment.blockers.length)
        throw new Error(assessment.blockers.join(" "));
      if (!bytes || bytes.length !== intent.file.size)
        throw new Error("Authorized PDF transfer is missing.");
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new Uint8Array(bytes),
      );
      if (
        Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("") !== intent.file.sha256
      )
        throw new Error(
          "Authorized PDF checksum changed before browser preparation.",
        );
      if (/\/luo$|\/muokkaus\//.test(pin.path))
        throw new Error(
          "An unsaved form is already open. Inspect and leave it manually before preparing another PDF.",
        );
      const path = attachment
        ? `/tositteet/osto/${intent.recordId}`
        : "/tositteet/osto";
      this.check(deadline);
      await chrome.tabs.update(pin.tabId, {
        url: `https://lemonaid.lemontree.fi${path}`,
        active: true,
      });
      let opened = false;
      while (Date.now() < deadline - 60_000) {
        const next = await this.pin(pin.tabId);
        if (next.path === path) {
          pin = next;
          try {
            const state = await dom("inspect", path);
            if (attachment ? state.editable : state.fileInputs === 1) {
              opened = true;
              break;
            }
          } catch {
            /* Read-only polling permits the company menu to finish loading. */
          }
        }
        await delay();
      }
      if (!opened)
        throw new Error(
          "Exact receipt route did not open. Missing, redirected, and locked targets are unsupported.",
        );
      if (attachment) {
        await dom("edit", path);
        pin.path = `/tositteet/muokkaus/${intent.recordId}`;
        let editing = false;
        while (Date.now() < deadline - 55_000) {
          const current = await this.pin(pin.tabId);
          if (current.documentId !== pin.documentId)
            throw new Error(
              "Edit navigation replaced the authorized document.",
            );
          if (current.path === pin.path) {
            editing = true;
            break;
          }
          await delay();
        }
        if (!editing)
          throw new Error(
            "Receipt is locked or the exact editor did not open.",
          );
      } else pin.path = path;
      const baseline = await dom("inspect", pin.path);
      uploadBaseline = baseline;
      if (
        baseline.fileInputs !== 1 ||
        (attachment && baseline.previews.some((preview) => !preview.loaded))
      )
        throw new Error(
          "The exact form or its existing originals are not ready.",
        );
      if (attachment) verifyAttachmentFields(baseline, snapshot);
      else if (baseline.previews.length)
        throw new Error(
          "Purchase upload page has unexpected existing previews.",
        );
      const refreshed = await this.snapshot(pin, intent);
      this.check(deadline);
      if (canonical(refreshed) !== canonical(snapshot))
        throw new Error(
          "Company, target, or duplicate inventory changed before upload. Obtain a fresh preview.",
        );
      watch = {
        id: crypto.randomUUID(),
        deadline,
        customerId: snapshot.company.customerId,
        folder: attachment ? String(snapshot.record!.fields.kuvakansio) : null,
        originalIds: Object.keys(
          (snapshot.record?.fields.alkuperaiset || {}) as object,
        ),
        file: intent.file,
      };
      await chrome.scripting.executeScript({
        target: { tabId: pin.tabId, documentIds: [pin.documentId] },
        world: "MAIN",
        func: receiptObserverInMainWorld,
        args: ["install", watch],
      });
      let binary = "";
      for (let offset = 0; offset < bytes.length; offset += 8192)
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      this.unresolvedDocument = pin.documentId;
      uploaded = true;
      await dom("upload", pin.path, btoa(binary));
      const finalPath = attachment ? pin.path : "/tositteet/osto/luo";
      let prepared: ReceiptDomSnapshot | null = null;
      let filled = false;
      while (Date.now() < deadline) {
        const current = await this.pin(pin.tabId);
        if (
          current.documentId !== pin.documentId ||
          ![pin.path, finalPath].includes(current.path)
        )
          throw new Error(
            "Company or target navigation interrupted the upload.",
          );
        const observed = await chrome.scripting.executeScript({
          target: { tabId: pin.tabId, documentIds: [pin.documentId] },
          world: "MAIN",
          func: receiptObserverInMainWorld,
          args: ["status", watch],
        });
        const status = observed[0]?.result;
        if (!status || status.error)
          throw new Error(status?.error || "Upload observer disappeared.");
        if (current.path === finalPath) {
          let state = await dom("inspect", finalPath);
          if (
            status.complete &&
            state.previews.length === baseline.previews.length + 1 &&
            state.previews.every((preview) => preview.loaded)
          ) {
            if (!attachment && !filled) {
              await dom("fields", finalPath);
              filled = true;
              await delay();
              state = await dom("inspect", finalPath);
            }
            verifyPreparedDom(intent, baseline, state);
            prepared = state;
            break;
          }
        }
        await delay();
      }
      if (!prepared)
        throw new Error(
          "Upload or PDF parsing did not complete before the deadline.",
        );
      const finalSnapshot = await this.snapshot(pin, intent);
      this.check(deadline);
      if (canonical(finalSnapshot) !== canonical(snapshot))
        throw new Error(
          "Company, target, or duplicate inventory changed during preparation.",
        );
      const readback = await dom("inspect", finalPath);
      verifyPreparedDom(intent, baseline, readback);
      const finalUpload = await chrome.scripting.executeScript({
        target: { tabId: pin.tabId, documentIds: [pin.documentId] },
        world: "MAIN",
        func: receiptObserverInMainWorld,
        args: ["status", watch],
      });
      if (!finalUpload[0]?.result?.complete || finalUpload[0].result.error)
        throw new Error("Correlated upload completion was lost.");
      return {
        prepared: true,
        saved: false,
        company: snapshot.company,
        recordId: intent.recordId,
        file: intent.file,
        path: finalPath,
        fields: readback.fields,
        storageUploadCompleted: true,
        newOriginalId: finalUpload[0].result.objectName
          ?.split("/")
          .at(-1)
          ?.replace(/\.pdf$/i, ""),
        sideEffects: receiptSideEffects,
        next: "Inspect the PDF and all details in Chrome. Save manually only if correct.",
      };
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : "Receipt preparation failed."}${uploaded ? ` Upload may have reached storage. ${receiptSideEffects}` : " No bridge upload was attempted."}`,
      );
    } finally {
      if (watch && pin) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: pin.tabId, documentIds: [pin.documentId] },
            world: "MAIN",
            func: receiptObserverInMainWorld,
            args: ["stop", watch],
          });
        } catch {
          /* Navigation destroys the document-scoped observer. */
        }
      }
      this.active = false;
    }
  }
}
