import { describe, expect, test } from "bun:test";
import {
  assessReceipt,
  calendarDate,
  canonical,
  minorUnits,
  ReceiptAuthorizations,
  validateReceiptIntent,
  type ReceiptIntent,
  type ReceiptSnapshot,
} from "./receipt-policy.js";
import {
  verifyAttachmentFields,
  verifyPreparedDom,
} from "./receipt-service.js";
import type { ReceiptDomSnapshot } from "./receipt-dom.js";

const date = new Date().toISOString().slice(0, 10);
const file = {
  fileName: "synthetic.pdf",
  size: 8,
  sha256: "a".repeat(64),
  md5: "AAAAAAAAAAAAAAAAAAAAAA==",
};
function intent(attachment = false): ReceiptIntent {
  return {
    date: attachment ? null : date,
    amount: attachment ? null : "1,23",
    paymentSource: attachment ? null : "company",
    note: null,
    recordId: attachment ? "receipt-1" : null,
    confirmed: false,
    authorization: null,
    allowDuplicate: false,
    allowExistingAttachments: false,
    file: { ...file },
  };
}
function snapshot(attachment = false): ReceiptSnapshot {
  return {
    company: {
      businessId: "1234567-8",
      customerId: "customer-1",
      customerKey: "key-1",
      companyName: "Example Oy",
    },
    ...(attachment
      ? {
          category: "purchase",
          record: {
            id: "receipt-1",
            fields: {
              kuvakansio: "folder-1",
              summa: 1.23,
              maksutapa: 1,
              selite: "keep note",
              localPvm: { year: 2026, month: 9, day: 12 },
              alkuperaiset: {
                existing: { avain: "existing", fileEnding: "pdf" },
              },
              kuvat: {
                page: { alkuperaisenAvain: "existing", poistettu: false },
              },
            },
          },
        }
      : { complete: true, queriedMonths: 1, records: [] }),
  };
}
function dom(): ReceiptDomSnapshot {
  return {
    path: "/tositteet/muokkaus/receipt-1",
    companyName: "Example Oy",
    fileInputs: 1,
    editable: false,
    errors: false,
    fields: [
      { control: "tositteenPvm", value: "12.09.2026", disabled: false },
      { control: "summa", value: "1,23", disabled: false },
      { control: "lisatiedot", value: "keep note", disabled: false },
    ],
    choices: [{ text: "Yrityksen tililtä", selected: true }],
    previews: [{ source: "blob:old", loaded: true, pages: "1 / 2" }],
  };
}

