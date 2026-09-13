export interface ReceiptFile {
  pages: number;
  fileName: string;
  size: number;
  sha256: string;
  md5: string;
}
export interface ReceiptIntent {
  date: string | null;
  amount: string | null;
  paymentSource: string | null;
  note: string | null;
  recordId: string | null;
  statementMonth?: string;
  confirmed: boolean;
  authorization: string | null;
  allowDuplicate: boolean;
  allowExistingAttachments: boolean;
  file: ReceiptFile;
}
export interface ReceiptCompany {
  userId: string;
  businessId: string;
  customerId: string;
  customerKey: string;
  companyName: string;
}
export interface ReceiptRecord {
  id: string;
  fields: Record<string, unknown>;
}
export interface ReceiptSnapshot {
  timeZone?: string;
  rawRecord?: import("./receipt-record.js").WireDocument;
  vatDefault?: number | null;
  userSettings?: Record<string, unknown>;
  company: ReceiptCompany;
  category?: string;
  record?: ReceiptRecord;
  complete?: boolean;
  queriedMonths?: number;
  records?: ReceiptRecord[];
}
export const receiptSideEffects =
  "Authorization permits PDF storage upload, record/history/mapping writes and a processing job. Uploaded originals can remain if save fails. No automatic upload/write retry or deletion is performed. Backend processing is not verified. Duplicate checking is not globally serializable.";

