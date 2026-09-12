import { afterEach, describe, expect, test } from "bun:test";
import {
  receiptDomInMainWorld,
  type ReceiptDomRequest,
} from "./receipt-dom.js";

class Control extends EventTarget {
  disabled = false;
  private current = "";
  constructor(readonly control: string) {
    super();
  }
  get value(): string {
    return this.current;
  }
  set value(value: string) {
    this.current = value;
  }
  getAttribute(name: string): string | null {
    return name === "formcontrolname" ? this.control : null;
  }
}
class Textarea extends Control {
  override get value(): string {
    return super.value;
  }
  override set value(value: string) {
    super.value = value;
  }
}
class Select extends Control {}
class FileInput extends Control {
  files: File[] = [];
  constructor() {
    super("");
  }
}
const globalNames = [
  "document",
  "location",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLSelectElement",
  "DataTransfer",
  "getComputedStyle",
  "setTimeout",
  "__lemonaidReceiptWatch",
  "__lemonaidReceiptTouched",
] as const;
const root = globalThis as unknown as Record<string, unknown>;
let saved: Record<string, unknown> = {};
afterEach(() => {
  for (const name of globalNames) {
    if (saved[name] === undefined) delete root[name];
    else root[name] = saved[name];
  }
  saved = {};
});
function harness() {
  saved = Object.fromEntries(globalNames.map((name) => [name, root[name]]));
  const fields = [
    new Control("pvm"),
    new Control("summa"),
    new Textarea("lisatiedot"),
  ];
  const input = new FileInput();
  const clicks: string[] = [];
  const timers: (() => void)[] = [];
  const company = {
    firstChild: { textContent: " Example Oy" },
    getClientRects: () => [{}],
  };
  const selected = [false, false];
  const cards = ["Yrityksen tililtä", "Omalla rahalla"].map((label, index) => ({
    innerText: label,
    textContent: label,
    getClientRects: () => [{}],
    querySelector: () => ({ classList: { contains: () => selected[index] } }),
    click: () => {
      selected.fill(false);
      selected[index] = true;
      clicks.push(label);
    },
  }));
  const buttons = ["Muokkaa", "Tallenna", "Poista", "Lähetä"].map((label) => ({
    innerText: label,
    disabled: false,
    getClientRects: () => [{}],
    click: () => clicks.push(label),
  }));
  const listeners = new Set<string>();
  let locked = false;
  let uploads = 0;
  input.addEventListener("change", () => {
    uploads++;
  });
  const document = {
    querySelectorAll: (selector: string): unknown[] => {
      if (selector === "app-menu .valikko-yrityksen-nimi") return [company];
      if (selector === "button") return buttons;
      if (selector === 'input[type="file"]') return [input];
      if (
        selector ===
          "input[formcontrolname],textarea[formcontrolname],select[formcontrolname]" ||
        selector === "[formcontrolname]"
      )
        return fields;
      if (selector === ".maksutapa-laatikko") return cards;
      return [];
    },
    querySelector: (selector: string): unknown =>
      selector === "mat-dialog-container" && locked ? {} : null,
    addEventListener: (event: string) => listeners.add(event),
    removeEventListener: (event: string) => listeners.delete(event),
  };
  Object.assign(root, {
    document,
    location: {
      origin: "https://lemonaid.lemontree.fi",
      pathname: "/tositteet/osto/luo",
    },
    HTMLInputElement: Control,
    HTMLTextAreaElement: Textarea,
    HTMLSelectElement: Select,
    getComputedStyle: () => ({ visibility: "visible" }),
    setTimeout: (callback: () => void) => {
      timers.push(callback);
      return 1;
    },
    DataTransfer: class {
      files: File[] = [];
      items = { add: (file: File) => this.files.push(file) };
    },
    __lemonaidReceiptWatch: {
      id: "watch-1",
      deadline: Date.now() + 90_000,
      status: { error: null },
    },
    __lemonaidReceiptTouched: false,
  });
  const request: ReceiptDomRequest = {
    command: "inspect",
    company: {
      companyName: "Example Oy",
      businessId: "1234567-8",
      customerId: "customer-1",
      customerKey: "key-1",
    },
    path: "/tositteet/osto/luo",
    deadline: Date.now() + 90_000,
    watchId: "watch-1",
    intent: {
      file: {
        fileName: "synthetic.pdf",
        size: 8,
        sha256: "a".repeat(64),
        md5: "AAAAAAAAAAAAAAAAAAAAAA==",
      },
      confirmed: true,
      authorization: "token",
      date: "2026-09-12",
      amount: "12.34",
      paymentSource: "personal",
      note: "note",
      recordId: null,
      allowDuplicate: false,
      allowExistingAttachments: false,
    },
  };
  return {
    request,
    fields,
    clicks,
    input,
    company,
    timers,
    listeners,
    get uploads() {
      return uploads;
    },
    set locked(value: boolean) {
      locked = value;
    },
  };
}
describe("serialized visible-form adapter", () => {
  test("reads the company text before the menu's user-name line without mutations", () => {
    const h = harness();
    expect(receiptDomInMainWorld(h.request).companyName).toBe("Example Oy");
    expect(h.clicks).toEqual([]);
    expect(h.uploads).toBe(0);
    h.company.firstChild.textContent = "Other Oy";
    expect(() => receiptDomInMainWorld(h.request)).toThrow("company");
  });
  test("sets and reads purchase fields with native events and verified custom payment cards", () => {
    const h = harness();
    const result = receiptDomInMainWorld({ ...h.request, command: "fields" });
    expect(result.fields.map((field) => field.value)).toEqual([
      "12.09.2026",
      "12,34",
      "note",
    ]);
    expect(
      result.choices
        .filter((choice) => choice.selected)
        .map((choice) => choice.text),
    ).toEqual(["Omalla rahalla"]);
    expect(h.clicks).toEqual(["Omalla rahalla"]);
    expect(h.uploads).toBe(0);
  });
  test("only clicks the unique Edit action, never Save, Send, or Delete", () => {
    const h = harness();
    receiptDomInMainWorld({ ...h.request, command: "edit" });
    expect(h.clicks).toEqual(["Muokkaa"]);
    h.locked = true;
    expect(() =>
      receiptDomInMainWorld({ ...h.request, command: "edit" }),
    ).toThrow("lock");
    expect(h.clicks).toHaveLength(1);
  });
  test("allows only one authorized PDF assignment and bounds interaction listeners", () => {
    const h = harness();
    receiptDomInMainWorld({
      ...h.request,
      command: "upload",
      baseline: receiptDomInMainWorld(h.request),
      encoded: btoa("%PDF-1.4"),
    });
    expect(h.uploads).toBe(1);
    expect(h.input.files[0]?.name).toBe("synthetic.pdf");
    expect(h.listeners.size).toBe(4);
    expect(() =>
      receiptDomInMainWorld({
        ...h.request,
        command: "upload",
        baseline: receiptDomInMainWorld(h.request),
        encoded: btoa("%PDF-1.4"),
      }),
    ).toThrow("empty PDF input");
    h.timers.forEach((callback) => callback());
    expect(h.listeners.size).toBe(0);
  });
  test("rechecks exact visible fields synchronously before assigning a PDF", () => {
    const h = harness();
    const baseline = receiptDomInMainWorld(h.request);
    h.fields[2]!.value = "concurrent note edit";
    expect(() =>
      receiptDomInMainWorld({
        ...h.request,
        command: "upload",
        baseline,
        encoded: btoa("%PDF-1.4"),
      }),
    ).toThrow("changed before upload");
    expect(h.uploads).toBe(0);
  });
  test("fences expired operations, changed documents/routes, company switches, and concurrent edits", () => {
    const h = harness();
    for (const change of [
      { deadline: Date.now() - 1 },
      { path: "/tositteet/osto/other" },
      { watchId: "wrong-watch" },
    ])
      expect(() =>
        receiptDomInMainWorld({ ...h.request, ...change, command: "fields" }),
      ).toThrow();
    root.__lemonaidReceiptTouched = true;
    expect(() =>
      receiptDomInMainWorld({ ...h.request, command: "fields" }),
    ).toThrow("Concurrent");
    expect(h.clicks).toEqual([]);
    expect(h.fields.every((field) => field.value === "")).toBe(true);
  });
  test("forbids field editing in attachment mode even when controls are enabled", () => {
    const h = harness();
    expect(() =>
      receiptDomInMainWorld({
        ...h.request,
        command: "fields",
        intent: { ...h.request.intent, recordId: "receipt-1" },
      }),
    ).toThrow("forbidden");
    expect(h.fields.every((field) => field.value === "")).toBe(true);
  });
});
