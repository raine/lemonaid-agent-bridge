const sha256Pattern = /^[a-f0-9]{64}$/;
const base64Pattern =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export const statementChunkBytes = 480 * 1024;
export const statementTransferExpiryMs = 30_000;

export interface StatementTransfer {
  id: string;
  statementMonth: string;
  fileName: string;
  mimeType: string;
  size: number;
  sha256: string;
  chunkCount: number;
  chunks: string[];
}

export interface StatementStart {
  id: string;
  statementMonth?: unknown;
  receipt?: boolean;
  fileName: unknown;
  mimeType: unknown;
  size: unknown;
  sha256: unknown;
  chunkCount: unknown;
}

function validFileName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 255 &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("\0")
  );
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export async function verifyStatementTransfer(
  statement: StatementTransfer,
): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = base64ToBytes(statement.chunks.join(""));
  if (bytes.byteLength !== statement.size)
    throw new Error("Statement byte count changed during native transfer.");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  if (bytesToHex(new Uint8Array(digest)) !== statement.sha256)
    throw new Error("Statement checksum changed during native transfer.");
  return bytes;
}

export class StatementTransferError extends Error {
  constructor(
    message: string,
    readonly transferId: string,
  ) {
    super(message);
  }
}

export class StatementTransferLifecycle {
  private active:
    | {
        transfer: StatementTransfer;
        state: "receiving" | "committing";
        expiresAt: number;
      }
    | undefined;

  start(message: StatementStart, maxFileBytes: number, now: number): void {
    if (this.active)
      throw new StatementTransferError(
        "Another statement transfer is active.",
        message.id,
      );
    if (
      !message.receipt &&
      (typeof message.statementMonth !== "string" ||
        !/^\d{4}-(0[1-9]|1[0-2])$/.test(message.statementMonth))
    )
      throw new StatementTransferError(
        "Statement month is invalid.",
        message.id,
      );
    if (
      !Number.isSafeInteger(message.size) ||
      (message.size as number) < 1 ||
      (message.size as number) > maxFileBytes
    )
      throw new StatementTransferError(
        "Statement size is outside the configured limit.",
        message.id,
      );
    const expectedChunks = Math.ceil(
      (message.size as number) / statementChunkBytes,
    );
    if (message.chunkCount !== expectedChunks)
      throw new StatementTransferError(
        "Statement chunk count does not match its size.",
        message.id,
      );
    if (
      typeof message.sha256 !== "string" ||
      !sha256Pattern.test(message.sha256)
    )
      throw new StatementTransferError(
        "Statement checksum is invalid.",
        message.id,
      );
    if (
      !validFileName(message.fileName) ||
      message.mimeType !== "application/pdf" ||
      !message.fileName.toLowerCase().endsWith(".pdf")
    )
      throw new StatementTransferError(
        "Statement filename or media type is invalid.",
        message.id,
      );
    this.active = {
      transfer: {
        id: message.id,
        statementMonth:
          typeof message.statementMonth === "string"
            ? message.statementMonth
            : "",
        fileName: message.fileName,
        mimeType: message.mimeType,
        size: message.size as number,
        sha256: message.sha256,
        chunkCount: message.chunkCount as number,
        chunks: [],
      },
      state: "receiving",
      expiresAt: now + statementTransferExpiryMs,
    };
  }

  append(id: string, index: unknown, data: unknown, now: number): void {
    const active = this.receiving(id, now);
    if (
      active.transfer.chunks.length === active.transfer.chunkCount ||
      index !== active.transfer.chunks.length ||
      typeof data !== "string" ||
      data.length < 1 ||
      data.length > 700_000 ||
      !base64Pattern.test(data)
    ) {
      this.active = undefined;
      throw new StatementTransferError(
        "Statement chunks arrived out of order or exceeded their limit.",
        id,
      );
    }
    active.transfer.chunks.push(data);
  }

  complete(id: string, now: number): StatementTransfer {
    const active = this.receiving(id, now);
    if (active.transfer.chunks.length !== active.transfer.chunkCount) {
      this.active = undefined;
      throw new StatementTransferError(
        "Statement transfer ended before every chunk arrived.",
        id,
      );
    }
    active.state = "committing";
    return active.transfer;
  }

  finish(id: string): void {
    if (this.active?.transfer.id === id) this.active = undefined;
  }

  cancel(): void {
    this.active = undefined;
  }

  expire(now: number): string | null {
    if (
      !this.active ||
      this.active.state !== "receiving" ||
      now < this.active.expiresAt
    )
      return null;
    const id = this.active.transfer.id;
    this.active = undefined;
    return id;
  }

  hasActiveTransfer(): boolean {
    return this.active !== undefined;
  }

  private receiving(
    id: string,
    now: number,
  ): NonNullable<StatementTransferLifecycle["active"]> {
    const expiredId = this.expire(now);
    if (expiredId)
      throw new StatementTransferError(
        "Statement transfer expired.",
        expiredId,
      );
    if (
      !this.active ||
      this.active.transfer.id !== id ||
      this.active.state !== "receiving"
    )
      throw new StatementTransferError(
        "Statement completion did not match an active transfer.",
        id,
      );
    return this.active;
  }
}
