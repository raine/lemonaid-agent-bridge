import type { Auth } from "./background-types.js";
import type { ReceiptFile } from "./receipt-policy.js";
import type { WireDocument } from "./receipt-record.js";

export class ReceiptHttpError extends Error {
  constructor(readonly status: number) {
    super(`Receipt request failed (HTTP ${status}); no automatic retry.`);
  }
  get definitelyRejected(): boolean {
    return [400, 401, 403, 409, 412].includes(this.status);
  }
}

export class ReceiptTransport {
  constructor(
    private readonly auth: Auth,
    private readonly signal: AbortSignal,
  ) {}
  private async request(url: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        signal: this.signal,
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
      });
    } catch {
      throw new Error(
        "Receipt transport interrupted; server outcome may be unknown.",
      );
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new ReceiptHttpError(response.status);
    }
    return response;
  }
  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.auth.token}`,
      "Content-Type": "application/json",
      ...(this.auth.appCheckToken
        ? { "X-Firebase-AppCheck": this.auth.appCheckToken }
        : {}),
    };
  }
  async upload(
    object: string,
    file: ReceiptFile,
    bytes: Uint8Array,
  ): Promise<void> {
    const boundary = `receipt_${crypto.randomUUID()}`;
    const metadata = JSON.stringify({
      name: object,
      contentType: "application/pdf",
    });
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/pdf\r\n\r\n`,
      new Uint8Array(bytes),
      `\r\n--${boundary}--`,
    ]);
    const response = await this.request(
      `https://firebasestorage.googleapis.com/v0/b/eu-lemonaid.appspot.com/o?name=${encodeURIComponent(object)}`,
      {
        method: "POST",
        headers: {
          ...this.headers(),
          Authorization: `Firebase ${this.auth.token}`,
          "Content-Type": `multipart/related; boundary=${boundary}`,
          "X-Goog-Upload-Protocol": "multipart",
        },
        body,
      },
    );
    const result = await this.json(response);
    if (
      result.name !== object ||
      result.bucket !== "eu-lemonaid.appspot.com" ||
      String(result.size) !== String(file.size) ||
      result.md5Hash !== file.md5
    )
      throw new Error(
        "Storage metadata does not prove the authorized original bytes.",
      );
  }
  async commit(writes: Record<string, unknown>[]): Promise<void> {
    const response = await this.request(
      "https://firestore.googleapis.com/v1/projects/eu-lemonaid/databases/(default)/documents:commit",
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ writes }),
      },
    );
    const result = await this.json(response);
    if (
      typeof result.commitTime !== "string" ||
      !Array.isArray(result.writeResults) ||
      result.writeResults.length !== writes.length
    )
      throw new Error("Receipt commit acknowledgement is incomplete.");
  }
  async get(name: string): Promise<WireDocument> {
    // Only receipt and history documents are read back. The folder mapping is
    // part of the same atomic commit but the portal denies reading it directly.
    if (
      !/^projects\/eu-lemonaid\/databases\/\(default\)\/documents\/kuitit\/[A-Za-z0-9_/-]+$/.test(
        name,
      )
    )
      throw new Error("Unscoped receipt readback path.");
    const response = await this.request(
      `https://firestore.googleapis.com/v1/${name}`,
      { headers: this.headers() },
    );
    const result = await this.json(response);
    if (
      result.name !== name ||
      !result.fields ||
      typeof result.updateTime !== "string"
    )
      throw new Error("Exact receipt readback identity missing.");
    return result as unknown as WireDocument;
  }
  private async json(response: Response): Promise<Record<string, unknown>> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Receipt response missing.");
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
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
      } catch {
        /* Cancellation must not expose transport diagnostics. */
      }
      reader.releaseLock();
    }
    const buffer = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      buffer.set(chunk, offset);
      offset += chunk.length;
    }
    try {
      const value: unknown = JSON.parse(new TextDecoder().decode(buffer));
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error();
      return value as Record<string, unknown>;
    } catch {
      throw new Error("Malformed receipt response.");
    }
  }
}
