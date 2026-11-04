import {
  minorUnits,
  type ReceiptIntent,
  type ReceiptSnapshot,
} from "./receipt-policy.js";

type Fields = Record<string, unknown>;
export type WireValue = Record<string, unknown>;
export interface WireDocument {
  name: string;
  fields: Record<string, WireValue>;
  updateTime?: string;
}
export interface ReceiptIds {
  receipt: string;
  original: string;
  folder: string;
  history: string;
}

export function receiptIndex(fields: Fields): Fields {
  const date = fields.localPvm as { year: number; month: number; day: number };
  const saved = new Date(fields.tallennettuKannykassa as string);
  const days = (y: number, m: number, d: number): number =>
    Math.round((Date.UTC(y, m - 1, d) - Date.UTC(2017, 9, 23)) / 86_400_000);
  // The portal joins the first 250 Unicode characters with the default comma separator.
  const text = Array.from(
    typeof fields.selite === "string" ? fields.selite.trim() : "",
  )
    .slice(0, 250)
    .join()
    .trim();
  const values: Fields = {
    a: days(date.year, date.month, date.day),
    b: Array.from(text.toLowerCase().replace(/\s+/g, "")).slice(0, 30).join(""),
    c: fields.summa,
    d: fields.alvVahennysoikeus,
    e: fields.maksutapa,
    f: days(saved.getFullYear(), saved.getMonth() + 1, saved.getDate()),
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
    removed + method + month,
  ];
  const output: Fields = {};
  const add = (suffix: string): void => {
    for (const [key, value] of Object.entries(values))
      for (const scope of scopes) output[key + scope + suffix] = value;
  };
  const index = (input: string, level: number): void => {
    add("");
    const clean = input.replace(
      /[\u2000-\u206F\u2E00-\u2E7F\\'!"#$%&()*+,\-./:;<=>?@[\]^_`{|}~]/g,
      " ",
    );
    for (const word of clean.replace(/\s+/g, " ").toLowerCase().split(" ")) {
      let prefix = "";
      for (const char of word) {
        prefix += char;
        if (prefix.length > level) add(prefix);
      }
    }
    let prefix = "";
    for (const char of clean
      .replace(/\s+/g, "")
      .toLowerCase()
      .substring(0, 30)) {
      prefix += char;
      if (prefix.length > level) add(prefix);
    }
  };
  index(text, 2);
  index(`s${Math.abs(Number(fields.sum)).toFixed(2).replace(".", "_d_")}`, 1);
  return output;
}

export function encodeFields(fields: Fields): Record<string, WireValue> {
  const encode = (value: unknown): WireValue => {
    if (value === null) return { nullValue: null };
    if (typeof value === "string") return { stringValue: value };
    if (typeof value === "boolean") return { booleanValue: value };
    if (typeof value === "number" && Number.isFinite(value))
      return Number.isInteger(value)
        ? { integerValue: String(value) }
        : { doubleValue: value };
    if (Array.isArray(value))
      return { arrayValue: { values: value.map(encode) } };
    if (value && typeof value === "object")
      return { mapValue: { fields: encodeFields(value as Fields) } };
    throw new Error("Unsupported receipt field encoding.");
  };
  return Object.fromEntries(
    Object.entries(fields).map(([key, value]) => [key, encode(value)]),
  );
}
function wireMap(value: WireValue | undefined): Record<string, WireValue> {
  if (
    !value ||
    Object.keys(value).length !== 1 ||
    !value.mapValue ||
    typeof value.mapValue !== "object" ||
    Array.isArray(value.mapValue)
  )
    throw new Error("Existing attachment inventory is not a Firestore map.");
  const map = value.mapValue as { fields?: unknown };
  if (
    Object.keys(map).some((key) => key !== "fields") ||
    (map.fields !== undefined &&
      (!map.fields ||
        typeof map.fields !== "object" ||
        Array.isArray(map.fields)))
  )
    throw new Error("Existing attachment map is malformed.");
  return (map.fields || {}) as Record<string, WireValue>;
}
function wireString(value: WireValue | undefined): string | null {
  return value &&
    Object.keys(value).length === 1 &&
    typeof value.stringValue === "string"
    ? value.stringValue
    : null;
}
function wireBoolean(value: WireValue | undefined): boolean | null {
  return value &&
    Object.keys(value).length === 1 &&
    typeof value.booleanValue === "boolean"
    ? value.booleanValue
    : null;
}
function wireOrder(value: WireValue | undefined): number | null {
  if (!value || Object.keys(value).length !== 1) return null;
  const number =
    typeof value.integerValue === "string" &&
    /^\d{1,7}$/.test(value.integerValue)
      ? Number(value.integerValue)
      : value.doubleValue;
  return typeof number === "number" &&
    Number.isSafeInteger(number) &&
    number > 0 &&
    number <= 1_000_000
    ? number
    : null;
}
export function validateAttachmentInventory(
  fields: Record<string, WireValue>,
  folder: string,
): {
  originals: Record<string, WireValue>;
  pages: Record<string, WireValue>;
  active: { original: string; order: number }[];
} {
  const originals = wireMap(fields.alkuperaiset);
  const pages = wireMap(fields.kuvat);
  if (
    Object.keys(originals).length > 1000 ||
    Object.keys(pages).length > 10_000
  )
    throw new Error("Existing attachment inventory exceeds supported bounds.");
  for (const [key, value] of Object.entries(originals)) {
    const original = wireMap(value);
    if (
      Object.keys(original).some(
        (name) =>
          ![
            "avain",
            "kuvakansio",
            "nimi",
            "fileEnding",
            "kasitelty",
            "lukittu",
            "jarjestys",
            "poistettu",
            "lahde",
          ].includes(name),
      ) ||
      !/^[A-Za-z0-9_-]{1,160}$/.test(key) ||
      wireString(original.avain) !== key ||
      wireString(original.kuvakansio) !== folder ||
      !wireString(original.nimi) ||
      !wireString(original.fileEnding) ||
      wireBoolean(original.kasitelty) === null ||
      (original.poistettu !== undefined &&
        wireBoolean(original.poistettu) === null) ||
      (original.jarjestys !== undefined &&
        wireOrder(original.jarjestys) === null) ||
      (original.lukittu !== undefined && wireOrder(original.lukittu) !== 1) ||
      (original.lahde !== undefined && wireString(original.lahde) === null)
    )
      throw new Error(
        "Existing original metadata is malformed or unsupported.",
      );
  }
  const active: { original: string; order: number }[] = [];
  for (const [key, value] of Object.entries(pages)) {
    const page = wireMap(value);
    const original = wireString(page.alkuperaisenAvain);
    const order = wireOrder(page.jarjestys);
    const removed = wireBoolean(page.poistettu);
    if (
      Object.keys(page).some(
        (name) =>
          ![
            "avain",
            "jarjestys",
            "poistettu",
            "type",
            "alkuperaisenAvain",
            "lukittu",
          ].includes(name),
      ) ||
      !original ||
      !Object.hasOwn(originals, original) ||
      wireString(page.avain) !== key ||
      !key.startsWith(`${original}_`) ||
      !/^[1-9]\d*$/.test(key.slice(original.length + 1)) ||
      !wireString(page.type) ||
      order === null ||
      removed === null ||
      (page.lukittu !== undefined && wireOrder(page.lukittu) !== 1)
    )
      throw new Error(
        "Existing page metadata or original association is malformed.",
      );
    if (!removed) {
      if (wireBoolean(wireMap(originals[original]).poistettu) === true)
        throw new Error("Active page references a deleted original.");
      active.push({ original, order });
    }
  }
  return { originals, pages, active };
}

export function buildReceiptCommit(
  intent: ReceiptIntent,
  snapshot: ReceiptSnapshot,
  ids: ReceiptIds,
  now = new Date(),
): {
  writes: Fields[];
  expected: WireDocument;
  history: WireDocument;
  mapping: WireDocument | null;
} {
  const company = snapshot.company;
  const prefix = "projects/eu-lemonaid/databases/(default)/documents/";
  const path = `kuitit/${company.customerId}/kuitit/${ids.receipt}`;
  if (snapshot.rawRecord && snapshot.rawRecord.name !== `${prefix}${path}`)
    throw new Error(
      "Receipt storage path is not supported by the save contract. No upload is permitted; use Lemonaid directly.",
    );
  let fields: Record<string, WireValue>;
  const addition = encodeFields({
    alkuperaiset: {
      [ids.original]: {
        avain: ids.original,
        kuvakansio: ids.folder,
        nimi: intent.file.fileName,
        fileEnding: "pdf",
        kasitelty: false,
      },
    },
    kuvat: Object.fromEntries(
      Array.from({ length: intent.file.pages }, (_, index) => {
        const key = `${ids.original}_${index + 1}`;
        return [
          key,
          {
            avain: key,
            jarjestys: index + 1,
            poistettu: false,
            type: "jpg",
            alkuperaisenAvain: ids.original,
          },
        ];
      }),
    ),
  });
  if (intent.recordId) {
    if (
      !snapshot.rawRecord?.updateTime ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(
        snapshot.rawRecord.updateTime,
      )
    )
      throw new Error("Attachment version precondition unavailable.");
    if (
      wireString(snapshot.rawRecord.fields.avain) !== ids.receipt ||
      wireString(snapshot.rawRecord.fields.kuvakansio) !== ids.folder ||
      wireString(snapshot.rawRecord.fields.type) !== "tosite" ||
      wireBoolean(snapshot.rawRecord.fields.poistettu) !== false
    )
      throw new Error(
        "Raw receipt identity, category or deletion state does not match the authorized target.",
      );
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
      "haku",
    ]);
    if (Object.keys(snapshot.rawRecord.fields).some((key) => !allowed.has(key)))
      throw new Error("Receipt fields require an unsupported save branch.");
    const inventory = validateAttachmentInventory(
      snapshot.rawRecord.fields,
      ids.folder,
    );
    const activePages = inventory.active.sort(
      (a, b) => a.original.localeCompare(b.original) || a.order - b.order,
    );
    if (
      activePages.some(
        (page, index) =>
          page.order !== index + 1 ||
          page.original.localeCompare(ids.original) >= 0,
      )
    )
      throw new Error("Existing page ordering cannot be preserved additively.");
    fields = structuredClone(snapshot.rawRecord.fields);
    for (const key of ["alkuperaiset", "kuvat"]) {
      const old =
        key === "alkuperaiset" ? inventory.originals : inventory.pages;
      const added = (
        addition[key]!.mapValue as { fields: Record<string, WireValue> }
      ).fields;
      if (Object.keys(added).some((id) => id in old))
        throw new Error("Attachment ID collision.");
      if (key === "kuvat") {
        const max = activePages.length;
        for (const [index, page] of Object.values(added).entries())
          (
            page.mapValue as { fields: Record<string, WireValue> }
          ).fields.jarjestys = { integerValue: String(max + index + 1) };
      }
      fields[key] = { mapValue: { fields: { ...old, ...added } } };
    }
  } else {
    if (snapshot.timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone)
      throw new Error("Purchase timezone changed; obtain a fresh preview.");
    const [year, month, day] = intent.date!.split("-").map(Number) as [
      number,
      number,
      number,
    ];
    const date = new Date(year, month - 1, day);
    const data: Fields = {
      alvVahennysoikeus: snapshot.vatDefault ?? null,
      avain: ids.receipt,
      type: "tosite",
      kuvakansio: ids.folder,
      summa: minorUnits(intent.amount) / 100,
      sum: minorUnits(intent.amount) / 100,
      maksutapa: intent.paymentSource === "company" ? 1 : 2,
      poistettu: false,
      localPvm: { year, month, day },
      p: Number(intent.date!.slice(2).replaceAll("-", "")),
      selite: intent.note || null,
      paivitykset: {},
      tallennettuKannykassa: now.toISOString(),
    };
    fields = {
      ...encodeFields(data),
      ...addition,
      haku: { mapValue: { fields: encodeFields(receiptIndex(data)) } },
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
    fields: historyFields,
  };
  const mapping = intent.recordId
    ? null
    : {
        name: `${prefix}avaimet/${company.customerKey}/kuitit-realtimedb/${ids.folder}`,
        fields: encodeFields({ firestoreKey: ids.receipt }),
      };
  const receiptWrite: Fields = {
    update: expected,
    currentDocument: intent.recordId
      ? { updateTime: snapshot.rawRecord!.updateTime }
      : { exists: false },
  };
  if (intent.recordId)
    receiptWrite.updateMask = {
      fieldPaths: [
        "alkuperaiset",
        "kuvat",
        "kayttajaUid",
        "lahde",
        "paivitetty",
      ],
    };
  const job = {
    name: `${prefix}tyojono/${company.customerId}/kuitti_web_1_pilvi/${ids.history}`,
    fields: {
      created: { timestampValue: now.toISOString() },
      tosite: { mapValue: { fields: historyFields } },
      uri: { stringValue: path },
    },
  };
  return {
    writes: [
      receiptWrite,
      { update: history, currentDocument: { exists: false } },
      ...(mapping
        ? [{ update: mapping, currentDocument: { exists: false } }]
        : []),
      { update: job, currentDocument: { exists: false } },
    ],
    expected,
    history,
    mapping,
  };
}
