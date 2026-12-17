import type { Auth, StaticBridgeConfig } from "./background-types.js";
import { BridgeSession } from "./session.js";
import { validateAttachmentInventory } from "./receipt-record.js";

type FirestoreValue = Record<string, unknown>;

interface FirestoreDocument {
  name?: string;
  fields?: Record<string, FirestoreValue>;
  createTime?: string;
  updateTime?: string;
}

interface ResolvedScope {
  user: ReturnType<typeof decodeDocument>;
  customer: ReturnType<typeof decodeDocument>;
  customerKey: string;
  customerId: string;
}

const receiptCategories = new Set([
  "all",
  "purchase",
  "sales",
  "bank",
  "payroll",
  "purchase-invoice",
  "payment",
]);

export const lemonaidReportBackendTypes: Record<string, string> = Object.freeze(
  {
    income: "1",
    balance: "2",
    "gross-income": "21",
    "official-income": "4",
    "official-balance": "5",
  },
);

export const lemonaidPdfReportBackendTypes: Record<string, string> =
  Object.freeze({
    income: "1",
    balance: "2",
    "general-ledger": "3",
    "official-income": "4",
    "official-balance": "5",
    "official-combined": "12",
    "gross-income": "21",
    combined: "23",
  });

export interface DownloadPayload {
  bytes: Uint8Array<ArrayBuffer>;
  fileName: string;
  mimeType: string;
  metadata: Record<string, unknown>;
}

interface CompanyDocumentDownloadRequest {
  functionName: string;
  data: Record<string, unknown>;
}

interface PayrollAccess {
  token: string;
  expiresAt: number | null;
}

interface PayrollCollection {
  items: Record<string, unknown>[];
  count: number;
  totalCount: number | null;
  truncated: boolean;
}

const payrollCollections = Object.freeze({
  calculation: "/v03/api/calculations/category/all",
  payroll: "/v03/api/payroll/odata",
  employment: "/v03/api/employments?activeDate=all",
  taxcard: "/v03/api/taxcards",
  file: "/v03/api/files",
});

export function payrollRecordPath(
  recordType: string,
  recordId: string,
): string | null {
  validateRecordId(recordId);
  const prefix = {
    calculation: "/v03/api/calculations",
    payroll: "/v03/api/payroll",
    employment: "/v03/api/employments",
    taxcard: "/v03/api/taxcards",
  }[recordType];
  return prefix ? `${prefix}/${encodeURIComponent(recordId)}` : null;
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function documentUri(
  metadata: Record<string, unknown>,
  field: string,
  versionId: string,
  language: string,
): string {
  const uris = asRecord(metadata[field]);
  return asString(uris?.[`${versionId}_${language}`]);
}

export function selectCompanyDocumentDownload(
  fiscalYearId: string,
  documentType: string,
  language: string,
  metadata: Record<string, unknown> | null,
  signatures: Record<string, unknown> | null,
  annualMeeting: Record<string, unknown> | null,
): CompanyDocumentDownloadRequest {
  validateRecordId(fiscalYearId);
  if (!new Set(["fi", "en"]).has(language))
    throw new Error("Unsupported company document language.");
  if (documentType === "financial-statement") {
    if (language !== "fi")
      throw new Error(
        "The Lemonaid portal exposes financial statements in Finnish.",
      );
    const versionId = asString(metadata?.viimeisinTilinpaatosVersioAvain);
    const uri = metadata
      ? documentUri(metadata, "tilinpaatosPdfienUrit", versionId, language)
      : "";
    if (!versionId || !uri)
      throw new Error(
        "This fiscal year has no downloadable financial statement.",
      );
    return { functionName: "tilinpaatosPdfDownload", data: { uri } };
  }
  if (documentType === "board-minutes") {
    if (language !== "fi")
      throw new Error("The Lemonaid portal exposes board minutes in Finnish.");
    const versionId = asString(metadata?.viimeisinTilinpaatosVersioAvain);
    const uri = metadata
      ? documentUri(
          metadata,
          "hallituksenPoytakirjaPdfienUrit",
          versionId,
          language,
        )
      : "";
    if (!versionId || !uri || !signatures?.boardMinutesNumber)
      throw new Error("This fiscal year has no downloadable board minutes.");
    return {
      functionName: "hallituksenPoytakirjaPdfDownload",
      data: { uri },
    };
  }
  if (documentType === "annual-meeting-minutes") {
    const annualFiscalYear = asRecord(annualMeeting?.tilikausi);
    if (asString(annualFiscalYear?.avain) !== fiscalYearId)
      throw new Error(
        "The annual meeting minutes do not belong to this fiscal year.",
      );
    const pdfKey = asString(
      annualMeeting?.finalPdfAvain || annualMeeting?.avain,
    );
    if (!pdfKey)
      throw new Error(
        "This fiscal year has no downloadable annual meeting minutes.",
      );
    return {
      functionName: "yhtiokokousPdfDownload",
      data: {
        pdfAvain: pdfKey,
        tilikausiAvain: fiscalYearId,
        kieli: language,
      },
    };
  }
  throw new Error("Unsupported company document type.");
}

export function decodeFirestoreValue(
  value: FirestoreValue | undefined,
): unknown {
  if (!value) return null;
  if ("nullValue" in value) return null;
  if ("booleanValue" in value) return value.booleanValue;
  if ("stringValue" in value) return value.stringValue;
  if ("timestampValue" in value) return value.timestampValue;
  if ("referenceValue" in value) return value.referenceValue;
  if ("bytesValue" in value) return value.bytesValue;
  if ("doubleValue" in value) return Number(value.doubleValue);
  if ("integerValue" in value) {
    const integer = String(value.integerValue);
    const parsed = Number(integer);
    return Number.isSafeInteger(parsed) ? parsed : integer;
  }
  if ("geoPointValue" in value) return value.geoPointValue;
  if ("arrayValue" in value) {
    const values = (value.arrayValue as { values?: FirestoreValue[] }).values;
    return (values || []).map((entry) => decodeFirestoreValue(entry));
  }
  if ("mapValue" in value) {
    const fields = (
      value.mapValue as {
        fields?: Record<string, FirestoreValue>;
      }
    ).fields;
    return decodeFields(fields || {});
  }
  return null;
}

function decodeFields(
  fields: Record<string, FirestoreValue>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [
      key,
      decodeFirestoreValue(value),
    ]),
  );
}

export function assertReceiptAuthClaims(
  auth: Auth,
  customerId: string,
  customerKey: string,
): void {
  try {
    const part = auth.token.split(".")[1];
    if (!part) throw new Error();
    const payload = part.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(
      atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")),
    ) as Record<string, unknown>;
    if (
      claims.sub !== auth.uid ||
      claims.euid != null ||
      claims.asiakasavain !== customerKey ||
      !(
        typeof claims.clientid === "string" ||
        typeof claims.clientid === "number"
      ) ||
      String(claims.clientid) !== customerId ||
      typeof claims.exp !== "number" ||
      claims.exp * 1000 <= Date.now()
    )
      throw new Error();
  } catch {
    throw new Error(
      "Pinned Firebase Auth claims do not match the configured receipt company. No upload is permitted.",
    );
  }
}

function decodeDocument(document: FirestoreDocument): {
  id: string;
  path: string;
  createTime: string | null;
  updateTime: string | null;
  fields: Record<string, unknown>;
} {
  const path = document.name || "";
  return {
    id: path.split("/").pop() || "",
    path,
    createTime: document.createTime || null,
    updateTime: document.updateTime || null,
    fields: decodeFields(document.fields || {}),
  };
}

