"use strict";
(() => {

  // src/extension/policy.ts
  var actionCapabilities = {
    doctor: [],
    "receipts.prepare": ["receipts.read", "receipts.write"],
    "receipts.attachment.prepare": [
      "receipts.read",
      "receipts.attachments.write"
    ],
    "profile.get": ["profile.read"],
    "accounting.status": ["accounting.read"],
    "receipts.list": ["receipts.read"],
    "receipts.get": ["receipts.read"],
    "receipts.pdf.download": ["receipts.read", "files.download"],
    "invoices.list": ["invoices.read"],
    "invoices.inventory": ["invoices.read"],
    "invoices.get": ["invoices.read"],
    "invoices.pdf.download": ["invoices.read", "files.download"],
    "invoices.attachment.download": ["invoices.read", "files.download"],
    "reports.get": ["reports.read"],
    "reports.pdf.download": ["reports.read", "files.download"],
    "documents.list": ["documents.read"],
    "documents.pdf.download": ["documents.read", "files.download"],
    "payroll.inventory": ["payroll.read"],
    "payroll.record.get": ["payroll.read"],
    "payroll.file.download": ["payroll.read", "files.download"],
    "bank-statements.prepare": ["bank-statements.write"]
  };
  var supportedCapabilities = new Set(Object.values(actionCapabilities).flat());
  function isBridgeAction(action) {
    return Object.hasOwn(actionCapabilities, action);
  }
  function requiredCapabilities(action) {
    return isBridgeAction(action) ? actionCapabilities[action] : null;
  }

  // src/extension/commands.ts
  class CommandService {
    session;
    api;
    requestAuth;
    handlers;
    constructor(session, api, requestAuth) {
      this.session = session;
      this.api = api;
      this.requestAuth = requestAuth;
      this.handlers = {
        doctor: (auth) => this.api.doctor(auth),
        "profile.get": (auth) => this.api.profile(auth),
        "accounting.status": (auth) => this.api.accountingStatus(auth),
        "receipts.list": (auth, params) => this.api.listReceipts(auth, params),
        "receipts.get": (auth, params) => this.api.receipt(auth, params),
        "invoices.list": (auth, params) => this.api.listInvoices(auth, params),
        "invoices.inventory": (auth, params) => this.api.invoiceInventory(auth, params),
        "invoices.get": (auth, params) => this.api.invoice(auth, params),
        "reports.get": (auth, params) => this.api.report(auth, params),
        "documents.list": (auth) => this.api.listDocuments(auth),
        "payroll.inventory": (auth, params) => this.api.payrollInventory(auth, params),
        "payroll.record.get": (auth, params) => this.api.payrollRecord(auth, params)
      };
    }
    async handle(message) {
      const action = message.action || "";
      if (!isBridgeAction(action))
        throw new Error("The local helper requested an unsupported action.");
      if (action === "receipts.prepare" || action === "receipts.attachment.prepare" || action === "bank-statements.prepare" || action === "receipts.pdf.download" || action === "invoices.pdf.download" || action === "invoices.attachment.download" || action === "reports.pdf.download" || action === "documents.pdf.download" || action === "payroll.file.download")
        throw new Error("This action requires a native file transfer.");
      const requirements = requiredCapabilities(action);
      if (!requirements)
        throw new Error("The local helper requested an unsupported action.");
      this.session.requireCapabilities(...requirements);
      const auth = await this.requestAuth();
      return this.handlers[action](auth, message.params || {});
    }
  }

  // src/extension/lemonaid-api.ts
  var receiptCategories = new Set([
    "all",
    "purchase",
    "sales",
    "bank",
    "payroll",
    "purchase-invoice",
    "payment"
  ]);
  var lemonaidReportBackendTypes = Object.freeze({
    income: "1",
    balance: "2",
    "gross-income": "21",
    "official-income": "4",
    "official-balance": "5"
  });
  var lemonaidPdfReportBackendTypes = Object.freeze({
    income: "1",
    balance: "2",
    "general-ledger": "3",
    "official-income": "4",
    "official-balance": "5",
    "official-combined": "12",
    "gross-income": "21",
    combined: "23"
  });
  var payrollCollections = Object.freeze({
    calculation: "/v03/api/calculations/category/all",
    payroll: "/v03/api/payroll/odata",
    employment: "/v03/api/employments?activeDate=all",
    taxcard: "/v03/api/taxcards",
    file: "/v03/api/files"
  });
  function payrollRecordPath(recordType, recordId) {
    validateRecordId(recordId);
    const prefix = {
      calculation: "/v03/api/calculations",
      payroll: "/v03/api/payroll",
      employment: "/v03/api/employments",
      taxcard: "/v03/api/taxcards"
    }[recordType];
    return prefix ? `${prefix}/${encodeURIComponent(recordId)}` : null;
  }
  function asString(value) {
    if (typeof value === "string")
      return value;
    if (typeof value === "number" && Number.isFinite(value))
      return String(value);
    return "";
  }
  function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
  }
  function asRecord(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  }
  function documentUri(metadata, field, versionId, language) {
    const uris = asRecord(metadata[field]);
    return asString(uris?.[`${versionId}_${language}`]);
  }
  function selectCompanyDocumentDownload(fiscalYearId, documentType, language, metadata, signatures, annualMeeting) {
    validateRecordId(fiscalYearId);
    if (!new Set(["fi", "en"]).has(language))
      throw new Error("Unsupported company document language.");
    if (documentType === "financial-statement") {
      if (language !== "fi")
        throw new Error("The Lemonaid portal exposes financial statements in Finnish.");
      const versionId = asString(metadata?.viimeisinTilinpaatosVersioAvain);
      const uri = metadata ? documentUri(metadata, "tilinpaatosPdfienUrit", versionId, language) : "";
      if (!versionId || !uri)
        throw new Error("This fiscal year has no downloadable financial statement.");
      return { functionName: "tilinpaatosPdfDownload", data: { uri } };
    }
    if (documentType === "board-minutes") {
      if (language !== "fi")
        throw new Error("The Lemonaid portal exposes board minutes in Finnish.");
      const versionId = asString(metadata?.viimeisinTilinpaatosVersioAvain);
      const uri = metadata ? documentUri(metadata, "hallituksenPoytakirjaPdfienUrit", versionId, language) : "";
      if (!versionId || !uri || !signatures?.boardMinutesNumber)
        throw new Error("This fiscal year has no downloadable board minutes.");
      return {
        functionName: "hallituksenPoytakirjaPdfDownload",
        data: { uri }
      };
    }
    if (documentType === "annual-meeting-minutes") {
      const annualFiscalYear = asRecord(annualMeeting?.tilikausi);
      if (asString(annualFiscalYear?.avain) !== fiscalYearId)
        throw new Error("The annual meeting minutes do not belong to this fiscal year.");
      const pdfKey = asString(annualMeeting?.finalPdfAvain || annualMeeting?.avain);
      if (!pdfKey)
        throw new Error("This fiscal year has no downloadable annual meeting minutes.");
      return {
        functionName: "yhtiokokousPdfDownload",
        data: {
          pdfAvain: pdfKey,
          tilikausiAvain: fiscalYearId,
          kieli: language
        }
      };
    }
    throw new Error("Unsupported company document type.");
  }
  function decodeFirestoreValue(value) {
    if (!value)
      return null;
    if ("nullValue" in value)
      return null;
    if ("booleanValue" in value)
      return value.booleanValue;
    if ("stringValue" in value)
      return value.stringValue;
    if ("timestampValue" in value)
      return value.timestampValue;
    if ("referenceValue" in value)
      return value.referenceValue;
    if ("bytesValue" in value)
      return value.bytesValue;
    if ("doubleValue" in value)
      return Number(value.doubleValue);
    if ("integerValue" in value) {
      const integer = String(value.integerValue);
      const parsed = Number(integer);
      return Number.isSafeInteger(parsed) ? parsed : integer;
    }
    if ("geoPointValue" in value)
      return value.geoPointValue;
    if ("arrayValue" in value) {
      const values = value.arrayValue.values;
      return (values || []).map((entry) => decodeFirestoreValue(entry));
    }
    if ("mapValue" in value) {
      const fields = value.mapValue.fields;
      return decodeFields(fields || {});
    }
    return null;
  }
  function decodeFields(fields) {
    return Object.fromEntries(Object.entries(fields).map(([key, value]) => [
      key,
      decodeFirestoreValue(value)
    ]));
  }
  function decodeDocument(document2) {
    const path = document2.name || "";
    return {
      id: path.split("/").pop() || "",
      path,
      createTime: document2.createTime || null,
      updateTime: document2.updateTime || null,
      fields: decodeFields(document2.fields || {})
    };
  }
  function encodeLemonaidDate(value) {
    return Number(value.slice(2).replaceAll("-", ""));
  }
  function fullDateNumber(value) {
    return Number(value.replaceAll("-", ""));
  }
  function portalMonthsInRange(from, to) {
    const start = new Date(`${from}T00:00:00Z`);
    const end = new Date(`${to}T00:00:00Z`);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end)
      throw new Error("A valid ascending Lemonaid date range is required.");
    const months = [];
    let year = end.getUTCFullYear();
    let month = end.getUTCMonth() + 1;
    const startYear = start.getUTCFullYear();
    const startMonth = start.getUTCMonth() + 1;
    while (year > startYear || year === startYear && month >= startMonth) {
      months.push({
        year,
        month,
        suffix: `${String(year).slice(2)}p${month - 1}`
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
  function localDateNumber(fields) {
    for (const candidate of [fields.p, fields.localPvm, fields.pvml]) {
      if (typeof candidate === "number" && Number.isInteger(candidate)) {
        if (candidate >= 1e7 && candidate <= 99991231)
          return candidate;
        if (candidate >= 101 && candidate <= 991231)
          return 20000000 + candidate;
      }
      if (candidate && typeof candidate === "object") {
        const date = candidate;
        const year = Number(date.year);
        const month = Number(date.month);
        const day = Number(date.day);
        if (Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day) && year >= 2000 && month >= 1 && month <= 12 && day >= 1 && day <= 31)
          return year * 1e4 + month * 100 + day;
      }
    }
    return null;
  }
  function categoryForReceipt(fields) {
    if (fields.type === "einvoice")
      return "purchase-invoice";
    if (fields.type === "payment")
      return "payment";
    const paymentMethod = Number(fields.maksutapa);
    if (paymentMethod === 47)
      return "bank";
    if (paymentMethod === 48)
      return "payroll";
    if (paymentMethod === 49)
      return "sales";
    return "purchase";
  }
  function validateRecordId(value) {
    const id = asString(value);
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(id))
      throw new Error("A valid Lemonaid record ID is required.");
    return id;
  }
  function containsFileName(value, expected) {
    if (typeof value === "string")
      return value === expected;
    if (Array.isArray(value))
      return value.some((entry) => containsFileName(entry, expected));
    if (value && typeof value === "object")
      return Object.entries(value).some(([key, entry]) => (key === "nimi" || key === "name" || key === "fileName") && entry === expected || containsFileName(entry, expected));
    return false;
  }
  function findObjectById(value, expected) {
    if (!value || typeof value !== "object")
      return null;
    if (!Array.isArray(value)) {
      const record = value;
      if (record.avain === expected || record.id === expected)
        return record;
      for (const child of Object.values(record)) {
        const match = findObjectById(child, expected);
        if (match)
          return match;
      }
    } else {
      for (const child of value) {
        const match = findObjectById(child, expected);
        if (match)
          return match;
      }
    }
    return null;
  }
  function safeDownloadName(value, fallback) {
    const name = Array.from(asString(value), (character) => {
      const code = character.charCodeAt(0);
      return character === "/" || character === "\\" || code === 0 || code < 32 || code === 127 ? "_" : character;
    }).join("").trim();
    return name && name !== "." && name !== ".." ? name.slice(0, 180) : fallback;
  }
  function monthBounds(month) {
    const [yearValue, monthValue] = month.split("-").map(Number);
    const year = yearValue || 0;
    const numericMonth = monthValue || 0;
    const lastDay = new Date(Date.UTC(year, numericMonth, 0)).getUTCDate();
    return [`${month}-01`, `${month}-${String(lastDay).padStart(2, "0")}`];
  }
  function decodeBase64(value) {
    if (value.length < 4 || value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
      throw new Error("Lemonaid returned an invalid base64 file.");
    const binary = atob(value);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let index = 0;index < binary.length; index += 1)
      bytes[index] = binary.charCodeAt(index);
    return bytes;
  }
  function assertPdf(bytes) {
    if (bytes.length < 5 || String.fromCharCode(...bytes.subarray(0, 5)) !== "%PDF-")
      throw new Error("Lemonaid download is not a PDF file.");
  }

  class LemonaidApi {
    staticConfig;
    session;
    constructor(staticConfig, session) {
      this.staticConfig = staticConfig;
      this.session = session;
    }
    async doctor(auth) {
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
        extensionVersion: this.session.extensionVersion
      };
    }
    async profile(auth) {
      const scope = await this.resolveScope(auth);
      return {
        businessId: this.session.config.businessId,
        customerKey: scope.customerKey,
        customerId: scope.customerId,
        user: scope.user,
        customer: scope.customer
      };
    }
    async accountingStatus(auth) {
      const scope = await this.resolveScope(auth);
      const document2 = await this.getDocument(auth, `customers/${scope.customerKey}/customer-accounting-status-per-month/${scope.customerKey}`);
      return {
        businessId: this.session.config.businessId,
        customerKey: scope.customerKey,
        status: decodeDocument(document2)
      };
    }
    async listReceipts(auth, params) {
      const scope = await this.resolveScope(auth);
      const from = asString(params.from);
      const to = asString(params.to);
      const category = asString(params.category) || "all";
      const maxResults = this.boundedResults(params.maxResults);
      if (!receiptCategories.has(category))
        throw new Error("Unsupported receipt category.");
      const queryLimit = Math.min(this.staticConfig.maxResults, Math.max(maxResults + 1, maxResults * 4));
      const { documents, queriedMonths, queryWasFull } = await this.runMonthlyIndexQueries(auth, `kuitit/${scope.customerId}`, "kuitit", from, to, queryLimit, (month) => `haku.ar1${month.suffix}`);
      const fromNumber = fullDateNumber(from);
      const toNumber = fullDateNumber(to);
      const decoded = documents.map(decodeDocument).map((document2) => ({
        ...document2,
        category: categoryForReceipt(document2.fields)
      })).filter((document2) => {
        const date = localDateNumber(document2.fields);
        return date !== null && date >= fromNumber && date <= toNumber;
      });
      const filtered = decoded.filter((document2) => category === "all" || document2.category === category).slice(0, maxResults);
      return {
        businessId: this.session.config.businessId,
        from,
        to,
        category,
        count: filtered.length,
        scannedCount: decoded.length,
        queriedMonths,
        truncated: queryWasFull || filtered.length === maxResults || decoded.length >= queryLimit,
        results: filtered
      };
    }
    async receipt(auth, params) {
      const scope = await this.resolveScope(auth);
      const recordId = validateRecordId(params.recordId);
      const document2 = decodeDocument(await this.getDocument(auth, `kuitit/${scope.customerId}/kuitit/${recordId}`));
      const history = await this.runCollectionQuery(auth, `kuitit/${scope.customerId}/kuitit/${recordId}`, "historia", this.staticConfig.maxResults);
      return {
        businessId: this.session.config.businessId,
        category: categoryForReceipt(document2.fields),
        record: document2,
        history: history.map(decodeDocument)
      };
    }
    async receiptPdf(auth, params) {
      const scope = await this.resolveScope(auth);
      const recordId = validateRecordId(params.recordId);
      const document2 = decodeDocument(await this.getDocument(auth, `kuitit/${scope.customerId}/kuitit/${recordId}`));
      const sourcePath = `/api/1/kuitit/lataa/pdf/${recordId}`;
      const download = await this.requestBytes(`${this.staticConfig.functionsOrigin}/kuittiLataaPdf?a=${encodeURIComponent(sourcePath)}`, auth);
      try {
        assertPdf(download.bytes);
      } catch {
        const signature = [...download.bytes.subarray(0, 8)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
        throw new Error(`Lemonaid receipt download is not a PDF (${download.mimeType}, ${download.bytes.length} bytes, signature ${signature || "empty"}).`);
      }
      return {
        bytes: download.bytes,
        fileName: `lemonaid-receipt-${recordId}.pdf`,
        mimeType: "application/pdf",
        metadata: {
          businessId: this.session.config.businessId,
          recordId,
          category: categoryForReceipt(document2.fields)
        }
      };
    }
    async listInvoices(auth, params) {
      const scope = await this.resolveScope(auth);
      const from = asString(params.from);
      const to = asString(params.to);
      const maxResults = this.boundedResults(params.maxResults);
      const queryLimit = Math.min(this.staticConfig.maxResults, maxResults + 1);
      const { documents, queriedMonths, queryWasFull } = await this.runMonthlyIndexQueries(auth, `laskut/${scope.customerId}`, "laskut", from, to, queryLimit, (month) => `haku.c${month.suffix}`);
      const fromNumber = fullDateNumber(from);
      const toNumber = fullDateNumber(to);
      const decoded = documents.map(decodeDocument).filter((document2) => {
        const date = localDateNumber(document2.fields);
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
        truncated: queryWasFull || results.length === maxResults || decoded.length >= queryLimit,
        results
      };
    }
    async invoiceInventory(auth, params) {
      const scope = await this.resolveScope(auth);
      const maxResults = this.boundedResults(params.maxResults);
      const queryLimit = Math.min(this.staticConfig.maxResults, maxResults + 1);
      const customerParent = `laskut/${scope.customerId}`;
      const companyParent = `customers/${scope.customerKey}`;
      const [
        customerDocuments,
        productDocuments,
        recurringDocuments,
        settingsDocument,
        customerTypeaheadDocument,
        productTypeaheadDocument
      ] = await Promise.all([
        this.runCollectionQuery(auth, customerParent, "asiakkaat", queryLimit),
        this.runCollectionQuery(auth, customerParent, "tuotteet", queryLimit),
        this.runCollectionQuery(auth, companyParent, "customer-laskut-toistuvat", queryLimit),
        this.getOptionalDocument(auth, `${companyParent}/customer-invoices-settings/${scope.customerKey}`),
        this.getOptionalDocument(auth, `laskut/${scope.customerId}_typeahead_asiakas`),
        this.getOptionalDocument(auth, `laskut/${scope.customerId}_typeahead_tuote`)
      ]);
      const customers = customerDocuments.slice(0, maxResults);
      const products = productDocuments.slice(0, maxResults);
      const recurring = recurringDocuments.slice(0, maxResults);
      const recurringInvoices = await Promise.all(recurring.map(async (document2) => {
        const record = decodeDocument(document2);
        const history = await this.runCollectionQuery(auth, `${companyParent}/customer-laskut-toistuvat/${validateRecordId(record.id)}`, "historia", this.staticConfig.maxResults);
        return { record, history: history.map(decodeDocument) };
      }));
      return {
        businessId: this.session.config.businessId,
        customerKey: scope.customerKey,
        customerId: scope.customerId,
        maxResults,
        customers: {
          count: customers.length,
          truncated: customerDocuments.length > maxResults,
          results: customers.map(decodeDocument)
        },
        products: {
          count: products.length,
          truncated: productDocuments.length > maxResults,
          results: products.map(decodeDocument)
        },
        recurringInvoices: {
          count: recurringInvoices.length,
          truncated: recurringDocuments.length > maxResults,
          results: recurringInvoices
        },
        settings: settingsDocument ? decodeDocument(settingsDocument) : null,
        customerTypeahead: customerTypeaheadDocument ? decodeDocument(customerTypeaheadDocument) : null,
        productTypeahead: productTypeaheadDocument ? decodeDocument(productTypeaheadDocument) : null
      };
    }
    async invoice(auth, params) {
      const scope = await this.resolveScope(auth);
      const recordId = validateRecordId(params.recordId);
      const parentPath = `laskut/${scope.customerId}/laskut/${recordId}`;
      const [history, receivables, activity] = await Promise.all([
        this.runCollectionQuery(auth, parentPath, "historia", this.staticConfig.maxResults),
        this.runCollectionQuery(auth, parentPath, "lasku-reskontra", this.staticConfig.maxResults),
        this.runCollectionQuery(auth, parentPath, "toimintaloki", this.staticConfig.maxResults)
      ]);
      return {
        businessId: this.session.config.businessId,
        record: decodeDocument(await this.getDocument(auth, `laskut/${scope.customerId}/laskut/${recordId}`)),
        history: history.map(decodeDocument),
        receivables: receivables.map(decodeDocument),
        activity: activity.map(decodeDocument)
      };
    }
    async invoicePdf(auth, params) {
      const scope = await this.resolveScope(auth);
      const recordId = validateRecordId(params.recordId);
      const versionId = validateRecordId(params.versionId);
      const record = decodeDocument(await this.getDocument(auth, `laskut/${scope.customerId}/laskut/${recordId}`));
      if (!findObjectById(record.fields, versionId))
        throw new Error("The invoice version does not belong to this record.");
      const sourcePath = `/api/1/laskut/lataaPdf/laskut/${scope.customerId}/${versionId}.pdf`;
      const download = await this.requestBytes(`${this.staticConfig.functionsOrigin}/laskuLataaPdf?a=${encodeURIComponent(sourcePath)}&time=${Date.now()}`, auth);
      assertPdf(download.bytes);
      return {
        bytes: download.bytes,
        fileName: `lemonaid-invoice-${recordId}-${versionId}.pdf`,
        mimeType: "application/pdf",
        metadata: {
          businessId: this.session.config.businessId,
          recordId,
          versionId
        }
      };
    }
    async invoiceAttachment(auth, params) {
      const scope = await this.resolveScope(auth);
      const recordId = validateRecordId(params.recordId);
      const versionId = validateRecordId(params.versionId);
      const attachmentId = validateRecordId(params.attachmentId);
      const record = decodeDocument(await this.getDocument(auth, `laskut/${scope.customerId}/laskut/${recordId}`));
      const version = findObjectById(record.fields, versionId);
      if (!version)
        throw new Error("The invoice version does not belong to this record.");
      const attachment = findObjectById(version.liitteet, attachmentId);
      if (!attachment)
        throw new Error("The attachment does not belong to this invoice version.");
      const sourcePath = `/api/1/laskut/lataaLiitetiedosto/laskut/${scope.customerId}/liitetiedostot/${attachmentId}`;
      const download = await this.requestBytes(`${this.staticConfig.functionsOrigin}/laskuLataaLiitetiedosto?a=${encodeURIComponent(sourcePath)}&time=${Date.now()}`, auth);
      if (!download.bytes.length || download.mimeType.startsWith("text/"))
        throw new Error("Lemonaid returned an invalid invoice attachment.");
      return {
        bytes: download.bytes,
        fileName: safeDownloadName(attachment.nimi, `lemonaid-invoice-attachment-${attachmentId}`),
        mimeType: download.mimeType,
        metadata: {
          businessId: this.session.config.businessId,
          recordId,
          versionId,
          attachmentId
        }
      };
    }
    async receiptPreparationSnapshot(auth, params) {
      const scope = await this.resolveScope(auth);
      const company = {
        businessId: this.session.config.businessId,
        customerId: scope.customerId,
        customerKey: scope.customerKey,
        companyName: scope.customer.fields.nimi
      };
      if (params.recordId) {
        const id = validateRecordId(params.recordId);
        const path = `kuitit/${scope.customerId}/kuitit/${id}`;
        const document2 = await this.getDocument(auth, path);
        if (document2.name !== `projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${path}`)
          throw new Error("Receipt response does not identify the exact company and target.");
        const record = decodeDocument(document2);
        return { company, record, category: categoryForReceipt(record.fields) };
      }
      const date = params.date || "";
      const { documents, queriedMonths, queryWasFull } = await this.runMonthlyIndexQueries(auth, `kuitit/${scope.customerId}`, "kuitit", date, date, this.staticConfig.maxResults, (month) => `haku.ar1${month.suffix}`);
      if (queryWasFull || queriedMonths !== 1 || documents.length >= this.staticConfig.maxResults)
        throw new Error("Duplicate search is incomplete. No authorization or duplicate override can bypass this; inspect the month manually.");
      const prefix = `projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/kuitit/${scope.customerId}/kuitit/`;
      if (documents.some((document2) => !document2.name?.startsWith(prefix) || document2.name.slice(prefix.length).includes("/")))
        throw new Error("Duplicate search returned a record outside the configured company.");
      const records = documents.map(decodeDocument);
      if (records.some((record) => localDateNumber(record.fields) === null))
        throw new Error("Duplicate search contains records without a usable date; refusing preparation.");
      return {
        company,
        complete: true,
        queriedMonths,
        records: records.filter((record) => localDateNumber(record.fields) === fullDateNumber(date) && record.fields.poistettu !== true)
      };
    }
    async assertStatementNotDuplicate(auth, statementMonth, fileName) {
      const scope = await this.resolveScope(auth);
      const [from, to] = monthBounds(statementMonth);
      const { documents } = await this.runMonthlyIndexQueries(auth, `kuitit/${scope.customerId}`, "kuitit", from, to, this.staticConfig.maxResults, (month) => `haku.ar1${month.suffix}`);
      const bankStatements = documents.map(decodeDocument).filter((document2) => categoryForReceipt(document2.fields) === "bank");
      const duplicate = bankStatements.find((document2) => containsFileName(document2.fields.alkuperaiset, fileName));
      if (duplicate)
        throw new Error(`Lemonaid already contains a bank statement named ${fileName} for ${statementMonth}.`);
      return {
        businessId: this.session.config.businessId,
        statementMonth,
        existingBankStatementCount: bankStatements.length
      };
    }
    async report(auth, params) {
      const scope = await this.resolveScope(auth);
      const reportType = asString(params.reportType);
      const backendType = lemonaidReportBackendTypes[reportType];
      if (!backendType)
        throw new Error("Unsupported Lemonaid report type.");
      const from = asString(params.from);
      const to = asString(params.to);
      const language = asString(params.language) || "fi";
      const accounts = Array.isArray(params.accounts) ? params.accounts.map(asString).filter(Boolean) : [];
      const fullHistoryAccounts = Array.isArray(params.fullHistoryAccounts) ? params.fullHistoryAccounts.map(asString).filter(Boolean) : [];
      const data = {
        a: scope.customerKey,
        k: language,
        w: backendType,
        s: encodeLemonaidDate(from),
        e: encodeLemonaidDate(to)
      };
      if (accounts.length)
        data.f = accounts;
      if (fullHistoryAccounts.length)
        data.ff = fullHistoryAccounts;
      const response = await this.requestJson(`${this.staticConfig.functionsOrigin}/pyydaRaporttiLemonatorista`, auth, { method: "POST", body: JSON.stringify({ data }) });
      const result = response.result || response.data || response;
      if (result.e)
        throw new Error(`Lemonaid report failed: ${typeof result.e === "string" ? result.e : JSON.stringify(result.e)}`);
      return {
        businessId: this.session.config.businessId,
        reportType,
        backendType,
        from,
        to,
        language,
        accounts,
        fullHistoryAccounts,
        report: result.data || result
      };
    }
    async reportPdf(auth, params) {
      const scope = await this.resolveScope(auth);
      const reportType = asString(params.reportType);
      const backendType = lemonaidPdfReportBackendTypes[reportType];
      if (!backendType)
        throw new Error("Unsupported Lemonaid PDF report type.");
      const from = asString(params.from);
      const to = asString(params.to);
      const language = asString(params.language) || "fi";
      const response = await this.requestJson(`${this.staticConfig.functionsOrigin}/pyydaRaportinPdfLemonatorista`, auth, {
        method: "POST",
        body: JSON.stringify({
          data: {
            a: scope.customerKey,
            k: language,
            w: backendType,
            s: encodeLemonaidDate(from),
            e: encodeLemonaidDate(to)
          }
        })
      });
      const result = response.result || response.data || response;
      if (result.e)
        throw new Error(`Lemonaid report download failed: ${typeof result.e === "string" ? result.e : JSON.stringify(result.e)}`);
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
          language
        }
      };
    }
    async listDocuments(auth) {
      const scope = await this.resolveScope(auth);
      const fiscalYears = Array.isArray(scope.customer.fields.tilikaudet) ? scope.customer.fields.tilikaudet.map(asRecord).filter((value) => value !== null) : [];
      const documents = await Promise.all(fiscalYears.map(async (fiscalYear) => {
        const fiscalYearId = validateRecordId(fiscalYear.avain);
        const parent = `customers/${scope.customerKey}`;
        const [metadataDocument, annualMeetingDocument] = await Promise.all([
          this.getOptionalDocument(auth, `${parent}/tilinpaatos-export-metadata/${fiscalYearId}`),
          this.getOptionalDocument(auth, `${parent}/yhtiokokouksen-poytakirja/${fiscalYearId}`)
        ]);
        const metadata = metadataDocument ? decodeDocument(metadataDocument) : null;
        const annualMeeting = annualMeetingDocument ? decodeDocument(annualMeetingDocument) : null;
        const versionId = asString(metadata?.fields.viimeisinTilinpaatosVersioAvain);
        const signaturesDocument = versionId ? await this.getOptionalDocument(auth, `${parent}/tilinpaatos-signatures/${validateRecordId(versionId)}`) : null;
        const signatures = signaturesDocument ? decodeDocument(signaturesDocument) : null;
        const [signatureHistory, annualMeetingHistory] = await Promise.all([
          versionId ? this.runOptionalCollectionQuery(auth, `${parent}/tilinpaatos-signatures/${versionId}`, "tilinpaatos-signatures-history", this.staticConfig.maxResults) : Promise.resolve({ documents: [], unavailableReason: null }),
          annualMeeting ? this.runOptionalCollectionQuery(auth, `${parent}/yhtiokokouksen-poytakirja/${fiscalYearId}`, "yhtiokokouksen-poytakirja-history", this.staticConfig.maxResults) : Promise.resolve({ documents: [], unavailableReason: null })
        ]);
        const financialStatementUri = metadata ? documentUri(metadata.fields, "tilinpaatosPdfienUrit", versionId, "fi") : "";
        const boardMinutesUri = metadata ? documentUri(metadata.fields, "hallituksenPoytakirjaPdfienUrit", versionId, "fi") : "";
        const annualFields = annualMeeting?.fields || null;
        const annualFiscalYear = asRecord(annualFields?.tilikausi);
        return {
          fiscalYearId,
          fiscalYear,
          availability: {
            financialStatement: Boolean(versionId && financialStatementUri),
            boardMinutes: Boolean(versionId && boardMinutesUri && signatures?.fields.boardMinutesNumber),
            annualMeetingMinutes: Boolean(asString(annualFiscalYear?.avain) === fiscalYearId && asString(annualFields?.finalPdfAvain || annualFields?.avain))
          },
          metadata,
          signatures,
          signatureHistory: signatureHistory.documents.map(decodeDocument),
          signatureHistoryUnavailableReason: signatureHistory.unavailableReason,
          annualMeeting,
          annualMeetingHistory: annualMeetingHistory.documents.map(decodeDocument),
          annualMeetingHistoryUnavailableReason: annualMeetingHistory.unavailableReason
        };
      }));
      return {
        businessId: this.session.config.businessId,
        customerKey: scope.customerKey,
        count: documents.length,
        documents
      };
    }
    async documentPdf(auth, params) {
      const scope = await this.resolveScope(auth);
      const fiscalYearId = validateRecordId(params.fiscalYearId);
      const documentType = asString(params.documentType);
      const language = asString(params.language) || "fi";
      const fiscalYears = Array.isArray(scope.customer.fields.tilikaudet) ? scope.customer.fields.tilikaudet : [];
      if (!fiscalYears.some((value) => asString(asRecord(value)?.avain) === fiscalYearId))
        throw new Error("The requested fiscal year does not belong to this company.");
      const parent = `customers/${scope.customerKey}`;
      const metadataDocument = await this.getOptionalDocument(auth, `${parent}/tilinpaatos-export-metadata/${fiscalYearId}`);
      const metadata = metadataDocument ? decodeDocument(metadataDocument).fields : null;
      const versionId = asString(metadata?.viimeisinTilinpaatosVersioAvain);
      const signaturesDocument = versionId ? await this.getOptionalDocument(auth, `${parent}/tilinpaatos-signatures/${validateRecordId(versionId)}`) : null;
      const annualMeetingDocument = await this.getOptionalDocument(auth, `${parent}/yhtiokokouksen-poytakirja/${fiscalYearId}`);
      const request = selectCompanyDocumentDownload(fiscalYearId, documentType, language, metadata, signaturesDocument ? decodeDocument(signaturesDocument).fields : null, annualMeetingDocument ? decodeDocument(annualMeetingDocument).fields : null);
      const response = await this.requestJson(`${this.staticConfig.functionsOrigin}/${request.functionName}`, auth, {
        method: "POST",
        body: JSON.stringify({ data: request.data })
      });
      const result = response.result || response.data || response;
      if (result.e)
        throw new Error(`Lemonaid company document download failed: ${typeof result.e === "string" ? result.e : JSON.stringify(result.e)}`);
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
          language
        }
      };
    }
    async payrollInventory(auth, params) {
      const scope = await this.resolveScope(auth);
      const maxResults = this.boundedResults(params.maxResults);
      const access = await this.payrollAccess(auth);
      const [calculations, payrolls, employments, taxcards, files, settings] = await Promise.all([
        this.payrollCollection(payrollCollections.calculation, access.token, maxResults).catch((error) => {
          throw new Error(`Payroll calculations inventory failed: ${errorMessage(error)}`);
        }),
        this.payrollCollection(payrollCollections.payroll, access.token, maxResults).catch((error) => {
          throw new Error(`Payrolls inventory failed: ${errorMessage(error)}`);
        }),
        this.payrollCollection(payrollCollections.employment, access.token, maxResults).catch((error) => {
          throw new Error(`Payroll employments inventory failed: ${errorMessage(error)}`);
        }),
        this.payrollCollection(payrollCollections.taxcard, access.token, maxResults).catch((error) => {
          throw new Error(`Payroll tax cards inventory failed: ${errorMessage(error)}`);
        }),
        this.payrollCollection(payrollCollections.file, access.token, maxResults).catch((error) => {
          throw new Error(`Payroll files inventory failed: ${errorMessage(error)}`);
        }),
        this.requestPayrollJson("/v03/api/settings/company", access.token).catch((error) => {
          throw new Error(`Payroll settings inventory failed: ${errorMessage(error)}`);
        })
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
        settings
      };
    }
    async payrollRecord(auth, params) {
      const scope = await this.resolveScope(auth);
      const recordType = asString(params.recordType);
      const recordId = validateRecordId(params.recordId);
      const collectionPath = payrollCollections[recordType];
      if (!collectionPath)
        throw new Error("Unsupported payroll record type.");
      const access = await this.payrollAccess(auth);
      const inventory = await this.payrollCollection(collectionPath, access.token, this.staticConfig.maxResults);
      const inventoryRecord = inventory.items.find((item) => asString(item.id) === recordId);
      if (!inventoryRecord)
        throw new Error("The payroll record is outside the current company inventory.");
      const path = payrollRecordPath(recordType, recordId);
      const record = path ? await this.requestPayrollJson(path, access.token) : inventoryRecord;
      if (recordType === "calculation") {
        const calculation = asRecord(record);
        const employer = asRecord(calculation?.employer);
        const observedBusinessId = asString(employer?.officialId || asRecord(employer?.paymentData)?.officialId).replaceAll(" ", "");
        if (observedBusinessId && observedBusinessId !== this.session.config.businessId)
          throw new Error("The payroll calculation does not belong to the configured company.");
      }
      return {
        businessId: this.session.config.businessId,
        customerKey: scope.customerKey,
        recordType,
        recordId,
        inventoryRecord,
        record
      };
    }
    async payrollFile(auth, params) {
      const scope = await this.resolveScope(auth);
      const fileId = validateRecordId(params.fileId);
      const access = await this.payrollAccess(auth);
      const inventory = await this.payrollCollection(payrollCollections.file, access.token, this.staticConfig.maxResults);
      const file = inventory.items.find((item) => asString(item.id) === fileId);
      if (!file)
        throw new Error("The payroll file is outside the current company inventory.");
      const download = await this.requestPayrollBytes(`/v03/api/files/${encodeURIComponent(fileId)}/stream`, access.token);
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
          updatedAt: file.updatedAt || null
        }
      };
    }
    boundedResults(value) {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > this.staticConfig.maxResults)
        throw new Error(`Result limit must be between 1 and ${this.staticConfig.maxResults}.`);
      return parsed;
    }
    async resolveScope(auth) {
      const user = decodeDocument(await this.getDocument(auth, `kayttajat/${auth.uid}`));
      const customerKey = asString(user.fields.asiakasAvain);
      const customerId = asString(user.fields.asiakasId);
      if (!customerKey || !customerId)
        throw new Error("The Lemonaid user has no active customer scope.");
      const customer = decodeDocument(await this.getDocument(auth, `customers/${customerKey}`));
      const observedBusinessId = asString(customer.fields.ytunnus).replaceAll(" ", "");
      if (observedBusinessId !== this.session.config.businessId) {
        throw new Error(`The signed-in Lemonaid company ${observedBusinessId || "unknown"} does not match the configured company.`);
      }
      return { user, customer, customerKey, customerId };
    }
    async payrollAccess(auth) {
      const response = await this.requestJson(`${this.staticConfig.functionsOrigin}/palkkausFiAnnaToken`, auth, { method: "POST", body: JSON.stringify({ data: {} }) });
      const result = asRecord(response.result || response.data || response);
      if (!result || result.e || result.error)
        throw new Error("Lemonaid could not open the payroll backend.");
      const details = asRecord(result.palkkausFiTiedot) || result;
      const token = asString(details.asiakkaanPalkkausfiToken);
      if (token.length < 32 || token.length > 16384 || Array.from(token).some((character) => character.charCodeAt(0) < 33))
        throw new Error("Lemonaid returned an invalid payroll access token.");
      const expires = Number(details.asiakkaanPalkkausfiTokenVanheneeMillis);
      if (Number.isFinite(expires) && expires <= Date.now())
        throw new Error("Lemonaid returned an expired payroll access token.");
      return {
        token,
        expiresAt: Number.isFinite(expires) ? expires : null
      };
    }
    async payrollCollection(path, token, maxResults) {
      const first = new URL(path, this.staticConfig.payrollOrigin);
      let next = first.toString();
      let totalCount = null;
      const byId = new Map;
      for (let page = 0;next && page < 64; page += 1) {
        const response = await this.requestPayrollJson(next, token);
        const envelope = asRecord(response);
        const values = Array.isArray(response) ? response : Array.isArray(envelope?.items) ? envelope.items : Array.isArray(envelope?.value) ? envelope.value : [];
        if (!Array.isArray(response) && !envelope)
          throw new Error("The payroll backend returned an invalid list.");
        for (const value of values) {
          const item = asRecord(value);
          if (!item)
            continue;
          const id = asString(item.id);
          if (id)
            byId.set(id, item);
          if (byId.size >= maxResults)
            break;
        }
        const observedTotal = Number(envelope?.count ?? envelope?.["@odata.count"]);
        if (Number.isSafeInteger(observedTotal) && observedTotal >= 0)
          totalCount = observedTotal;
        const candidate = asString(envelope?.nextPageLink || envelope?.["@odata.nextLink"]);
        next = byId.size < maxResults && candidate ? candidate : null;
      }
      return {
        items: [...byId.values()],
        count: byId.size,
        totalCount,
        truncated: Boolean(next) || byId.size >= maxResults || totalCount !== null && totalCount > byId.size
      };
    }
    async getDocument(auth, documentPath) {
      const encodedPath = documentPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
      return await this.requestJson(`${this.staticConfig.firestoreOrigin}/v1/projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${encodedPath}`, auth);
    }
    async getOptionalDocument(auth, documentPath) {
      const encodedPath = documentPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
      return await this.requestJson(`${this.staticConfig.firestoreOrigin}/v1/projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${encodedPath}`, auth, {}, true);
    }
    async runMonthlyIndexQueries(auth, parentPath, collectionId, from, to, limit, fieldForMonth) {
      const byPath = new Map;
      let queryWasFull = false;
      let queriedMonths = 0;
      const months = portalMonthsInRange(from, to);
      const concurrency = 8;
      for (let offset = 0;offset < months.length; offset += concurrency) {
        const batch = months.slice(offset, offset + concurrency);
        const batchDocuments = await Promise.all(batch.map((month) => this.runIndexQuery(auth, parentPath, collectionId, fieldForMonth(month), limit)));
        queriedMonths += batch.length;
        for (const monthDocuments of batchDocuments) {
          for (const document2 of monthDocuments) {
            const path = document2.name || "";
            if (path)
              byPath.set(path, document2);
          }
          if (monthDocuments.length >= limit)
            queryWasFull = true;
        }
        if (byPath.size >= limit) {
          queryWasFull = true;
          break;
        }
      }
      const documents = [...byPath.values()].sort((left, right) => {
        const leftDate = localDateNumber(decodeFields(left.fields || {})) || 0;
        const rightDate = localDateNumber(decodeFields(right.fields || {})) || 0;
        return rightDate - leftDate || (right.name || "").localeCompare(left.name || "");
      }).slice(0, limit);
      return { documents, queriedMonths, queryWasFull };
    }
    async runIndexQuery(auth, parentPath, collectionId, indexField, limit) {
      const body = {
        structuredQuery: {
          from: [{ collectionId }],
          where: {
            fieldFilter: {
              field: { fieldPath: indexField },
              op: "GREATER_THAN",
              value: { integerValue: "-9999" }
            }
          },
          orderBy: [
            { field: { fieldPath: indexField }, direction: "DESCENDING" }
          ],
          limit
        }
      };
      const encodedParent = parentPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
      const response = await this.requestJson(`${this.staticConfig.firestoreOrigin}/v1/projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${encodedParent}:runQuery`, auth, { method: "POST", body: JSON.stringify(body) });
      if (!Array.isArray(response))
        throw new Error("Lemonaid Firestore query returned an invalid response.");
      return response.flatMap((entry) => entry.document ? [entry.document] : []);
    }
    async runCollectionQuery(auth, parentPath, collectionId, limit) {
      const encodedParent = parentPath.split("/").map((segment) => encodeURIComponent(segment)).join("/");
      const response = await this.requestJson(`${this.staticConfig.firestoreOrigin}/v1/projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${encodedParent}:runQuery`, auth, {
        method: "POST",
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId }],
            limit
          }
        })
      });
      if (!Array.isArray(response))
        throw new Error("Lemonaid Firestore query returned an invalid response.");
      return response.flatMap((entry) => entry.document ? [entry.document] : []);
    }
    async runOptionalCollectionQuery(auth, parentPath, collectionId, limit) {
      try {
        return {
          documents: await this.runCollectionQuery(auth, parentPath, collectionId, limit),
          unavailableReason: null
        };
      } catch (error) {
        if (error instanceof Error && error.message.includes("failed (403 at "))
          return { documents: [], unavailableReason: error.message };
        throw error;
      }
    }
    async requestJson(url, auth, init = {}, notFoundIsNull = false) {
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${auth.token}`);
      if (auth.appCheckToken)
        headers.set("X-Firebase-AppCheck", auth.appCheckToken);
      headers.set("Content-Type", "application/json");
      const response = await fetch(url, {
        ...init,
        headers,
        credentials: "omit",
        redirect: "error"
      });
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > this.staticConfig.maxApiResponseBytes)
        throw new Error("Lemonaid API response exceeds the bridge limit.");
      let value;
      try {
        value = text ? JSON.parse(text) : {};
      } catch {
        throw new Error("Lemonaid API returned invalid JSON.");
      }
      if (!response.ok) {
        if (notFoundIsNull && response.status === 404)
          return null;
        const detail = value;
        const message = typeof detail.error === "string" ? detail.error : detail.error?.message || response.statusText;
        const endpoint = new URL(url);
        throw new Error(`Lemonaid API request failed (${response.status} at ${endpoint.hostname}${endpoint.pathname}): ${message}`);
      }
      if (!value || typeof value !== "object")
        throw new Error("Lemonaid API returned an invalid response shape.");
      return value;
    }
    async requestBytes(url, auth) {
      const headers = new Headers;
      headers.set("X-L", auth.token);
      if (auth.appCheckToken)
        headers.set("X-Firebase-AppCheck", auth.appCheckToken);
      const response = await fetch(url, {
        headers,
        credentials: "omit",
        redirect: "error"
      });
      if (!response.ok)
        throw new Error(`Lemonaid download failed (${response.status}): ${response.statusText}`);
      const declared = Number(response.headers.get("content-length") || 0);
      if (Number.isFinite(declared) && declared > this.session.config.maxDownloadBytes)
        throw new Error("Lemonaid download exceeds the configured size limit.");
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > this.session.config.maxDownloadBytes)
        throw new Error("Lemonaid download exceeds the configured size limit.");
      return {
        bytes: new Uint8Array(buffer),
        mimeType: response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "application/octet-stream"
      };
    }
    async requestPayrollJson(path, token) {
      const url = new URL(path, this.staticConfig.payrollOrigin);
      if (url.origin !== this.staticConfig.payrollOrigin || !url.pathname.startsWith("/v03/api/") || url.searchParams.has("access_token"))
        throw new Error("The payroll backend returned an unsafe API link.");
      const headers = new Headers({
        Accept: "application/json, text/plain, */*; charset=UTF-8",
        Authorization: `Bearer ${token}`
      });
      const response = await fetch(url, {
        method: "GET",
        headers,
        credentials: "omit",
        redirect: "error"
      });
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > this.staticConfig.maxApiResponseBytes)
        throw new Error("Payroll API response exceeds the bridge limit.");
      let value;
      try {
        value = text ? JSON.parse(text) : {};
      } catch {
        throw new Error("The payroll backend returned invalid JSON.");
      }
      if (!response.ok) {
        const details = asRecord(value);
        const message = asString(details?.message || details?.error_description || details?.title).replace(/[\r\n\t]+/g, " ").slice(0, 200);
        throw new Error(`Payroll API request failed (${response.status}): ${response.statusText}${message ? `: ${message}` : ""}`);
      }
      if (!value || typeof value !== "object")
        throw new Error("The payroll backend returned an invalid response.");
      return value;
    }
    async requestPayrollBytes(path, token) {
      const url = new URL(path, this.staticConfig.payrollOrigin);
      if (url.origin !== this.staticConfig.payrollOrigin || !/^\/v03\/api\/files\/[A-Za-z0-9_-]{1,160}\/stream$/.test(url.pathname) || url.search)
        throw new Error("The payroll file link is unsafe.");
      const response = await fetch(url, {
        headers: new Headers({ Authorization: `Bearer ${token}` }),
        credentials: "omit",
        redirect: "error"
      });
      if (!response.ok)
        throw new Error(`Payroll file download failed (${response.status}): ${response.statusText}`);
      const declared = Number(response.headers.get("content-length") || 0);
      if (Number.isFinite(declared) && declared > this.session.config.maxDownloadBytes)
        throw new Error("Payroll file exceeds the configured size limit.");
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > this.session.config.maxDownloadBytes)
        throw new Error("Payroll file exceeds the configured size limit.");
      return {
        bytes: new Uint8Array(buffer),
        mimeType: response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "application/octet-stream"
      };
    }
  }
  var lemonaidReportTypes = Object.freeze(Object.keys(lemonaidReportBackendTypes));

  // src/extension/receipt-dom.ts
  function receiptDomInMainWorld(request) {
    const root = globalThis;
    const visible = (element) => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== "hidden";
    const companyElements = Array.from(document.querySelectorAll("app-menu .valikko-yrityksen-nimi"));
    const company = companyElements.find((element) => element.firstChild?.textContent?.trim() === request.company.companyName);
    const guard = () => {
      if (!request.watchId && root.__lemonaidReceiptWatch)
        throw new Error("A previous PDF upload is unresolved in this document. Inspect and reload manually before another preparation.");
      if (Date.now() >= request.deadline || location.origin !== "https://lemonaid.lemontree.fi" || location.pathname !== request.path)
        throw new Error("Receipt preparation lost its route or lifetime. No further form changes permitted.");
      if (!company || !visible(company) || !request.company.companyName)
        throw new Error("Visible Lemonaid company does not match the authorized company. Open the company menu and verify it.");
      if (root.__lemonaidReceiptTouched)
        throw new Error("Concurrent user interaction detected. Inspect Chrome; do not retry.");
      if (request.watchId && (root.__lemonaidReceiptWatch?.id !== request.watchId || root.__lemonaidReceiptWatch.status.error || Date.now() >= root.__lemonaidReceiptWatch.deadline))
        throw new Error("Upload observation is unavailable or failed. No further form changes permitted.");
      if (document.querySelector("mat-dialog-container"))
        throw new Error("A Lemonaid dialog or accountant lock prevents receipt preparation.");
    };
    guard();
    const editButtons = Array.from(document.querySelectorAll("button")).filter((button) => visible(button) && ["Muokkaa", "Edit"].includes(button.innerText.trim()) && !button.disabled);
    const inputs = Array.from(document.querySelectorAll('input[type="file"]')).filter((input) => !input.disabled);
    const snapshot = () => ({
      path: location.pathname,
      companyName: request.company.companyName,
      fields: Array.from(document.querySelectorAll("[formcontrolname]")).map((field) => ({
        control: field.getAttribute("formcontrolname"),
        value: field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement ? field.value : field.textContent?.replace(/\s+/g, " ").trim() || "",
        disabled: field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement || field instanceof HTMLSelectElement ? field.disabled : field.getAttribute("aria-disabled") === "true" || field.classList.contains("ng-disabled")
      })),
      choices: Array.from(document.querySelectorAll(".maksutapa-laatikko")).map((card) => ({
        text: card.innerText.trim(),
        selected: card.querySelector("img")?.classList.contains("light-blue-background") === true
      })),
      previews: Array.from(document.querySelectorAll("[app-tosite-kuva] img")).map((image) => ({
        source: image.src,
        loaded: image.complete && image.naturalWidth > 0 && !image.src.includes("/assets/"),
        pages: image.closest("app-tositteen-pdf-images-box")?.textContent?.replace(/\s+/g, " ").trim() || ""
      })),
      errors: Array.from(document.querySelectorAll("mat-error,.error-text,.red-text,[lemon-error],.lemon-error")).some((element) => visible(element) && !!element.innerText.trim()) || !!document.querySelector("form.ng-invalid"),
      fileInputs: inputs.length,
      editable: editButtons.length === 1
    });
    if (request.command === "edit") {
      if (editButtons.length !== 1)
        throw new Error("The exact receipt has no unique available Edit action.");
      guard();
      editButtons[0].click();
    }
    if (request.command === "upload") {
      if (!request.watchId || !request.encoded || inputs.length !== 1 || inputs[0].files?.length)
        throw new Error("No unique empty PDF input exists on the authorized form.");
      if (!request.baseline || JSON.stringify(snapshot()) !== JSON.stringify(request.baseline))
        throw new Error("Visible form or existing attachments changed before upload; obtain a new preview.");
      const binary = atob(request.encoded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0;i < binary.length; i++)
        bytes[i] = binary.charCodeAt(i);
      const transfer = new DataTransfer;
      transfer.items.add(new File([bytes], request.intent.file.fileName, {
        type: "application/pdf"
      }));
      guard();
      const markTouched = (event) => {
        if (event.isTrusted)
          root.__lemonaidReceiptTouched = true;
      };
      for (const event of ["input", "change", "click", "submit"])
        document.addEventListener(event, markTouched, { capture: true });
      setTimeout(() => {
        for (const event of ["input", "change", "click", "submit"])
          document.removeEventListener(event, markTouched, { capture: true });
      }, Math.max(0, request.deadline - Date.now()));
      inputs[0].files = transfer.files;
      inputs[0].dispatchEvent(new Event("change", { bubbles: true }));
    }
    const controls = () => Array.from(document.querySelectorAll("input[formcontrolname],textarea[formcontrolname],select[formcontrolname]"));
    if (request.command === "fields") {
      if (!request.watchId || request.intent.recordId)
        throw new Error("Attachment field editing is forbidden.");
      const date = request.intent.date;
      const expected = {
        pvm: `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}`,
        summa: request.intent.amount.replace(".", ","),
        lisatiedot: request.intent.note || ""
      };
      const fields = controls();
      if (Object.keys(expected).some((key) => fields.filter((field) => field.getAttribute("formcontrolname") === key && !field.disabled).length !== 1))
        throw new Error("The purchase form does not expose the required editable controls.");
      for (const [key, value] of Object.entries(expected)) {
        guard();
        const field = fields.find((element) => element.getAttribute("formcontrolname") === key);
        const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, "value").set.call(field, value);
        for (const event of ["input", "change", "blur"])
          field.dispatchEvent(new Event(event, { bubbles: true }));
      }
      const label = request.intent.paymentSource === "company" ? "Yrityksen tililtä" : "Omalla rahalla";
      const cards = Array.from(document.querySelectorAll(".maksutapa-laatikko")).filter((card) => card.innerText.trim() === label && visible(card));
      if (cards.length !== 1)
        throw new Error("Supported Finnish payment-source card is unavailable.");
      guard();
      cards[0].click();
    }
    return snapshot();
  }

  // src/extension/receipt-observer.ts
  function receiptObserverInMainWorld(command, watch) {
    const root = globalThis;
    if (command !== "install") {
      const state = root.__lemonaidReceiptWatch;
      if (!state || state.id !== watch.id)
        throw new Error("Upload observation lost its document identity.");
      if (command === "status" && !state.intact()) {
        state.status.error ||= "Upload observation hooks changed. Inspect Chrome; do not retry.";
        state.status.complete = false;
        state.stop();
      }
      if (Date.now() >= state.deadline) {
        state.status.error ||= "Upload observation expired. Inspect Chrome; do not retry.";
        state.stop();
      }
      if (command === "stop")
        state.stop();
      return { ...state.status };
    }
    if (root.__lemonaidReceiptWatch)
      throw new Error("This document already attempted an upload. Inspect and reload it before another preparation.");
    if (Date.now() >= watch.deadline)
      throw new Error("Preparation lifetime expired before upload.");
    const status = {
      complete: false,
      error: null,
      objectName: null
    };
    const proto = XMLHttpRequest.prototype;
    const originalOpen = proto.open;
    const originalSend = proto.send;
    const originalHeader = proto.setRequestHeader;
    const requests = new WeakMap;
    let stopped = false;
    let objectName = null;
    let session = null;
    let offset = 0;
    let busy = false;
    let started = false;
    let observedRequests = 0;
    const listeners = new Map;
    const fail = (message) => {
      status.error ||= message;
      status.complete = false;
    };
    const alive = () => {
      if (stopped || Date.now() >= watch.deadline) {
        fail("Upload observation expired. Inspect Chrome; do not retry.");
        return false;
      }
      return true;
    };
    const storageUrl = (raw) => {
      try {
        const url = new URL(raw);
        return url.origin === "https://firebasestorage.googleapis.com" && url.pathname === "/v0/b/eu-lemonaid.appspot.com/o" ? url : null;
      } catch {
        return null;
      }
    };
    const complete = (xhr) => {
      try {
        if (xhr.responseText.length > 32768)
          throw new Error;
        const metadata = JSON.parse(xhr.responseText);
        if (metadata.name !== objectName || metadata.bucket !== "eu-lemonaid.appspot.com" || metadata.contentType !== "application/pdf" || String(metadata.size) !== String(watch.file.size) || metadata.md5Hash !== watch.file.md5 || typeof metadata.generation !== "string")
          throw new Error;
        status.objectName = objectName;
        status.complete = !status.error;
      } catch {
        fail("Storage completion metadata does not match the authorized PDF.");
      }
    };
    const wrappedOpen = function(method, url, async = true, username, password) {
      const raw = String(url);
      if (!stopped && raw.length <= 4096 && storageUrl(raw)) {
        observedRequests++;
        if (observedRequests > 128)
          fail("Storage observation exceeded its bounded request limit.");
        else
          requests.set(this, {
            method: method.toUpperCase(),
            url: raw,
            headers: {}
          });
      }
      originalOpen.call(this, method, url, async, username, password);
    };
    const wrappedHeader = function(name, value) {
      const key = name.toLowerCase();
      if ([
        "x-goog-upload-protocol",
        "x-goog-upload-command",
        "x-goog-upload-offset",
        "x-goog-upload-header-content-length",
        "content-type"
      ].includes(key)) {
        const request = requests.get(this);
        if (request)
          request.headers[key] = value.slice(0, 200);
      }
      originalHeader.call(this, name, value);
    };
    const wrappedSend = function(body) {
      const request = requests.get(this);
      const url = request ? storageUrl(request.url) : null;
      if (request && url && alive()) {
        const headers = request.headers;
        const protocol = headers["x-goog-upload-protocol"];
        const commandValue = headers["x-goog-upload-command"];
        let kind = null;
        let final = false;
        let bytes = 0;
        if (request.method !== "POST" || busy || status.complete)
          fail("Unexpected or concurrent storage operation; refusing completion.");
        else if (!started && (protocol === "multipart" || protocol === "resumable")) {
          const name = url.searchParams.get("name") || "";
          const parts = name.split("/");
          const original = (parts[2] || "").replace(/\.pdf$/i, "");
          if (parts.length !== 3 || parts[0] !== watch.customerId || !/^[A-Za-z0-9_-]+$/.test(parts[1] || "") || !/^[A-Za-z0-9_-]+\.pdf$/i.test(parts[2] || "") || watch.folder !== null && parts[1] !== watch.folder || watch.originalIds.includes(original))
            fail("Storage upload targets a different company, folder, or existing original.");
          else if (protocol === "multipart" && headers["content-type"]?.startsWith("multipart/related"))
            kind = "multipart";
          else if (protocol === "resumable" && commandValue === "start" && headers["x-goog-upload-header-content-length"] === String(watch.file.size))
            kind = "start";
          else
            fail("Unsupported storage upload protocol.");
          started = true;
          objectName = name;
        } else if (session && request.url === session) {
          bytes = body instanceof Blob ? body.size : body instanceof ArrayBuffer ? body.byteLength : ArrayBuffer.isView(body) ? body.byteLength : -1;
          final = commandValue === "upload, finalize" || commandValue === "upload,finalize";
          if (!final && commandValue !== "upload" || headers["x-goog-upload-offset"] !== String(offset) || bytes <= 0 || offset + bytes > watch.file.size || final && offset + bytes !== watch.file.size)
            fail("Resumable upload has unexpected offsets, bytes, or finalization.");
          else
            kind = "chunk";
        } else
          fail("Uncorrelated storage operation or SDK retry observed; refusing completion.");
        if (kind && !status.error) {
          busy = true;
          const xhr = this;
          const onEnd = () => {
            listeners.delete(xhr);
            busy = false;
            if (!alive())
              return;
            if (xhr.status !== 200) {
              fail("Storage upload failed. Inspect Chrome; do not retry.");
              return;
            }
            if (kind === "start") {
              const next = xhr.getResponseHeader("X-Goog-Upload-URL");
              if (!next || !storageUrl(next))
                fail("Resumable upload returned an unsupported session.");
              else
                session = next;
            } else if (kind === "multipart")
              complete(xhr);
            else {
              offset += bytes;
              if (final)
                complete(xhr);
            }
          };
          listeners.set(xhr, onEnd);
          xhr.addEventListener("loadend", onEnd, { once: true });
        }
      }
      originalSend.call(this, body);
    };
    const stop = () => {
      if (stopped)
        return;
      stopped = true;
      clearTimeout(timer);
      for (const [xhr, listener] of listeners)
        xhr.removeEventListener("loadend", listener);
      listeners.clear();
      if (proto.open === wrappedOpen)
        proto.open = originalOpen;
      if (proto.send === wrappedSend)
        proto.send = originalSend;
      if (proto.setRequestHeader === wrappedHeader)
        proto.setRequestHeader = originalHeader;
      session = null;
    };
    const timer = setTimeout(() => {
      fail("Upload observation expired. Inspect Chrome; do not retry.");
      stop();
    }, Math.max(0, watch.deadline - Date.now()));
    root.__lemonaidReceiptWatch = {
      id: watch.id,
      deadline: watch.deadline,
      status,
      stop,
      intact: () => !stopped && proto.open === wrappedOpen && proto.send === wrappedSend && proto.setRequestHeader === wrappedHeader
    };
    proto.open = wrappedOpen;
    proto.send = wrappedSend;
    proto.setRequestHeader = wrappedHeader;
    return { ...status };
  }

  // src/extension/receipt-policy.ts
  var receiptSideEffects = "Selecting the PDF uploads it to Lemonaid storage and may invoke server PDF processing before Save. Unsaved uploads can remain on the server. The bridge never saves, sends, deletes, or retries an upload. On failure, inspect Chrome before taking further action.";
  function minorUnits(value) {
    if (typeof value !== "string" || !/^\d{1,6}(?:[.,]\d{1,2})?$/.test(value))
      throw new Error("Amount must use a decimal point or comma and at most two decimals.");
    const [whole = "", fraction = ""] = value.split(/[.,]/);
    const minor = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
    if (minor < 1 || minor > 99999999)
      throw new Error("Amount must be between 0.01 and 999999.99.");
    return minor;
  }
  function calendarDate(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || new Date(`${value}T12:00:00Z`).toISOString().slice(0, 10) !== value)
      throw new Error("A Gregorian YYYY-MM-DD date is required.");
    return value;
  }
  function validateReceiptIntent(value, attachment) {
    const intent = value;
    const file = intent.file;
    if (!file || typeof file.fileName !== "string" || !/^[^/\\]{1,251}\.pdf$/i.test(file.fileName) || file.fileName.includes("\x00") || !Number.isSafeInteger(file.size) || file.size < 5 || file.size > 25 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(file.sha256) || !/^[A-Za-z0-9+/]{22}==$/.test(file.md5))
      throw new Error("Invalid PDF metadata.");
    if (typeof intent.confirmed !== "boolean" || typeof intent.allowDuplicate !== "boolean" || typeof intent.allowExistingAttachments !== "boolean" || intent.confirmed !== (typeof intent.authorization === "string"))
      throw new Error("Explicit preview authorization is required.");
    if (attachment) {
      if (!intent.recordId || !/^[A-Za-z0-9_-]{1,160}$/.test(intent.recordId) || intent.date !== null || intent.amount !== null || intent.paymentSource !== null || intent.note !== null || intent.allowDuplicate)
        throw new Error("Attachment preparation cannot edit notes or accounting details.");
    } else {
      calendarDate(intent.date);
      const today = new Date;
      const boundary = (months) => {
        const date = new Date(today.getFullYear(), today.getMonth() + months, 1);
        const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(Math.min(today.getDate(), lastDay)).padStart(2, "0")}`;
      };
      if (intent.date < boundary(-48) || intent.date > boundary(12))
        throw new Error("Purchase date is outside the portal's rolling 48-month past / 12-month future window.");
      minorUnits(intent.amount);
      if (!["personal", "company"].includes(intent.paymentSource || "") || intent.recordId !== null || intent.allowExistingAttachments || intent.note !== null && (typeof intent.note !== "string" || intent.note.length > 4000))
        throw new Error("Invalid purchase details.");
    }
    return intent;
  }
  function canonical(value) {
    if (Array.isArray(value))
      return `[${value.map(canonical).join(",")}]`;
    if (value && typeof value === "object")
      return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
    return JSON.stringify(value) ?? "null";
  }
  function intentBinding(intent) {
    const {
      confirmed: _confirmed,
      authorization: _authorization,
      ...details
    } = intent;
    return canonical(details);
  }
  function assessReceipt(intent, snapshot) {
    const blockers = [];
    const duplicates = [];
    if (intent.recordId) {
      const record = snapshot.record;
      if (!record || record.id !== intent.recordId)
        throw new Error("Exact attachment target is missing.");
      if (!["purchase", "purchase-invoice"].includes(snapshot.category || ""))
        throw new Error("Attachment preparation supports only purchase and purchase-invoice records. Other categories lack validated completion evidence.");
      if (record.fields.poistettu === true || record.fields.l || record.fields.lukittu === true)
        throw new Error("Deleted or locked receipts cannot receive attachments.");
      if (typeof record.fields.kuvakansio !== "string" || !/^[A-Za-z0-9_-]+$/.test(record.fields.kuvakansio))
        throw new Error("Target has no supported original storage folder.");
      if (Object.keys(record.fields.alkuperaiset || {}).length && !intent.allowExistingAttachments)
        blockers.push("Existing originals require --allow-existing-attachments and a new preview.");
    } else {
      if (snapshot.complete !== true || snapshot.queriedMonths !== 1 || !Array.isArray(snapshot.records))
        throw new Error("Duplicate search is incomplete; overrides cannot bypass it.");
      for (const record of snapshot.records) {
        const amount = record.fields.sum ?? record.fields.summa;
        if (typeof amount !== "number" || !Number.isFinite(amount))
          throw new Error("Duplicate search contains an unusable amount; refusing preparation.");
        if (Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001)
          throw new Error("Duplicate search contains an imprecise amount; refusing preparation.");
        if (Math.abs(Math.round(amount * 100)) === minorUnits(intent.amount))
          duplicates.push(record);
      }
      if (duplicates.length && !intent.allowDuplicate)
        blockers.push("Same-date, same-amount receipts require --allow-duplicate and a new preview.");
    }
    return { blockers, duplicates };
  }

  class ReceiptAuthorizations {
    preview = null;
    issue(intent, snapshot, tabId, now = Date.now()) {
      const token = crypto.randomUUID();
      this.preview = {
        token,
        binding: intentBinding(intent),
        snapshot: canonical(snapshot),
        tabId,
        expires: now + 600000
      };
      return token;
    }
    consume(intent, snapshot, tabId, now = Date.now()) {
      const preview = this.preview;
      this.preview = null;
      if (!preview || !intent.confirmed || preview.token !== intent.authorization || now >= preview.expires || preview.tabId !== tabId || preview.binding !== intentBinding(intent) || preview.snapshot !== canonical(snapshot))
        throw new Error("Preview expired or file, company, tab, target, details, or duplicate inventory changed. Obtain a new preview; no upload attempted.");
    }
    clear() {
      this.preview = null;
    }
  }

  // src/extension/receipt-service.ts
  var delay = () => new Promise((resolve) => setTimeout(resolve, 250));
  function verifyAttachmentFields(dom, snapshot) {
    const fields = snapshot.record.fields;
    const date = fields.localPvm;
    const expectedDate = date && `${String(date.day).padStart(2, "0")}.${String(date.month).padStart(2, "0")}.${date.year}`;
    const get = (control) => dom.fields.find((field) => field.control === control)?.value;
    const money = get("summa")?.replace(/\s/g, "").replace(",", ".");
    if (!expectedDate || get("tositteenPvm") !== expectedDate || !money || Number(money) !== (fields.sum ?? fields.summa) || get("lisatiedot") !== (fields.selite || "") || dom.errors)
      throw new Error("Visible attachment fields do not match the exact authorized transaction, or the form is invalid.");
    const source = fields.maksutapa === 1 ? "Yrityksen tililtä" : fields.maksutapa === 2 ? "Omalla rahalla" : null;
    if (source && dom.choices.length && (dom.choices.filter((card) => card.selected).length !== 1 || !dom.choices.some((card) => card.selected && card.text === source)))
      throw new Error("Visible payment source differs from the authorized transaction.");
    const vat = dom.fields.find((field) => field.control === "alvVahennysoikeus");
    if (vat && Number(vat.value.replace(/[%\s]/g, "").replace(",", ".")) !== fields.alvVahennysoikeus)
      throw new Error("Visible VAT details differ from the authorized transaction.");
  }
  function verifyPreparedDom(intent, before, after) {
    if (after.errors || before.companyName !== after.companyName || after.path !== (intent.recordId ? `/tositteet/muokkaus/${intent.recordId}` : "/tositteet/osto/luo"))
      throw new Error("Prepared form has errors or lost company/target identity.");
    const oldSources = new Set(before.previews.map((preview) => preview.source));
    if (!before.previews.every((preview) => after.previews.some((next) => canonical(next) === canonical(preview))) || after.previews.filter((preview) => !oldSources.has(preview.source) && preview.loaded).length !== 1 || after.previews.length !== before.previews.length + 1)
      throw new Error("Expected one new loaded PDF original preview with existing previews preserved.");
    if (intent.recordId) {
      if (canonical(before.fields) !== canonical(after.fields) || canonical(before.choices) !== canonical(after.choices))
        throw new Error("Attachment preparation changed existing details or category controls.");
    } else {
      const get = (control) => after.fields.find((field) => field.control === control && !field.disabled)?.value;
      const date = intent.date;
      if (get("pvm") !== `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}` || minorUnits(get("summa")) !== minorUnits(intent.amount) || get("lisatiedot") !== (intent.note || "") || after.choices.filter((card) => card.selected).length !== 1 || !after.choices.some((card) => card.selected && card.text === (intent.paymentSource === "company" ? "Yrityksen tililtä" : "Omalla rahalla")))
        throw new Error("Requested purchase fields or payment source failed readback.");
    }
  }

  class ReceiptService {
    session;
    tabs;
    api;
    authorizations = new ReceiptAuthorizations;
    active = false;
    cancelled = false;
    activeConfig = null;
    unresolvedDocument = null;
    constructor(session, tabs, api) {
      this.session = session;
      this.tabs = tabs;
      this.api = api;
    }
    get busy() {
      return this.active;
    }
    clear() {
      this.authorizations.clear();
      this.cancelled = true;
    }
    check(deadline) {
      if (this.cancelled || !this.session.optionalConfig || this.activeConfig !== this.session.optionalConfig || Date.now() >= deadline)
        throw new Error("Receipt operation lifetime expired. Inspect Chrome; do not retry.");
    }
    async pin(tabId) {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => ({ path: location.pathname, origin: location.origin })
      });
      const result = results[0];
      if (!result?.documentId || result.result?.origin !== "https://lemonaid.lemontree.fi")
        throw new Error("Receipt tab identity is unavailable.");
      return { tabId, documentId: result.documentId, path: result.result.path };
    }
    async snapshot(pin, intent) {
      const auth = await this.tabs.requestAuth(pin.tabId, pin.documentId);
      return await this.api.receiptPreparationSnapshot(auth, intent);
    }
    async run(action, params, bytes, operationDeadline = Date.now() + 90000) {
      if (this.active)
        throw new Error("Another receipt operation is unresolved.");
      this.active = true;
      this.cancelled = false;
      this.activeConfig = this.session.optionalConfig;
      const deadline = Math.min(operationDeadline, Date.now() + 90000);
      let watch = null;
      let pin = null;
      let uploaded = false;
      try {
        if (!["receipts.prepare", "receipts.attachment.prepare"].includes(action))
          throw new Error("Unsupported receipt action.");
        const attachment = action === "receipts.attachment.prepare";
        this.session.requireCapabilities("receipts.read", attachment ? "receipts.attachments.write" : "receipts.write");
        const intent = validateReceiptIntent(params, attachment);
        pin = await this.pin(this.tabs.receiptTab());
        if (pin.documentId === this.unresolvedDocument)
          throw new Error("A previous preparation is unresolved in this document. Inspect the unsaved form and reload manually before another operation.");
        const snapshot = await this.snapshot(pin, intent);
        this.check(deadline);
        let uploadBaseline = null;
        const dom = async (command, path2, encoded) => {
          this.check(deadline);
          const results = await chrome.scripting.executeScript({
            target: { tabId: pin.tabId, documentIds: [pin.documentId] },
            world: "MAIN",
            func: receiptDomInMainWorld,
            args: [
              {
                command,
                company: snapshot.company,
                path: path2,
                deadline,
                watchId: watch?.id || null,
                intent,
                ...encoded ? { encoded } : {},
                ...command === "upload" && uploadBaseline ? { baseline: uploadBaseline } : {}
              }
            ]
          });
          if (!results[0]?.result)
            throw new Error("Receipt form lost its pinned document.");
          return results[0].result;
        };
        await dom("inspect", pin.path);
        const assessment = assessReceipt(intent, snapshot);
        if (!intent.confirmed) {
          const token = assessment.blockers.length ? null : this.authorizations.issue(intent, snapshot, pin.tabId);
          return {
            dryRun: true,
            prepared: false,
            saved: false,
            file: intent.file,
            company: snapshot.company,
            purchase: attachment ? null : {
              date: intent.date,
              amount: intent.amount,
              paymentSource: intent.paymentSource,
              note: intent.note
            },
            target: snapshot.record ? {
              id: snapshot.record.id,
              category: snapshot.category,
              date: snapshot.record.fields.localPvm,
              amount: snapshot.record.fields.sum ?? snapshot.record.fields.summa,
              paymentSource: snapshot.record.fields.maksutapa,
              payee: snapshot.record.fields.w || snapshot.record.fields.el || null,
              note: snapshot.record.fields.selite || null,
              originals: snapshot.record.fields.alkuperaiset || {},
              record: snapshot.record
            } : null,
            category: snapshot.category || "purchase",
            duplicateSearchComplete: attachment ? null : true,
            duplicates: assessment.duplicates,
            blockers: assessment.blockers,
            authorization: token,
            sideEffects: receiptSideEffects,
            next: "Review the local PDF and these exact details. Repeat unchanged with --yes --authorization TOKEN. Changed override flags require a fresh preview."
          };
        }
        this.authorizations.consume(intent, snapshot, pin.tabId);
        if (assessment.blockers.length)
          throw new Error(assessment.blockers.join(" "));
        if (!bytes || bytes.length !== intent.file.size)
          throw new Error("Authorized PDF transfer is missing.");
        const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
        if (Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("") !== intent.file.sha256)
          throw new Error("Authorized PDF checksum changed before browser preparation.");
        if (/\/luo$|\/muokkaus\//.test(pin.path))
          throw new Error("An unsaved form is already open. Inspect and leave it manually before preparing another PDF.");
        const path = attachment ? `/tositteet/osto/${intent.recordId}` : "/tositteet/osto";
        this.check(deadline);
        await chrome.tabs.update(pin.tabId, {
          url: `https://lemonaid.lemontree.fi${path}`,
          active: true
        });
        let opened = false;
        while (Date.now() < deadline - 60000) {
          const next = await this.pin(pin.tabId);
          if (next.path === path) {
            pin = next;
            try {
              const state = await dom("inspect", path);
              if (attachment ? state.editable : state.fileInputs === 1) {
                opened = true;
                break;
              }
            } catch {}
          }
          await delay();
        }
        if (!opened)
          throw new Error("Exact receipt route did not open. Missing, redirected, and locked targets are unsupported.");
        if (attachment) {
          await dom("edit", path);
          pin.path = `/tositteet/muokkaus/${intent.recordId}`;
          let editing = false;
          while (Date.now() < deadline - 55000) {
            const current = await this.pin(pin.tabId);
            if (current.documentId !== pin.documentId)
              throw new Error("Edit navigation replaced the authorized document.");
            if (current.path === pin.path) {
              editing = true;
              break;
            }
            await delay();
          }
          if (!editing)
            throw new Error("Receipt is locked or the exact editor did not open.");
        } else
          pin.path = path;
        const baseline = await dom("inspect", pin.path);
        uploadBaseline = baseline;
        if (baseline.fileInputs !== 1 || attachment && baseline.previews.some((preview) => !preview.loaded))
          throw new Error("The exact form or its existing originals are not ready.");
        if (attachment)
          verifyAttachmentFields(baseline, snapshot);
        else if (baseline.previews.length)
          throw new Error("Purchase upload page has unexpected existing previews.");
        const refreshed = await this.snapshot(pin, intent);
        this.check(deadline);
        if (canonical(refreshed) !== canonical(snapshot))
          throw new Error("Company, target, or duplicate inventory changed before upload. Obtain a fresh preview.");
        watch = {
          id: crypto.randomUUID(),
          deadline,
          customerId: snapshot.company.customerId,
          folder: attachment ? String(snapshot.record.fields.kuvakansio) : null,
          originalIds: Object.keys(snapshot.record?.fields.alkuperaiset || {}),
          file: intent.file
        };
        await chrome.scripting.executeScript({
          target: { tabId: pin.tabId, documentIds: [pin.documentId] },
          world: "MAIN",
          func: receiptObserverInMainWorld,
          args: ["install", watch]
        });
        let binary = "";
        for (let offset = 0;offset < bytes.length; offset += 8192)
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
        this.unresolvedDocument = pin.documentId;
        uploaded = true;
        await dom("upload", pin.path, btoa(binary));
        const finalPath = attachment ? pin.path : "/tositteet/osto/luo";
        let prepared = null;
        let filled = false;
        while (Date.now() < deadline) {
          const current = await this.pin(pin.tabId);
          if (current.documentId !== pin.documentId || ![pin.path, finalPath].includes(current.path))
            throw new Error("Company or target navigation interrupted the upload.");
          const observed = await chrome.scripting.executeScript({
            target: { tabId: pin.tabId, documentIds: [pin.documentId] },
            world: "MAIN",
            func: receiptObserverInMainWorld,
            args: ["status", watch]
          });
          const status = observed[0]?.result;
          if (!status || status.error)
            throw new Error(status?.error || "Upload observer disappeared.");
          if (current.path === finalPath) {
            let state = await dom("inspect", finalPath);
            if (status.complete && state.previews.length === baseline.previews.length + 1 && state.previews.every((preview) => preview.loaded)) {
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
          throw new Error("Upload or PDF parsing did not complete before the deadline.");
        const finalSnapshot = await this.snapshot(pin, intent);
        this.check(deadline);
        if (canonical(finalSnapshot) !== canonical(snapshot))
          throw new Error("Company, target, or duplicate inventory changed during preparation.");
        const readback = await dom("inspect", finalPath);
        verifyPreparedDom(intent, baseline, readback);
        const finalUpload = await chrome.scripting.executeScript({
          target: { tabId: pin.tabId, documentIds: [pin.documentId] },
          world: "MAIN",
          func: receiptObserverInMainWorld,
          args: ["status", watch]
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
          newOriginalId: finalUpload[0].result.objectName?.split("/").at(-1)?.replace(/\.pdf$/i, ""),
          sideEffects: receiptSideEffects,
          next: "Inspect the PDF and all details in Chrome. Save manually only if correct."
        };
      } catch (error) {
        throw new Error(`${error instanceof Error ? error.message : "Receipt preparation failed."}${uploaded ? ` Upload may have reached storage. ${receiptSideEffects}` : " No bridge upload was attempted."}`);
      } finally {
        if (watch && pin) {
          try {
            await chrome.scripting.executeScript({
              target: { tabId: pin.tabId, documentIds: [pin.documentId] },
              world: "MAIN",
              func: receiptObserverInMainWorld,
              args: ["stop", watch]
            });
          } catch {}
        }
        this.active = false;
      }
    }
  }

  // src/extension/session.ts
  var businessIdPattern = /^\d{7}-\d$/;
  var buildIdPattern = /^[0-9a-f]{64}$/;
  function requiresExtensionReload(value, staticConfig) {
    const buildId = value?.extensionBuildId;
    return typeof buildId === "string" && buildIdPattern.test(buildId) && buildId !== staticConfig.extensionBuildId;
  }
  function validateHostIdentity(protocolVersion, hostVersion, staticConfig) {
    if (protocolVersion !== staticConfig.nativeProtocolVersion) {
      throw new Error(`Native host protocol is incompatible with extension protocol ${staticConfig.nativeProtocolVersion}. Reload Lemonaid Agent Bridge in chrome://extensions or restart Chrome.`);
    }
    if (typeof hostVersion !== "string" || hostVersion.length < 1 || hostVersion.length > 64) {
      throw new Error("The native host supplied an invalid build version.");
    }
    return { protocolVersion, hostVersion };
  }
  function validateRuntimeConfig(value) {
    const config = value;
    if (!businessIdPattern.test(config.businessId || "") || !buildIdPattern.test(config.extensionBuildId || "") || !Array.isArray(config.capabilities) || config.capabilities.length < 1 || config.capabilities.some((capability) => !supportedCapabilities.has(capability)) || new Set(config.capabilities).size !== config.capabilities.length || !Number.isSafeInteger(config.maxFileBytes) || Number(config.maxFileBytes) < 1 || Number(config.maxFileBytes) > 25 * 1024 * 1024 || !Number.isSafeInteger(config.maxDownloadBytes) || Number(config.maxDownloadBytes) < 1 || Number(config.maxDownloadBytes) > 1024 * 1024 * 1024) {
      throw new Error("The native host supplied an invalid Lemonaid company boundary.");
    }
    return config;
  }

  class BridgeSession {
    staticConfig;
    runtimeConfig = null;
    hostIdentity = null;
    constructor(staticConfig) {
      this.staticConfig = staticConfig;
    }
    configure(value, protocolVersion, hostVersion) {
      this.hostIdentity = validateHostIdentity(protocolVersion, hostVersion, this.staticConfig);
      this.runtimeConfig = validateRuntimeConfig(value);
      return this.runtimeConfig;
    }
    clear() {
      this.runtimeConfig = null;
      this.hostIdentity = null;
    }
    get identity() {
      if (!this.hostIdentity)
        throw new Error("The local bridge has no native host identity.");
      return this.hostIdentity;
    }
    get extensionVersion() {
      return this.staticConfig.extensionVersion;
    }
    get optionalConfig() {
      return this.runtimeConfig;
    }
    get config() {
      if (!this.runtimeConfig)
        throw new Error("The local bridge has no configured Lemonaid company.");
      return this.runtimeConfig;
    }
    requireCapabilities(...capabilities) {
      if (!this.runtimeConfig || capabilities.some((capability) => !this.runtimeConfig?.capabilities.includes(capability))) {
        throw new Error(`Action requires capabilities: ${capabilities.join(", ")}.`);
      }
    }
  }

  // src/extension/statement-transfer.ts
  var sha256Pattern = /^[a-f0-9]{64}$/;
  var base64Pattern = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  var statementChunkBytes = 480 * 1024;
  var statementTransferExpiryMs = 30000;
  function validFileName(value) {
    return typeof value === "string" && value.length >= 1 && value.length <= 255 && !value.includes("/") && !value.includes("\\") && !value.includes("\x00");
  }
  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(new ArrayBuffer(binary.length));
    for (let index = 0;index < binary.length; index += 1)
      bytes[index] = binary.charCodeAt(index);
    return bytes;
  }
  function bytesToHex(bytes) {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  async function verifyStatementTransfer(statement) {
    const bytes = base64ToBytes(statement.chunks.join(""));
    if (bytes.byteLength !== statement.size)
      throw new Error("Statement byte count changed during native transfer.");
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    if (bytesToHex(new Uint8Array(digest)) !== statement.sha256)
      throw new Error("Statement checksum changed during native transfer.");
    return bytes;
  }

  class StatementTransferError extends Error {
    transferId;
    constructor(message, transferId) {
      super(message);
      this.transferId = transferId;
    }
  }

  class StatementTransferLifecycle {
    active;
    start(message, maxFileBytes, now) {
      if (this.active)
        throw new StatementTransferError("Another statement transfer is active.", message.id);
      if (!message.receipt && (typeof message.statementMonth !== "string" || !/^\d{4}-(0[1-9]|1[0-2])$/.test(message.statementMonth)))
        throw new StatementTransferError("Statement month is invalid.", message.id);
      if (!Number.isSafeInteger(message.size) || message.size < 1 || message.size > maxFileBytes)
        throw new StatementTransferError("Statement size is outside the configured limit.", message.id);
      const expectedChunks = Math.ceil(message.size / statementChunkBytes);
      if (message.chunkCount !== expectedChunks)
        throw new StatementTransferError("Statement chunk count does not match its size.", message.id);
      if (typeof message.sha256 !== "string" || !sha256Pattern.test(message.sha256))
        throw new StatementTransferError("Statement checksum is invalid.", message.id);
      if (!validFileName(message.fileName) || message.mimeType !== "application/pdf" || !message.fileName.toLowerCase().endsWith(".pdf"))
        throw new StatementTransferError("Statement filename or media type is invalid.", message.id);
      this.active = {
        transfer: {
          id: message.id,
          statementMonth: typeof message.statementMonth === "string" ? message.statementMonth : "",
          fileName: message.fileName,
          mimeType: message.mimeType,
          size: message.size,
          sha256: message.sha256,
          chunkCount: message.chunkCount,
          chunks: []
        },
        state: "receiving",
        expiresAt: now + statementTransferExpiryMs
      };
    }
    append(id, index, data, now) {
      const active = this.receiving(id, now);
      if (active.transfer.chunks.length === active.transfer.chunkCount || index !== active.transfer.chunks.length || typeof data !== "string" || data.length < 1 || data.length > 700000 || !base64Pattern.test(data)) {
        this.active = undefined;
        throw new StatementTransferError("Statement chunks arrived out of order or exceeded their limit.", id);
      }
      active.transfer.chunks.push(data);
    }
    complete(id, now) {
      const active = this.receiving(id, now);
      if (active.transfer.chunks.length !== active.transfer.chunkCount) {
        this.active = undefined;
        throw new StatementTransferError("Statement transfer ended before every chunk arrived.", id);
      }
      active.state = "committing";
      return active.transfer;
    }
    finish(id) {
      if (this.active?.transfer.id === id)
        this.active = undefined;
    }
    cancel() {
      this.active = undefined;
    }
    expire(now) {
      if (!this.active || this.active.state !== "receiving" || now < this.active.expiresAt)
        return null;
      const id = this.active.transfer.id;
      this.active = undefined;
      return id;
    }
    hasActiveTransfer() {
      return this.active !== undefined;
    }
    receiving(id, now) {
      const expiredId = this.expire(now);
      if (expiredId)
        throw new StatementTransferError("Statement transfer expired.", expiredId);
      if (!this.active || this.active.transfer.id !== id || this.active.state !== "receiving")
        throw new StatementTransferError("Statement completion did not match an active transfer.", id);
      return this.active;
    }
  }

  // src/extension/native-bridge.ts
  var requestIdPattern = /^[0-9a-f-]{16,64}$/i;
  var nativeReconnectDelayMs = 1000;
  var messageType = Object.freeze({
    hostReady: "host_ready",
    hostRestart: "host_restart",
    command: "command",
    tabReady: "tab_ready",
    tabUnavailable: "tab_unavailable",
    hostRejected: "host_rejected",
    result: "result",
    statementStart: "statement_start",
    statementChunk: "statement_chunk",
    statementEnd: "statement_end",
    downloadStart: "download_start",
    downloadChunk: "download_chunk",
    downloadEnd: "download_end"
  });

  class NativeBridge {
    staticConfig;
    session;
    tabs;
    commands;
    api;
    nativePort = null;
    reconnectTimer = null;
    statementExpiryTimer = null;
    statementTransfers = new StatementTransferLifecycle;
    receiptTransfers = new StatementTransferLifecycle;
    receiptTransfer = null;
    receiptExpiry = null;
    receipts;
    constructor(staticConfig, session, tabs, commands, api) {
      this.staticConfig = staticConfig;
      this.session = session;
      this.tabs = tabs;
      this.commands = commands;
      this.api = api;
      this.receipts = new ReceiptService(session, tabs, api);
    }
    connect() {
      if (this.nativePort || this.tabs.size === 0)
        return;
      const port = chrome.runtime.connectNative(this.staticConfig.nativeHostName);
      this.nativePort = port;
      port.onMessage.addListener((message) => this.handleMessage(message));
      port.onDisconnect.addListener(() => this.disconnect(port));
    }
    reportTabState() {
      if (!this.nativePort || !this.session.optionalConfig)
        return;
      this.nativePort.postMessage(this.tabs.configuredTab() ? { type: messageType.tabReady } : { type: messageType.tabUnavailable });
    }
    disconnect(port) {
      if (this.nativePort !== port)
        return;
      this.nativePort = null;
      this.session.clear();
      this.statementTransfers.cancel();
      this.receiptTransfers.cancel();
      this.receiptTransfer = null;
      this.receipts.clear();
      if (this.receiptExpiry)
        clearTimeout(this.receiptExpiry);
      this.clearStatementExpiry();
      if (this.tabs.size > 0 && this.reconnectTimer === null) {
        this.reconnectTimer = self.setTimeout(() => {
          this.reconnectTimer = null;
          this.connect();
        }, nativeReconnectDelayMs);
      }
    }
    postResult(id, ok, value) {
      try {
        this.nativePort?.postMessage(ok ? { type: messageType.result, id, ok, data: value } : {
          type: messageType.result,
          id,
          ok,
          error: value instanceof Error ? value.message : String(value)
        });
      } catch {}
    }
    postNative(message) {
      if (!this.nativePort)
        throw new Error("The local Lemonaid helper is disconnected.");
      this.nativePort.postMessage(message);
    }
    async streamDownload(id, message) {
      const action = message.action || "";
      const params = message.params || {};
      const requirements = requiredCapabilities(action);
      if (!requirements)
        throw new Error("The local helper requested an unsupported action.");
      this.session.requireCapabilities(...requirements);
      const auth = await this.tabs.requestAuth();
      const download = action === "receipts.pdf.download" ? await this.api.receiptPdf(auth, params) : action === "invoices.pdf.download" ? await this.api.invoicePdf(auth, params) : action === "invoices.attachment.download" ? await this.api.invoiceAttachment(auth, params) : action === "reports.pdf.download" ? await this.api.reportPdf(auth, params) : action === "documents.pdf.download" ? await this.api.documentPdf(auth, params) : action === "payroll.file.download" ? await this.api.payrollFile(auth, params) : null;
      if (!download)
        throw new Error("The local helper requested an unsupported download.");
      if (download.bytes.length > this.session.config.maxDownloadBytes)
        throw new Error("Download exceeds the configured size limit.");
      this.postNative({
        type: messageType.downloadStart,
        id,
        fileName: download.fileName,
        mimeType: download.mimeType,
        expectedSize: download.bytes.length,
        chunkSize: 491520
      });
      let index = 0;
      for (let offset = 0;offset < download.bytes.length; offset += 491520) {
        const chunk = download.bytes.subarray(offset, offset + 491520);
        let binary = "";
        for (let binaryOffset = 0;binaryOffset < chunk.length; binaryOffset += 8192)
          binary += String.fromCharCode(...chunk.subarray(binaryOffset, binaryOffset + 8192));
        this.postNative({
          type: messageType.downloadChunk,
          id,
          index,
          data: btoa(binary)
        });
        index += 1;
      }
      this.postNative({
        type: messageType.downloadEnd,
        id,
        chunkCount: index,
        size: download.bytes.length
      });
      this.postResult(id, true, download.metadata);
    }
    clearStatementExpiry() {
      if (this.statementExpiryTimer !== null) {
        clearTimeout(this.statementExpiryTimer);
        this.statementExpiryTimer = null;
      }
    }
    scheduleStatementExpiry() {
      this.clearStatementExpiry();
      this.statementExpiryTimer = self.setTimeout(() => {
        this.statementExpiryTimer = null;
        const expiredId = this.statementTransfers.expire(Date.now());
        if (expiredId)
          this.postResult(expiredId, false, new Error("Statement transfer expired."));
      }, statementTransferExpiryMs);
    }
    async finishStatement(statement) {
      this.session.requireCapabilities("bank-statements.write");
      const bytes = await verifyStatementTransfer(statement);
      const auth = await this.tabs.requestAuth();
      await this.api.assertStatementNotDuplicate(auth, statement.statementMonth, statement.fileName);
      return this.tabs.prepareBankStatement(statement, bytes);
    }
    handleMessage(value) {
      const message = value;
      if (!message || typeof message !== "object")
        return;
      if (message.type === messageType.hostRestart) {
        const port = this.nativePort;
        if (port) {
          this.disconnect(port);
          port.disconnect();
        }
        return;
      }
      if (message.type === messageType.hostReady) {
        if (requiresExtensionReload(message.config, this.staticConfig)) {
          chrome.runtime.reload();
          return;
        }
        try {
          this.session.configure(message.config, message.protocolVersion, message.hostVersion);
          this.reportTabState();
        } catch (error) {
          this.session.clear();
          this.nativePort?.postMessage({
            type: messageType.hostRejected,
            error: error instanceof Error ? error.message : String(error)
          });
        }
        return;
      }
      if (!requestIdPattern.test(message.id || ""))
        return;
      const id = message.id;
      if (message.type === "receipt_start") {
        try {
          if (this.receipts.busy || this.statementTransfers.hasActiveTransfer() || this.receiptTransfers.hasActiveTransfer())
            throw new Error("Another PDF preparation is unresolved.");
          if (!["receipts.prepare", "receipts.attachment.prepare"].includes(message.action || ""))
            throw new Error("Unsupported receipt transfer action.");
          this.session.requireCapabilities(...requiredCapabilities(message.action));
          this.receiptTransfers.start({
            id,
            receipt: true,
            fileName: message.fileName,
            mimeType: message.mimeType,
            size: message.size,
            sha256: message.sha256,
            chunkCount: message.chunkCount
          }, this.session.config.maxFileBytes, Date.now());
          this.receiptTransfer = {
            id,
            deadline: Date.now() + 90000,
            action: message.action,
            params: message.params || {}
          };
          this.receiptExpiry = setTimeout(() => {
            const expired = this.receiptTransfers.expire(Date.now());
            if (expired) {
              this.receiptTransfer = null;
              this.postResult(expired, false, "Receipt transfer expired; no upload attempted.");
            }
          }, statementTransferExpiryMs);
        } catch (error) {
          this.postResult(id, false, error);
        }
        return;
      }
      if (message.type === "receipt_chunk") {
        try {
          this.receiptTransfers.append(id, message.index, message.data, Date.now());
        } catch (error) {
          this.postResult(id, false, error);
        }
        return;
      }
      if (message.type === "receipt_end") {
        const receipt = this.receiptTransfer;
        try {
          if (!receipt || receipt.id !== id)
            throw new Error("Receipt transfer identity mismatch.");
          const file = this.receiptTransfers.complete(id, Date.now());
          if (this.receiptExpiry)
            clearTimeout(this.receiptExpiry);
          const metadata = receipt.params.file;
          if (metadata?.sha256 !== file.sha256 || metadata.size !== file.size || metadata.fileName !== file.fileName)
            throw new Error("Receipt transfer differs from authorized metadata.");
          const port = this.nativePort;
          verifyStatementTransfer(file).then((bytes) => {
            if (this.nativePort !== port || this.receiptTransfer !== receipt)
              throw new Error("Receipt transfer was cancelled by a native connection change.");
            return this.receipts.run(receipt.action, receipt.params, bytes, receipt.deadline);
          }).then((data) => this.postResult(id, true, data)).catch((error) => this.postResult(id, false, error)).finally(() => {
            this.receiptTransfers.finish(id);
            this.receiptTransfer = null;
          });
        } catch (error) {
          this.receiptTransfers.finish(id);
          this.postResult(id, false, error);
        }
        return;
      }
      if (message.type === messageType.command) {
        if (message.action === "receipts.prepare" || message.action === "receipts.attachment.prepare") {
          if (this.statementTransfers.hasActiveTransfer() || this.receiptTransfers.hasActiveTransfer()) {
            this.postResult(id, false, "Another PDF preparation is unresolved.");
            return;
          }
          this.receipts.run(message.action, message.params || {}).then((data) => this.postResult(id, true, data)).catch((error) => this.postResult(id, false, error));
          return;
        }
        if (message.action === "receipts.pdf.download" || message.action === "invoices.pdf.download" || message.action === "invoices.attachment.download" || message.action === "reports.pdf.download" || message.action === "documents.pdf.download" || message.action === "payroll.file.download") {
          this.streamDownload(id, message).catch((error) => this.postResult(id, false, error));
          return;
        }
        this.commands.handle(message).then((data) => this.postResult(id, true, data)).catch((error) => this.postResult(id, false, error));
        return;
      }
      if (message.type === messageType.statementStart) {
        try {
          if (this.receipts.busy || this.receiptTransfers.hasActiveTransfer())
            throw new Error("Another PDF preparation is unresolved.");
          this.statementTransfers.start({
            id,
            statementMonth: message.statementMonth,
            fileName: message.fileName,
            mimeType: message.mimeType,
            size: message.size,
            sha256: message.sha256,
            chunkCount: message.chunkCount
          }, this.session.optionalConfig?.maxFileBytes || 0, Date.now());
          this.scheduleStatementExpiry();
        } catch (error) {
          this.postResult(id, false, error);
        }
        return;
      }
      if (message.type === messageType.statementChunk) {
        try {
          this.statementTransfers.append(id, message.index, message.data, Date.now());
        } catch (error) {
          if (!this.statementTransfers.hasActiveTransfer())
            this.clearStatementExpiry();
          this.postResult(id, false, error);
        }
        return;
      }
      if (message.type === messageType.statementEnd) {
        let statement;
        try {
          statement = this.statementTransfers.complete(id, Date.now());
          this.clearStatementExpiry();
        } catch (error) {
          if (!this.statementTransfers.hasActiveTransfer())
            this.clearStatementExpiry();
          this.postResult(id, false, error);
          return;
        }
        this.finishStatement(statement).then((data) => this.postResult(id, true, data)).catch((error) => this.postResult(id, false, error)).finally(() => this.statementTransfers.finish(id));
      }
    }
  }

  // src/extension/tab-registry.ts
  async function readFirebaseAuthInMainWorld() {
    const readRecords = async (databaseName, storeName) => {
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const transaction = database.transaction(storeName, "readonly");
          const request = transaction.objectStore(storeName).getAll();
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      } finally {
        database.close();
      }
    };
    const decodeUid = (token2) => {
      try {
        const encoded = token2.split(".")[1];
        if (!encoded)
          return null;
        const padded = encoded.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(encoded.length / 4) * 4, "=");
        const claims = JSON.parse(atob(padded));
        return claims.sub || claims.user_id || null;
      } catch {
        return null;
      }
    };
    const authCandidates = [];
    let indexedDbRecordCount = 0;
    let localStorageRecordCount = 0;
    try {
      const records = await readRecords("firebaseLocalStorageDb", "firebaseLocalStorage");
      indexedDbRecordCount = records.length;
      for (const record of records) {
        const candidate = record.value;
        if (typeof candidate === "string" || candidate?.uid)
          authCandidates.push(candidate);
      }
    } catch {}
    try {
      for (let index = 0;index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (!key?.startsWith("firebase:authUser:"))
          continue;
        const raw = localStorage.getItem(key);
        if (!raw)
          continue;
        const candidate = JSON.parse(raw);
        localStorageRecordCount += 1;
        if (typeof candidate === "string" || candidate?.uid)
          authCandidates.push(candidate);
      }
    } catch {}
    const stored = authCandidates.find((candidate) => typeof candidate === "string" || Boolean(candidate.uid && candidate.stsTokenManager?.accessToken));
    if (!stored)
      return {
        diagnostic: `No supported Firebase Auth record found (${indexedDbRecordCount} IndexedDB, ${localStorageRecordCount} local storage).`
      };
    let token = typeof stored === "string" ? stored : stored.stsTokenManager?.accessToken || "";
    const uid = typeof stored === "string" ? decodeUid(token) : stored.uid || null;
    if (!uid || token.split(".").length !== 3)
      return { diagnostic: "Firebase Auth record has no valid ID token." };
    if (typeof stored !== "string" && Number(stored.stsTokenManager?.expirationTime || 0) <= Date.now() + 60000) {
      if (!stored.apiKey || !stored.stsTokenManager?.refreshToken)
        return { diagnostic: "Expired Firebase Auth record cannot refresh." };
      try {
        const response = await fetch(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(stored.apiKey)}`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: stored.stsTokenManager.refreshToken
          })
        });
        if (!response.ok)
          return {
            diagnostic: `Firebase Auth refresh failed with HTTP ${response.status}.`
          };
        const refreshed = await response.json();
        if (!refreshed.id_token)
          return { diagnostic: "Firebase Auth refresh returned no ID token." };
        token = refreshed.id_token;
      } catch {
        return { diagnostic: "Firebase Auth refresh request failed." };
      }
    }
    let appCheckToken = null;
    try {
      const appCheckRecords = await readRecords("firebase-app-check-database", "firebase-app-check-store");
      const storedAppCheckToken = appCheckRecords.map((record) => record.value).find((candidate) => typeof candidate?.token === "string" && Number(candidate.expireTimeMillis || 0) > Date.now() + 30000);
      appCheckToken = storedAppCheckToken?.token || null;
    } catch {
      appCheckToken = null;
    }
    return { uid, token, appCheckToken };
  }
  function placeStatementFileInMainWorld(encoded, fileName, mimeType) {
    const input = document.querySelector('input[type="file"]');
    if (!input)
      return { path: location.pathname, accepted: false };
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0;index < binary.length; index += 1)
      bytes[index] = binary.charCodeAt(index);
    const transfer = new DataTransfer;
    transfer.items.add(new File([bytes], fileName, { type: mimeType }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return { path: location.pathname, accepted: input.files?.length === 1 };
  }
  function prepareStatementMonthInMainWorld(value) {
    const input = document.querySelector('input[formcontrolname="pvm"]');
    if (!input)
      return { path: location.pathname, ready: false, value: null };
    const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    input.dispatchEvent(new Event("blur", { bubbles: true }));
    return { path: location.pathname, ready: true, value: input.value };
  }

  class TabRegistry {
    staticConfig;
    session;
    events;
    connections = new Map;
    constructor(staticConfig, session, events) {
      this.staticConfig = staticConfig;
      this.session = session;
      this.events = events;
    }
    get size() {
      return this.connections.size;
    }
    register(port) {
      const tabId = port.sender?.tab?.id;
      const url = port.sender?.tab?.url || "";
      if (port.name !== "lemonaid-tab" || !Number.isInteger(tabId) || !url.startsWith(`${this.staticConfig.portalOrigin}/`)) {
        port.disconnect();
        return;
      }
      const validTabId = tabId;
      const stale = this.connections.get(validTabId)?.port;
      if (stale)
        stale.disconnect();
      this.connections.set(validTabId, {
        port,
        href: url,
        mainScript: ""
      });
      port.onMessage.addListener((message) => this.handleContentMessage(validTabId, message));
      port.onDisconnect.addListener(() => this.disconnect(validTabId, port));
      this.events.connectionAvailable();
      this.events.stateChanged();
    }
    configuredTab() {
      if (!this.session.optionalConfig)
        return null;
      for (const entry of this.connections)
        return entry;
      return null;
    }
    receiptTab() {
      if (this.connections.size !== 1 || !this.session.optionalConfig)
        throw new Error("Receipt preparation requires exactly one connected Lemonaid tab.");
      return this.connections.keys().next().value;
    }
    async requestAuth(pinnedTabId, documentId) {
      const tab = pinnedTabId === undefined ? this.configuredTab() : this.connections.has(pinnedTabId) ? [pinnedTabId, this.connections.get(pinnedTabId)] : null;
      if (!tab) {
        throw new Error("Open the configured signed-in Lemonaid tab in Chrome.");
      }
      const [tabId, connection] = tab;
      const results = await chrome.scripting.executeScript({
        target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
        world: "MAIN",
        func: readFirebaseAuthInMainWorld
      });
      const value = results[0]?.result;
      if (!value)
        throw new Error("Lemonaid authentication unavailable: main-world reader returned no result.");
      if ("diagnostic" in value)
        throw new Error(`Lemonaid authentication unavailable: ${value.diagnostic}`);
      if (typeof value.uid !== "string" || typeof value.token !== "string" || !(value.appCheckToken === null || typeof value.appCheckToken === "string") || value.token.length < 32) {
        throw new Error("Sign in to Lemonaid or reload the configured tab.");
      }
      return {
        uid: value.uid,
        token: value.token,
        appCheckToken: value.appCheckToken,
        mainScript: connection.mainScript
      };
    }
    async prepareBankStatement(statement, bytes) {
      const tab = this.configuredTab();
      if (!tab)
        throw new Error("Open the configured Lemonaid tab in Chrome.");
      const [tabId] = tab;
      const priorReceipt = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => Boolean(globalThis.__lemonaidReceiptWatch)
      });
      if (priorReceipt[0]?.result !== false)
        throw new Error("A receipt preparation is unresolved. Inspect and reload the tab manually before preparing a bank statement.");
      await chrome.tabs.update(tabId, {
        url: `${this.staticConfig.portalOrigin}/tositteet/tiliote`,
        active: true
      });
      await this.waitForPage(tabId, "/tositteet/tiliote", 'input[type="file"]');
      let binary = "";
      for (let offset = 0;offset < bytes.length; offset += 8192)
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
      const encoded = btoa(binary);
      const fileResult = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: placeStatementFileInMainWorld,
        args: [encoded, statement.fileName, statement.mimeType]
      });
      if (!fileResult[0]?.result?.accepted)
        throw new Error("Lemonaid did not accept the statement file input.");
      const monthValue = `01.${statement.statementMonth.slice(5, 7)}.${statement.statementMonth.slice(0, 4)}`;
      await this.waitForPage(tabId, "/tositteet/tiliote/luo", 'input[formcontrolname="pvm"]', 60000);
      const monthResult = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: prepareStatementMonthInMainWorld,
        args: [monthValue]
      });
      const prepared = monthResult[0]?.result;
      if (!prepared?.ready || prepared.value !== monthValue)
        throw new Error("Lemonaid did not accept the statement month.");
      return {
        prepared: true,
        saved: false,
        statementMonth: statement.statementMonth,
        fileName: statement.fileName,
        sha256: statement.sha256,
        path: prepared.path,
        next: "Verify the visible file and month in Chrome, then click Save."
      };
    }
    async waitForPage(tabId, path, selector, timeoutMs = 20000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId },
            world: "MAIN",
            func: (expectedPath, expectedSelector) => location.pathname === expectedPath && Boolean(document.querySelector(expectedSelector)),
            args: [path, selector]
          });
          if (results[0]?.result === true)
            return;
        } catch {}
        await new Promise((resolve) => self.setTimeout(resolve, 250));
      }
      throw new Error(`Lemonaid did not open ${path} before the timeout.`);
    }
    handleContentMessage(tabId, value) {
      const message = value;
      if (!message || message.type !== "tab_hello")
        return;
      const connection = this.connections.get(tabId);
      if (!connection || message.origin !== this.staticConfig.portalOrigin || !message.href?.startsWith(`${this.staticConfig.portalOrigin}/`)) {
        connection?.port.disconnect();
        return;
      }
      connection.href = message.href;
      connection.mainScript = message.mainScript || "";
      this.events.connectionAvailable();
      this.events.stateChanged();
    }
    disconnect(tabId, port) {
      if (this.connections.get(tabId)?.port !== port)
        return;
      this.connections.delete(tabId);
      this.events.stateChanged();
    }
  }

  // src/extension/background.ts
  importScripts("config.js");
  var staticConfig = _LEMONAID_AGENT_BRIDGE_STATIC_CONFIG;
  var compiledExtensionBuildId = "__LEMONAID_COMPILED_EXTENSION_BUILD_ID__";
  if (compiledExtensionBuildId !== staticConfig.extensionBuildId) {
    chrome.runtime.reload();
  }
  async function reconnectExistingPortalTabs() {
    const markerKey = "activeExtensionBuildId";
    const stored = await chrome.storage.local.get(markerKey);
    if (stored[markerKey] === staticConfig.extensionBuildId)
      return;
    const openTabs = await chrome.tabs.query({
      url: `${staticConfig.portalOrigin}/*`
    });
    for (const tab of openTabs) {
      if (!Number.isInteger(tab.id))
        continue;
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["config.js", "content.js"]
      });
    }
    await chrome.storage.local.set({
      [markerKey]: staticConfig.extensionBuildId
    });
  }
  var session = new BridgeSession(staticConfig);
  var api = new LemonaidApi(staticConfig, session);
  var nativeBridge;
  var tabs = new TabRegistry(staticConfig, session, {
    connectionAvailable: () => nativeBridge.connect(),
    stateChanged: () => nativeBridge.reportTabState()
  });
  var commands = new CommandService(session, api, () => tabs.requestAuth());
  nativeBridge = new NativeBridge(staticConfig, session, tabs, commands, api);
  chrome.runtime.onConnect.addListener((port) => tabs.register(port));
  reconnectExistingPortalTabs().catch(() => {});
})();
