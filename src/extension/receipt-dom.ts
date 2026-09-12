import type { ReceiptCompany, ReceiptIntent } from "./receipt-policy.js";

export interface ReceiptDomSnapshot {
  path: string;
  companyName: string;
  fields: { control: string; value: string; disabled: boolean }[];
  choices: { text: string; selected: boolean }[];
  previews: { source: string; loaded: boolean; pages: string }[];
  errors: boolean;
  fileInputs: number;
  editable: boolean;
}
export interface ReceiptDomRequest {
  command: "inspect" | "edit" | "upload" | "fields";
  company: ReceiptCompany;
  path: string;
  deadline: number;
  watchId: string | null;
  intent: ReceiptIntent;
  encoded?: string;
  baseline?: ReceiptDomSnapshot;
}

// Only native form events and the visible Edit action are invoked here.
export function receiptDomInMainWorld(
  request: ReceiptDomRequest,
): ReceiptDomSnapshot {
  const root = globalThis as typeof globalThis & {
    __lemonaidReceiptWatch?: {
      id: string;
      deadline: number;
      status: { error: string | null };
    };
    __lemonaidReceiptTouched?: boolean;
  };
  const visible = (element: Element): boolean =>
    element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility !== "hidden";
  const companyElements = Array.from(
    document.querySelectorAll<HTMLElement>("app-menu .valikko-yrityksen-nimi"),
  );
  const company = companyElements.find(
    (element) =>
      element.firstChild?.textContent?.trim() === request.company.companyName,
  );
  const guard = (): void => {
    if (!request.watchId && root.__lemonaidReceiptWatch)
      throw new Error(
        "A previous PDF upload is unresolved in this document. Inspect and reload manually before another preparation.",
      );
    if (
      Date.now() >= request.deadline ||
      location.origin !== "https://lemonaid.lemontree.fi" ||
      location.pathname !== request.path
    )
      throw new Error(
        "Receipt preparation lost its route or lifetime. No further form changes permitted.",
      );
    if (!company || !visible(company) || !request.company.companyName)
      throw new Error(
        "Visible Lemonaid company does not match the authorized company. Open the company menu and verify it.",
      );
    if (root.__lemonaidReceiptTouched)
      throw new Error(
        "Concurrent user interaction detected. Inspect Chrome; do not retry.",
      );
    if (
      request.watchId &&
      (root.__lemonaidReceiptWatch?.id !== request.watchId ||
        root.__lemonaidReceiptWatch.status.error ||
        Date.now() >= root.__lemonaidReceiptWatch.deadline)
    )
      throw new Error(
        "Upload observation is unavailable or failed. No further form changes permitted.",
      );
    if (document.querySelector("mat-dialog-container"))
      throw new Error(
        "A Lemonaid dialog or accountant lock prevents receipt preparation.",
      );
  };
  guard();
  const editButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>("button"),
  ).filter(
    (button) =>
      visible(button) &&
      ["Muokkaa", "Edit"].includes(button.innerText.trim()) &&
      !button.disabled,
  );
  const inputs = Array.from(
    document.querySelectorAll<HTMLInputElement>('input[type="file"]'),
  ).filter((input) => !input.disabled);
  const snapshot = (): ReceiptDomSnapshot => ({
    path: location.pathname,
    companyName: request.company.companyName,
    fields: Array.from(
      document.querySelectorAll<HTMLElement>("[formcontrolname]"),
    ).map((field) => ({
      control: field.getAttribute("formcontrolname")!,
      value:
        field instanceof HTMLInputElement ||
        field instanceof HTMLTextAreaElement ||
        field instanceof HTMLSelectElement
          ? field.value
          : field.textContent?.replace(/\s+/g, " ").trim() || "",
      disabled:
        field instanceof HTMLInputElement ||
        field instanceof HTMLTextAreaElement ||
        field instanceof HTMLSelectElement
          ? field.disabled
          : field.getAttribute("aria-disabled") === "true" ||
            field.classList.contains("ng-disabled"),
    })),
    choices: Array.from(
      document.querySelectorAll<HTMLElement>(".maksutapa-laatikko"),
    ).map((card) => ({
      text: card.innerText.trim(),
      selected:
        card
          .querySelector("img")
          ?.classList.contains("light-blue-background") === true,
    })),
    previews: Array.from(
      document.querySelectorAll<HTMLImageElement>("[app-tosite-kuva] img"),
    ).map((image) => ({
      source: image.src,
      loaded:
        image.complete &&
        image.naturalWidth > 0 &&
        !image.src.includes("/assets/"),
      pages:
        image
          .closest("app-tositteen-pdf-images-box")
          ?.textContent?.replace(/\s+/g, " ")
          .trim() || "",
    })),
    errors:
      Array.from(
        document.querySelectorAll<HTMLElement>(
          "mat-error,.error-text,.red-text,[lemon-error],.lemon-error",
        ),
      ).some((element) => visible(element) && !!element.innerText.trim()) ||
      !!document.querySelector("form.ng-invalid"),
    fileInputs: inputs.length,
    editable: editButtons.length === 1,
  });
  if (request.command === "edit") {
    if (editButtons.length !== 1)
      throw new Error("The exact receipt has no unique available Edit action.");
    guard();
    editButtons[0]!.click();
  }
  if (request.command === "upload") {
    if (
      !request.watchId ||
      !request.encoded ||
      inputs.length !== 1 ||
      inputs[0]!.files?.length
    )
      throw new Error(
        "No unique empty PDF input exists on the authorized form.",
      );
    if (
      !request.baseline ||
      JSON.stringify(snapshot()) !== JSON.stringify(request.baseline)
    )
      throw new Error(
        "Visible form or existing attachments changed before upload; obtain a new preview.",
      );
    const binary = atob(request.encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const transfer = new DataTransfer();
    transfer.items.add(
      new File([bytes], request.intent.file.fileName, {
        type: "application/pdf",
      }),
    );
    guard();
    const markTouched = (event: Event): void => {
      if (event.isTrusted) root.__lemonaidReceiptTouched = true;
    };
    for (const event of ["input", "change", "click", "submit"])
      document.addEventListener(event, markTouched, { capture: true });
    setTimeout(
      () => {
        for (const event of ["input", "change", "click", "submit"])
          document.removeEventListener(event, markTouched, { capture: true });
      },
      Math.max(0, request.deadline - Date.now()),
    );
    inputs[0]!.files = transfer.files;
    inputs[0]!.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const controls = (): (
    | HTMLInputElement
    | HTMLTextAreaElement
    | HTMLSelectElement
  )[] =>
    Array.from(
      document.querySelectorAll<
        HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
      >(
        "input[formcontrolname],textarea[formcontrolname],select[formcontrolname]",
      ),
    );
  if (request.command === "fields") {
    if (!request.watchId || request.intent.recordId)
      throw new Error("Attachment field editing is forbidden.");
    const date = request.intent.date!;
    const expected: Record<string, string> = {
      pvm: `${date.slice(8, 10)}.${date.slice(5, 7)}.${date.slice(0, 4)}`,
      summa: request.intent.amount!.replace(".", ","),
      lisatiedot: request.intent.note || "",
    };
    const fields = controls();
    if (
      Object.keys(expected).some(
        (key) =>
          fields.filter(
            (field) =>
              field.getAttribute("formcontrolname") === key && !field.disabled,
          ).length !== 1,
      )
    )
      throw new Error(
        "The purchase form does not expose the required editable controls.",
      );
    for (const [key, value] of Object.entries(expected)) {
      guard();
      const field = fields.find(
        (element) => element.getAttribute("formcontrolname") === key,
      )!;
      const prototype =
        field instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
        field,
        value,
      );
      for (const event of ["input", "change", "blur"])
        field.dispatchEvent(new Event(event, { bubbles: true }));
    }
    const label =
      request.intent.paymentSource === "company"
        ? "Yrityksen tililtä"
        : "Omalla rahalla";
    const cards = Array.from(
      document.querySelectorAll<HTMLElement>(".maksutapa-laatikko"),
    ).filter((card) => card.innerText.trim() === label && visible(card));
    if (cards.length !== 1)
      throw new Error("Supported Finnish payment-source card is unavailable.");
    guard();
    cards[0]!.click();
  }
  return snapshot();
}
