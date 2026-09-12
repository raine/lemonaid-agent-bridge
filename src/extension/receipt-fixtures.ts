import type { ReceiptIntent, ReceiptSnapshot } from "./receipt-policy.js";
export const receiptIntent = (): ReceiptIntent => ({
  date: new Date().toISOString().slice(0, 10),
  amount: "1,23",
  paymentSource: "personal",
  note: "synthetic note",
  recordId: null,
  confirmed: false,
  authorization: null,
  allowDuplicate: false,
  allowExistingAttachments: false,
  file: {
    pages: 2,
    fileName: "synthetic.pdf",
    size: 8,
    sha256: "a".repeat(64),
    md5: "AAAAAAAAAAAAAAAAAAAAAA==",
  },
});
export const receiptSnapshot = (): ReceiptSnapshot => ({
  company: {
    userId: "user-1",
    customerId: "customer-1",
    customerKey: "key-1",
    businessId: "1234567-8",
    companyName: "Example Oy",
  },
  complete: true,
  queriedMonths: 1,
  records: [],
  vatDefault: null,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});
