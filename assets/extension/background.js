"use strict";
(() => {

  // src/extension/policy.ts
  var actionCapabilities = {
    doctor: [],
    "receipts.create": ["receipts.read", "receipts.write"],
    "receipts.attach": ["receipts.read", "receipts.attachments.write"],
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
    "bank-statements.prepare": ["bank-statements.write"],
    "bank-statements.append.preview": ["bank-statements.write"],
    "bank-statements.append": ["bank-statements.write"]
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
        "payroll.record.get": (auth, params) => this.api.payrollRecord(auth, params),
        "bank-statements.append.preview": (auth, params) => this.api.inspectBankStatementTarget(auth, params)
      };
    }
    async handle(message) {
      const action = message.action || "";
      if (!isBridgeAction(action))
        throw new Error("The local helper requested an unsupported action.");
      if (action === "receipts.create" || action === "receipts.attach" || action === "bank-statements.prepare" || action === "bank-statements.append" || action === "receipts.pdf.download" || action === "invoices.pdf.download" || action === "invoices.attachment.download" || action === "reports.pdf.download" || action === "documents.pdf.download" || action === "payroll.file.download")
        throw new Error("This action requires a native file transfer.");
      const requirements = requiredCapabilities(action);
      if (!requirements)
        throw new Error("The local helper requested an unsupported action.");
      this.session.requireCapabilities(...requirements);
      const auth = await this.requestAuth();
      return this.handlers[action](auth, message.params || {});
    }
  }

  // src/extension/receipt-policy.ts
  var receiptSideEffects = "Authorization permits PDF storage upload, record/history/mapping writes and a processing job. Uploaded originals can remain if save fails. No automatic upload/write retry or deletion is performed. Backend processing is not verified. Duplicate checking is not globally serializable.";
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
  function validateReceiptIntent(value, attachment, bankStatement = false) {
    const intent = value;
    const file = intent.file;
    if (!file || !Number.isSafeInteger(file.pages) || file.pages < 1 || file.pages > 100 || typeof file.fileName !== "string" || !/^[^/\\]{1,251}\.pdf$/i.test(file.fileName) || file.fileName.includes("\x00") || !Number.isSafeInteger(file.size) || file.size < 5 || file.size > 25 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(file.sha256) || !/^[A-Za-z0-9+/]{22}==$/.test(file.md5))
      throw new Error("Invalid PDF metadata.");
    if (typeof intent.confirmed !== "boolean" || typeof intent.allowDuplicate !== "boolean" || typeof intent.allowExistingAttachments !== "boolean" || !bankStatement && intent.confirmed !== (typeof intent.authorization === "string") || bankStatement && intent.authorization !== null)
      throw new Error("Explicit preview authorization is required.");
    if (attachment) {
      if (!intent.recordId || !/^[A-Za-z0-9_-]{1,160}$/.test(intent.recordId) || intent.date !== null || intent.amount !== null || intent.paymentSource !== null || intent.note !== null || intent.allowDuplicate || (bankStatement ? !/^\d{4}-(0[1-9]|1[0-2])$/.test(intent.statementMonth || "") : intent.statementMonth !== undefined))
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
  function assessReceipt(intent, snapshot, bankStatement = false) {
    const blockers = [];
    const duplicates = [];
    if (intent.recordId) {
      const record = snapshot.record;
      if (!record || record.id !== intent.recordId)
        throw new Error("Exact attachment target is missing.");
      if (snapshot.category !== (bankStatement ? "bank" : "purchase") || record.fields.type !== "tosite")
        throw new Error("Only plain purchase receipts support additive save. Invoice, payment and other categories are unsupported.");
      if (["x", "m", "w", "b", "maksutiedot"].some((key) => record.fields[key] != null))
        throw new Error("Receipt requires a workflow transition, not an additive attachment save.");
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

  // src/extension/receipt-record.ts
  function receiptIndex(fields) {
    const date = fields.localPvm;
    const saved = new Date(fields.tallennettuKannykassa);
    const days = (y, m, d) => Math.round((Date.UTC(y, m - 1, d) - Date.UTC(2017, 9, 23)) / 86400000);
    const text = Array.from(typeof fields.selite === "string" ? fields.selite.trim() : "").slice(0, 250).join().trim();
    const values = {
      a: days(date.year, date.month, date.day),
      b: Array.from(text.toLowerCase().replace(/\s+/g, "")).slice(0, 30).join(""),
      c: fields.summa,
      d: fields.alvVahennysoikeus,
      e: fields.maksutapa,
      f: days(saved.getFullYear(), saved.getMonth() + 1, saved.getDate())
    };
    const month = `${String(date.year).slice(2)}p${date.month - 1}`;
    const method = `m${Number(fields.maksutapa)}`;
    const removed = fields.poistettu ? "r0" : "r1";
    const scopes = [
      "",
      month,
      method,
      removed,
      method + month,
      removed + month,
      removed + method,
      removed + method + month
    ];
    const output = {};
    const add = (suffix) => {
      for (const [key, value] of Object.entries(values))
        for (const scope of scopes)
          output[key + scope + suffix] = value;
    };
    const index = (input, level) => {
      add("");
      const clean = input.replace(/[\u2000-\u206F\u2E00-\u2E7F\\'!"#$%&()*+,\-./:;<=>?@[\]^_`{|}~]/g, " ");
      for (const word of clean.replace(/\s+/g, " ").toLowerCase().split(" ")) {
        let prefix = "";
        for (const char of word) {
          prefix += char;
          if (prefix.length > level)
            add(prefix);
        }
      }
      let prefix = "";
      for (const char of clean.replace(/\s+/g, "").toLowerCase().substring(0, 30)) {
        prefix += char;
        if (prefix.length > level)
          add(prefix);
      }
    };
    index(text, 2);
    index(`s${Math.abs(Number(fields.sum)).toFixed(2).replace(".", "_d_")}`, 1);
    return output;
  }
  function encodeFields(fields) {
    const encode = (value) => {
      if (value === null)
        return { nullValue: null };
      if (typeof value === "string")
        return { stringValue: value };
      if (typeof value === "boolean")
        return { booleanValue: value };
      if (typeof value === "number" && Number.isFinite(value))
        return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
      if (Array.isArray(value))
        return { arrayValue: { values: value.map(encode) } };
      if (value && typeof value === "object")
        return { mapValue: { fields: encodeFields(value) } };
      throw new Error("Unsupported receipt field encoding.");
    };
    return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, encode(value)]));
  }
  function wireMap(value) {
    if (!value || Object.keys(value).length !== 1 || !value.mapValue || typeof value.mapValue !== "object" || Array.isArray(value.mapValue))
      throw new Error("Existing attachment inventory is not a Firestore map.");
    const map = value.mapValue;
    if (Object.keys(map).some((key) => key !== "fields") || map.fields !== undefined && (!map.fields || typeof map.fields !== "object" || Array.isArray(map.fields)))
      throw new Error("Existing attachment map is malformed.");
    return map.fields || {};
  }
  function wireString(value) {
    return value && Object.keys(value).length === 1 && typeof value.stringValue === "string" ? value.stringValue : null;
  }
  function wireBoolean(value) {
    return value && Object.keys(value).length === 1 && typeof value.booleanValue === "boolean" ? value.booleanValue : null;
  }
  function wireOrder(value) {
    if (!value || Object.keys(value).length !== 1)
      return null;
    const number = typeof value.integerValue === "string" && /^\d{1,7}$/.test(value.integerValue) ? Number(value.integerValue) : value.doubleValue;
    return typeof number === "number" && Number.isSafeInteger(number) && number > 0 && number <= 1e6 ? number : null;
  }
  function validateAttachmentInventory(fields, folder) {
    const originals = wireMap(fields.alkuperaiset);
    const pages = wireMap(fields.kuvat);
    if (Object.keys(originals).length > 1000 || Object.keys(pages).length > 1e4)
      throw new Error("Existing attachment inventory exceeds supported bounds.");
    for (const [key, value] of Object.entries(originals)) {
      const original = wireMap(value);
      if (Object.keys(original).some((name) => ![
        "avain",
        "kuvakansio",
        "nimi",
        "fileEnding",
        "kasitelty",
        "lukittu",
        "jarjestys",
        "poistettu",
        "lahde"
      ].includes(name)) || !/^[A-Za-z0-9_-]{1,160}$/.test(key) || wireString(original.avain) !== key || wireString(original.kuvakansio) !== folder || !wireString(original.nimi) || !wireString(original.fileEnding) || wireBoolean(original.kasitelty) === null || original.poistettu !== undefined && wireBoolean(original.poistettu) === null || original.jarjestys !== undefined && wireOrder(original.jarjestys) === null || original.lukittu !== undefined && wireOrder(original.lukittu) !== 1 || original.lahde !== undefined && wireString(original.lahde) === null)
        throw new Error("Existing original metadata is malformed or unsupported.");
    }
    const active = [];
    for (const [key, value] of Object.entries(pages)) {
      const page = wireMap(value);
      const original = wireString(page.alkuperaisenAvain);
      const order = wireOrder(page.jarjestys);
      const removed = wireBoolean(page.poistettu);
      if (Object.keys(page).some((name) => ![
        "avain",
        "jarjestys",
        "poistettu",
        "type",
        "alkuperaisenAvain",
        "lukittu"
      ].includes(name)) || !original || !Object.hasOwn(originals, original) || wireString(page.avain) !== key || !key.startsWith(`${original}_`) || !/^[1-9]\d*$/.test(key.slice(original.length + 1)) || !wireString(page.type) || order === null || removed === null || page.lukittu !== undefined && wireOrder(page.lukittu) !== 1)
        throw new Error("Existing page metadata or original association is malformed.");
      if (!removed) {
        if (wireBoolean(wireMap(originals[original]).poistettu) === true)
          throw new Error("Active page references a deleted original.");
        active.push({ original, order });
      }
    }
    return { originals, pages, active };
  }
  function buildReceiptCommit(intent, snapshot, ids, now = new Date) {
    const company = snapshot.company;
    const prefix = "projects/eu-lemonaid/databases/(default)/documents/";
    const path = `kuitit/${company.customerId}/kuitit/${ids.receipt}`;
    if (snapshot.rawRecord && snapshot.rawRecord.name !== `${prefix}${path}`)
      throw new Error("Receipt storage path is not supported by the save contract. No upload is permitted; use Lemonaid directly.");
    let fields;
    const addition = encodeFields({
      alkuperaiset: {
        [ids.original]: {
          avain: ids.original,
          kuvakansio: ids.folder,
          nimi: intent.file.fileName,
          fileEnding: "pdf",
          kasitelty: false
        }
      },
      kuvat: Object.fromEntries(Array.from({ length: intent.file.pages }, (_, index) => {
        const key = `${ids.original}_${index + 1}`;
        return [
          key,
          {
            avain: key,
            jarjestys: index + 1,
            poistettu: false,
            type: "jpg",
            alkuperaisenAvain: ids.original
          }
        ];
      }))
    });
    if (intent.recordId) {
      if (!snapshot.rawRecord?.updateTime || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(snapshot.rawRecord.updateTime))
        throw new Error("Attachment version precondition unavailable.");
      if (wireString(snapshot.rawRecord.fields.avain) !== ids.receipt || wireString(snapshot.rawRecord.fields.kuvakansio) !== ids.folder || wireString(snapshot.rawRecord.fields.type) !== "tosite" || wireBoolean(snapshot.rawRecord.fields.poistettu) !== false)
        throw new Error("Raw receipt identity, category or deletion state does not match the authorized target.");
      const allowed = new Set([
        "alvVahennysoikeus",
        "avain",
        "type",
        "paivitetty",
        "kayttajaUid",
        "kuvat",
        "lahde",
        "maksutapa",
        "pvm",
        "localPvm",
        "p",
        "selite",
        "summa",
        "sum",
        "tallennettuKannykassa",
        "vastaanotettuPalvelimelle",
        "poistettu",
        "alkuperaiset",
        "paivitykset",
        "kuvakansio",
        "haku"
      ]);
      if (Object.keys(snapshot.rawRecord.fields).some((key) => !allowed.has(key)))
        throw new Error("Receipt fields require an unsupported save branch.");
      const inventory = validateAttachmentInventory(snapshot.rawRecord.fields, ids.folder);
      const activePages = inventory.active.sort((a, b) => a.original.localeCompare(b.original) || a.order - b.order);
      if (activePages.some((page, index) => page.order !== index + 1 || page.original.localeCompare(ids.original) >= 0))
        throw new Error("Existing page ordering cannot be preserved additively.");
      fields = structuredClone(snapshot.rawRecord.fields);
      for (const key of ["alkuperaiset", "kuvat"]) {
        const old = key === "alkuperaiset" ? inventory.originals : inventory.pages;
        const added = addition[key].mapValue.fields;
        if (Object.keys(added).some((id) => (id in old)))
          throw new Error("Attachment ID collision.");
        if (key === "kuvat") {
          const max = activePages.length;
          for (const [index, page] of Object.values(added).entries())
            page.mapValue.fields.jarjestys = { integerValue: String(max + index + 1) };
        }
        fields[key] = { mapValue: { fields: { ...old, ...added } } };
      }
    } else {
      if (snapshot.timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone)
        throw new Error("Purchase timezone changed; obtain a fresh preview.");
      const [year, month, day] = intent.date.split("-").map(Number);
      const date = new Date(year, month - 1, day);
      const data = {
        alvVahennysoikeus: snapshot.vatDefault ?? null,
        avain: ids.receipt,
        type: "tosite",
        kuvakansio: ids.folder,
        summa: minorUnits(intent.amount) / 100,
        sum: minorUnits(intent.amount) / 100,
        maksutapa: intent.paymentSource === "company" ? 1 : 2,
        poistettu: false,
        localPvm: { year, month, day },
        p: Number(intent.date.slice(2).replaceAll("-", "")),
        selite: intent.note || null,
        paivitykset: {},
        tallennettuKannykassa: now.toISOString()
      };
      fields = {
        ...encodeFields(data),
        ...addition,
        haku: { mapValue: { fields: encodeFields(receiptIndex(data)) } }
      };
      fields.pvm = { timestampValue: date.toISOString() };
      fields.tallennettuKannykassa = { timestampValue: now.toISOString() };
      fields.vastaanotettuPalvelimelle = { timestampValue: now.toISOString() };
    }
    fields.kayttajaUid = { stringValue: company.userId };
    fields.lahde = { stringValue: "web" };
    fields.paivitetty = { timestampValue: now.toISOString() };
    const historyFields = structuredClone(fields);
    delete historyFields.haku;
    const expected = { name: prefix + path, fields };
    const history = {
      name: `${prefix}${path}/historia/${ids.history}`,
      fields: historyFields
    };
    const mapping = intent.recordId ? null : {
      name: `${prefix}avaimet/${company.customerKey}/kuitit-realtimedb/${ids.folder}`,
      fields: encodeFields({ firestoreKey: ids.receipt })
    };
    const receiptWrite = {
      update: expected,
      currentDocument: intent.recordId ? { updateTime: snapshot.rawRecord.updateTime } : { exists: false }
    };
    if (intent.recordId)
      receiptWrite.updateMask = {
        fieldPaths: [
          "alkuperaiset",
          "kuvat",
          "kayttajaUid",
          "lahde",
          "paivitetty"
        ]
      };
    const job = {
      name: `${prefix}tyojono/${company.customerId}/kuitti_web_1_pilvi/${ids.history}`,
      fields: {
        created: { timestampValue: now.toISOString() },
        tosite: { mapValue: { fields: historyFields } },
        uri: { stringValue: path }
      }
    };
    return {
      writes: [
        receiptWrite,
        { update: history, currentDocument: { exists: false } },
        ...mapping ? [{ update: mapping, currentDocument: { exists: false } }] : [],
        { update: job, currentDocument: { exists: false } }
      ],
      expected,
      history,
      mapping
    };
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
  function assertReceiptAuthClaims(auth, customerId, customerKey) {
    try {
      const part = auth.token.split(".")[1];
      if (!part)
        throw new Error;
      const payload = part.replace(/-/g, "+").replace(/_/g, "/");
      const claims = JSON.parse(atob(payload.padEnd(Math.ceil(payload.length / 4) * 4, "=")));
      if (claims.sub !== auth.uid || claims.euid != null || claims.asiakasavain !== customerKey || !(typeof claims.clientid === "string" || typeof claims.clientid === "number") || String(claims.clientid) !== customerId || typeof claims.exp !== "number" || claims.exp * 1000 <= Date.now())
        throw new Error;
    } catch {
      throw new Error("Pinned Firebase Auth claims do not match the configured receipt company. No upload is permitted.");
    }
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
  function assessBankStatementSnapshot(params, snapshot) {
    const recordId = validateRecordId(params.recordId);
    const statementMonth = asString(params.statementMonth);
    const file = asRecord(params.file);
    const fileName = asString(file?.fileName);
    const record = snapshot.record;
    const raw = snapshot.rawRecord;
    if (!record || record.id !== recordId || !raw?.fields)
      throw new Error("Exact bank statement target is missing.");
    if (record.fields.type !== "tosite" || Number(record.fields.maksutapa) !== 47)
      throw new Error("Target is not a supported bank statement.");
    if (record.fields.poistettu !== false)
      throw new Error("Deleted or malformed bank statements cannot be edited.");
    if (record.fields.l || Boolean(record.fields.lukittu) || ["x", "m", "w", "b", "maksutiedot"].some((key) => record.fields[key] != null))
      throw new Error("Locked bank statements cannot be edited.");
    const date = localDateNumber(record.fields);
    if (date === null || Math.floor(date / 100) !== Number(statementMonth.replace("-", "")))
      throw new Error("Target bank statement month does not match --month.");
    const folder = asString(record.fields.kuvakansio);
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(folder))
      throw new Error("Target has no supported original storage folder.");
    const inventory = validateAttachmentInventory(raw.fields, folder);
    const activeOriginalIds = new Set(inventory.active.map((page) => page.original));
    for (const value of Object.values(inventory.originals)) {
      const original = decodeFirestoreValue(value);
      if (original.nimi === fileName)
        throw new Error(`Bank statement ${recordId} already has an attachment named ${fileName}.`);
    }
    return {
      dryRun: true,
      canonicalPath: asString(file?.canonicalPath),
      fileName,
      size: file?.size,
      sha256: file?.sha256,
      recordId,
      statementMonth,
      activeAttachmentCount: activeOriginalIds.size
    };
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
      const { documents, queriedMonths, queryWasFull } = await this.runMonthlyIndexQueries(auth, `customers/${scope.customerKey}`, "tositteet", from, to, queryLimit, (month) => `haku.ar1${month.suffix}`);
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
      const document2 = decodeDocument(await this.getDocument(auth, `customers/${scope.customerKey}/tositteet/${recordId}`));
      const history = await this.runCollectionQuery(auth, `customers/${scope.customerKey}/tositteet/${recordId}`, "historia", this.staticConfig.maxResults);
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
      const document2 = decodeDocument(await this.getDocument(auth, `customers/${scope.customerKey}/tositteet/${recordId}`));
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
      const companyParent = `customers/${scope.customerKey}`;
      const [
        customerDocuments,
        productDocuments,
        recurringDocuments,
        settingsDocument,
        customerTypeaheadDocument,
        productTypeaheadDocument
      ] = await Promise.all([
        this.runCollectionQuery(auth, companyParent, "lasku-asiakkaat", queryLimit),
        this.runCollectionQuery(auth, companyParent, "lasku-tuotteet", queryLimit),
        this.runCollectionQuery(auth, companyParent, "customer-laskut-toistuvat", queryLimit),
        this.getOptionalDocument(auth, `${companyParent}/customer-invoices-settings/${scope.customerKey}`),
        this.getOptionalDocument(auth, `${companyParent}/customer-laskut-typeahead-asiakas/${scope.customerKey}_laskut_typeahead_asiakas`),
        this.getOptionalDocument(auth, `${companyParent}/customer-laskut-typeahead-tuote/${scope.customerKey}_laskut_typeahead_tuote`)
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
    async receiptSaveSnapshot(auth, params) {
      const scope = await this.resolveScope(auth);
      assertReceiptAuthClaims(auth, scope.customerId, scope.customerKey);
      const scopedPrefix = `projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/`;
      if (!/^[A-Za-z0-9_-]+$/.test(scope.customerId) || !/^[A-Za-z0-9_-]+$/.test(scope.customerKey) || scope.user.path !== `${scopedPrefix}kayttajat/${auth.uid}` || scope.customer.path !== `${scopedPrefix}customers/${scope.customerKey}`)
        throw new Error("Receipt user/customer document identity does not match the pinned scope.");
      const company = {
        userId: auth.uid,
        businessId: this.session.config.businessId,
        customerId: scope.customerId,
        customerKey: scope.customerKey,
        companyName: scope.customer.fields.nimi
      };
      if (params.recordId) {
        const id = validateRecordId(params.recordId);
        const path = `customers/${scope.customerKey}/tositteet/${id}`;
        const document2 = await this.getDocument(auth, path);
        if (document2.name !== `projects/${this.staticConfig.firebaseProjectId}/databases/(default)/documents/${path}`)
          throw new Error("Receipt response does not identify the exact company and target.");
        const record = decodeDocument(document2);
        return {
          company,
          record,
          rawRecord: document2,
          category: categoryForReceipt(record.fields)
        };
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
      const settings = scope.user.fields;
      let vatDefault = null;
      if (settings.prosessinOsat != null && !Array.isArray(settings.prosessinOsat))
        throw new Error("Unsupported VAT settings.");
      if (settings.prosessinOsat?.some((part) => part.tunniste === "editalv")) {
        if (!Array.isArray(settings.alvVahennysoikeusPortaat))
          throw new Error("Unsupported VAT defaults.");
        for (const step of settings.alvVahennysoikeusPortaat) {
          if (typeof step.arvo !== "number" || !Number.isFinite(step.arvo))
            throw new Error("Unsupported VAT default value.");
          if (step.oletus)
            vatDefault = step.arvo;
        }
      }
      return {
        company,
        vatDefault,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        userSettings: {
          prosessinOsat: settings.prosessinOsat ?? null,
          alvVahennysoikeusPortaat: settings.alvVahennysoikeusPortaat ?? null
        },
        complete: true,
        queriedMonths,
        records: records.filter((record) => localDateNumber(record.fields) === fullDateNumber(date) && record.fields.poistettu !== true)
      };
    }
    async inspectBankStatementTarget(auth, params) {
      const recordId = validateRecordId(params.recordId);
      const statementMonth = asString(params.statementMonth);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(statementMonth))
        throw new Error("Statement month is invalid.");
      const file = asRecord(params.file);
      const fileName = asString(file?.fileName);
      if (!/^[^/\\]{1,251}\.pdf$/i.test(fileName) || fileName.includes("\x00") || !Number.isSafeInteger(file?.size) || Number(file?.size) < 1 || !/^[a-f0-9]{64}$/.test(asString(file?.sha256)))
        throw new Error("Statement file metadata is invalid.");
      const snapshot = await this.receiptSaveSnapshot(auth, {
        recordId,
        date: null
      });
      return assessBankStatementSnapshot(params, snapshot);
    }
    async assertStatementNotDuplicate(auth, statementMonth, fileName) {
      const scope = await this.resolveScope(auth);
      const [from, to] = monthBounds(statementMonth);
      const { documents } = await this.runMonthlyIndexQueries(auth, `customers/${scope.customerKey}`, "tositteet", from, to, this.staticConfig.maxResults, (month) => `haku.ar1${month.suffix}`);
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

  // src/extension/receipt-transport.ts
  class ReceiptHttpError extends Error {
    status;
    constructor(status) {
      super(`Receipt request failed (HTTP ${status}); no automatic retry.`);
      this.status = status;
    }
    get definitelyRejected() {
      return [400, 401, 403, 409, 412].includes(this.status);
    }
  }

  class ReceiptTransport {
    auth;
    signal;
    constructor(auth, signal) {
      this.auth = auth;
      this.signal = signal;
    }
    async request(url, init) {
      let response;
      try {
        response = await fetch(url, {
          ...init,
          signal: this.signal,
          redirect: "error",
          cache: "no-store",
          credentials: "omit"
        });
      } catch {
        throw new Error("Receipt transport interrupted; server outcome may be unknown.");
      }
      if (!response.ok) {
        response.body?.cancel().catch(() => {});
        throw new ReceiptHttpError(response.status);
      }
      return response;
    }
    headers() {
      return {
        Authorization: `Bearer ${this.auth.token}`,
        "Content-Type": "application/json",
        ...this.auth.appCheckToken ? { "X-Firebase-AppCheck": this.auth.appCheckToken } : {}
      };
    }
    async upload(object, file, bytes) {
      const boundary = `receipt_${crypto.randomUUID()}`;
      const metadata = JSON.stringify({
        name: object,
        contentType: "application/pdf"
      });
      const body = new Blob([
        `--${boundary}\r
Content-Type: application/json; charset=utf-8\r
\r
${metadata}\r
--${boundary}\r
Content-Type: application/pdf\r
\r
`,
        new Uint8Array(bytes),
        `\r
--${boundary}--`
      ]);
      const response = await this.request(`https://firebasestorage.googleapis.com/v0/b/eu-lemonaid.appspot.com/o?name=${encodeURIComponent(object)}`, {
        method: "POST",
        headers: {
          ...this.headers(),
          Authorization: `Firebase ${this.auth.token}`,
          "Content-Type": `multipart/related; boundary=${boundary}`,
          "X-Goog-Upload-Protocol": "multipart"
        },
        body
      });
      const result = await this.json(response);
      if (result.name !== object || result.bucket !== "eu-lemonaid.appspot.com" || String(result.size) !== String(file.size) || result.md5Hash !== file.md5)
        throw new Error("Storage metadata does not prove the authorized original bytes.");
    }
    async commit(writes) {
      const response = await this.request("https://firestore.googleapis.com/v1/projects/eu-lemonaid/databases/(default)/documents:commit", {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ writes })
      });
      const result = await this.json(response);
      if (typeof result.commitTime !== "string" || !Array.isArray(result.writeResults) || result.writeResults.length !== writes.length)
        throw new Error("Receipt commit acknowledgement is incomplete.");
    }
    async get(name) {
      if (!/^projects\/eu-lemonaid\/databases\/\(default\)\/documents\/kuitit\/[A-Za-z0-9_/-]+$/.test(name))
        throw new Error("Unscoped receipt readback path.");
      const response = await this.request(`https://firestore.googleapis.com/v1/${name}`, { headers: this.headers() });
      const result = await this.json(response);
      if (result.name !== name || !result.fields || typeof result.updateTime !== "string")
        throw new Error("Exact receipt readback identity missing.");
      return result;
    }
    async json(response) {
      const reader = response.body?.getReader();
      if (!reader)
        throw new Error("Receipt response missing.");
      let size = 0;
      const chunks = [];
      try {
        while (true) {
          const next = await reader.read();
          if (next.done)
            break;
          size += next.value.length;
          if (size > 4 * 1024 * 1024)
            throw new Error("Receipt response exceeds limit.");
          chunks.push(next.value);
        }
      } catch {
        throw new Error("Receipt response could not be read within its bounds.");
      } finally {
        try {
          await reader.cancel();
        } catch {}
        reader.releaseLock();
      }
      const buffer = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        buffer.set(chunk, offset);
        offset += chunk.length;
      }
      try {
        const value = JSON.parse(new TextDecoder().decode(buffer));
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error;
        return value;
      } catch {
        throw new Error("Malformed receipt response.");
      }
    }
  }

  // src/extension/receipt-service.ts
  var journalKey = "receiptSaveOperation";
  function validateJournal(value) {
    const fail = () => {
      throw new Error("Receipt journal is malformed; uploads remain blocked. Maintenance inspection required.");
    };
    if (!value || typeof value !== "object")
      return fail();
    const journal = value;
    const id = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value);
    if (!id(journal.id) || !journal.ids || ![
      journal.ids.receipt,
      journal.ids.original,
      journal.ids.folder,
      journal.ids.history
    ].every(id) || !journal.company || ![
      journal.company.customerId,
      journal.company.customerKey,
      journal.company.userId
    ].every(id) || typeof journal.company.companyName !== "string" || !/^\d{7}-\d$/.test(journal.company.businessId) || !/^[a-f0-9]{64}$/.test(journal.sha256) || typeof journal.binding !== "string" || journal.binding.length > 30000 || ![
      "upload-started",
      "uploaded",
      "commit-started",
      "commit-acknowledged",
      "commit-rejected"
    ].includes(journal.phase) || ![true, false, null].includes(journal.originalUploaded) || ![true, false, null].includes(journal.receiptCommitted))
      return fail();
    const prefix = "projects/eu-lemonaid/databases/(default)/documents/";
    const name = `${prefix}kuitit/${journal.company.customerId}/kuitit/${journal.ids.receipt}`;
    const plan = journal.plan;
    if (!plan || plan.expected?.name !== name || plan.history?.name !== `${name}/historia/${journal.ids.history}` || plan.mapping !== null && plan.mapping?.name !== `${prefix}avaimet/${journal.company.customerKey}/kuitit-realtimedb/${journal.ids.folder}` || !plan.expected.fields || !plan.history.fields || plan.expected.fields.avain?.stringValue !== journal.ids.receipt || plan.expected.fields.kuvakansio?.stringValue !== journal.ids.folder || !plan.expected.fields.alkuperaiset?.mapValue || !plan.expected.fields.kuvat?.mapValue)
      return fail();
    try {
      const binding = JSON.parse(journal.binding);
      const details = binding.intent;
      if (!details || canonical(binding.ids) !== canonical(journal.ids) || canonical(binding.company) !== canonical(journal.company))
        return fail();
      const bankStatement = typeof details.statementMonth === "string";
      const intent = validateReceiptIntent({ ...details, confirmed: false, authorization: null }, details.recordId !== null, bankStatement);
      if (canonical({
        intent: JSON.parse(intentBinding(intent)),
        ids: journal.ids,
        company: journal.company
      }) !== journal.binding || intent.file.sha256 !== journal.sha256 || intent.recordId !== null && intent.recordId !== journal.ids.receipt || intent.recordId === null !== (plan.mapping !== null))
        return fail();
      const outcomes = {
        "upload-started": [null, false],
        uploaded: [true, false],
        "commit-started": [true, null],
        "commit-acknowledged": [true, true],
        "commit-rejected": [true, false]
      };
      if (canonical(outcomes[journal.phase]) !== canonical([journal.originalUploaded, journal.receiptCommitted]))
        return fail();
      const inventory = validateAttachmentInventory(plan.expected.fields, journal.ids.folder);
      validateAttachmentInventory(plan.history.fields, journal.ids.folder);
      const expectedOriginal = encodeFields({
        original: {
          avain: journal.ids.original,
          kuvakansio: journal.ids.folder,
          nimi: intent.file.fileName,
          fileEnding: "pdf",
          kasitelty: false
        }
      }).original;
      if (!inventory.originals[journal.ids.original] || !sameValue(expectedOriginal, inventory.originals[journal.ids.original]) || plan.expected.fields.kayttajaUid?.stringValue !== journal.company.userId)
        return fail();
      const ordered = inventory.active.sort((a, b) => a.original.localeCompare(b.original) || a.order - b.order);
      if (ordered.some((page, index) => page.order !== index + 1))
        return fail();
      const newPages = Object.entries(inventory.pages).filter(([, value]) => {
        const fields = value.mapValue.fields;
        return fields.alkuperaisenAvain?.stringValue === journal.ids.original;
      });
      if (newPages.length !== intent.file.pages || newPages.some(([key]) => !Array.from({ length: intent.file.pages }, (_, index) => `${journal.ids.original}_${index + 1}`).includes(key)))
        return fail();
      for (const [, page] of newPages) {
        const fields = page.mapValue.fields;
        if (fields.poistettu?.booleanValue !== false || fields.type?.stringValue !== "jpg")
          return fail();
      }
      const historyFields = { ...plan.expected.fields };
      delete historyFields.haku;
      if (!sameFields(historyFields, plan.history.fields))
        return fail();
      if (!intent.recordId) {
        const [year, month, day] = intent.date.split("-").map(Number);
        const requested = encodeFields({
          localPvm: { year, month, day },
          p: Number(intent.date.slice(2).replaceAll("-", "")),
          sum: minorUnits(intent.amount) / 100,
          summa: minorUnits(intent.amount) / 100,
          maksutapa: intent.paymentSource === "company" ? 1 : 2,
          selite: intent.note || null,
          type: "tosite",
          poistettu: false
        });
        if (Object.entries(requested).some(([key, value]) => !plan.expected.fields[key] || !sameValue(value, plan.expected.fields[key])) || !sameFields(encodeFields({ firestoreKey: journal.ids.receipt }), plan.mapping.fields))
          return fail();
      }
    } catch {
      return fail();
    }
    return journal;
  }
  function timestampNanos(value) {
    if (typeof value.timestampValue !== "string")
      return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:\d{2})$/.exec(value.timestampValue);
    if (!match)
      return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const fraction = match[7] || "";
    const zone = match[8];
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const monthDays = [
      31,
      leap ? 29 : 28,
      31,
      30,
      31,
      30,
      31,
      31,
      30,
      31,
      30,
      31
    ];
    if (year < 1 || month < 1 || month > 12 || day < 1 || day > monthDays[month - 1] || hour > 23 || minute > 59 || second > 59)
      return null;
    let offsetMinutes = 0;
    if (zone !== "Z" && zone !== "z") {
      const offsetHour = Number(zone.slice(1, 3));
      const offsetMinute = Number(zone.slice(4, 6));
      if (offsetHour > 23 || offsetMinute > 59)
        return null;
      offsetMinutes = offsetHour * 60 + offsetMinute;
      if (zone[0] === "-")
        offsetMinutes = -offsetMinutes;
    }
    const shifted = year - (month <= 2 ? 1 : 0);
    const era = Math.floor(shifted / 400);
    const yearOfEra = shifted - era * 400;
    const dayOfYear = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
    const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
    const days = era * 146097 + dayOfEra - 719468;
    const seconds = BigInt(days) * 86400n + BigInt(hour * 3600 + minute * 60 + second - offsetMinutes * 60);
    return seconds * 1000000000n + BigInt(fraction.padEnd(9, "0") || "0");
  }
  function sameValue(left, right) {
    if (!left || !right || Object.keys(left).length !== 1 || Object.keys(right).length !== 1)
      return false;
    const integer = (value) => {
      if (typeof value.integerValue !== "string" || !/^-?\d{1,19}$/.test(value.integerValue))
        return null;
      const result = BigInt(value.integerValue);
      return result >= -(1n << 63n) && result < 1n << 63n ? result : null;
    };
    if ("integerValue" in left || "integerValue" in right) {
      const a = "integerValue" in left ? integer(left) : typeof left.doubleValue === "number" && Number.isInteger(left.doubleValue) ? BigInt(left.doubleValue) : null;
      const b = "integerValue" in right ? integer(right) : typeof right.doubleValue === "number" && Number.isInteger(right.doubleValue) ? BigInt(right.doubleValue) : null;
      return a !== null && b !== null && a === b;
    }
    if ("timestampValue" in left || "timestampValue" in right) {
      const a = timestampNanos(left);
      const b = timestampNanos(right);
      return a !== null && b !== null && a === b;
    }
    if (left.mapValue && right.mapValue)
      return sameFields(left.mapValue.fields || {}, right.mapValue.fields || {});
    if (left.arrayValue && right.arrayValue) {
      const a = left.arrayValue.values || [];
      const b = right.arrayValue.values || [];
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => sameValue(value, b[index]));
    }
    return canonical(left) === canonical(right);
  }
  function sameFields(expected, actual) {
    return Object.keys(expected).length === Object.keys(actual).length && Object.entries(expected).every(([key, value]) => !!actual[key] && sameValue(value, actual[key]));
  }
  function verifySavedRecord(expected, actual) {
    if (actual.name !== expected.name)
      throw new Error("Saved receipt identity differs.");
    const mutable = new Set(["haku", "paivitetty", "paivitykset"]);
    for (const key of new Set([
      ...Object.keys(expected.fields),
      ...Object.keys(actual.fields)
    ])) {
      if (mutable.has(key))
        continue;
      const value = expected.fields[key];
      if (!value || !actual.fields[key])
        throw new Error("Saved receipt has unexpected or missing fields.");
      if (key === "alkuperaiset") {
        const originals = value.mapValue.fields;
        const observed = actual.fields[key]?.mapValue?.fields || {};
        if (Object.keys(originals).length !== Object.keys(observed).length)
          throw new Error("Saved original inventory differs.");
        for (const [id, original] of Object.entries(originals)) {
          const fields = {
            ...original.mapValue.fields
          };
          const next = {
            ...observed[id]?.mapValue?.fields
          };
          if (typeof fields.kasitelty?.booleanValue !== "boolean" || typeof next.kasitelty?.booleanValue !== "boolean")
            throw new Error("Saved original processing flag is malformed.");
          delete fields.kasitelty;
          delete next.kasitelty;
          if (!sameFields(fields, next))
            throw new Error("Saved original association differs.");
        }
      } else if (!actual.fields[key] || !sameValue(value, actual.fields[key]))
        throw new Error("Saved receipt fields or page associations differ.");
    }
  }

  class ReceiptService {
    session;
    tabs;
    api;
    authorizations = new ReceiptAuthorizations;
    active = false;
    controller = null;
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
      this.controller?.abort();
    }
    async run(action, params, bytes, operationDeadline = Date.now() + 90000) {
      if (this.active)
        throw new Error("Another receipt operation is unresolved.");
      this.active = true;
      this.controller = new AbortController;
      const signal = this.controller.signal;
      const config = this.session.optionalConfig;
      const deadline = Math.min(operationDeadline, Date.now() + 90000);
      const timer = setTimeout(() => this.controller?.abort(), Math.max(0, deadline - Date.now()));
      let journal = null;
      let journalPersisted = false;
      let uploadStarted = false;
      const persist = async () => {
        try {
          await chrome.storage.local.set({ [journalKey]: journal });
          journalPersisted = true;
        } catch {
          throw new Error("Receipt journal persistence failed; no further requests permitted.");
        }
      };
      const removeJournal = async () => {
        try {
          await chrome.storage.local.remove(journalKey);
        } catch {
          throw new Error("Receipt journal cleanup failed; save verification cannot be reported complete.");
        }
      };
      const bankStatement = action.startsWith("bank-statements.append");
      const attachment = action === "receipts.attach" || bankStatement;
      const check = () => {
        if (signal.aborted || Date.now() >= deadline || !config || config !== this.session.optionalConfig)
          throw new Error("Receipt operation lifetime ended.");
        if (bankStatement) {
          this.session.requireCapabilities("bank-statements.write");
        } else {
          this.session.requireCapabilities("receipts.read", attachment ? "receipts.attachments.write" : "receipts.write");
        }
      };
      try {
        if (![
          "receipts.create",
          "receipts.attach",
          "bank-statements.append.preview",
          "bank-statements.append"
        ].includes(action))
          throw new Error("Unsupported receipt action.");
        check();
        const intent = validateReceiptIntent(params, attachment, bankStatement);
        const tabId = this.tabs.receiptTab();
        const pin = (await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: () => location.origin
        }))[0];
        if (!pin?.documentId || pin.result !== "https://lemonaid.lemontree.fi")
          throw new Error("Pinned authentication document unavailable.");
        const readScope = async () => {
          check();
          let auth;
          let snapshot;
          try {
            auth = await this.tabs.requestAuth(tabId, pin.documentId);
            snapshot = await this.api.receiptSaveSnapshot(auth, intent);
          } catch {
            throw new Error("Pinned receipt company, target or complete duplicate inventory could not be verified. Overrides cannot bypass this refusal.");
          }
          if (bankStatement)
            assessBankStatementSnapshot(params, snapshot);
          check();
          return { auth, snapshot };
        };
        const { auth, snapshot } = await readScope();
        const transport = new ReceiptTransport(auth, signal);
        let stored;
        try {
          stored = (await chrome.storage.local.get(journalKey))[journalKey];
        } catch {
          throw new Error("Receipt journal could not be read; uploads remain blocked.");
        }
        const previous = stored === undefined ? undefined : validateJournal(stored);
        if (previous) {
          if (canonical(previous.company) !== canonical(snapshot.company))
            throw new Error(`Unresolved receipt operation ${previous.id} belongs to another scope. No upload permitted.`);
          if (previous.phase === "commit-started" || previous.phase === "commit-acknowledged") {
            try {
              await this.verify(transport, previous.plan);
              check();
              await removeJournal();
              return this.result(previous, true, "Reconciled a previous save by readback. This requested operation was not executed.", true);
            } catch {}
          }
          return this.result(previous, previous.receiptCommitted, "Unresolved previous operation blocks new uploads. Inspect the exact IDs manually; do not repeat the write.");
        }
        const assessment = assessReceipt(intent, snapshot, bankStatement);
        const ids = this.ids(intent.recordId, snapshot);
        const plan = buildReceiptCommit(intent, snapshot, ids);
        if (!intent.confirmed)
          return {
            dryRun: true,
            ...bankStatement ? {} : { saved: false },
            originalUploaded: false,
            file: intent.file,
            company: snapshot.company,
            purchase: attachment ? null : {
              date: intent.date,
              amount: intent.amount,
              paymentSource: intent.paymentSource,
              note: intent.note,
              vatDefault: snapshot.vatDefault,
              timeZone: snapshot.timeZone
            },
            target: snapshot.record || null,
            duplicateSearchComplete: attachment ? null : true,
            duplicates: assessment.duplicates,
            blockers: assessment.blockers,
            authorization: bankStatement ? null : assessment.blockers.length ? null : this.authorizations.issue(intent, snapshot, tabId),
            statementMonth: bankStatement ? intent.statementMonth : undefined,
            activeAttachmentCount: bankStatement ? new Set((snapshot.record?.fields.kuvat, Object.values(snapshot.record.fields.kuvat).filter((page) => page.poistettu === false).map((page) => page.alkuperaisenAvain))).size : undefined,
            sideEffects: receiptSideEffects,
            next: bankStatement ? "Review the exact target and PDF, then repeat unchanged with --yes to upload and save." : "Review the local PDF and exact details, then repeat unchanged with --yes --authorization TOKEN to upload AND save."
          };
        if (!bankStatement)
          this.authorizations.consume(intent, snapshot, tabId);
        if (assessment.blockers.length)
          throw new Error(assessment.blockers.join(" "));
        if (!bytes || bytes.length !== intent.file.size)
          throw new Error("Authorized PDF transfer missing.");
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)));
        if (Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") !== intent.file.sha256)
          throw new Error("Authorized PDF bytes changed.");
        const rechecked = await readScope();
        if (canonical(rechecked.snapshot) !== canonical(snapshot))
          throw new Error("Company, target or duplicate inventory changed before upload.");
        assertReceiptAuthClaims(auth, snapshot.company.customerId, snapshot.company.customerKey);
        journal = {
          id: crypto.randomUUID(),
          ids,
          company: snapshot.company,
          sha256: intent.file.sha256,
          binding: canonical({
            intent: JSON.parse(intentBinding(intent)),
            ids,
            company: snapshot.company
          }),
          phase: "upload-started",
          plan,
          originalUploaded: null,
          receiptCommitted: false
        };
        await persist();
        check();
        uploadStarted = true;
        await transport.upload(`${snapshot.company.customerId}/${ids.folder}/${ids.original}.pdf`, intent.file, bytes);
        journal.originalUploaded = true;
        journal.phase = "uploaded";
        await persist();
        const beforeCommit = await readScope();
        if (canonical(beforeCommit.snapshot) !== canonical(snapshot))
          throw new Error("Company, target or duplicate inventory changed after upload. Receipt not submitted.");
        assertReceiptAuthClaims(auth, snapshot.company.customerId, snapshot.company.customerKey);
        journal.phase = "commit-started";
        journal.receiptCommitted = null;
        await persist();
        check();
        try {
          await transport.commit(plan.writes);
        } catch (error) {
          if (error instanceof ReceiptHttpError && error.definitelyRejected) {
            journal.phase = "commit-rejected";
            journal.receiptCommitted = false;
            await persist();
          }
          throw error;
        }
        journal.phase = "commit-acknowledged";
        journal.receiptCommitted = true;
        await persist();
        await this.verify(transport, plan);
        check();
        await removeJournal();
        return this.result(journal, true, "Receipt saved. Backend rendering/processing remains unverified.", true);
      } catch (error) {
        if (journal && !uploadStarted)
          journal.originalUploaded = false;
        if (journal)
          return {
            ...this.result(journal, journal.receiptCommitted, journalPersisted ? "Partial or uncertain operation. Persistent fence retained; no automatic retry." : "No upload or save attempted. Journal could not be persisted; obtain a fresh preview."),
            journalPersisted,
            error: error instanceof Error ? error.message : "Receipt operation failed."
          };
        throw error;
      } finally {
        clearTimeout(timer);
        this.controller = null;
        this.active = false;
      }
    }
    ids(recordId, snapshot) {
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
      const id = () => {
        let result = "";
        while (result.length < 20)
          for (const byte of crypto.getRandomValues(new Uint8Array(40)))
            if (byte < 248 && result.length < 20)
              result += alphabet[byte % 62];
        return result;
      };
      const originals = Object.keys(snapshot.record?.fields.alkuperaiset || {});
      let original = "";
      for (let attempt = 0;attempt < 256; attempt++) {
        const candidate = id();
        if (originals.every((old) => old.localeCompare(candidate) < 0)) {
          original = candidate;
          break;
        }
      }
      if (!original)
        throw new Error("Cannot allocate a source-compatible additive original ordering.");
      const pushAlphabet = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
      let time = Date.now();
      let folder = "";
      for (let i = 0;i < 8; i++) {
        folder = pushAlphabet[time % 64] + folder;
        time = Math.floor(time / 64);
      }
      for (const byte of crypto.getRandomValues(new Uint8Array(12)))
        folder += pushAlphabet[byte % 64];
      return {
        receipt: recordId || id(),
        original,
        folder: recordId ? String(snapshot.record.fields.kuvakansio) : folder,
        history: id()
      };
    }
    async verify(transport, plan) {
      verifySavedRecord(plan.expected, await transport.get(plan.expected.name));
      const history = await transport.get(plan.history.name);
      if (!sameFields(plan.history.fields, history.fields))
        throw new Error("Authoritative receipt history differs.");
    }
    result(journal, committed, next, verified = false) {
      return {
        saved: verified ? true : committed === false ? false : null,
        originalUploaded: journal.originalUploaded,
        receiptCommitted: committed,
        processingVerified: false,
        processingStatus: "unknown",
        operationId: journal.id,
        recordId: journal.ids.receipt,
        originalId: journal.ids.original,
        historyId: journal.ids.history,
        company: journal.company,
        sideEffects: receiptSideEffects,
        next
      };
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
          if (![
            "receipts.create",
            "receipts.attach",
            "bank-statements.append"
          ].includes(message.action || ""))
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
        if (message.action === "receipts.create" || message.action === "receipts.attach" || message.action === "bank-statements.append.preview") {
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
    const decodeUid = (token) => {
      try {
        const encoded = token.split(".")[1];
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
        throw new Error("Receipt saving requires exactly one connected Lemonaid tab.");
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