export function encodeLemonaidDate(value: string): number {
  return Number(value.slice(2).replaceAll("-", ""));
}

function fullDateNumber(value: string): number {
  return Number(value.replaceAll("-", ""));
}

interface PortalMonth {
  year: number;
  month: number;
  suffix: string;
}

export function portalMonthsInRange(from: string, to: string): PortalMonth[] {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  if (
    Number.isNaN(start.getTime()) ||
    Number.isNaN(end.getTime()) ||
    start > end
  )
    throw new Error("A valid ascending Lemonaid date range is required.");
  const months: PortalMonth[] = [];
  let year = end.getUTCFullYear();
  let month = end.getUTCMonth() + 1;
  const startYear = start.getUTCFullYear();
  const startMonth = start.getUTCMonth() + 1;
  while (year > startYear || (year === startYear && month >= startMonth)) {
    months.push({
      year,
      month,
      suffix: `${String(year).slice(2)}p${month - 1}`,
    });
    if (months.length > 240)
      throw new Error("Lemonaid list ranges are limited to 240 months.");
    month -= 1;
    if (month === 0) {
      year -= 1;
      month = 12;
    }
  }
  return months;
}

function localDateNumber(fields: Record<string, unknown>): number | null {
  for (const candidate of [fields.p, fields.localPvm, fields.pvml]) {
    if (typeof candidate === "number" && Number.isInteger(candidate)) {
      if (candidate >= 10_000_000 && candidate <= 99_991_231) return candidate;
      if (candidate >= 101 && candidate <= 991_231)
        return 20_000_000 + candidate;
    }
    if (candidate && typeof candidate === "object") {
      const date = candidate as Record<string, unknown>;
      const year = Number(date.year);
      const month = Number(date.month);
      const day = Number(date.day);
      if (
        Number.isInteger(year) &&
        Number.isInteger(month) &&
        Number.isInteger(day) &&
        year >= 2000 &&
        month >= 1 &&
        month <= 12 &&
        day >= 1 &&
        day <= 31
      )
        return year * 10_000 + month * 100 + day;
    }
  }
  return null;
}

export function categoryForReceipt(fields: Record<string, unknown>): string {
  if (fields.type === "einvoice") return "purchase-invoice";
  if (fields.type === "payment") return "payment";
  const paymentMethod = Number(fields.maksutapa);
  if (paymentMethod === 47) return "bank";
  if (paymentMethod === 48) return "payroll";
  if (paymentMethod === 49) return "sales";
  return "purchase";
}

function validateRecordId(value: unknown): string {
  const id = asString(value);
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(id))
    throw new Error("A valid Lemonaid record ID is required.");
  return id;
}

function containsFileName(value: unknown, expected: string): boolean {
  if (typeof value === "string") return value === expected;
  if (Array.isArray(value))
    return value.some((entry) => containsFileName(entry, expected));
  if (value && typeof value === "object")
    return Object.entries(value).some(
      ([key, entry]) =>
        ((key === "nimi" || key === "name" || key === "fileName") &&
          entry === expected) ||
        containsFileName(entry, expected),
    );
  return false;
}

function findObjectById(
  value: unknown,
  expected: string,
): Record<string, unknown> | null {
  if (!value || typeof value !== "object") return null;
  if (!Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.avain === expected || record.id === expected) return record;
    for (const child of Object.values(record)) {
      const match = findObjectById(child, expected);
      if (match) return match;
    }
  } else {
    for (const child of value) {
      const match = findObjectById(child, expected);
      if (match) return match;
    }
  }
  return null;
}

function safeDownloadName(value: unknown, fallback: string): string {
  const name = Array.from(asString(value), (character) => {
    const code = character.charCodeAt(0);
    return character === "/" ||
      character === "\\" ||
      code === 0 ||
      code < 32 ||
      code === 127
      ? "_"
      : character;
  })
    .join("")
    .trim();
  return name && name !== "." && name !== ".." ? name.slice(0, 180) : fallback;
}

function monthBounds(month: string): [string, string] {
  const [yearValue, monthValue] = month.split("-").map(Number);
  const year = yearValue || 0;
  const numericMonth = monthValue || 0;
  const lastDay = new Date(Date.UTC(year, numericMonth, 0)).getUTCDate();
  return [`${month}-01`, `${month}-${String(lastDay).padStart(2, "0")}`];
}

function decodeBase64(value: string): Uint8Array<ArrayBuffer> {
  if (
    value.length < 4 ||
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      value,
    )
  )
    throw new Error("Lemonaid returned an invalid base64 file.");
  const binary = atob(value);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function assertPdf(bytes: Uint8Array): void {
  if (
    bytes.length < 5 ||
    String.fromCharCode(...bytes.subarray(0, 5)) !== "%PDF-"
  )
    throw new Error("Lemonaid download is not a PDF file.");
}

export function assessBankStatementSnapshot(
  params: Record<string, unknown>,
  snapshot: {
    record?: unknown;
    rawRecord?: unknown;
  },
): Record<string, unknown> {
  const recordId = validateRecordId(params.recordId);
  const statementMonth = asString(params.statementMonth);
  const file = asRecord(params.file);
  const fileName = asString(file?.fileName);
  const record = snapshot.record as ReturnType<typeof decodeDocument>;
  const raw = snapshot.rawRecord as FirestoreDocument;
  if (!record || record.id !== recordId || !raw?.fields)
    throw new Error("Exact bank statement target is missing.");
  if (record.fields.type !== "tosite" || Number(record.fields.maksutapa) !== 47)
    throw new Error("Target is not a supported bank statement.");
  if (record.fields.poistettu !== false)
    throw new Error("Deleted or malformed bank statements cannot be edited.");
  if (
    record.fields.l ||
    Boolean(record.fields.lukittu) ||
    ["x", "m", "w", "b", "maksutiedot"].some(
      (key) => record.fields[key] != null,
    )
  )
    throw new Error("Locked bank statements cannot be edited.");
  const date = localDateNumber(record.fields);
  if (
    date === null ||
    Math.floor(date / 100) !== Number(statementMonth.replace("-", ""))
  )
    throw new Error("Target bank statement month does not match --month.");
  const folder = asString(record.fields.kuvakansio);
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(folder))
    throw new Error("Target has no supported original storage folder.");
  const inventory = validateAttachmentInventory(
    raw.fields as Record<string, Record<string, unknown>>,
    folder,
  );
  const activeOriginalIds = new Set(
    inventory.active.map((page) => page.original),
  );
  for (const value of Object.values(inventory.originals)) {
    const original = decodeFirestoreValue(value) as Record<string, unknown>;
    if (original.nimi === fileName)
      throw new Error(
        `Bank statement ${recordId} already has an attachment named ${fileName}.`,
      );
  }
  return {
    dryRun: true,
    canonicalPath: asString(file?.canonicalPath),
    fileName,
    size: file?.size,
    sha256: file?.sha256,
    recordId,
    statementMonth,
    activeAttachmentCount: activeOriginalIds.size,
  };
}

export class LemonaidApi {
  constructor(
    private readonly staticConfig: StaticBridgeConfig,
    private readonly session: BridgeSession,
  ) {}

