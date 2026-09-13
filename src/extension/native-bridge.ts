import { ReceiptService } from "./receipt-service.js";
import type { NativeMessage, StaticBridgeConfig } from "./background-types.js";
import { CommandService } from "./commands.js";
import { LemonaidApi } from "./lemonaid-api.js";
import { requiredCapabilities } from "./policy.js";
import { BridgeSession, requiresExtensionReload } from "./session.js";
import { TabRegistry } from "./tab-registry.js";
import {
  type StatementTransfer,
  StatementTransferLifecycle,
  statementTransferExpiryMs,
  verifyStatementTransfer,
} from "./statement-transfer.js";

const requestIdPattern = /^[0-9a-f-]{16,64}$/i;
export const nativeReconnectDelayMs = 1000;

const messageType = Object.freeze({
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
  downloadEnd: "download_end",
});

export class NativeBridge {
  private nativePort: chrome.runtime.Port | null = null;
  private reconnectTimer: number | null = null;
  private statementExpiryTimer: number | null = null;
  private readonly statementTransfers = new StatementTransferLifecycle();
  private readonly receiptTransfers = new StatementTransferLifecycle();
  private receiptTransfer: {
    id: string;
    deadline: number;
    action: string;
    params: Record<string, unknown>;
  } | null = null;
  private receiptExpiry: ReturnType<typeof setTimeout> | null = null;
  private readonly receipts: ReceiptService;

  constructor(
    private readonly staticConfig: StaticBridgeConfig,
    private readonly session: BridgeSession,
    private readonly tabs: TabRegistry,
    private readonly commands: CommandService,
    private readonly api: LemonaidApi,
  ) {
    this.receipts = new ReceiptService(session, tabs, api);
  }

  connect(): void {
    if (this.nativePort || this.tabs.size === 0) return;
    const port = chrome.runtime.connectNative(this.staticConfig.nativeHostName);
    this.nativePort = port;
    port.onMessage.addListener((message) => this.handleMessage(message));
    port.onDisconnect.addListener(() => this.disconnect(port));
  }

  reportTabState(): void {
    if (!this.nativePort || !this.session.optionalConfig) return;
    this.nativePort.postMessage(
      this.tabs.configuredTab()
        ? { type: messageType.tabReady }
        : { type: messageType.tabUnavailable },
    );
  }

