import type { LemonaidApi } from "./lemonaid-api.js";
import {
  assessBankStatementSnapshot,
  assertReceiptAuthClaims,
} from "./lemonaid-api.js";
import type { BridgeSession } from "./session.js";
import type { TabRegistry } from "./tab-registry.js";
import {
  assessReceipt,
  canonical,
  intentBinding,
  minorUnits,
  ReceiptAuthorizations,
  receiptSideEffects,
  validateReceiptIntent,
  type ReceiptSnapshot,
} from "./receipt-policy.js";
import {
  buildReceiptCommit,
  encodeFields,
  validateAttachmentInventory,
  type ReceiptIds,
  type WireDocument,
  type WireValue,
} from "./receipt-record.js";
import { ReceiptHttpError, ReceiptTransport } from "./receipt-transport.js";

const journalKey = "receiptSaveOperation";
type Plan = ReturnType<typeof buildReceiptCommit>;
interface Journal {
  id: string;
  ids: ReceiptIds;
  company: ReceiptSnapshot["company"];
  sha256: string;
  binding: string;
  phase: string;
  plan: Plan;
  originalUploaded: boolean | null;
  receiptCommitted: boolean | null;
}

function validateJournal(value: unknown): Journal {
  const fail = (): never => {
    throw new Error(
      "Receipt journal is malformed; uploads remain blocked. Maintenance inspection required.",
    );
  };
  if (!value || typeof value !== "object") return fail();
  const journal = value as Journal;
  const id = (value: unknown): boolean =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value);
  if (
    !id(journal.id) ||
    !journal.ids ||
    ![
      journal.ids.receipt,
      journal.ids.original,
      journal.ids.folder,
      journal.ids.history,
    ].every(id) ||
    !journal.company ||
    ![
      journal.company.customerId,
      journal.company.customerKey,
      journal.company.userId,
    ].every(id) ||
    typeof journal.company.companyName !== "string" ||
    !/^\d{7}-\d$/.test(journal.company.businessId) ||
    !/^[a-f0-9]{64}$/.test(journal.sha256) ||
    typeof journal.binding !== "string" ||
    journal.binding.length > 30_000 ||
    ![
      "upload-started",
      "uploaded",
      "commit-started",
      "commit-acknowledged",
      "commit-rejected",
    ].includes(journal.phase) ||
    ![true, false, null].includes(journal.originalUploaded) ||
    ![true, false, null].includes(journal.receiptCommitted)
  )
    return fail();
  const prefix = "projects/eu-lemonaid/databases/(default)/documents/";
  const name = `${prefix}kuitit/${journal.company.customerId}/kuitit/${journal.ids.receipt}`;
  const plan = journal.plan;
  if (
    !plan ||
    plan.expected?.name !== name ||
    plan.history?.name !== `${name}/historia/${journal.ids.history}` ||
    (plan.mapping !== null &&
      plan.mapping?.name !==
        `${prefix}avaimet/${journal.company.customerKey}/kuitit-realtimedb/${journal.ids.folder}`) ||
    !plan.expected.fields ||
    !plan.history.fields ||
    plan.expected.fields.avain?.stringValue !== journal.ids.receipt ||
    plan.expected.fields.kuvakansio?.stringValue !== journal.ids.folder ||
    !plan.expected.fields.alkuperaiset?.mapValue ||
    !plan.expected.fields.kuvat?.mapValue
  )
    return fail();
  try {
    const binding = JSON.parse(journal.binding) as {
      intent: Record<string, unknown>;
      ids: ReceiptIds;
      company: ReceiptSnapshot["company"];
    };
    const details = binding.intent;
    if (
      !details ||
      canonical(binding.ids) !== canonical(journal.ids) ||
      canonical(binding.company) !== canonical(journal.company)
    )
      return fail();
    const bankStatement = typeof details.statementMonth === "string";
    const intent = validateReceiptIntent(
      { ...details, confirmed: false, authorization: null },
      details.recordId !== null,
      bankStatement,
    );
    if (
      canonical({
        intent: JSON.parse(intentBinding(intent)),
        ids: journal.ids,
        company: journal.company,
      }) !== journal.binding ||
      intent.file.sha256 !== journal.sha256 ||
      (intent.recordId !== null && intent.recordId !== journal.ids.receipt) ||
      (intent.recordId === null) !== (plan.mapping !== null)
    )
      return fail();
    const outcomes: Record<string, [boolean | null, boolean | null]> = {
      "upload-started": [null, false],
      uploaded: [true, false],
      "commit-started": [true, null],
      "commit-acknowledged": [true, true],
      "commit-rejected": [true, false],
    };
    if (
      canonical(outcomes[journal.phase]) !==
      canonical([journal.originalUploaded, journal.receiptCommitted])
    )
      return fail();
    const inventory = validateAttachmentInventory(
      plan.expected.fields,
      journal.ids.folder,
    );
    validateAttachmentInventory(plan.history.fields, journal.ids.folder);
    const expectedOriginal = encodeFields({
      original: {
        avain: journal.ids.original,
        kuvakansio: journal.ids.folder,
        nimi: intent.file.fileName,
        fileEnding: "pdf",
        kasitelty: false,
      },
    }).original!;
    if (
      !inventory.originals[journal.ids.original] ||
      !sameValue(
        expectedOriginal,
        inventory.originals[journal.ids.original]!,
      ) ||
      plan.expected.fields.kayttajaUid?.stringValue !== journal.company.userId
    )
      return fail();
    const ordered = inventory.active.sort(
      (a, b) => a.original.localeCompare(b.original) || a.order - b.order,
    );
    if (ordered.some((page, index) => page.order !== index + 1)) return fail();
    const newPages = Object.entries(inventory.pages).filter(([, value]) => {
      const fields = (value.mapValue as { fields: Record<string, WireValue> })
        .fields;
      return fields.alkuperaisenAvain?.stringValue === journal.ids.original;
    });
    if (
      newPages.length !== intent.file.pages ||
      newPages.some(
        ([key]) =>
          !Array.from(
            { length: intent.file.pages },
            (_, index) => `${journal.ids.original}_${index + 1}`,
          ).includes(key),
      )
    )
      return fail();
    for (const [, page] of newPages) {
      const fields = (page.mapValue as { fields: Record<string, WireValue> })
        .fields;
      if (
        fields.poistettu?.booleanValue !== false ||
        fields.type?.stringValue !== "jpg"
      )
        return fail();
    }
    const historyFields = { ...plan.expected.fields };
    delete historyFields.haku;
    if (!sameFields(historyFields, plan.history.fields)) return fail();
    if (!intent.recordId) {
      const [year, month, day] = intent.date!.split("-").map(Number);
      const requested = encodeFields({
        localPvm: { year, month, day },
        p: Number(intent.date!.slice(2).replaceAll("-", "")),
        sum: minorUnits(intent.amount) / 100,
        summa: minorUnits(intent.amount) / 100,
        maksutapa: intent.paymentSource === "company" ? 1 : 2,
        selite: intent.note || null,
        type: "tosite",
        poistettu: false,
      });
      if (
        Object.entries(requested).some(
          ([key, value]) =>
            !plan.expected.fields[key] ||
            !sameValue(value, plan.expected.fields[key]!),
        ) ||
        !sameFields(
          encodeFields({ firestoreKey: journal.ids.receipt }),
          plan.mapping!.fields,
        )
      )
        return fail();
    }
  } catch {
    return fail();
  }
  return journal;
}