export function minorUnits(value: unknown): number {
  if (typeof value !== "string" || !/^\d{1,6}(?:[.,]\d{1,2})?$/.test(value))
    throw new Error(
      "Amount must use a decimal point or comma and at most two decimals.",
    );
  const [whole = "", fraction = ""] = value.split(/[.,]/);
  const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (minor < 1 || minor > 99_999_999)
    throw new Error("Amount must be between 0.01 and 999999.99.");
  return minor;
}
export function calendarDate(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) !== value
  )
    throw new Error("A Gregorian YYYY-MM-DD date is required.");
  return value;
}
export function validateReceiptIntent(
  value: Record<string, unknown>,
  attachment: boolean,
  bankStatement = false,
): ReceiptIntent {
  const intent = value as unknown as ReceiptIntent;
  const file = intent.file;
  if (
    !file ||
    !Number.isSafeInteger(file.pages) ||
    file.pages < 1 ||
    file.pages > 100 ||
    typeof file.fileName !== "string" ||
    !/^[^/\\]{1,251}\.pdf$/i.test(file.fileName) ||
    file.fileName.includes("\0") ||
    !Number.isSafeInteger(file.size) ||
    file.size < 5 ||
    file.size > 25 * 1024 * 1024 ||
    !/^[a-f0-9]{64}$/.test(file.sha256) ||
    !/^[A-Za-z0-9+/]{22}==$/.test(file.md5)
  )
    throw new Error("Invalid PDF metadata.");
  if (
    typeof intent.confirmed !== "boolean" ||
    typeof intent.allowDuplicate !== "boolean" ||
    typeof intent.allowExistingAttachments !== "boolean" ||
    (!bankStatement &&
      intent.confirmed !== (typeof intent.authorization === "string")) ||
    (bankStatement && intent.authorization !== null)
  )
    throw new Error("Explicit preview authorization is required.");
  if (attachment) {
    if (
      !intent.recordId ||
      !/^[A-Za-z0-9_-]{1,160}$/.test(intent.recordId) ||
      intent.date !== null ||
      intent.amount !== null ||
      intent.paymentSource !== null ||
      intent.note !== null ||
      intent.allowDuplicate ||
      (bankStatement
        ? !/^\d{4}-(0[1-9]|1[0-2])$/.test(intent.statementMonth || "")
        : intent.statementMonth !== undefined)
    )
      throw new Error(
        "Attachment preparation cannot edit notes or accounting details.",
      );
  } else {
    calendarDate(intent.date);
    const today = new Date();
    const boundary = (months: number): string => {
      const date = new Date(today.getFullYear(), today.getMonth() + months, 1);
      const lastDay = new Date(
        date.getFullYear(),
        date.getMonth() + 1,
        0,
      ).getDate();
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(Math.min(today.getDate(), lastDay)).padStart(2, "0")}`;
    };
    if (intent.date! < boundary(-48) || intent.date! > boundary(12))
      throw new Error(
        "Purchase date is outside the portal's rolling 48-month past / 12-month future window.",
      );
    minorUnits(intent.amount);
    if (
      !["personal", "company"].includes(intent.paymentSource || "") ||
      intent.recordId !== null ||
      intent.allowExistingAttachments ||
      (intent.note !== null &&
        (typeof intent.note !== "string" || intent.note.length > 4000))
    )
      throw new Error("Invalid purchase details.");
  }
  return intent;
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export function intentBinding(intent: ReceiptIntent): string {
  const {
    confirmed: _confirmed,
    authorization: _authorization,
    ...details
  } = intent;
  return canonical(details);
}
export function assessReceipt(
  intent: ReceiptIntent,
  snapshot: ReceiptSnapshot,
  bankStatement = false,
): { blockers: string[]; duplicates: ReceiptRecord[] } {
  const blockers: string[] = [];
  const duplicates: ReceiptRecord[] = [];
  if (intent.recordId) {
    const record = snapshot.record;
    if (!record || record.id !== intent.recordId)
      throw new Error("Exact attachment target is missing.");
    if (
      snapshot.category !== (bankStatement ? "bank" : "purchase") ||
      record.fields.type !== "tosite"
    )
      throw new Error(
        "Only plain purchase receipts support additive save. Invoice, payment and other categories are unsupported.",
      );
    if (
      ["x", "m", "w", "b", "maksutiedot"].some(
        (key) => record.fields[key] != null,
      )
    )
      throw new Error(
        "Receipt requires a workflow transition, not an additive attachment save.",
      );
    if (
      record.fields.poistettu === true ||
      record.fields.l ||
      record.fields.lukittu === true
    )
      throw new Error("Deleted or locked receipts cannot receive attachments.");
    if (
      typeof record.fields.kuvakansio !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(record.fields.kuvakansio)
    )
      throw new Error("Target has no supported original storage folder.");
    if (
      Object.keys((record.fields.alkuperaiset || {}) as object).length &&
      !intent.allowExistingAttachments
    )
      blockers.push(
        "Existing originals require --allow-existing-attachments and a new preview.",
      );
  } else {
    if (
      snapshot.complete !== true ||
      snapshot.queriedMonths !== 1 ||
      !Array.isArray(snapshot.records)
    )
      throw new Error(
        "Duplicate search is incomplete; overrides cannot bypass it.",
      );
    for (const record of snapshot.records) {
      const amount = record.fields.sum ?? record.fields.summa;
      if (typeof amount !== "number" || !Number.isFinite(amount))
        throw new Error(
          "Duplicate search contains an unusable amount; refusing preparation.",
        );
      // Negative signed transactions can represent the same purchase amount.
      if (Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001)
        throw new Error(
          "Duplicate search contains an imprecise amount; refusing preparation.",
        );
      if (Math.abs(Math.round(amount * 100)) === minorUnits(intent.amount))
        duplicates.push(record);
    }
    if (duplicates.length && !intent.allowDuplicate)
      blockers.push(
        "Same-date, same-amount receipts require --allow-duplicate and a new preview.",
      );
  }
  return { blockers, duplicates };
}

export class ReceiptAuthorizations {
  private preview: {
    token: string;
    binding: string;
    snapshot: string;
    tabId: number;
    expires: number;
  } | null = null;
  issue(
    intent: ReceiptIntent,
    snapshot: ReceiptSnapshot,
    tabId: number,
    now = Date.now(),
  ): string {
    const token = crypto.randomUUID();
    this.preview = {
      token,
      binding: intentBinding(intent),
      snapshot: canonical(snapshot),
      tabId,
      expires: now + 600_000,
    };
    return token;
  }
  consume(
    intent: ReceiptIntent,
    snapshot: ReceiptSnapshot,
    tabId: number,
    now = Date.now(),
  ): void {
    const preview = this.preview;
    this.preview = null;
    if (
      !preview ||
      !intent.confirmed ||
      preview.token !== intent.authorization ||
      now >= preview.expires ||
      preview.tabId !== tabId ||
      preview.binding !== intentBinding(intent) ||
      preview.snapshot !== canonical(snapshot)
    )
      throw new Error(
        "Preview expired or file, company, tab, target, details, or duplicate inventory changed. Obtain a new preview; no upload attempted.",
      );
  }
  clear(): void {
    this.preview = null;
  }
}