  async doctor(auth: Auth): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    return {
      connected: true,
      businessId: this.session.config.businessId,
      companyName: scope.customer.fields.nimi || null,
      customerKey: scope.customerKey,
      customerId: scope.customerId,
      mainScript: auth.mainScript,
      extensionBuildId: this.staticConfig.extensionBuildId,
      capabilities: this.session.config.capabilities,
      protocolVersion: this.session.identity.protocolVersion,
      hostVersion: this.session.identity.hostVersion,
      extensionVersion: this.session.extensionVersion,
    };
  }

  async profile(auth: Auth): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    return {
      businessId: this.session.config.businessId,
      customerKey: scope.customerKey,
      customerId: scope.customerId,
      user: scope.user,
      customer: scope.customer,
    };
  }

  async accountingStatus(auth: Auth): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const document = await this.getDocument(
      auth,
      `customers/${scope.customerKey}/customer-accounting-status-per-month/${scope.customerKey}`,
    );
    return {
      businessId: this.session.config.businessId,
      customerKey: scope.customerKey,
      status: decodeDocument(document),
    };
  }

  async listReceipts(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const from = asString(params.from);
    const to = asString(params.to);
    const category = asString(params.category) || "all";
    const maxResults = this.boundedResults(params.maxResults);
    if (!receiptCategories.has(category))
      throw new Error("Unsupported receipt category.");
    const queryLimit = Math.min(
      this.staticConfig.maxResults,
      Math.max(maxResults + 1, maxResults * 4),
    );
    const { documents, queriedMonths, queryWasFull } =
      await this.runMonthlyIndexQueries(
        auth,
        `customers/${scope.customerKey}`,
        "tositteet",
        from,
        to,
        queryLimit,
        (month) => `haku.ar1${month.suffix}`,
      );
    const fromNumber = fullDateNumber(from);
    const toNumber = fullDateNumber(to);
    const decoded = documents
      .map(decodeDocument)
      .map((document) => ({
        ...document,
        category: categoryForReceipt(document.fields),
      }))
      .filter((document) => {
        const date = localDateNumber(document.fields);
        return date !== null && date >= fromNumber && date <= toNumber;
      });
    const filtered = decoded
      .filter(
        (document) => category === "all" || document.category === category,
      )
      .slice(0, maxResults);
    return {
      businessId: this.session.config.businessId,
      from,
      to,
      category,
      count: filtered.length,
      scannedCount: decoded.length,
      queriedMonths,
      truncated:
        queryWasFull ||
        filtered.length === maxResults ||
        decoded.length >= queryLimit,
      results: filtered,
    };
  }

  async receipt(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const recordId = validateRecordId(params.recordId);
    const document = decodeDocument(
      await this.getDocument(
        auth,
        `customers/${scope.customerKey}/tositteet/${recordId}`,
      ),
    );
    const history = await this.runCollectionQuery(
      auth,
      `customers/${scope.customerKey}/tositteet/${recordId}`,
      "historia",
      this.staticConfig.maxResults,
    );
    return {
      businessId: this.session.config.businessId,
      category: categoryForReceipt(document.fields),
      record: document,
      history: history.map(decodeDocument),
    };
  }

  async receiptPdf(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<DownloadPayload> {
    const scope = await this.resolveScope(auth);
    const recordId = validateRecordId(params.recordId);
    const document = decodeDocument(
      await this.getDocument(
        auth,
        `customers/${scope.customerKey}/tositteet/${recordId}`,
      ),
    );
    const sourcePath = `/api/1/kuitit/lataa/pdf/${recordId}`;
    const download = await this.requestBytes(
      `${this.staticConfig.functionsOrigin}/kuittiLataaPdf?a=${encodeURIComponent(sourcePath)}`,
      auth,
    );
    try {
      assertPdf(download.bytes);
    } catch {
      const signature = [...download.bytes.subarray(0, 8)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      throw new Error(
        `Lemonaid receipt download is not a PDF (${download.mimeType}, ${download.bytes.length} bytes, signature ${signature || "empty"}).`,
      );
    }
    return {
      bytes: download.bytes,
      fileName: `lemonaid-receipt-${recordId}.pdf`,
      mimeType: "application/pdf",
      metadata: {
        businessId: this.session.config.businessId,
        recordId,
        category: categoryForReceipt(document.fields),
      },
    };
  }

  async listInvoices(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const from = asString(params.from);
    const to = asString(params.to);
    const maxResults = this.boundedResults(params.maxResults);
    const queryLimit = Math.min(this.staticConfig.maxResults, maxResults + 1);
    const { documents, queriedMonths, queryWasFull } =
      await this.runMonthlyIndexQueries(
        auth,
        `laskut/${scope.customerId}`,
        "laskut",
        from,
        to,
        queryLimit,
        (month) => `haku.c${month.suffix}`,
      );
    const fromNumber = fullDateNumber(from);
    const toNumber = fullDateNumber(to);
    const decoded = documents.map(decodeDocument).filter((document) => {
      const date = localDateNumber(document.fields);
      return date !== null && date >= fromNumber && date <= toNumber;
    });
    const results = decoded.slice(0, maxResults);
    return {
      businessId: this.session.config.businessId,
      from,
      to,
      count: results.length,
      scannedCount: decoded.length,
      queriedMonths,
      truncated:
        queryWasFull ||
        results.length === maxResults ||
        decoded.length >= queryLimit,
      results,
    };
  }

  async invoiceInventory(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const maxResults = this.boundedResults(params.maxResults);
    const queryLimit = Math.min(this.staticConfig.maxResults, maxResults + 1);
    const companyParent = `customers/${scope.customerKey}`;
    const [
      customerDocuments,
      productDocuments,
      recurringDocuments,
      settingsDocument,
      customerTypeaheadDocument,
      productTypeaheadDocument,
    ] = await Promise.all([
      this.runCollectionQuery(
        auth,
        companyParent,
        "lasku-asiakkaat",
        queryLimit,
      ),
      this.runCollectionQuery(
        auth,
        companyParent,
        "lasku-tuotteet",
        queryLimit,
      ),
      this.runCollectionQuery(
        auth,
        companyParent,
        "customer-laskut-toistuvat",
        queryLimit,
      ),
      this.getOptionalDocument(
        auth,
        `${companyParent}/customer-invoices-settings/${scope.customerKey}`,
      ),
      this.getOptionalDocument(
        auth,
        `${companyParent}/customer-laskut-typeahead-asiakas/${scope.customerKey}_laskut_typeahead_asiakas`,
      ),
      this.getOptionalDocument(
        auth,
        `${companyParent}/customer-laskut-typeahead-tuote/${scope.customerKey}_laskut_typeahead_tuote`,
      ),
    ]);
    const customers = customerDocuments.slice(0, maxResults);
    const products = productDocuments.slice(0, maxResults);
    const recurring = recurringDocuments.slice(0, maxResults);
    const recurringInvoices = await Promise.all(
      recurring.map(async (document) => {
        const record = decodeDocument(document);
        const history = await this.runCollectionQuery(
          auth,
          `${companyParent}/customer-laskut-toistuvat/${validateRecordId(record.id)}`,
          "historia",
          this.staticConfig.maxResults,
        );
        return { record, history: history.map(decodeDocument) };
      }),
    );
    return {
      businessId: this.session.config.businessId,
      customerKey: scope.customerKey,
      customerId: scope.customerId,
      maxResults,
      customers: {
        count: customers.length,
        truncated: customerDocuments.length > maxResults,
        results: customers.map(decodeDocument),
      },
      products: {
        count: products.length,
        truncated: productDocuments.length > maxResults,
        results: products.map(decodeDocument),
      },
      recurringInvoices: {
        count: recurringInvoices.length,
        truncated: recurringDocuments.length > maxResults,
        results: recurringInvoices,
      },
      settings: settingsDocument ? decodeDocument(settingsDocument) : null,
      customerTypeahead: customerTypeaheadDocument
        ? decodeDocument(customerTypeaheadDocument)
        : null,
      productTypeahead: productTypeaheadDocument
        ? decodeDocument(productTypeaheadDocument)
        : null,
    };
  }

  async invoice(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const recordId = validateRecordId(params.recordId);
    const parentPath = `laskut/${scope.customerId}/laskut/${recordId}`;
    const [history, receivables, activity] = await Promise.all([
      this.runCollectionQuery(
        auth,
        parentPath,
        "historia",
        this.staticConfig.maxResults,
      ),
      this.runCollectionQuery(
        auth,
        parentPath,
        "lasku-reskontra",
        this.staticConfig.maxResults,
      ),
      this.runCollectionQuery(
        auth,
        parentPath,
        "toimintaloki",
        this.staticConfig.maxResults,
      ),
    ]);
    return {
      businessId: this.session.config.businessId,
      record: decodeDocument(
        await this.getDocument(
          auth,
          `laskut/${scope.customerId}/laskut/${recordId}`,
        ),
      ),
      history: history.map(decodeDocument),
      receivables: receivables.map(decodeDocument),
      activity: activity.map(decodeDocument),
    };
  }

  async invoicePdf(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<DownloadPayload> {
    const scope = await this.resolveScope(auth);
    const recordId = validateRecordId(params.recordId);
    const versionId = validateRecordId(params.versionId);
    const record = decodeDocument(
      await this.getDocument(
        auth,
        `laskut/${scope.customerId}/laskut/${recordId}`,
      ),
    );
    if (!findObjectById(record.fields, versionId))
      throw new Error("The invoice version does not belong to this record.");
    const sourcePath = `/api/1/laskut/lataaPdf/laskut/${scope.customerId}/${versionId}.pdf`;
    const download = await this.requestBytes(
      `${this.staticConfig.functionsOrigin}/laskuLataaPdf?a=${encodeURIComponent(sourcePath)}&time=${Date.now()}`,
      auth,
    );
    assertPdf(download.bytes);
    return {
      bytes: download.bytes,
      fileName: `lemonaid-invoice-${recordId}-${versionId}.pdf`,
      mimeType: "application/pdf",
      metadata: {
        businessId: this.session.config.businessId,
        recordId,
        versionId,
      },
    };
  }

  async invoiceAttachment(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<DownloadPayload> {
    const scope = await this.resolveScope(auth);
    const recordId = validateRecordId(params.recordId);
    const versionId = validateRecordId(params.versionId);
    const attachmentId = validateRecordId(params.attachmentId);
    const record = decodeDocument(
      await this.getDocument(
        auth,
        `laskut/${scope.customerId}/laskut/${recordId}`,
      ),
    );
    const version = findObjectById(record.fields, versionId);
    if (!version)
      throw new Error("The invoice version does not belong to this record.");
    const attachment = findObjectById(version.liitteet, attachmentId);
    if (!attachment)
      throw new Error(
        "The attachment does not belong to this invoice version.",
      );
    const sourcePath = `/api/1/laskut/lataaLiitetiedosto/laskut/${scope.customerId}/liitetiedostot/${attachmentId}`;
    const download = await this.requestBytes(
      `${this.staticConfig.functionsOrigin}/laskuLataaLiitetiedosto?a=${encodeURIComponent(sourcePath)}&time=${Date.now()}`,
      auth,
    );
    if (!download.bytes.length || download.mimeType.startsWith("text/"))
      throw new Error("Lemonaid returned an invalid invoice attachment.");
    return {
      bytes: download.bytes,
      fileName: safeDownloadName(
        attachment.nimi,
        `lemonaid-invoice-attachment-${attachmentId}`,
      ),
      mimeType: download.mimeType,
      metadata: {
        businessId: this.session.config.businessId,
        recordId,
        versionId,
        attachmentId,
      },
    };
  }

  async receiptSaveSnapshot(
    auth: Auth,
    params: { recordId: string | null; date: string | null },
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    assertReceiptAuthClaims(auth, scope.customerId, scope.customerKey);
    const scopedPrefix = `projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/`;
    if (
      !/^[A-Za-z0-9_-]+$/.test(scope.customerId) ||
      !/^[A-Za-z0-9_-]+$/.test(scope.customerKey) ||
      scope.user.path !== `${scopedPrefix}kayttajat/${auth.uid}` ||
      scope.customer.path !== `${scopedPrefix}customers/${scope.customerKey}`
    )
      throw new Error(
        "Receipt user/customer document identity does not match the pinned scope.",
      );
    const company = {
      userId: auth.uid,
      businessId: this.session.config.businessId,
      customerId: scope.customerId,
      customerKey: scope.customerKey,
      companyName: scope.customer.fields.nimi,
    };
    if (params.recordId) {
      const id = validateRecordId(params.recordId);
      const path = `customers/${scope.customerKey}/tositteet/${id}`;
      const document = await this.getDocument(auth, path);
      if (
        document.name !==
        `projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${path}`
      )
        throw new Error(
          "Receipt response does not identify the exact company and target.",
        );
      const record = decodeDocument(document);
      return {
        company,
        record,
        rawRecord: document,
        category: categoryForReceipt(record.fields),
      };
    }
    const date = params.date || "";
    const { documents, queriedMonths, queryWasFull } =
      await this.runMonthlyIndexQueries(
        auth,
        `kuitit/${scope.customerId}`,
        "kuitit",
        date,
        date,
        this.staticConfig.maxResults,
        (month) => `haku.ar1${month.suffix}`,
      );
    if (
      queryWasFull ||
      queriedMonths !== 1 ||
      documents.length >= this.staticConfig.maxResults
    )
      throw new Error(
        "Duplicate search is incomplete. No authorization or duplicate override can bypass this; inspect the month manually.",
      );
    const prefix = `projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/kuitit/${scope.customerId}/kuitit/`;
    if (
      documents.some(
        (document) =>
          !document.name?.startsWith(prefix) ||
          document.name.slice(prefix.length).includes("/"),
      )
    )
      throw new Error(
        "Duplicate search returned a record outside the configured company.",
      );
    const records = documents.map(decodeDocument);
    if (records.some((record) => localDateNumber(record.fields) === null))
      throw new Error(
        "Duplicate search contains records without a usable date; refusing preparation.",
      );
    const settings = scope.user.fields;
    let vatDefault: number | null = null;
    if (
      settings.prosessinOsat != null &&
      !Array.isArray(settings.prosessinOsat)
    )
      throw new Error("Unsupported VAT settings.");
    if (
      (settings.prosessinOsat as { tunniste?: string }[] | undefined)?.some(
        (part) => part.tunniste === "editalv",
      )
    ) {
      if (!Array.isArray(settings.alvVahennysoikeusPortaat))
        throw new Error("Unsupported VAT defaults.");
      for (const step of settings.alvVahennysoikeusPortaat as {
        arvo?: unknown;
        oletus?: unknown;
      }[]) {
        if (typeof step.arvo !== "number" || !Number.isFinite(step.arvo))
          throw new Error("Unsupported VAT default value.");
        if (step.oletus) vatDefault = step.arvo;
      }
    }
    return {
      company,
      vatDefault,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      userSettings: {
        prosessinOsat: settings.prosessinOsat ?? null,
        alvVahennysoikeusPortaat: settings.alvVahennysoikeusPortaat ?? null,
      },
      complete: true,
      queriedMonths,
      records: records.filter(
        (record) =>
          localDateNumber(record.fields) === fullDateNumber(date) &&
          record.fields.poistettu !== true,
      ),
    };
  }

  async inspectBankStatementTarget(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const recordId = validateRecordId(params.recordId);
    const statementMonth = asString(params.statementMonth);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(statementMonth))
      throw new Error("Statement month is invalid.");
    const file = asRecord(params.file);
    const fileName = asString(file?.fileName);
    if (
      !/^[^/\\]{1,251}\.pdf$/i.test(fileName) ||
      fileName.includes("\0") ||
      !Number.isSafeInteger(file?.size) ||
      Number(file?.size) < 1 ||
      !/^[a-f0-9]{64}$/.test(asString(file?.sha256))
    )
      throw new Error("Statement file metadata is invalid.");
    const snapshot = await this.receiptSaveSnapshot(auth, {
      recordId,
      date: null,
    });
    return assessBankStatementSnapshot(params, snapshot);
  }

  async assertStatementNotDuplicate(
    auth: Auth,
    statementMonth: string,
    fileName: string,
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const [from, to] = monthBounds(statementMonth);
    const { documents } = await this.runMonthlyIndexQueries(
      auth,
      `customers/${scope.customerKey}`,
      "tositteet",
      from,
      to,
      this.staticConfig.maxResults,
      (month) => `haku.ar1${month.suffix}`,
    );
    const bankStatements = documents
      .map(decodeDocument)
      .filter((document) => categoryForReceipt(document.fields) === "bank");
    const duplicate = bankStatements.find((document) =>
      containsFileName(document.fields.alkuperaiset, fileName),
    );
    if (duplicate)
      throw new Error(
        `Lemonaid already contains a bank statement named ${fileName} for ${statementMonth}.`,
      );
    return {
      businessId: this.session.config.businessId,
      statementMonth,
      existingBankStatementCount: bankStatements.length,
    };
  }

  async report(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const reportType = asString(params.reportType);
    const backendType = lemonaidReportBackendTypes[reportType];
    if (!backendType) throw new Error("Unsupported Lemonaid report type.");
    const from = asString(params.from);
    const to = asString(params.to);
    const language = asString(params.language) || "fi";
    const accounts = Array.isArray(params.accounts)
      ? params.accounts.map(asString).filter(Boolean)
      : [];
    const fullHistoryAccounts = Array.isArray(params.fullHistoryAccounts)
      ? params.fullHistoryAccounts.map(asString).filter(Boolean)
      : [];
    const data: Record<string, unknown> = {
      a: scope.customerKey,
      k: language,
      w: backendType,
      s: encodeLemonaidDate(from),
      e: encodeLemonaidDate(to),
    };
    if (accounts.length) data.f = accounts;
    if (fullHistoryAccounts.length) data.ff = fullHistoryAccounts;
    const response = (await this.requestJson(
      `${this.staticConfig.functionsOrigin}/pyydaRaporttiLemonatorista`,
      auth,
      { method: "POST", body: JSON.stringify({ data }) },
    )) as Record<string, unknown>;
    const result = (response.result || response.data || response) as Record<
      string,
      unknown
    >;
    if (result.e)
      throw new Error(
        `Lemonaid report failed: ${typeof result.e === "string" ? result.e : JSON.stringify(result.e)}`,
      );
    return {
      businessId: this.session.config.businessId,
      reportType,
      backendType,
      from,
      to,
      language,
      accounts,
      fullHistoryAccounts,
      report: result.data || result,
    };
  }

  async reportPdf(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<DownloadPayload> {
    const scope = await this.resolveScope(auth);
    const reportType = asString(params.reportType);
    const backendType = lemonaidPdfReportBackendTypes[reportType];
    if (!backendType) throw new Error("Unsupported Lemonaid PDF report type.");
    const from = asString(params.from);
    const to = asString(params.to);
    const language = asString(params.language) || "fi";
    const response = (await this.requestJson(
      `${this.staticConfig.functionsOrigin}/pyydaRaportinPdfLemonatorista`,
      auth,
      {
        method: "POST",
        body: JSON.stringify({
          data: {
            a: scope.customerKey,
            k: language,
            w: backendType,
            s: encodeLemonaidDate(from),
            e: encodeLemonaidDate(to),
          },
        }),
      },
    )) as Record<string, unknown>;
    const result = (response.result || response.data || response) as Record<
      string,
      unknown
    >;
    if (result.e)
      throw new Error(
        `Lemonaid report download failed: ${typeof result.e === "string" ? result.e : JSON.stringify(result.e)}`,
      );
    const encoded = asString(result.base64File);
    const bytes = decodeBase64(encoded);
    assertPdf(bytes);
    return {
      bytes,
      fileName: `lemonaid-${reportType}-${from}-${to}-${language}.pdf`,
      mimeType: "application/pdf",
      metadata: {
        businessId: this.session.config.businessId,
        reportType,
        backendType,
        from,
        to,
        language,
      },
    };
  }

  async listDocuments(auth: Auth): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const fiscalYears = Array.isArray(scope.customer.fields.tilikaudet)
      ? scope.customer.fields.tilikaudet
          .map(asRecord)
          .filter((value): value is Record<string, unknown> => value !== null)
      : [];
    const documents = await Promise.all(
      fiscalYears.map(async (fiscalYear) => {
        const fiscalYearId = validateRecordId(fiscalYear.avain);
        const parent = `customers/${scope.customerKey}`;
        const [metadataDocument, annualMeetingDocument] = await Promise.all([
          this.getOptionalDocument(
            auth,
            `${parent}/tilinpaatos-export-metadata/${fiscalYearId}`,
          ),
          this.getOptionalDocument(
            auth,
            `${parent}/yhtiokokouksen-poytakirja/${fiscalYearId}`,
          ),
        ]);
        const metadata = metadataDocument
          ? decodeDocument(metadataDocument)
          : null;
        const annualMeeting = annualMeetingDocument
          ? decodeDocument(annualMeetingDocument)
          : null;
        const versionId = asString(
          metadata?.fields.viimeisinTilinpaatosVersioAvain,
        );
        const signaturesDocument = versionId
          ? await this.getOptionalDocument(
              auth,
              `${parent}/tilinpaatos-signatures/${validateRecordId(versionId)}`,
            )
          : null;
        const signatures = signaturesDocument
          ? decodeDocument(signaturesDocument)
          : null;
        const [signatureHistory, annualMeetingHistory] = await Promise.all([
          versionId
            ? this.runOptionalCollectionQuery(
                auth,
                `${parent}/tilinpaatos-signatures/${versionId}`,
                "tilinpaatos-signatures-history",
                this.staticConfig.maxResults,
              )
            : Promise.resolve({ documents: [], unavailableReason: null }),
          annualMeeting
            ? this.runOptionalCollectionQuery(
                auth,
                `${parent}/yhtiokokouksen-poytakirja/${fiscalYearId}`,
                "yhtiokokouksen-poytakirja-history",
                this.staticConfig.maxResults,
              )
            : Promise.resolve({ documents: [], unavailableReason: null }),
        ]);
        const financialStatementUri = metadata
          ? documentUri(
              metadata.fields,
              "tilinpaatosPdfienUrit",
              versionId,
              "fi",
            )
          : "";
        const boardMinutesUri = metadata
          ? documentUri(
              metadata.fields,
              "hallituksenPoytakirjaPdfienUrit",
              versionId,
              "fi",
            )
          : "";
        const annualFields = annualMeeting?.fields || null;
        const annualFiscalYear = asRecord(annualFields?.tilikausi);
        return {
          fiscalYearId,
          fiscalYear,
          availability: {
            financialStatement: Boolean(versionId && financialStatementUri),
            boardMinutes: Boolean(
              versionId &&
              boardMinutesUri &&
              signatures?.fields.boardMinutesNumber,
            ),
            annualMeetingMinutes: Boolean(
              asString(annualFiscalYear?.avain) === fiscalYearId &&
              asString(annualFields?.finalPdfAvain || annualFields?.avain),
            ),
          },
          metadata,
          signatures,
          signatureHistory: signatureHistory.documents.map(decodeDocument),
          signatureHistoryUnavailableReason: signatureHistory.unavailableReason,
          annualMeeting,
          annualMeetingHistory:
            annualMeetingHistory.documents.map(decodeDocument),
          annualMeetingHistoryUnavailableReason:
            annualMeetingHistory.unavailableReason,
        };
      }),
    );
    return {
      businessId: this.session.config.businessId,
      customerKey: scope.customerKey,
      count: documents.length,
      documents,
    };
  }

  async documentPdf(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<DownloadPayload> {
    const scope = await this.resolveScope(auth);
    const fiscalYearId = validateRecordId(params.fiscalYearId);
    const documentType = asString(params.documentType);
    const language = asString(params.language) || "fi";
    const fiscalYears = Array.isArray(scope.customer.fields.tilikaudet)
      ? scope.customer.fields.tilikaudet
      : [];
    if (
      !fiscalYears.some(
        (value) => asString(asRecord(value)?.avain) === fiscalYearId,
      )
    )
      throw new Error(
        "The requested fiscal year does not belong to this company.",
      );
    const parent = `customers/${scope.customerKey}`;
    const metadataDocument = await this.getOptionalDocument(
      auth,
      `${parent}/tilinpaatos-export-metadata/${fiscalYearId}`,
    );
    const metadata = metadataDocument
      ? decodeDocument(metadataDocument).fields
      : null;
    const versionId = asString(metadata?.viimeisinTilinpaatosVersioAvain);
    const signaturesDocument = versionId
      ? await this.getOptionalDocument(
          auth,
          `${parent}/tilinpaatos-signatures/${validateRecordId(versionId)}`,
        )
      : null;
    const annualMeetingDocument = await this.getOptionalDocument(
      auth,
      `${parent}/yhtiokokouksen-poytakirja/${fiscalYearId}`,
    );
    const request = selectCompanyDocumentDownload(
      fiscalYearId,
      documentType,
      language,
      metadata,
      signaturesDocument ? decodeDocument(signaturesDocument).fields : null,
      annualMeetingDocument
        ? decodeDocument(annualMeetingDocument).fields
        : null,
    );
    const response = (await this.requestJson(
      `${this.staticConfig.functionsOrigin}/${request.functionName}`,
      auth,
      {
        method: "POST",
        body: JSON.stringify({ data: request.data }),
      },
    )) as Record<string, unknown>;
    const result = (response.result || response.data || response) as Record<
      string,
      unknown
    >;
    if (result.e)
      throw new Error(
        `Lemonaid company document download failed: ${typeof result.e === "string" ? result.e : JSON.stringify(result.e)}`,
      );
    const bytes = decodeBase64(asString(result.base64Pdf));
    assertPdf(bytes);
    return {
      bytes,
      fileName: `lemonaid-${documentType}-${fiscalYearId}-${language}.pdf`,
      mimeType: "application/pdf",
      metadata: {
        businessId: this.session.config.businessId,
        fiscalYearId,
        documentType,
        language,
      },
    };
  }

  async payrollInventory(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const maxResults = this.boundedResults(params.maxResults);
    const access = await this.payrollAccess(auth);
    const [calculations, payrolls, employments, taxcards, files, settings] =
      await Promise.all([
        this.payrollCollection(
          payrollCollections.calculation,
          access.token,
          maxResults,
        ).catch((error: unknown) => {
          throw new Error(
            `Payroll calculations inventory failed: ${errorMessage(error)}`,
          );
        }),
        this.payrollCollection(
          payrollCollections.payroll,
          access.token,
          maxResults,
        ).catch((error: unknown) => {
          throw new Error(`Payrolls inventory failed: ${errorMessage(error)}`);
        }),
        this.payrollCollection(
          payrollCollections.employment,
          access.token,
          maxResults,
        ).catch((error: unknown) => {
          throw new Error(
            `Payroll employments inventory failed: ${errorMessage(error)}`,
          );
        }),
        this.payrollCollection(
          payrollCollections.taxcard,
          access.token,
          maxResults,
        ).catch((error: unknown) => {
          throw new Error(
            `Payroll tax cards inventory failed: ${errorMessage(error)}`,
          );
        }),
        this.payrollCollection(
          payrollCollections.file,
          access.token,
          maxResults,
        ).catch((error: unknown) => {
          throw new Error(
            `Payroll files inventory failed: ${errorMessage(error)}`,
          );
        }),
        this.requestPayrollJson(
          "/v03/api/settings/company",
          access.token,
        ).catch((error: unknown) => {
          throw new Error(
            `Payroll settings inventory failed: ${errorMessage(error)}`,
          );
        }),
      ]);
    return {
      businessId: this.session.config.businessId,
      customerKey: scope.customerKey,
      tokenExpiresAt: access.expiresAt,
      maxResults,
      calculations,
      payrolls,
      employments,
      taxcards,
      files,
      settings,
    };
  }

  async payrollRecord(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const scope = await this.resolveScope(auth);
    const recordType = asString(params.recordType);
    const recordId = validateRecordId(params.recordId);
    const collectionPath =
      payrollCollections[recordType as keyof typeof payrollCollections];
    if (!collectionPath) throw new Error("Unsupported payroll record type.");
    const access = await this.payrollAccess(auth);
    const inventory = await this.payrollCollection(
      collectionPath,
      access.token,
      this.staticConfig.maxResults,
    );
    const inventoryRecord = inventory.items.find(
      (item) => asString(item.id) === recordId,
    );
    if (!inventoryRecord)
      throw new Error(
        "The payroll record is outside the current company inventory.",
      );
    const path = payrollRecordPath(recordType, recordId);
    const record = path
      ? await this.requestPayrollJson(path, access.token)
      : inventoryRecord;
    if (recordType === "calculation") {
      const calculation = asRecord(record);
      const employer = asRecord(calculation?.employer);
      const observedBusinessId = asString(
        employer?.officialId || asRecord(employer?.paymentData)?.officialId,
      ).replaceAll(" ", "");
      if (
        observedBusinessId &&
        observedBusinessId !== this.session.config.businessId
      )
        throw new Error(
          "The payroll calculation does not belong to the configured company.",
        );
    }
    return {
      businessId: this.session.config.businessId,
      customerKey: scope.customerKey,
      recordType,
      recordId,
      inventoryRecord,
      record,
    };
  }

  async payrollFile(
    auth: Auth,
    params: Record<string, unknown>,
  ): Promise<DownloadPayload> {
    const scope = await this.resolveScope(auth);
    const fileId = validateRecordId(params.fileId);
    const access = await this.payrollAccess(auth);
    const inventory = await this.payrollCollection(
      payrollCollections.file,
      access.token,
      this.staticConfig.maxResults,
    );
    const file = inventory.items.find((item) => asString(item.id) === fileId);
    if (!file)
      throw new Error(
        "The payroll file is outside the current company inventory.",
      );
    const download = await this.requestPayrollBytes(
      `/v03/api/files/${encodeURIComponent(fileId)}/stream`,
      access.token,
    );
    if (!download.bytes.length || download.mimeType.startsWith("text/html"))
      throw new Error("The payroll backend returned an invalid file.");
    const data = asRecord(file.data);
    const path = asString(data?.filePath);
    const leaf = path.split(/[\\/]/).pop();
    return {
      bytes: download.bytes,
      fileName: safeDownloadName(leaf, `lemonaid-payroll-file-${fileId}`),
      mimeType: download.mimeType,
      metadata: {
        businessId: this.session.config.businessId,
        customerKey: scope.customerKey,
        fileId,
        entityType: file.entityType || null,
        logicalDate: file.logicalDate || null,
        updatedAt: file.updatedAt || null,
      },
    };
  }

  private boundedResults(value: unknown): number {
    const parsed = Number(value);
    if (
      !Number.isInteger(parsed) ||
      parsed < 1 ||
      parsed > this.staticConfig.maxResults
    )
      throw new Error(
        `Result limit must be between 1 and ${this.staticConfig.maxResults}.`,
      );
    return parsed;
  }

  private async resolveScope(auth: Auth): Promise<ResolvedScope> {
    const user = decodeDocument(
      await this.getDocument(auth, `kayttajat/${auth.uid}`),
    );
    const customerKey = asString(user.fields.asiakasAvain);
    const customerId = asString(user.fields.asiakasId);
    if (!customerKey || !customerId)
      throw new Error("The Lemonaid user has no active customer scope.");
    const customer = decodeDocument(
      await this.getDocument(auth, `customers/${customerKey}`),
    );
    const observedBusinessId = asString(customer.fields.ytunnus).replaceAll(
      " ",
      "",
    );
    if (observedBusinessId !== this.session.config.businessId) {
      throw new Error(
        `The signed-in Lemonaid company ${observedBusinessId || "unknown"} does not match the configured company.`,
      );
    }
    return { user, customer, customerKey, customerId };
  }

  private async payrollAccess(auth: Auth): Promise<PayrollAccess> {
    const response = (await this.requestJson(
      `${this.staticConfig.functionsOrigin}/palkkausFiAnnaToken`,
      auth,
      { method: "POST", body: JSON.stringify({ data: {} }) },
    )) as Record<string, unknown>;
    const result = asRecord(response.result || response.data || response);
    if (!result || result.e || result.error)
      throw new Error("Lemonaid could not open the payroll backend.");
    const details = asRecord(result.palkkausFiTiedot) || result;
    const token = asString(details.asiakkaanPalkkausfiToken);
    if (
      token.length < 32 ||
      token.length > 16_384 ||
      Array.from(token).some((character) => character.charCodeAt(0) < 33)
    )
      throw new Error("Lemonaid returned an invalid payroll access token.");
    const expires = Number(details.asiakkaanPalkkausfiTokenVanheneeMillis);
    if (Number.isFinite(expires) && expires <= Date.now())
      throw new Error("Lemonaid returned an expired payroll access token.");
    return {
      token,
      expiresAt: Number.isFinite(expires) ? expires : null,
    };
  }

  private async payrollCollection(
    path: string,
    token: string,
    maxResults: number,
  ): Promise<PayrollCollection> {
    const first = new URL(path, this.staticConfig.payrollOrigin);
    let next: string | null = first.toString();
    let totalCount: number | null = null;
    const byId = new Map<string, Record<string, unknown>>();
    for (let page = 0; next && page < 64; page += 1) {
      const response = await this.requestPayrollJson(next, token);
      const envelope = asRecord(response);
      const values = Array.isArray(response)
        ? response
        : Array.isArray(envelope?.items)
          ? envelope.items
          : Array.isArray(envelope?.value)
            ? envelope.value
            : [];
      if (!Array.isArray(response) && !envelope)
        throw new Error("The payroll backend returned an invalid list.");
      for (const value of values) {
        const item = asRecord(value);
        if (!item) continue;
        const id = asString(item.id);
        if (id) byId.set(id, item);
        if (byId.size >= maxResults) break;
      }
      const observedTotal = Number(
        envelope?.count ?? envelope?.["@odata.count"],
      );
      if (Number.isSafeInteger(observedTotal) && observedTotal >= 0)
        totalCount = observedTotal;
      const candidate = asString(
        envelope?.nextPageLink || envelope?.["@odata.nextLink"],
      );
      next = byId.size < maxResults && candidate ? candidate : null;
    }
    return {
      items: [...byId.values()],
      count: byId.size,
      totalCount,
      truncated:
        Boolean(next) ||
        byId.size >= maxResults ||
        (totalCount !== null && totalCount > byId.size),
    };
  }

  private async getDocument(
    auth: Auth,
    documentPath: string,
  ): Promise<FirestoreDocument> {
    const encodedPath = documentPath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return (await this.requestJson(
      `${this.staticConfig.firestoreOrigin}/v1/projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${encodedPath}`,
      auth,
    )) as FirestoreDocument;
  }

  private async getOptionalDocument(
    auth: Auth,
    documentPath: string,
  ): Promise<FirestoreDocument | null> {
    const encodedPath = documentPath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return (await this.requestJson(
      `${this.staticConfig.firestoreOrigin}/v1/projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${encodedPath}`,
      auth,
      {},
      true,
    )) as FirestoreDocument | null;
  }

  private async runMonthlyIndexQueries(
    auth: Auth,
    parentPath: string,
    collectionId: string,
    from: string,
    to: string,
    limit: number,
    fieldForMonth: (month: PortalMonth) => string,
  ): Promise<{
    documents: FirestoreDocument[];
    queriedMonths: number;
    queryWasFull: boolean;
  }> {
    const byPath = new Map<string, FirestoreDocument>();
    let queryWasFull = false;
    let queriedMonths = 0;
    const months = portalMonthsInRange(from, to);
    const concurrency = 8;
    for (let offset = 0; offset < months.length; offset += concurrency) {
      const batch = months.slice(offset, offset + concurrency);
      const batchDocuments = await Promise.all(
        batch.map((month) =>
          this.runIndexQuery(
            auth,
            parentPath,
            collectionId,
            fieldForMonth(month),
            limit,
          ),
        ),
      );
      queriedMonths += batch.length;
      for (const monthDocuments of batchDocuments) {
        for (const document of monthDocuments) {
          const path = document.name || "";
          if (path) byPath.set(path, document);
        }
        if (monthDocuments.length >= limit) queryWasFull = true;
      }
      if (byPath.size >= limit) {
        queryWasFull = true;
        break;
      }
    }
    const documents = [...byPath.values()]
      .sort((left, right) => {
        const leftDate = localDateNumber(decodeFields(left.fields || {})) || 0;
        const rightDate =
          localDateNumber(decodeFields(right.fields || {})) || 0;
        return (
          rightDate - leftDate ||
          (right.name || "").localeCompare(left.name || "")
        );
      })
      .slice(0, limit);
    return { documents, queriedMonths, queryWasFull };
  }

  private async runIndexQuery(
    auth: Auth,
    parentPath: string,
    collectionId: string,
    indexField: string,
    limit: number,
  ): Promise<FirestoreDocument[]> {
    const body = {
      structuredQuery: {
        from: [{ collectionId }],
        where: {
          fieldFilter: {
            field: { fieldPath: indexField },
            op: "GREATER_THAN",
            value: { integerValue: "-9999" },
          },
        },
        orderBy: [
          { field: { fieldPath: indexField }, direction: "DESCENDING" },
        ],
        limit,
      },
    };
    const encodedParent = parentPath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const response = await this.requestJson(
      `${this.staticConfig.firestoreOrigin}/v1/projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${encodedParent}:runQuery`,
      auth,
      { method: "POST", body: JSON.stringify(body) },
    );
    if (!Array.isArray(response))
      throw new Error("Lemonaid Firestore query returned an invalid response.");
    return response.flatMap((entry) =>
      entry.document ? [entry.document] : [],
    );
  }

  private async runCollectionQuery(
    auth: Auth,
    parentPath: string,
    collectionId: string,
    limit: number,
  ): Promise<FirestoreDocument[]> {
    const encodedParent = parentPath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const response = await this.requestJson(
      `${this.staticConfig.firestoreOrigin}/v1/projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${encodedParent}:runQuery`,
      auth,
      {
        method: "POST",
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId }],
            limit,
          },
        }),
      },
    );
    if (!Array.isArray(response))
      throw new Error("Lemonaid Firestore query returned an invalid response.");
    return response.flatMap((entry) =>
      entry.document ? [entry.document] : [],
    );
  }

  private async runOptionalCollectionQuery(
    auth: Auth,
    parentPath: string,
    collectionId: string,
    limit: number,
  ): Promise<{
    documents: FirestoreDocument[];
    unavailableReason: string | null;
  }> {
    try {
      return {
        documents: await this.runCollectionQuery(
          auth,
          parentPath,
          collectionId,
          limit,
        ),
        unavailableReason: null,
      };
    } catch (error) {
      if (error instanceof Error && error.message.includes("failed (403 at "))
        return { documents: [], unavailableReason: error.message };
      throw error;
    }
  }

  private async requestJson(
    url: string,
    auth: Auth,
    init: RequestInit = {},
    notFoundIsNull = false,
  ): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${auth.token}`);
    if (auth.appCheckToken)
      headers.set("X-Firebase-AppCheck", auth.appCheckToken);
    headers.set("Content-Type", "application/json");
    const response = await fetch(url, {
      ...init,
      headers,
      credentials: "omit",
      redirect: "error",
    });
    const text = await response.text();
    if (
      new TextEncoder().encode(text).byteLength >
      this.staticConfig.maxApiResponseBytes
    )
      throw new Error("Lemonaid API response exceeds the bridge limit.");
    let value: unknown;
    try {
      value = text ? JSON.parse(text) : {};
    } catch {
      throw new Error("Lemonaid API returned invalid JSON.");
    }
    if (!response.ok) {
      if (notFoundIsNull && response.status === 404) return null;
      const detail = value as { error?: { message?: string } | string };
      const message =
        typeof detail.error === "string"
          ? detail.error
          : detail.error?.message || response.statusText;
      const endpoint = new URL(url);
      throw new Error(
        `Lemonaid API request failed (${response.status} at ${endpoint.hostname}${endpoint.pathname}): ${message}`,
      );
    }
    if (!value || typeof value !== "object")
      throw new Error("Lemonaid API returned an invalid response shape.");
    return value;
  }

  private async requestBytes(
    url: string,
    auth: Auth,
  ): Promise<{
    bytes: Uint8Array<ArrayBuffer>;
    mimeType: string;
  }> {
    const headers = new Headers();
    headers.set("X-L", auth.token);
    if (auth.appCheckToken)
      headers.set("X-Firebase-AppCheck", auth.appCheckToken);
    const response = await fetch(url, {
      headers,
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok)
      throw new Error(
        `Lemonaid download failed (${response.status}): ${response.statusText}`,
      );
    const declared = Number(response.headers.get("content-length") || 0);
    if (
      Number.isFinite(declared) &&
      declared > this.session.config.maxDownloadBytes
    )
      throw new Error("Lemonaid download exceeds the configured size limit.");
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > this.session.config.maxDownloadBytes)
      throw new Error("Lemonaid download exceeds the configured size limit.");
    return {
      bytes: new Uint8Array(buffer),
      mimeType:
        response.headers.get("content-type")?.split(";", 1)[0]?.trim() ||
        "application/octet-stream",
    };
  }

  private async requestPayrollJson(
    path: string,
    token: string,
  ): Promise<unknown> {
    const url = new URL(path, this.staticConfig.payrollOrigin);
    if (
      url.origin !== this.staticConfig.payrollOrigin ||
      !url.pathname.startsWith("/v03/api/") ||
      url.searchParams.has("access_token")
    )
      throw new Error("The payroll backend returned an unsafe API link.");
    const headers = new Headers({
      Accept: "application/json, text/plain, */*; charset=UTF-8",
      Authorization: `Bearer ${token}`,
    });
    const response = await fetch(url, {
      method: "GET",
      headers,
      credentials: "omit",
      redirect: "error",
    });
    const text = await response.text();
    if (
      new TextEncoder().encode(text).byteLength >
      this.staticConfig.maxApiResponseBytes
    )
      throw new Error("Payroll API response exceeds the bridge limit.");
    let value: unknown;
    try {
      value = text ? JSON.parse(text) : {};
    } catch {
      throw new Error("The payroll backend returned invalid JSON.");
    }
    if (!response.ok) {
      const details = asRecord(value);
      const message = asString(
        details?.message || details?.error_description || details?.title,
      )
        .replace(/[\r\n\t]+/g, " ")
        .slice(0, 200);
      throw new Error(
        `Payroll API request failed (${response.status}): ${response.statusText}${message ? `: ${message}` : ""}`,
      );
    }
    if (!value || typeof value !== "object")
      throw new Error("The payroll backend returned an invalid response.");
    return value;
  }

  private async requestPayrollBytes(
    path: string,
    token: string,
  ): Promise<{ bytes: Uint8Array<ArrayBuffer>; mimeType: string }> {
    const url = new URL(path, this.staticConfig.payrollOrigin);
    if (
      url.origin !== this.staticConfig.payrollOrigin ||
      !/^\/v03\/api\/files\/[A-Za-z0-9_-]{1,160}\/stream$/.test(url.pathname) ||
      url.search
    )
      throw new Error("The payroll file link is unsafe.");
    const response = await fetch(url, {
      headers: new Headers({ Authorization: `Bearer ${token}` }),
      credentials: "omit",
      redirect: "error",
    });
    if (!response.ok)
      throw new Error(
        `Payroll file download failed (${response.status}): ${response.statusText}`,
      );
    const declared = Number(response.headers.get("content-length") || 0);
    if (
      Number.isFinite(declared) &&
      declared > this.session.config.maxDownloadBytes
    )
      throw new Error("Payroll file exceeds the configured size limit.");
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength > this.session.config.maxDownloadBytes)
      throw new Error("Payroll file exceeds the configured size limit.");
    return {
      bytes: new Uint8Array(buffer),
      mimeType:
        response.headers.get("content-type")?.split(";", 1)[0]?.trim() ||
        "application/octet-stream",
    };
  }
}

export const lemonaidReportTypes = Object.freeze(
  Object.keys(lemonaidReportBackendTypes),
);