// Firestore timestamps are RFC3339 strings with nanosecond precision. The
// server normalizes offsets to UTC and trims trailing fractional zeros, so
// equality compares the represented instant instead of the text.
function timestampNanos(value: WireValue): bigint | null {
  if (typeof value.timestampValue !== "string") return null;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?([Zz]|[+-]\d{2}:\d{2})$/.exec(
      value.timestampValue,
    );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] || "";
  const zone = match[8]!;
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
    31,
  ];
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > monthDays[month - 1]! ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return null;
  let offsetMinutes = 0;
  if (zone !== "Z" && zone !== "z") {
    const offsetHour = Number(zone.slice(1, 3));
    const offsetMinute = Number(zone.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
    offsetMinutes = offsetHour * 60 + offsetMinute;
    if (zone[0] === "-") offsetMinutes = -offsetMinutes;
  }
  const shifted = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(shifted / 400);
  const yearOfEra = shifted - era * 400;
  const dayOfYear =
    Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 +
    Math.floor(yearOfEra / 4) -
    Math.floor(yearOfEra / 100) +
    dayOfYear;
  const days = era * 146097 + dayOfEra - 719468;
  const seconds =
    BigInt(days) * 86_400n +
    BigInt(hour * 3600 + minute * 60 + second - offsetMinutes * 60);
  return seconds * 1_000_000_000n + BigInt(fraction.padEnd(9, "0") || "0");
}

