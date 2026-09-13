export const actionCapabilities = {
  doctor: [],
  "receipts.create": ["receipts.read", "receipts.write"],
  "receipts.attach": ["receipts.read", "receipts.attachments.write"],
  "profile.get": ["profile.read"],
  "accounting.status": ["accounting.read"],
  "receipts.list": ["receipts.read"],
  "receipts.get": ["receipts.read"],
  "receipts.pdf.download": ["receipts.read", "files.download"],
  "invoices.list": ["invoices.read"],
  "invoices.inventory": ["invoices.read"],
  "invoices.get": ["invoices.read"],
  "invoices.pdf.download": ["invoices.read", "files.download"],
  "invoices.attachment.download": ["invoices.read", "files.download"],
  "reports.get": ["reports.read"],
  "reports.pdf.download": ["reports.read", "files.download"],
  "documents.list": ["documents.read"],
  "documents.pdf.download": ["documents.read", "files.download"],
  "payroll.inventory": ["payroll.read"],
  "payroll.record.get": ["payroll.read"],
  "payroll.file.download": ["payroll.read", "files.download"],
  "bank-statements.prepare": ["bank-statements.write"],
  "bank-statements.append.preview": ["bank-statements.write"],
  "bank-statements.append": ["bank-statements.write"],
} as const satisfies Record<string, readonly string[]>;

export type BridgeAction = keyof typeof actionCapabilities;

export const supportedCapabilities: ReadonlySet<string> = new Set(
  Object.values(actionCapabilities).flat(),
);

export function isBridgeAction(action: string): action is BridgeAction {
  return Object.hasOwn(actionCapabilities, action);
}

export function requiredCapabilities(action: string): readonly string[] | null {
  return isBridgeAction(action) ? actionCapabilities[action] : null;
}