  private disconnect(port: chrome.runtime.Port): void {
    if (this.nativePort !== port) return;
    this.nativePort = null;
    this.session.clear();
    this.statementTransfers.cancel();
    this.receiptTransfers.cancel();
    this.receiptTransfer = null;
    this.receipts.clear();
    if (this.receiptExpiry) clearTimeout(this.receiptExpiry);
    this.clearStatementExpiry();
    if (this.tabs.size > 0 && this.reconnectTimer === null) {
      this.reconnectTimer = self.setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, nativeReconnectDelayMs);
    }
  }

  private postResult(id: string, ok: boolean, value: unknown): void {
    try {
      this.nativePort?.postMessage(
        ok
          ? { type: messageType.result, id, ok, data: value }
          : {
              type: messageType.result,
              id,
              ok,
              error: value instanceof Error ? value.message : String(value),
            },
      );
    } catch {
      // A disconnected native port has no response destination.
    }
  }

  private postNative(message: unknown): void {
    if (!this.nativePort)
      throw new Error("The local Lemonaid helper is disconnected.");
    this.nativePort.postMessage(message);
  }

  private async streamDownload(
    id: string,
    message: NativeMessage,
  ): Promise<void> {
    const action = message.action || "";
    const params = message.params || {};
    const requirements = requiredCapabilities(action);
    if (!requirements)
      throw new Error("The local helper requested an unsupported action.");
    this.session.requireCapabilities(...requirements);
    const auth = await this.tabs.requestAuth();
    const download =
      action === "receipts.pdf.download"
        ? await this.api.receiptPdf(auth, params)
        : action === "invoices.pdf.download"
          ? await this.api.invoicePdf(auth, params)
          : action === "invoices.attachment.download"
            ? await this.api.invoiceAttachment(auth, params)
            : action === "reports.pdf.download"
              ? await this.api.reportPdf(auth, params)
              : action === "documents.pdf.download"
                ? await this.api.documentPdf(auth, params)
                : action === "payroll.file.download"
                  ? await this.api.payrollFile(auth, params)
                  : null;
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
      chunkSize: 491_520,
    });
    let index = 0;
    for (let offset = 0; offset < download.bytes.length; offset += 491_520) {
      const chunk = download.bytes.subarray(offset, offset + 491_520);
      let binary = "";
      for (
        let binaryOffset = 0;
        binaryOffset < chunk.length;
        binaryOffset += 8192
      )
        binary += String.fromCharCode(
          ...chunk.subarray(binaryOffset, binaryOffset + 8192),
        );
      this.postNative({
        type: messageType.downloadChunk,
        id,
        index,
        data: btoa(binary),
      });
      index += 1;
    }
    this.postNative({
      type: messageType.downloadEnd,
      id,
      chunkCount: index,
      size: download.bytes.length,
    });
    this.postResult(id, true, download.metadata);
  }

  private clearStatementExpiry(): void {
    if (this.statementExpiryTimer !== null) {
      clearTimeout(this.statementExpiryTimer);
      this.statementExpiryTimer = null;
    }
  }

  private scheduleStatementExpiry(): void {
    this.clearStatementExpiry();
    this.statementExpiryTimer = self.setTimeout(() => {
      this.statementExpiryTimer = null;
      const expiredId = this.statementTransfers.expire(Date.now());
      if (expiredId)
        this.postResult(
          expiredId,
          false,
          new Error("Statement transfer expired."),
        );
    }, statementTransferExpiryMs);
  }

  private async finishStatement(
    statement: StatementTransfer,
  ): Promise<unknown> {
    this.session.requireCapabilities("bank-statements.write");
    const bytes = await verifyStatementTransfer(statement);
    const auth = await this.tabs.requestAuth();
    await this.api.assertStatementNotDuplicate(
      auth,
      statement.statementMonth,
      statement.fileName,
    );
    return this.tabs.prepareBankStatement(statement, bytes);
  }

  private handleMessage(value: unknown): void {
    const message = value as NativeMessage;
    if (!message || typeof message !== "object") return;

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
        this.session.configure(
          message.config,
          message.protocolVersion,
          message.hostVersion,
        );
        this.reportTabState();
      } catch (error) {
        this.session.clear();
        this.nativePort?.postMessage({
          type: messageType.hostRejected,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (!requestIdPattern.test(message.id || "")) return;
    const id = message.id as string;
    if (message.type === "receipt_start") {
      try {
        if (
          this.receipts.busy ||
          this.statementTransfers.hasActiveTransfer() ||
          this.receiptTransfers.hasActiveTransfer()
        )
          throw new Error("Another PDF preparation is unresolved.");
        if (
          ![
            "receipts.create",
            "receipts.attach",
            "bank-statements.append",
          ].includes(message.action || "")
        )
          throw new Error("Unsupported receipt transfer action.");
        this.session.requireCapabilities(
          ...requiredCapabilities(message.action!)!,
        );
        this.receiptTransfers.start(
          {
            id,
            receipt: true,
            fileName: message.fileName,
            mimeType: message.mimeType,
            size: message.size,
            sha256: message.sha256,
            chunkCount: message.chunkCount,
          },
          this.session.config.maxFileBytes,
          Date.now(),
        );
        this.receiptTransfer = {
          id,
          deadline: Date.now() + 90_000,
          action: message.action!,
          params: message.params || {},
        };
        this.receiptExpiry = setTimeout(() => {
          const expired = this.receiptTransfers.expire(Date.now());
          if (expired) {
            this.receiptTransfer = null;
            this.postResult(
              expired,
              false,
              "Receipt transfer expired; no upload attempted.",
            );
          }
        }, statementTransferExpiryMs);
      } catch (error) {
        this.postResult(id, false, error);
      }
      return;
    }
    if (message.type === "receipt_chunk") {
      try {
        this.receiptTransfers.append(
          id,
          message.index,
          message.data,
          Date.now(),
        );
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
        if (this.receiptExpiry) clearTimeout(this.receiptExpiry);
        const metadata = receipt.params.file as
          | { fileName?: unknown; size?: unknown; sha256?: unknown }
          | undefined;
        if (
          metadata?.sha256 !== file.sha256 ||
          metadata.size !== file.size ||
          metadata.fileName !== file.fileName
        )
          throw new Error("Receipt transfer differs from authorized metadata.");
        const port = this.nativePort;
        verifyStatementTransfer(file)
          .then((bytes) => {
            if (this.nativePort !== port || this.receiptTransfer !== receipt)
              throw new Error(
                "Receipt transfer was cancelled by a native connection change.",
              );
            return this.receipts.run(
              receipt.action,
              receipt.params,
              bytes,
              receipt.deadline,
            );
          })
          .then((data) => this.postResult(id, true, data))
          .catch((error) => this.postResult(id, false, error))
          .finally(() => {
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
      if (
        message.action === "receipts.create" ||
        message.action === "receipts.attach" ||
        message.action === "bank-statements.append.preview"
      ) {
        if (
          this.statementTransfers.hasActiveTransfer() ||
          this.receiptTransfers.hasActiveTransfer()
        ) {
          this.postResult(id, false, "Another PDF preparation is unresolved.");
          return;
        }
        this.receipts
          .run(message.action, message.params || {})
          .then((data) => this.postResult(id, true, data))
          .catch((error) => this.postResult(id, false, error));
        return;
      }
      if (
        message.action === "receipts.pdf.download" ||
        message.action === "invoices.pdf.download" ||
        message.action === "invoices.attachment.download" ||
        message.action === "reports.pdf.download" ||
        message.action === "documents.pdf.download" ||
        message.action === "payroll.file.download"
      ) {
        this.streamDownload(id, message).catch((error) =>
          this.postResult(id, false, error),
        );
        return;
      }
      this.commands
        .handle(message)
        .then((data) => this.postResult(id, true, data))
        .catch((error) => this.postResult(id, false, error));
      return;
    }
    if (message.type === messageType.statementStart) {
      try {
        if (this.receipts.busy || this.receiptTransfers.hasActiveTransfer())
          throw new Error("Another PDF preparation is unresolved.");
        this.statementTransfers.start(
          {
            id,
            statementMonth: message.statementMonth,
            fileName: message.fileName,
            mimeType: message.mimeType,
            size: message.size,
            sha256: message.sha256,
            chunkCount: message.chunkCount,
          },
          this.session.optionalConfig?.maxFileBytes || 0,
          Date.now(),
        );
        this.scheduleStatementExpiry();
      } catch (error) {
        this.postResult(id, false, error);
      }
      return;
    }
    if (message.type === messageType.statementChunk) {
      try {
        this.statementTransfers.append(
          id,
          message.index,
          message.data,
          Date.now(),
        );
      } catch (error) {
        if (!this.statementTransfers.hasActiveTransfer())
          this.clearStatementExpiry();
        this.postResult(id, false, error);
      }
      return;
    }
    if (message.type === messageType.statementEnd) {
      let statement: StatementTransfer;
      try {
        statement = this.statementTransfers.complete(id, Date.now());
        this.clearStatementExpiry();
      } catch (error) {
        if (!this.statementTransfers.hasActiveTransfer())
          this.clearStatementExpiry();
        this.postResult(id, false, error);
        return;
      }
      this.finishStatement(statement)
        .then((data) => this.postResult(id, true, data))
        .catch((error) => this.postResult(id, false, error))
        .finally(() => this.statementTransfers.finish(id));
    }
  }
}
