"use strict";
(() => {
    "use strict";
    const contentMarker = "__lemonaidAgentBridgeContentLoaded";
    const contentGlobal = globalThis;
    if (contentGlobal[contentMarker])
        return;
    contentGlobal[contentMarker] = true;
    const config = _LEMONAID_AGENT_BRIDGE_STATIC_CONFIG;
    if (location.origin !== config.portalOrigin)
        return;
    let port = null;
    const connect = () => {
        if (port)
            return port;
        try {
            const next = chrome.runtime.connect({ name: "lemonaid-tab" });
            port = next;
            next.onDisconnect.addListener(() => {
                void chrome.runtime.lastError;
                if (port === next)
                    port = null;
            });
            return next;
        }
        catch {
            return null;
        }
    };
    const sendHello = () => {
        const mainScript = Array.from(document.scripts)
            .map((script) => script.src)
            .find((source) => /\/main-[A-Z0-9]+\.js$/.test(source));
        try {
            connect()?.postMessage({
                type: "tab_hello",
                href: location.href,
                origin: location.origin,
                mainScript: mainScript ? new URL(mainScript).pathname : "",
            });
        }
        catch {
            port = null;
        }
    };
    let lastHref = location.href;
    sendHello();
    window.addEventListener("pageshow", sendHello);
    window.setInterval(() => {
        if (!port || location.href !== lastHref) {
            lastHref = location.href;
            sendHello();
        }
    }, 1000);
})();
