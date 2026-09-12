import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import shapes from "./fixtures/receipt-save-shape.json";
import fixtures from "./fixtures/receipt-index.json";
import {
  buildReceiptCommit,
  encodeFields,
  receiptIndex,
  type WireDocument,
} from "./receipt-record.js";
import { canonical } from "./receipt-policy.js";
import { verifySavedRecord } from "./receipt-service.js";

import { receiptIntent, receiptSnapshot } from "./receipt-fixtures.js";
const ids = {
  receipt: "receipt-1",
  original: "original-1",
  folder: "folder-1",
  history: "history-1",
};

describe("source-derived receipt persistence", () => {
  test("matches frozen deployed full index helper for Unicode, amounts and DST dates", () => {
    const prior = process.env.TZ;
    try {
      for (const fixture of fixtures) {
        process.env.TZ = fixture.timezone;
        const index = receiptIndex(fixture.fields);
        expect(Object.keys(index).length).toBe(fixture.count);
        expect(
          createHash("sha256").update(canonical(index)).digest("hex"),
        ).toBe(fixture.sha256);
      }
    } finally {
      process.env.TZ = prior;
    }
  });
  test("creates receipt/history/mapping/job atomically with create preconditions and shared history/job ID", () => {
    const plan = buildReceiptCommit(
      receiptIntent(),
      receiptSnapshot(),
      ids,
      new Date("2026-09-12T10:00:00Z"),
    );
    expect(plan.writes).toHaveLength(4);
    expect(
      plan.writes.map((write) => {
        const document = write.update as WireDocument;
        return {
          path: document.name
            .split("/documents/")[1]!
            .split("/")
            .map((part, index) => (index % 2 ? "{id}" : part))
            .join("/"),
          fields: Object.keys(document.fields).sort(),
        };
      }),
    ).toEqual(shapes.create);
    expect(
      plan.writes.every(
        (write) =>
          canonical(write.currentDocument) === canonical({ exists: false }),
      ),
    ).toBe(true);
    expect(plan.history.fields.haku).toBeUndefined();
    expect(plan.expected.fields.haku).toBeDefined();
    expect(
      (plan.writes[3]!.update as WireDocument).name.endsWith(
        `/kuitti_web_1_pilvi/${ids.history}`,
      ),
    ).toBe(true);
    expect(plan.expected.fields.sum).toEqual({ doubleValue: 1.23 });
    expect(plan.expected.fields.maksutapa).toEqual({ integerValue: "2" });
    expect(plan.expected.fields.kuvat).toEqual({
      mapValue: {
        fields: encodeFields({
          "original-1_1": {
            avain: "original-1_1",
            jarjestys: 1,
            poistettu: false,
            type: "jpg",
            alkuperaisenAvain: "original-1",
          },
          "original-1_2": {
            avain: "original-1_2",
            jarjestys: 2,
            poistettu: false,
            type: "jpg",
            alkuperaisenAvain: "original-1",
          },
        }),
      },
    });
  });
  test("additive update masks never rewrite accounting fields and retain original/page deletion flags", () => {
    const intent = {
      ...receiptIntent(),
      recordId: ids.receipt,
      date: null,
      amount: null,
      paymentSource: null,
      note: null,
      allowExistingAttachments: true,
    };
    const snapshot = receiptSnapshot();
    const creation = buildReceiptCommit(receiptIntent(), snapshot, {
      ...ids,
      original: "old",
    });
    snapshot.rawRecord = {
      ...creation.expected,
      updateTime: "2026-09-12T10:00:00Z",
    };
    snapshot.record = {
      id: ids.receipt,
      fields: {
        kuvat: {
          old_1: { jarjestys: 1, alkuperaisenAvain: "old" },
          old_2: { jarjestys: 2, alkuperaisenAvain: "old" },
        },
      },
    };
    const plan = buildReceiptCommit(intent, snapshot, ids);
    expect(plan.writes).toHaveLength(3);
    expect(plan.mapping).toBeNull();
    expect(plan.writes[0]!.currentDocument).toEqual({
      updateTime: snapshot.rawRecord.updateTime,
    });
    expect(plan.writes[0]!.updateMask).toEqual({
      fieldPaths: [
        "alkuperaiset",
        "kuvat",
        "kayttajaUid",
        "lahde",
        "paivitetty",
      ],
    });
    for (const key of [
      "localPvm",
      "pvm",
      "summa",
      "sum",
      "selite",
      "maksutapa",
      "haku",
    ])
      expect(plan.expected.fields[key]).toEqual(creation.expected.fields[key]);
    const pages = (
      plan.expected.fields.kuvat!.mapValue as {
        fields: Record<string, unknown>;
      }
    ).fields;
    expect(Object.keys(pages)).toHaveLength(4);
  });
  test("readback rejects unrelated originals, wrong target, field or association changes", () => {
    const plan = buildReceiptCommit(receiptIntent(), receiptSnapshot(), ids);
    expect(() => verifySavedRecord(plan.expected, plan.expected)).not.toThrow();
    for (const key of ["sum", "selite", "maksutapa", "kuvat", "alkuperaiset"]) {
      const actual = structuredClone(plan.expected);
      actual.fields[key] = { nullValue: null };
      expect(() => verifySavedRecord(plan.expected, actual)).toThrow();
    }
    expect(() =>
      verifySavedRecord(plan.expected, { ...plan.expected, name: "wrong" }),
    ).toThrow();
  });
});

