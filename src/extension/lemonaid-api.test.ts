import { describe, expect, test } from "bun:test";

import {
  categoryForReceipt,
  decodeFirestoreValue,
  encodeLemonaidDate,
  lemonaidPdfReportBackendTypes,
  lemonaidReportBackendTypes,
  lemonaidReportTypes,
  portalMonthsInRange,
  payrollRecordPath,
  selectCompanyDocumentDownload,
} from "./lemonaid-api.js";

describe("Lemonaid API projections", () => {
  test("decodes nested Firestore values without losing safe integers", () => {
    expect(
      decodeFirestoreValue({
        mapValue: {
          fields: {
            count: { integerValue: "42" },
            labels: {
              arrayValue: {
                values: [{ stringValue: "one" }, { booleanValue: true }],
              },
            },
          },
        },
      }),
    ).toEqual({ count: 42, labels: ["one", true] });
    expect(decodeFirestoreValue({ integerValue: "9007199254740993" })).toBe(
      "9007199254740993",
    );
  });

  test("maps Lemonaid special payment methods to record categories", () => {
    expect(categoryForReceipt({ type: "einvoice", maksutapa: 9996 })).toBe(
      "purchase-invoice",
    );
    expect(categoryForReceipt({ type: "payment", maksutapa: 2 })).toBe(
      "payment",
    );
    expect(categoryForReceipt({ maksutapa: 47 })).toBe("bank");
    expect(categoryForReceipt({ maksutapa: 48 })).toBe("payroll");
    expect(categoryForReceipt({ maksutapa: 49 })).toBe("sales");
    expect(categoryForReceipt({ maksutapa: 2 })).toBe("purchase");
  });

  test("encodes portal dates as six-digit local dates", () => {
    expect(encodeLemonaidDate("2025-10-01")).toBe(251001);
    expect(encodeLemonaidDate("2026-09-30")).toBe(260930);
  });

  test("builds zero-based monthly portal search index suffixes", () => {
    expect(portalMonthsInRange("2025-12-31", "2026-02-01")).toEqual([
      { year: 2026, month: 2, suffix: "26p1" },
      { year: 2026, month: 1, suffix: "26p0" },
      { year: 2025, month: 12, suffix: "25p11" },
    ]);
  });

  test("exposes the observed structured report types", () => {
    expect(lemonaidReportTypes).toEqual([
      "income",
      "balance",
      "gross-income",
      "official-income",
      "official-balance",
    ]);
    expect(lemonaidReportBackendTypes).toEqual({
      income: "1",
      balance: "2",
      "gross-income": "21",
      "official-income": "4",
      "official-balance": "5",
    });
    expect(lemonaidPdfReportBackendTypes).toEqual({
      income: "1",
      balance: "2",
      "general-ledger": "3",
      "official-income": "4",
      "official-balance": "5",
      "official-combined": "12",
      "gross-income": "21",
      combined: "23",
    });
  });

  test("selects only company-scoped portal document callables", () => {
    const fiscalYearId = "fiscal-year-2025";
    const metadata = {
      viimeisinTilinpaatosVersioAvain: "version-1",
      tilinpaatosPdfienUrit: {
        "version-1_fi": "financial/statement.pdf",
      },
      hallituksenPoytakirjaPdfienUrit: {
        "version-1_fi": "board/minutes.pdf",
      },
    };
    expect(
      selectCompanyDocumentDownload(
        fiscalYearId,
        "financial-statement",
        "fi",
        metadata,
        null,
        null,
      ),
    ).toEqual({
      functionName: "tilinpaatosPdfDownload",
      data: { uri: "financial/statement.pdf" },
    });
    expect(
      selectCompanyDocumentDownload(
        fiscalYearId,
        "board-minutes",
        "fi",
        metadata,
        { boardMinutesNumber: "1/2025" },
        null,
      ),
    ).toEqual({
      functionName: "hallituksenPoytakirjaPdfDownload",
      data: { uri: "board/minutes.pdf" },
    });
    expect(
      selectCompanyDocumentDownload(
        fiscalYearId,
        "annual-meeting-minutes",
        "en",
        null,
        null,
        {
          avain: "draft-1",
          finalPdfAvain: "final-1",
          tilikausi: { avain: fiscalYearId },
        },
      ),
    ).toEqual({
      functionName: "yhtiokokousPdfDownload",
      data: {
        pdfAvain: "final-1",
        tilikausiAvain: fiscalYearId,
        kieli: "en",
      },
    });
    expect(() =>
      selectCompanyDocumentDownload(
        fiscalYearId,
        "annual-meeting-minutes",
        "fi",
        null,
        null,
        {
          avain: "draft-1",
          tilikausi: { avain: "another-fiscal-year" },
        },
      ),
    ).toThrow("do not belong to this fiscal year");
  });

  test("builds only fixed payroll record paths", () => {
    const id = "123e4567-e89b-12d3-a456-426614174000";
    expect(payrollRecordPath("calculation", id)).toBe(
      `/v03/api/calculations/${id}`,
    );
    expect(payrollRecordPath("employment", id)).toBe(
      `/v03/api/employments/${id}`,
    );
    expect(payrollRecordPath("file", id)).toBeNull();
    expect(() => payrollRecordPath("calculation", "../outside")).toThrow();
  });
});
