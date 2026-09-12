import type { Auth, StaticBridgeConfig } from "./background-types.js";
import { BridgeSession } from "./session.js";
import type { StatementTransfer } from "./statement-transfer.js";

interface TabConnection {
  port: chrome.runtime.Port;
  href: string;
  mainScript: string;
}

interface ContentMessage {
  type?: string;
  href?: string;
  origin?: string;
  mainScript?: string;
}

interface TabRegistryEvents {
  connectionAvailable: () => void;
  stateChanged: () => void;
}

interface FirebaseStoredUser {
  uid?: string;
  apiKey?: string;
  stsTokenManager?: {
    accessToken?: string;
    refreshToken?: string;
    expirationTime?: number;
  };
}

interface FirebaseStoredAppCheckToken {
  token?: string;
  expireTimeMillis?: number;
}

export async function readFirebaseAuthInMainWorld(): Promise<
  | {
      uid: string;
      token: string;
      appCheckToken: string | null;
    }
  | { diagnostic: string }
> {
  const readRecords = async (
    databaseName: string,
    storeName: string,
  ): Promise<unknown[]> => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<unknown[]>((resolve, reject) => {
        const transaction = database.transaction(storeName, "readonly");
        const request = transaction.objectStore(storeName).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally {
      database.close();
    }
  };
  const decodeUid = (token: string): string | null => {
    try {
      const encoded = token.split(".")[1];
      if (!encoded) return null;
      const padded = encoded
        .replace(/-/g, "+")
        .replace(/_/g, "/")
        .padEnd(Math.ceil(encoded.length / 4) * 4, "=");
      const claims = JSON.parse(atob(padded)) as {
        sub?: string;
        user_id?: string;
      };
      return claims.sub || claims.user_id || null;
    } catch {
      return null;
    }
  };

  const authCandidates: Array<FirebaseStoredUser | string> = [];
  let indexedDbRecordCount = 0;
  let localStorageRecordCount = 0;
  try {
    const records = await readRecords(
      "firebaseLocalStorageDb",
      "firebaseLocalStorage",
    );
    indexedDbRecordCount = records.length;
    for (const record of records) {
      const candidate = (record as { value?: FirebaseStoredUser | string })
        .value;
      if (typeof candidate === "string" || candidate?.uid)
        authCandidates.push(candidate);
    }
  } catch {
    // Firebase can use browser local storage instead of IndexedDB persistence.
  }
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (!key?.startsWith("firebase:authUser:")) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      const candidate = JSON.parse(raw) as FirebaseStoredUser | string;
      localStorageRecordCount += 1;
      if (typeof candidate === "string" || candidate?.uid)
        authCandidates.push(candidate);
    }
  } catch {
    // IndexedDB remains authoritative when local storage is unavailable.
  }

  const stored = authCandidates.find(
    (candidate) =>
      typeof candidate === "string" ||
      Boolean(candidate.uid && candidate.stsTokenManager?.accessToken),
  );
  if (!stored)
    return {
      diagnostic: `No supported Firebase Auth record found (${indexedDbRecordCount} IndexedDB, ${localStorageRecordCount} local storage).`,
    };
  let token =
    typeof stored === "string"
      ? stored
      : stored.stsTokenManager?.accessToken || "";
  const uid =
    typeof stored === "string" ? decodeUid(token) : stored.uid || null;
  if (!uid || token.split(".").length !== 3)
    return { diagnostic: "Firebase Auth record has no valid ID token." };
  if (
    typeof stored !== "string" &&
    Number(stored.stsTokenManager?.expirationTime || 0) <= Date.now() + 60_000
  ) {
    if (!stored.apiKey || !stored.stsTokenManager?.refreshToken)
      return { diagnostic: "Expired Firebase Auth record cannot refresh." };
    try {
      const response = await fetch(
        `https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(stored.apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: stored.stsTokenManager.refreshToken,
          }),
        },
      );
      if (!response.ok)
        return {
          diagnostic: `Firebase Auth refresh failed with HTTP ${response.status}.`,
        };
      const refreshed = (await response.json()) as { id_token?: string };
      if (!refreshed.id_token)
        return { diagnostic: "Firebase Auth refresh returned no ID token." };
      token = refreshed.id_token;
    } catch {
      return { diagnostic: "Firebase Auth refresh request failed." };
    }
  }
  let appCheckToken: string | null = null;
  try {
    const appCheckRecords = await readRecords(
      "firebase-app-check-database",
      "firebase-app-check-store",
    );
    const storedAppCheckToken = appCheckRecords
      .map(
        (record) => (record as { value?: FirebaseStoredAppCheckToken }).value,
      )
      .find(
        (candidate) =>
          typeof candidate?.token === "string" &&
          Number(candidate.expireTimeMillis || 0) > Date.now() + 30_000,
      );
    appCheckToken = storedAppCheckToken?.token || null;
  } catch {
    appCheckToken = null;
  }
  return { uid, token, appCheckToken };
}

function placeStatementFileInMainWorld(
  encoded: string,
  fileName: string,
  mimeType: string,
): { path: string; accepted: boolean } {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input) return { path: location.pathname, accepted: false };
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1)
    bytes[index] = binary.charCodeAt(index);
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], fileName, { type: mimeType }));
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  return { path: location.pathname, accepted: input.files?.length === 1 };
}

function prepareStatementMonthInMainWorld(value: string): {
  path: string;
  ready: boolean;
  value: string | null;
} {
  const input = document.querySelector<HTMLInputElement>(
    'input[formcontrolname="pvm"]',
  );
  if (!input) return { path: location.pathname, ready: false, value: null };
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  );
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
  input.dispatchEvent(new Event("blur", { bubbles: true }));
  return { path: location.pathname, ready: true, value: input.value };
}

export class TabRegistry {
  private readonly connections = new Map<number, TabConnection>();

  constructor(
    private readonly staticConfig: StaticBridgeConfig,
    private readonly session: BridgeSession,
    private readonly events: TabRegistryEvents,
  ) {}

  get size(): number {
    return this.connections.size;
  }

  register(port: chrome.runtime.Port): void {
    const tabId = port.sender?.tab?.id;
    const url = port.sender?.tab?.url || "";
    if (
      port.name !== "lemonaid-tab" ||
      !Number.isInteger(tabId) ||
      !url.startsWith(`${this.staticConfig.portalOrigin}/`)
    ) {
      port.disconnect();
      return;
    }
    const validTabId = tabId as number;
    const stale = this.connections.get(validTabId)?.port;
    if (stale) stale.disconnect();
    this.connections.set(validTabId, {
      port,
      href: url,
      mainScript: "",
    });
    port.onMessage.addListener((message) =>
      this.handleContentMessage(validTabId, message),
    );
    port.onDisconnect.addListener(() => this.disconnect(validTabId, port));
    this.events.connectionAvailable();
    this.events.stateChanged();
  }

  configuredTab(): [number, TabConnection] | null {
    if (!this.session.optionalConfig) return null;
    for (const entry of this.connections) return entry;
    return null;
  }

  receiptTab(): number {
    if (this.connections.size !== 1 || !this.session.optionalConfig)
      throw new Error(
        "Receipt preparation requires exactly one connected Lemonaid tab.",
      );
    return this.connections.keys().next().value!;
  }

  async requestAuth(pinnedTabId?: number, documentId?: string): Promise<Auth> {
    const tab =
      pinnedTabId === undefined
        ? this.configuredTab()
        : this.connections.has(pinnedTabId)
          ? ([pinnedTabId, this.connections.get(pinnedTabId)!] as const)
          : null;
    if (!tab) {
      throw new Error("Open the configured signed-in Lemonaid tab in Chrome.");
    }
    const [tabId, connection] = tab;
    const results = await chrome.scripting.executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId },
      world: "MAIN",
      func: readFirebaseAuthInMainWorld,
    });
    const value = results[0]?.result;
    if (!value)
      throw new Error(
        "Lemonaid authentication unavailable: main-world reader returned no result.",
      );
    if ("diagnostic" in value)
      throw new Error(
        `Lemonaid authentication unavailable: ${value.diagnostic}`,
      );
    if (
      typeof value.uid !== "string" ||
      typeof value.token !== "string" ||
      !(
        value.appCheckToken === null || typeof value.appCheckToken === "string"
      ) ||
      value.token.length < 32
    ) {
      throw new Error("Sign in to Lemonaid or reload the configured tab.");
    }
    return {
      uid: value.uid,
      token: value.token,
      appCheckToken: value.appCheckToken,
      mainScript: connection.mainScript,
    };
  }

  async prepareBankStatement(
    statement: StatementTransfer,
    bytes: Uint8Array,
  ): Promise<Record<string, unknown>> {
    const tab = this.configuredTab();
    if (!tab) throw new Error("Open the configured Lemonaid tab in Chrome.");
    const [tabId] = tab;
    const priorReceipt = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: () =>
        Boolean(
          (
            globalThis as typeof globalThis & {
              __lemonaidReceiptWatch?: unknown;
            }
          ).__lemonaidReceiptWatch,
        ),
    });
    if (priorReceipt[0]?.result !== false)
      throw new Error(
        "A receipt preparation is unresolved. Inspect and reload the tab manually before preparing a bank statement.",
      );
    await chrome.tabs.update(tabId, {
      url: `${this.staticConfig.portalOrigin}/tositteet/tiliote`,
      active: true,
    });
    await this.waitForPage(tabId, "/tositteet/tiliote", 'input[type="file"]');
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    const encoded = btoa(binary);
    const fileResult = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: placeStatementFileInMainWorld,
      args: [encoded, statement.fileName, statement.mimeType],
    });
    if (!fileResult[0]?.result?.accepted)
      throw new Error("Lemonaid did not accept the statement file input.");

    const monthValue = `01.${statement.statementMonth.slice(5, 7)}.${statement.statementMonth.slice(0, 4)}`;
    await this.waitForPage(
      tabId,
      "/tositteet/tiliote/luo",
      'input[formcontrolname="pvm"]',
      60_000,
    );
    const monthResult = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: prepareStatementMonthInMainWorld,
      args: [monthValue],
    });
    const prepared = monthResult[0]?.result;
    if (!prepared?.ready || prepared.value !== monthValue)
      throw new Error("Lemonaid did not accept the statement month.");
    return {
      prepared: true,
      saved: false,
      statementMonth: statement.statementMonth,
      fileName: statement.fileName,
      sha256: statement.sha256,
      path: prepared.path,
      next: "Verify the visible file and month in Chrome, then click Save.",
    };
  }

  private async waitForPage(
    tabId: number,
    path: string,
    selector: string,
    timeoutMs = 20_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          world: "MAIN",
          func: (expectedPath: string, expectedSelector: string) =>
            location.pathname === expectedPath &&
            Boolean(document.querySelector(expectedSelector)),
          args: [path, selector],
        });
        if (results[0]?.result === true) return;
      } catch {
        // Navigation can temporarily remove the target execution context.
      }
      await new Promise((resolve) => self.setTimeout(resolve, 250));
    }
    throw new Error(`Lemonaid did not open ${path} before the timeout.`);
  }

  private handleContentMessage(tabId: number, value: unknown): void {
    const message = value as ContentMessage;
    if (!message || message.type !== "tab_hello") return;
    const connection = this.connections.get(tabId);
    if (
      !connection ||
      message.origin !== this.staticConfig.portalOrigin ||
      !message.href?.startsWith(`${this.staticConfig.portalOrigin}/`)
    ) {
      connection?.port.disconnect();
      return;
    }
    connection.href = message.href;
    connection.mainScript = message.mainScript || "";
    this.events.connectionAvailable();
    this.events.stateChanged();
  }

  private disconnect(tabId: number, port: chrome.runtime.Port): void {
    if (this.connections.get(tabId)?.port !== port) return;
    this.connections.delete(tabId);
    this.events.stateChanged();
  }
}