// Wire values are compared semantically because Firestore can normalize numeric and timestamp representations.
export function sameValue(left: WireValue, right: WireValue): boolean {
  if (
    !left ||
    !right ||
    Object.keys(left).length !== 1 ||
    Object.keys(right).length !== 1
  )
    return false;
  const integer = (value: WireValue): bigint | null => {
    if (
      typeof value.integerValue !== "string" ||
      !/^-?\d{1,19}$/.test(value.integerValue)
    )
      return null;
    const result = BigInt(value.integerValue);
    return result >= -(1n << 63n) && result < 1n << 63n ? result : null;
  };
  if ("integerValue" in left || "integerValue" in right) {
    const a =
      "integerValue" in left
        ? integer(left)
        : typeof left.doubleValue === "number" &&
            Number.isInteger(left.doubleValue)
          ? BigInt(left.doubleValue)
          : null;
    const b =
      "integerValue" in right
        ? integer(right)
        : typeof right.doubleValue === "number" &&
            Number.isInteger(right.doubleValue)
          ? BigInt(right.doubleValue)
          : null;
    return a !== null && b !== null && a === b;
  }
  if ("timestampValue" in left || "timestampValue" in right) {
    const a = timestampNanos(left);
    const b = timestampNanos(right);
    return a !== null && b !== null && a === b;
  }
  if (left.mapValue && right.mapValue)
    return sameFields(
      (left.mapValue as { fields?: Record<string, WireValue> }).fields || {},
      (right.mapValue as { fields?: Record<string, WireValue> }).fields || {},
    );
  if (left.arrayValue && right.arrayValue) {
    const a = (left.arrayValue as { values?: WireValue[] }).values || [];
    const b = (right.arrayValue as { values?: WireValue[] }).values || [];
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameValue(value, b[index]!))
    );
  }
  return canonical(left) === canonical(right);
}
function sameFields(
  expected: Record<string, WireValue>,
  actual: Record<string, WireValue>,
): boolean {
  return (
    Object.keys(expected).length === Object.keys(actual).length &&
    Object.entries(expected).every(
      ([key, value]) => !!actual[key] && sameValue(value, actual[key]!),
    )
  );
}
export function verifySavedRecord(
  expected: WireDocument,
  actual: WireDocument,
): void {
  if (actual.name !== expected.name)
    throw new Error("Saved receipt identity differs.");
  // Processing can update bookkeeping metadata and mark an original as processed.
  const mutable = new Set(["haku", "paivitetty", "paivitykset"]);
  for (const key of new Set([
    ...Object.keys(expected.fields),
    ...Object.keys(actual.fields),
  ])) {
    if (mutable.has(key)) continue;
    const value = expected.fields[key];
    if (!value || !actual.fields[key])
      throw new Error("Saved receipt has unexpected or missing fields.");
    if (key === "alkuperaiset") {
      const originals = (
        value.mapValue as { fields: Record<string, WireValue> }
      ).fields;
      const observed =
        (
          actual.fields[key]?.mapValue as
            | { fields?: Record<string, WireValue> }
            | undefined
        )?.fields || {};
      if (Object.keys(originals).length !== Object.keys(observed).length)
        throw new Error("Saved original inventory differs.");
      for (const [id, original] of Object.entries(originals)) {
        const fields = {
          ...(original.mapValue as { fields: Record<string, WireValue> })
            .fields,
        };
        const next = {
          ...(
            observed[id]?.mapValue as
              | { fields?: Record<string, WireValue> }
              | undefined
          )?.fields,
        };
        // The backend owns kasitelty; it is not proof of rendering completion.
        if (
          typeof fields.kasitelty?.booleanValue !== "boolean" ||
          typeof next.kasitelty?.booleanValue !== "boolean"
        )
          throw new Error("Saved original processing flag is malformed.");
        delete fields.kasitelty;
        delete next.kasitelty;
        if (!sameFields(fields, next))
          throw new Error("Saved original association differs.");
      }
    } else if (!actual.fields[key] || !sameValue(value, actual.fields[key]!))
      throw new Error("Saved receipt fields or page associations differ.");
  }
}
export class ReceiptService {
  private readonly authorizations = new ReceiptAuthorizations();
  private active = false;
  private controller: AbortController | null = null;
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
    this.controller?.abort();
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
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const config = this.session.optionalConfig;
    const deadline = Math.min(operationDeadline, Date.now() + 90_000);
    const timer = setTimeout(
      () => this.controller?.abort(),
      Math.max(0, deadline - Date.now()),
    );
    let journal: Journal | null = null;
    let journalPersisted = false;
    let uploadStarted = false;
    const persist = async (): Promise<void> => {
      try {
        await chrome.storage.local.set({ [journalKey]: journal });
        journalPersisted = true;
      } catch {
        throw new Error(
          "Receipt journal persistence failed; no further requests permitted.",
        );
      }
    };
    const removeJournal = async (): Promise<void> => {
      try {
        await chrome.storage.local.remove(journalKey);
      } catch {
        throw new Error(
          "Receipt journal cleanup failed; save verification cannot be reported complete.",
        );
      }
    };
    const bankStatement = action.startsWith("bank-statements.append");
    const attachment = action === "receipts.attach" || bankStatement;
    const check = (): void => {
      if (
        signal.aborted ||
        Date.now() >= deadline ||
        !config ||
        config !== this.session.optionalConfig
      )
        throw new Error("Receipt operation lifetime ended.");
      if (bankStatement) {
        this.session.requireCapabilities("bank-statements.write");
      } else {
        this.session.requireCapabilities(
          "receipts.read",
          attachment ? "receipts.attachments.write" : "receipts.write",
        );
      }
    };
    try {
      if (
        ![
          "receipts.create",
          "receipts.attach",
          "bank-statements.append.preview",
          "bank-statements.append",
        ].includes(action)
      )
        throw new Error("Unsupported receipt action.");
      check();
      const intent = validateReceiptIntent(params, attachment, bankStatement);
      const tabId = this.tabs.receiptTab();
      const pin = (
        await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: () => location.origin,
        })
      )[0];
      if (!pin?.documentId || pin.result !== "https://lemonaid.lemontree.fi")
        throw new Error("Pinned authentication document unavailable.");
      const readScope = async (): Promise<{
        auth: Awaited<ReturnType<TabRegistry["requestAuth"]>>;
        snapshot: ReceiptSnapshot;
      }> => {
        check();
        let auth: Awaited<ReturnType<TabRegistry["requestAuth"]>>;
        let snapshot: ReceiptSnapshot;
        try {
          auth = await this.tabs.requestAuth(tabId, pin.documentId);
          snapshot = (await this.api.receiptSaveSnapshot(
            auth,
            intent,
          )) as unknown as ReceiptSnapshot;
          if (bankStatement) assessBankStatementSnapshot(params, snapshot);
        } catch {
          throw new Error(
            "Pinned receipt company, target or complete duplicate inventory could not be verified. Overrides cannot bypass this refusal.",
          );
        }
        check();
        return { auth, snapshot };
      };
      const { auth, snapshot } = await readScope();
      const transport = new ReceiptTransport(auth, signal);
      let stored: unknown;
      try {
        stored = (await chrome.storage.local.get(journalKey))[journalKey];
      } catch {
        throw new Error(
          "Receipt journal could not be read; uploads remain blocked.",
        );
      }
      const previous =
        stored === undefined ? undefined : validateJournal(stored);
      if (previous) {
        if (canonical(previous.company) !== canonical(snapshot.company))
          throw new Error(
            `Unresolved receipt operation ${previous.id} belongs to another scope. No upload permitted.`,
          );
        if (
          previous.phase === "commit-started" ||
          previous.phase === "commit-acknowledged"
        ) {
          try {
            await this.verify(transport, previous.plan);
            check();
            await removeJournal();
            return this.result(
              previous,
              true,
              "Reconciled a previous save by readback. This requested operation was not executed.",
              true,
            );
          } catch {
            /* Readback failure must retain the persistent fence. */
          }
        }
        return this.result(
          previous,
          previous.receiptCommitted,
          "Unresolved previous operation blocks new uploads. Inspect the exact IDs manually; do not repeat the write.",
        );
      }
      const assessment = assessReceipt(intent, snapshot, bankStatement);
      // Build before authorization to reject unsupported data without storage effects.
      const ids = this.ids(intent.recordId, snapshot);
      const plan = buildReceiptCommit(intent, snapshot, ids);
      if (!intent.confirmed)
        return {
          dryRun: true,
          ...(bankStatement ? {} : { saved: false }),
          originalUploaded: false,
          file: intent.file,
          company: snapshot.company,
          purchase: attachment
            ? null
            : {
                date: intent.date,
                amount: intent.amount,
                paymentSource: intent.paymentSource,
                note: intent.note,
                vatDefault: snapshot.vatDefault,
                timeZone: snapshot.timeZone,
              },
          target: snapshot.record || null,
          duplicateSearchComplete: attachment ? null : true,
          duplicates: assessment.duplicates,
          blockers: assessment.blockers,
          authorization: bankStatement
            ? null
            : assessment.blockers.length
              ? null
              : this.authorizations.issue(intent, snapshot, tabId),
          statementMonth: bankStatement ? intent.statementMonth : undefined,
          activeAttachmentCount: bankStatement
            ? new Set(
                ((snapshot.record?.fields.kuvat || {}) as Record<
                  string,
                  { alkuperaisenAvain?: string; poistettu?: boolean }
                >)
                  ? Object.values(
                      snapshot.record!.fields.kuvat as Record<
                        string,
                        {
                          alkuperaisenAvain?: string;
                          poistettu?: boolean;
                        }
                      >,
                    )
                      .filter((page) => page.poistettu === false)
                      .map((page) => page.alkuperaisenAvain)
                  : [],
              ).size
            : undefined,
          sideEffects: receiptSideEffects,
          next: bankStatement
            ? "Review the exact target and PDF, then repeat unchanged with --yes to upload and save."
            : "Review the local PDF and exact details, then repeat unchanged with --yes --authorization TOKEN to upload AND save.",
        };
      if (!bankStatement) this.authorizations.consume(intent, snapshot, tabId);
      if (assessment.blockers.length)
        throw new Error(assessment.blockers.join(" "));
      if (!bytes || bytes.length !== intent.file.size)
        throw new Error("Authorized PDF transfer missing.");
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new Uint8Array(bytes)),
      );
      if (
        Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
          "",
        ) !== intent.file.sha256
      )
        throw new Error("Authorized PDF bytes changed.");
      const rechecked = await readScope();
      if (canonical(rechecked.snapshot) !== canonical(snapshot))
        throw new Error(
          "Company, target or duplicate inventory changed before upload.",
        );
      assertReceiptAuthClaims(
        auth,
        snapshot.company.customerId,
        snapshot.company.customerKey,
      );
      journal = {
        id: crypto.randomUUID(),
        ids,
        company: snapshot.company,
        sha256: intent.file.sha256,
        binding: canonical({
          intent: JSON.parse(intentBinding(intent)),
          ids,
          company: snapshot.company,
        }),
        phase: "upload-started",
        plan,
        originalUploaded: null,
        receiptCommitted: false,
      };
      await persist();
      check();
      uploadStarted = true;
      await transport.upload(
        `${snapshot.company.customerId}/${ids.folder}/${ids.original}.pdf`,
        intent.file,
        bytes,
      );
      journal.originalUploaded = true;
      journal.phase = "uploaded";
      await persist();
      const beforeCommit = await readScope();
      if (canonical(beforeCommit.snapshot) !== canonical(snapshot))
        throw new Error(
          "Company, target or duplicate inventory changed after upload. Receipt not submitted.",
        );
      assertReceiptAuthClaims(
        auth,
        snapshot.company.customerId,
        snapshot.company.customerKey,
      );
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
      return this.result(
        journal,
        true,
        "Receipt saved. Backend rendering/processing remains unverified.",
        true,
      );
    } catch (error) {
      if (journal && !uploadStarted) journal.originalUploaded = false;
      if (journal)
        return {
          ...this.result(
            journal,
            journal.receiptCommitted,
            journalPersisted
              ? "Partial or uncertain operation. Persistent fence retained; no automatic retry."
              : "No upload or save attempted. Journal could not be persisted; obtain a fresh preview.",
          ),
          journalPersisted,
          error:
            error instanceof Error
              ? error.message
              : "Receipt operation failed.",
        };
      throw error;
    } finally {
      clearTimeout(timer);
      this.controller = null;
      this.active = false;
    }
  }
  private ids(recordId: string | null, snapshot: ReceiptSnapshot): ReceiptIds {
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    const id = (): string => {
      let result = "";
      while (result.length < 20)
        for (const byte of crypto.getRandomValues(new Uint8Array(40)))
          if (byte < 248 && result.length < 20) result += alphabet[byte % 62];
      return result;
    };
    const originals = Object.keys(
      (snapshot.record?.fields.alkuperaiset as object) || {},
    );
    let original = "";
    for (let attempt = 0; attempt < 256; attempt++) {
      const candidate = id();
      if (originals.every((old) => old.localeCompare(candidate) < 0)) {
        original = candidate;
        break;
      }
    }
    if (!original)
      throw new Error(
        "Cannot allocate a source-compatible additive original ordering.",
      );
    const pushAlphabet =
      "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
    let time = Date.now();
    let folder = "";
    for (let i = 0; i < 8; i++) {
      folder = pushAlphabet[time % 64] + folder;
      time = Math.floor(time / 64);
    }
    for (const byte of crypto.getRandomValues(new Uint8Array(12)))
      folder += pushAlphabet[byte % 64];
    return {
      receipt: recordId || id(),
      original,
      folder: recordId ? String(snapshot.record!.fields.kuvakansio) : folder,
      history: id(),
    };
  }
  private async verify(transport: ReceiptTransport, plan: Plan): Promise<void> {
    // The receipt and its new operation-specific history share one atomic batch
    // with the creation mapping, so reading both back proves the mapping landed
    // without a GET the portal forbids.
    verifySavedRecord(plan.expected, await transport.get(plan.expected.name));
    const history = await transport.get(plan.history.name);
    if (!sameFields(plan.history.fields, history.fields))
      throw new Error("Authoritative receipt history differs.");
  }
  private result(
    journal: Journal,
    committed: boolean | null,
    next: string,
    verified = false,
  ): Record<string, unknown> {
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
      next,
    };
  }
}
