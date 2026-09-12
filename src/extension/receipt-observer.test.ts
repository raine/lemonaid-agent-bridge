import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  receiptObserverInMainWorld,
  type UploadWatch,
} from "./receipt-observer.js";

class FakeXhr extends EventTarget {
  status = 0;
  responseText = "";
  sent = 0;
  responseHeaders: Record<string, string> = {};
  open(_method: string, _url: string | URL): void {}
  setRequestHeader(_name: string, _value: string): void {}
  send(_body?: Document | XMLHttpRequestBodyInit | null): void {
    this.sent++;
  }
  getResponseHeader(name: string): string | null {
    return this.responseHeaders[name] || null;
  }
  respond(
    status: number,
    body: unknown = {},
    headers: Record<string, string> = {},
  ): void {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.responseHeaders = headers;
    this.dispatchEvent(new Event("loadend"));
  }
}
const root = globalThis as typeof globalThis & {
  __lemonaidReceiptWatch?: unknown;
};
const originalXhr = globalThis.XMLHttpRequest;
const object = "customer-1/folder-1/original-new.pdf";
const endpoint =
  "https://firebasestorage.googleapis.com/v0/b/eu-lemonaid.appspot.com/o";
const url = `${endpoint}?name=${encodeURIComponent(object)}`;
let watch: UploadWatch;
const status = () => receiptObserverInMainWorld("status", watch);
const metadata = () => ({
  name: object,
  bucket: "eu-lemonaid.appspot.com",
  contentType: "application/pdf",
  size: String(watch.file.size),
  md5Hash: watch.file.md5,
  generation: "1",
  downloadTokens: "private-do-not-return",
});
function request(
  url: string,
  headers: Record<string, string>,
  bytes = 0,
): FakeXhr {
  const xhr = new FakeXhr();
  xhr.open("POST", url);
  for (const [name, value] of Object.entries(headers))
    xhr.setRequestHeader(name, value);
  xhr.send(new Uint8Array(bytes));
  expect(xhr.sent).toBe(1);
  return xhr;
}
function multipart(target = url): FakeXhr {
  return request(target, {
    "Content-Type": "multipart/related; boundary=synthetic",
    "X-Goog-Upload-Protocol": "multipart",
    Authorization: "private-auth",
    "X-Firebase-AppCheck": "private-app-check",
  });
}
beforeEach(() => {
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  delete root.__lemonaidReceiptWatch;
  watch = {
    id: "operation-1",
    deadline: Date.now() + 60_000,
    customerId: "customer-1",
    folder: "folder-1",
    originalIds: ["existing"],
    file: {
      fileName: "receipt.pdf",
      size: 8,
      sha256: "a".repeat(64),
      md5: "AAAAAAAAAAAAAAAAAAAAAA==",
    },
  };
  receiptObserverInMainWorld("install", watch);
});
afterEach(() => {
  receiptObserverInMainWorld("stop", watch);
  delete root.__lemonaidReceiptWatch;
  globalThis.XMLHttpRequest = originalXhr;
});
describe("bounded passive PDF upload evidence", () => {
  test("requires matching completed multipart metadata and never exposes credentials", () => {
    const xhr = multipart();
    expect(status().complete).toBe(false);
    xhr.respond(200, metadata());
    expect(status()).toEqual({
      complete: true,
      error: null,
      objectName: object,
    });
    expect(JSON.stringify(status())).not.toContain("private");
    expect(() => receiptObserverInMainWorld("install", watch)).toThrow(
      "already attempted",
    );
  });
  test("requires contiguous resumable chunks and explicit finalization", () => {
    const session = `${endpoint}?upload_id=private-session`;
    const start = request(url, {
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": "8",
    });
    start.respond(200, {}, { "X-Goog-Upload-URL": session });
    const chunk = request(
      session,
      { "X-Goog-Upload-Command": "upload", "X-Goog-Upload-Offset": "0" },
      3,
    );
    chunk.respond(200, metadata());
    expect(status().complete).toBe(false);
    request(
      session,
      {
        "X-Goog-Upload-Command": "upload, finalize",
        "X-Goog-Upload-Offset": "3",
      },
      5,
    ).respond(200, metadata());
    expect(status().complete).toBe(true);
    expect(JSON.stringify(status())).not.toContain("private-session");
  });
  test("rejects missing finalization even when all bytes and HTTP 200 arrive", () => {
    const session = `${endpoint}?upload_id=secret`;
    request(url, {
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Length": "8",
    }).respond(200, {}, { "X-Goog-Upload-URL": session });
    request(
      session,
      { "X-Goog-Upload-Command": "upload", "X-Goog-Upload-Offset": "0" },
      8,
    ).respond(200, metadata());
    expect(status().complete).toBe(false);
  });
  test.each([401, 403, 500, 0])(
    "rejects storage failure %d and does not retry",
    (code) => {
      const xhr = multipart();
      xhr.respond(code);
      expect(status().error).toContain("failed");
      expect(status().complete).toBe(false);
      expect(xhr.sent).toBe(1);
    },
  );
  test.each(["name", "bucket", "contentType", "size", "md5Hash", "generation"])(
    "rejects mismatched or missing metadata %s",
    (key) => {
      multipart().respond(200, { ...metadata(), [key]: null });
      expect(status().complete).toBe(false);
      expect(status().error).toContain("metadata");
    },
  );
  test.each([
    "other/folder-1/new.pdf",
    "customer-1/other/new.pdf",
    "customer-1/folder-1/existing.pdf",
  ])("refuses wrong storage target %s", (target) => {
    multipart(`${endpoint}?name=${encodeURIComponent(target)}`).respond(
      200,
      metadata(),
    );
    expect(status().error).toContain("different company");
  });
  test("rejects concurrent uploads and SDK retries rather than counting them twice", () => {
    const first = multipart();
    multipart().respond(200, metadata());
    first.respond(200, metadata());
    expect(status().complete).toBe(false);
    expect(status().error).toContain("concurrent");
  });
  test.each([
    ["4", 5],
    ["3", 4],
    ["0", 5],
  ])(
    "rejects out-of-order or incomplete finalization at offset %s with %d bytes",
    (offset, bytes) => {
      const session = `${endpoint}?upload_id=private-session`;
      request(url, {
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": "8",
      }).respond(200, {}, { "X-Goog-Upload-URL": session });
      request(
        session,
        { "X-Goog-Upload-Command": "upload", "X-Goog-Upload-Offset": "0" },
        3,
      ).respond(200);
      request(
        session,
        {
          "X-Goog-Upload-Command": "upload, finalize",
          "X-Goog-Upload-Offset": offset,
        },
        bytes,
      ).respond(200, metadata());
      expect(status().complete).toBe(false);
      expect(status().error).toContain("offsets");
    },
  );
  test("refuses changed observation hooks and preserves a later wrapper", () => {
    multipart().respond(200, metadata());
    const laterWrapper = (): void => {};
    FakeXhr.prototype.setRequestHeader = laterWrapper;
    expect(status().complete).toBe(false);
    expect(status().error).toContain("hooks changed");
    // eslint-disable-next-line typescript/unbound-method
    expect(FakeXhr.prototype.setRequestHeader).toBe(laterWrapper);
    FakeXhr.prototype.setRequestHeader = (
      _name: string,
      _value: string,
    ): void => {};
  });
  test("ignores unrelated requests and refuses unbounded or malformed completion metadata", () => {
    request("https://example.invalid/private?token=private", {
      Authorization: "private",
    }).respond(200, metadata());
    expect(status().complete).toBe(false);
    multipart().respond(200, { ...metadata(), oversized: "x".repeat(33_000) });
    expect(status().error).toContain("metadata");
    expect(JSON.stringify(status())).not.toContain("private");
  });
  test("expiry fences late responses and restores only observer-owned methods", () => {
    const xhr = multipart();
    const state = root.__lemonaidReceiptWatch as { deadline: number };
    state.deadline = Date.now() - 1;
    expect(status().error).toContain("expired");
    xhr.respond(200, metadata());
    expect(status().complete).toBe(false);
    const laterWrapper = (): void => {};
    FakeXhr.prototype.send = laterWrapper;
    receiptObserverInMainWorld("stop", watch);
    // eslint-disable-next-line typescript/unbound-method
    expect(FakeXhr.prototype.send).toBe(laterWrapper);
  });
});
