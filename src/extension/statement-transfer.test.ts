import { describe, expect, test } from "bun:test";

import {
  StatementTransferLifecycle,
  statementChunkBytes,
  verifyStatementTransfer,
} from "./statement-transfer.js";

async function digestHex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

describe("statement transfer", () => {
  test("verifies ordered PDF bytes and their checksum", async () => {
    const bytes = new TextEncoder().encode("%PDF-1.7\nstatement\n");
    const lifecycle = new StatementTransferLifecycle();
    lifecycle.start(
      {
        id: "request-id",
        statementMonth: "2026-07",
        fileName: "statement.pdf",
        mimeType: "application/pdf",
        size: bytes.length,
        sha256: await digestHex(bytes),
        chunkCount: 1,
      },
      statementChunkBytes,
      0,
    );
    lifecycle.append("request-id", 0, btoa(String.fromCharCode(...bytes)), 1);

    const transfer = lifecycle.complete("request-id", 2);

    expect(await verifyStatementTransfer(transfer)).toEqual(bytes);
  });

  test("rejects non-PDF statements and invalid months", async () => {
    const lifecycle = new StatementTransferLifecycle();
    expect(() =>
      lifecycle.start(
        {
          id: "request-id",
          statementMonth: "2026-13",
          fileName: "statement.csv",
          mimeType: "text/csv",
          size: 10,
          sha256: "a".repeat(64),
          chunkCount: 1,
        },
        statementChunkBytes,
        0,
      ),
    ).toThrow();
  });
});
