import type { StaticBridgeConfig } from "./background-types.js";
import { CommandService } from "./commands.js";
import { LemonaidApi } from "./lemonaid-api.js";
import { NativeBridge } from "./native-bridge.js";
import { BridgeSession } from "./session.js";
import { TabRegistry } from "./tab-registry.js";

declare function importScripts(...urls: string[]): void;

importScripts("config.js");

const staticConfig: StaticBridgeConfig = _LEMONAID_AGENT_BRIDGE_STATIC_CONFIG;
const compiledExtensionBuildId = "__LEMONAID_COMPILED_EXTENSION_BUILD_ID__";

if (compiledExtensionBuildId !== staticConfig.extensionBuildId) {
  chrome.runtime.reload();
}

async function reconnectExistingPortalTabs(): Promise<void> {
  const markerKey = "activeExtensionBuildId";
  const stored = await chrome.storage.local.get(markerKey);
  if (stored[markerKey] === staticConfig.extensionBuildId) return;
  const openTabs = await chrome.tabs.query({
    url: `${staticConfig.portalOrigin}/*`,
  });
  for (const tab of openTabs) {
    if (!Number.isInteger(tab.id)) continue;
    await chrome.scripting.executeScript({
      target: { tabId: tab.id as number },
      files: ["config.js", "content.js"],
    });
  }
  await chrome.storage.local.set({
    [markerKey]: staticConfig.extensionBuildId,
  });
}

const session = new BridgeSession(staticConfig);
const api = new LemonaidApi(staticConfig, session);

let nativeBridge: NativeBridge;
const tabs = new TabRegistry(staticConfig, session, {
  connectionAvailable: () => nativeBridge.connect(),
  stateChanged: () => nativeBridge.reportTabState(),
});
const commands = new CommandService(session, api, () => tabs.requestAuth());
nativeBridge = new NativeBridge(staticConfig, session, tabs, commands, api);

chrome.runtime.onConnect.addListener((port) => tabs.register(port));
reconnectExistingPortalTabs().catch(() => {
  // Manifest content scripts still connect when a portal tab next loads.
});