describe("strict receipt input and authorization policy", () => {
  test.each([
    "0",
    "0.00",
    "-1",
    "+1",
    "1e2",
    "1.001",
    "1,001",
    "1.2,3",
    "1,2.3",
    "1000000",
    "999999.999",
    "1.",
    ".1",
    " 1",
    "Infinity",
  ])("rejects amount %s", (value) => expect(() => minorUnits(value)).toThrow());
  test.each([
    ["1", 100],
    ["1,2", 120],
    ["0.01", 1],
    ["999999,99", 99_999_999],
  ] as const)("parses amount %s exactly", (value, expected) =>
    expect(minorUnits(value)).toBe(expected),
  );
  test("validates Gregorian dates and the rolling window", () => {
    expect(calendarDate("2024-02-29")).toBe("2024-02-29");
    for (const value of [
      "2026-02-29",
      "2026-04-31",
      "2026-1-01",
      "2026-13-01",
      "not-a-date",
    ])
      expect(() => calendarDate(value)).toThrow();
    expect(() =>
      validateReceiptIntent({ ...intent(), date: "2010-01-01" }, false),
    ).toThrow("rolling");
    expect(() => validateReceiptIntent({ ...intent() }, false)).not.toThrow();
  });
  test("forbids attachment note/amount/payment edits and mixed authorization options", () => {
    expect(() =>
      validateReceiptIntent({ ...intent(true) }, true),
    ).not.toThrow();
    for (const extra of [
      { note: "change" },
      { amount: "1" },
      { paymentSource: "company" },
      { date },
      { allowDuplicate: true },
    ])
      expect(() =>
        validateReceiptIntent({ ...intent(true), ...extra }, true),
      ).toThrow();
    expect(() =>
      validateReceiptIntent({ ...intent(), confirmed: true }, false),
    ).toThrow("authorization");
  });
  test("does not let general yes or duplicate override bypass an incomplete search", () => {
    for (const change of [
      { complete: false },
      { queriedMonths: 0 },
      { records: undefined },
    ])
      expect(() =>
        assessReceipt(
          { ...intent(), confirmed: true, allowDuplicate: true },
          { ...snapshot(), ...change },
        ),
      ).toThrow("incomplete");
  });
  test("duplicates and existing attachments require distinct override flags", () => {
    const duplicate = { id: "duplicate", fields: { sum: 1.23 } };
    const purchase = { ...snapshot(), records: [duplicate] };
    expect(assessReceipt(intent(), purchase).blockers).toHaveLength(1);
    expect(
      assessReceipt({ ...intent(), confirmed: true }, purchase).blockers,
    ).toHaveLength(1);
    expect(
      assessReceipt({ ...intent(), allowDuplicate: true }, purchase).blockers,
    ).toHaveLength(0);
    expect(assessReceipt(intent(true), snapshot(true)).blockers).toHaveLength(
      1,
    );
    expect(
      assessReceipt(
        { ...intent(true), allowExistingAttachments: true },
        snapshot(true),
      ).blockers,
    ).toHaveLength(0);
    expect(() =>
      assessReceipt(intent(), {
        ...snapshot(),
        records: [{ id: "bad", fields: { sum: 1.234 } }],
      }),
    ).toThrow("imprecise");
  });
  test.each(["sales", "bank", "payroll", "payment"])(
    "gates unsupported category %s",
    (category) => {
      expect(() =>
        assessReceipt(intent(true), { ...snapshot(true), category }),
      ).toThrow("supports only");
    },
  );
  test("rejects deleted, accountant-locked, missing, and wrong targets", () => {
    for (const flag of ["poistettu", "l", "lukittu"]) {
      const target = snapshot(true);
      target.record!.fields[flag] = true;
      expect(() => assessReceipt(intent(true), target)).toThrow("locked");
    }
    expect(() => assessReceipt(intent(true), snapshot())).toThrow("missing");
    expect(() =>
      assessReceipt({ ...intent(true), recordId: "other" }, snapshot(true)),
    ).toThrow("missing");
  });
  test("tokens are single-use, expiring, and bound to file bytes, tab, decisions and full remote state", () => {
    const authorizations = new ReceiptAuthorizations();
    const original = intent();
    const remote = snapshot();
    const token = authorizations.issue(original, remote, 7, 0);
    const confirmed = { ...original, confirmed: true, authorization: token };
    expect(() => authorizations.consume(confirmed, remote, 7, 1)).not.toThrow();
    expect(() => authorizations.consume(confirmed, remote, 7, 2)).toThrow();
    for (const change of [
      { file: { ...file, sha256: "b".repeat(64) } },
      { allowDuplicate: true },
      { amount: "2" },
    ]) {
      const token = authorizations.issue(original, remote, 7, 0);
      expect(() =>
        authorizations.consume(
          { ...confirmed, authorization: token, ...change },
          remote,
          7,
          1,
        ),
      ).toThrow("changed");
    }
    expect(() =>
      authorizations.consume(
        {
          ...confirmed,
          authorization: authorizations.issue(original, remote, 7, 0),
        },
        remote,
        8,
        1,
      ),
    ).toThrow();
    expect(() =>
      authorizations.consume(
        {
          ...confirmed,
          authorization: authorizations.issue(original, remote, 7, 0),
        },
        remote,
        7,
        600_000,
      ),
    ).toThrow();
    const target = snapshot(true);
    const attachment = intent(true);
    const attachmentToken = authorizations.issue(attachment, target, 7, 0);
    target.record!.fields.kuvat = {
      page: { alkuperaisenAvain: "other", poistettu: true },
    };
    expect(() =>
      authorizations.consume(
        { ...attachment, confirmed: true, authorization: attachmentToken },
        target,
        7,
        1,
      ),
    ).toThrow();
    expect(canonical({ b: 1, a: 2 })).toBe(canonical({ a: 2, b: 1 }));
  });
});

describe("attachment-only completion readback", () => {
  test.each(["purchase", "purchase-invoice"])(
    "preserves accounting details and multipage originals for %s",
    (category) => {
      const target = { ...snapshot(true), category };
      const before = dom();
      const after = {
        ...before,
        previews: [
          ...before.previews,
          { source: "blob:new", loaded: true, pages: "1 / 2" },
        ],
      };
      expect(() => verifyAttachmentFields(before, target)).not.toThrow();
      expect(() =>
        verifyPreparedDom(intent(true), before, after),
      ).not.toThrow();
      for (const changes of [
        {
          fields: before.fields.map((field) => ({ ...field, disabled: true })),
        },
        { choices: [{ text: "Omalla rahalla", selected: true }] },
        { errors: true },
        { path: "/tositteet/osto" },
        { companyName: "Other Oy" },
      ])
        expect(() =>
          verifyPreparedDom(intent(true), before, { ...after, ...changes }),
        ).toThrow();
      expect(() =>
        verifyPreparedDom(intent(true), before, {
          ...after,
          fields: before.fields.map((field) =>
            field.control === "lisatiedot"
              ? { ...field, value: "changed" }
              : field,
          ),
        }),
      ).toThrow();
    },
  );
  test("does not mistake input assignment, old previews, parse errors, or unloaded new pages for success", () => {
    const before = dom();
    for (const previews of [
      before.previews,
      [...before.previews, { source: "blob:new", loaded: false, pages: "" }],
      [{ source: "blob:new", loaded: true, pages: "" }],
      [...before.previews, ...before.previews],
    ])
      expect(() =>
        verifyPreparedDom(intent(true), before, { ...before, previews }),
      ).toThrow();
  });
  test("refuses editor defaults which silently change VAT or notes", () => {
    const before = dom();
    expect(() =>
      verifyAttachmentFields(
        {
          ...before,
          fields: [
            ...before.fields,
            { control: "alvVahennysoikeus", value: "100 %", disabled: false },
          ],
        },
        snapshot(true),
      ),
    ).toThrow();
    expect(() =>
      verifyAttachmentFields(
        {
          ...before,
          fields: before.fields.map((field) =>
            field.control === "lisatiedot" ? { ...field, value: "" } : field,
          ),
        },
        snapshot(true),
      ),
    ).toThrow();
  });
});
