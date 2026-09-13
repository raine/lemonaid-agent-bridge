import type { Auth, NativeMessage } from "./background-types.js";
import { LemonaidApi } from "./lemonaid-api.js";
import {
  isBridgeAction,
  requiredCapabilities,
  type BridgeAction,
} from "./policy.js";
import { BridgeSession } from "./session.js";

type CommandHandler = (
  auth: Auth,
  params: Record<string, unknown>,
) => Promise<unknown>;
type TransferAction =
  | "receipts.create"
  | "receipts.attach"
  | "bank-statements.prepare"
  | "bank-statements.append"
  | "receipts.pdf.download"
  | "invoices.pdf.download"
  | "invoices.attachment.download"
  | "reports.pdf.download"
  | "documents.pdf.download"
  | "payroll.file.download";
type CommandAction = Exclude<BridgeAction, TransferAction>;

export class CommandService {
  private readonly handlers: Record<CommandAction, CommandHandler>;

  constructor(
    private readonly session: BridgeSession,
    private readonly api: LemonaidApi,
    private readonly requestAuth: () => Promise<Auth>,
  ) {
    this.handlers = {
      doctor: (auth) => this.api.doctor(auth),
      "profile.get": (auth) => this.api.profile(auth),
      "accounting.status": (auth) => this.api.accountingStatus(auth),
      "receipts.list": (auth, params) => this.api.listReceipts(auth, params),
      "receipts.get": (auth, params) => this.api.receipt(auth, params),
      "invoices.list": (auth, params) => this.api.listInvoices(auth, params),
      "invoices.inventory": (auth, params) =>
        this.api.invoiceInventory(auth, params),
      "invoices.get": (auth, params) => this.api.invoice(auth, params),
      "reports.get": (auth, params) => this.api.report(auth, params),
      "documents.list": (auth) => this.api.listDocuments(auth),
      "payroll.inventory": (auth, params) =>
        this.api.payrollInventory(auth, params),
      "payroll.record.get": (auth, params) =>
        this.api.payrollRecord(auth, params),
      "bank-statements.append.preview": (auth, params) =>
        this.api.inspectBankStatementTarget(auth, params),
    };
  }

  async handle(message: NativeMessage): Promise<unknown> {
    const action = message.action || "";
    if (!isBridgeAction(action))
      throw new Error("The local helper requested an unsupported action.");
    if (
      action === "receipts.create" ||
      action === "receipts.attach" ||
      action === "bank-statements.prepare" ||
      action === "bank-statements.append" ||
      action === "receipts.pdf.download" ||
      action === "invoices.pdf.download" ||
      action === "invoices.attachment.download" ||
      action === "reports.pdf.download" ||
      action === "documents.pdf.download" ||
      action === "payroll.file.download"
    )
      throw new Error("This action requires a native file transfer.");
    const requirements = requiredCapabilities(action);
    if (!requirements)
      throw new Error("The local helper requested an unsupported action.");
    this.session.requireCapabilities(...requirements);
    const auth = await this.requestAuth();
    return this.handlers[action](auth, message.params || {});
  }
}