test("purchase timestamps follow local calendar midnight across Helsinki DST", () => {
  const prior = process.env.TZ;
  try {
    process.env.TZ = "Europe/Helsinki";
    for (const [date, expected] of [
      ["2026-03-29", "2026-03-28T22:00:00.000Z"],
      ["2026-10-25", "2026-10-24T21:00:00.000Z"],
    ]) {
      const plan = buildReceiptCommit(
        { ...receiptIntent(), date: date! },
        receiptSnapshot(),
        ids,
      );
      expect(plan.expected.fields.pvm).toEqual({ timestampValue: expected });
    }
  } finally {
    process.env.TZ = prior;
  }
});

// Large integer equality must not pass through lossy JavaScript Number conversion.
test("wire equality preserves int64 distinctions recursively in arrays and maps", async () => {
  const { sameValue } = await import("./receipt-service.js");
  const a = { integerValue: "9007199254740992" };
  const b = { integerValue: "9007199254740993" };
  expect(sameValue(a, b)).toBe(false);
  expect(sameValue(b, { doubleValue: 9007199254740992 })).toBe(false);
  expect(sameValue(a, { doubleValue: 9007199254740992 })).toBe(true);
  expect(sameValue({ integerValue: "1" }, { doubleValue: 1 })).toBe(true);
  const wrap = (value: Record<string, unknown>) => ({
    mapValue: { fields: { nested: { arrayValue: { values: [value] } } } },
  });
  expect(sameValue(wrap(a), wrap(b))).toBe(false);
  expect(sameValue(wrap(a), wrap(a))).toBe(true);
});

// Firestore returns timestamps as normalized UTC RFC3339, trimming trailing
// fractional zeros, so equal instants must compare equal without collapsing
// submillisecond distinctions or accepting malformed text.
test("wire equality compares Firestore timestamps by instant and rejects malformed values", async () => {
  const { sameValue } = await import("./receipt-service.js");
  const at = (value: unknown) => ({ timestampValue: value });
  for (const [left, right] of [
    ["2026-09-11T21:00:00.000Z", "2026-09-11T21:00:00Z"],
    ["2026-09-11T21:00:00.100Z", "2026-09-11T21:00:00.1Z"],
    ["2026-09-11T21:00:00.123400Z", "2026-09-11T21:00:00.1234Z"],
    ["2026-09-11T23:00:00+02:00", "2026-09-11T21:00:00Z"],
    ["2026-09-11T20:00:00-01:00", "2026-09-11T21:00:00Z"],
  ])
    expect(sameValue(at(left), at(right))).toBe(true);
  for (const [left, right] of [
    ["2026-09-11T21:00:00.123456789Z", "2026-09-11T21:00:00.123456788Z"],
    ["2026-09-11T21:00:00.1Z", "2026-09-11T21:00:00.000000001Z"],
    ["2026-09-11T21:00:00Z", "2026-09-11T21:00:01Z"],
  ])
    expect(sameValue(at(left), at(right))).toBe(false);
  for (const malformed of [
    "not-a-timestamp",
    "2026-09-11T21:00:00",
    "2026-09-11 21:00:00Z",
    "2026-13-01T21:00:00Z",
    "2026-02-30T21:00:00Z",
    "2025-02-29T21:00:00Z",
    "2026-09-11T24:00:00Z",
    "2026-09-11T21:60:00Z",
    "2026-09-11T21:00:60Z",
    "2026-09-11T21:00:00.1234567890Z",
    "2026-09-11T21:00:00.Z",
    "2026-09-11T21:00:00+24:00",
    "2026-09-11T21:00:00+02:60",
  ])
    expect(sameValue(at(malformed), at("2026-09-11T21:00:00Z"))).toBe(false);
  expect(
    sameValue(at("2026-09-11T21:00:00Z"), {
      stringValue: "2026-09-11T21:00:00Z",
    }),
  ).toBe(false);
  expect(sameValue(at("2026-09-11T21:00:00Z"), at(123))).toBe(false);
  expect(sameValue(at("2026-09-11T21:00:00Z"), at(undefined))).toBe(false);
});

test.each(["l", "x", "b"])(
  "readback rejects unexpected workflow field %s",
  (key) => {
    const plan = buildReceiptCommit(receiptIntent(), receiptSnapshot(), ids);
    const changed = structuredClone(plan.expected);
    changed.fields[key] = { booleanValue: true };
    expect(() => verifySavedRecord(plan.expected, changed)).toThrow(
      "unexpected",
    );
  },
);

test("corrupt attachment maps and associations refuse rather than repair", () => {
  const snapshot = receiptSnapshot();
  const original = buildReceiptCommit(receiptIntent(), snapshot, {
    ...ids,
    original: "old",
  });
  const intent = { ...receiptIntent(), recordId: ids.receipt };
  for (const field of ["alkuperaiset", "kuvat"]) {
    for (const invalid of [
      undefined,
      { nullValue: null },
      { stringValue: "bad" },
      { mapValue: { fields: null } },
    ]) {
      const raw = structuredClone(original.expected);
      if (invalid) raw.fields[field] = invalid;
      else delete raw.fields[field];
      expect(() =>
        buildReceiptCommit(
          intent,
          {
            ...snapshot,
            rawRecord: { ...raw, updateTime: "2026-09-12T10:00:00Z" },
          },
          ids,
        ),
      ).toThrow("map");
    }
  }
  const raw = structuredClone(original.expected);
  const pages = (
    raw.fields.kuvat!.mapValue as {
      fields: Record<string, { mapValue: { fields: Record<string, unknown> } }>;
    }
  ).fields;
  pages.old_1!.mapValue.fields.alkuperaisenAvain = { stringValue: "missing" };
  expect(() =>
    buildReceiptCommit(
      intent,
      {
        ...snapshot,
        rawRecord: { ...raw, updateTime: "2026-09-12T10:00:00Z" },
      },
      ids,
    ),
  ).toThrow("association");
});

test("attachment preserves deleted page and original flags without renumbering", () => {
  const snapshot = receiptSnapshot();
  const original = buildReceiptCommit(receiptIntent(), snapshot, {
    ...ids,
    original: "old",
  });
  const originals = (
    original.expected.fields.alkuperaiset!.mapValue as {
      fields: Record<string, { mapValue: { fields: Record<string, unknown> } }>;
    }
  ).fields;
  Object.assign(originals.old!.mapValue.fields, {
    lukittu: { integerValue: "1" },
    poistettu: { booleanValue: false },
    kasitelty: { booleanValue: true },
  });
  const pages = (
    original.expected.fields.kuvat!.mapValue as {
      fields: Record<string, unknown>;
    }
  ).fields;
  pages.old_3 = {
    mapValue: {
      fields: encodeFields({
        avain: "old_3",
        jarjestys: 3,
        poistettu: true,
        type: "jpg",
        alkuperaisenAvain: "old",
        lukittu: 1,
      }),
    },
  };
  const plan = buildReceiptCommit(
    { ...receiptIntent(), recordId: ids.receipt },
    {
      ...snapshot,
      rawRecord: { ...original.expected, updateTime: "2026-09-12T10:00:00Z" },
    },
    ids,
  );
  const nextPages = (
    plan.expected.fields.kuvat!.mapValue as { fields: Record<string, unknown> }
  ).fields;
  const nextOriginals = (
    plan.expected.fields.alkuperaiset!.mapValue as {
      fields: Record<string, unknown>;
    }
  ).fields;
  expect(nextOriginals.old).toEqual(originals.old);
  for (const key of ["old_1", "old_2", "old_3"])
    expect(nextPages[key]).toEqual(pages[key]);
});
