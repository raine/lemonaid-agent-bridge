import { afterEach, describe, expect, test } from "bun:test";

import { readFirebaseAuthInMainWorld } from "./tab-registry.js";

const originalIndexedDb = globalThis.indexedDB;

function installIndexedDb(records: Record<string, unknown[]>): void {
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open(databaseName: string) {
        const openRequest: Record<string, unknown> = {};
        queueMicrotask(() => {
          openRequest.result = {
            close() {},
            transaction(storeName: string) {
              return {
                objectStore(requestedStore: string) {
                  expect(requestedStore).toBe(storeName);
                  return {
                    getAll() {
                      const request: Record<string, unknown> = {};
                      queueMicrotask(() => {
                        request.result = records[databaseName] || [];
                        (request.onsuccess as (() => void) | undefined)?.();
                      });
                      return request;
                    },
                  };
                },
              };
            },
          };
          (openRequest.onsuccess as (() => void) | undefined)?.();
        });
        return openRequest;
      },
    },
  });
}

afterEach(() => {
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: originalIndexedDb,
  });
});

describe("main-world Firebase authentication reader", () => {
  test("reads object-shaped Auth and App Check records without outer helpers", async () => {
    const payload = Buffer.from(JSON.stringify({ sub: "user-123" })).toString(
      "base64url",
    );
    const token = `e30.${payload}.signature`;
    installIndexedDb({
      firebaseLocalStorageDb: [
        {
          value: {
            uid: "user-123",
            stsTokenManager: {
              accessToken: token,
              expirationTime: Date.now() + 3_600_000,
            },
          },
        },
      ],
      "firebase-app-check-database": [
        {
          value: {
            token: "app-check-token",
            expireTimeMillis: Date.now() + 3_600_000,
          },
        },
      ],
    });

    await expect(readFirebaseAuthInMainWorld()).resolves.toEqual({
      uid: "user-123",
      token,
      appCheckToken: "app-check-token",
    });
  });

  test("returns a safe diagnostic when no Auth record exists", async () => {
    installIndexedDb({});

    await expect(readFirebaseAuthInMainWorld()).resolves.toEqual({
      diagnostic:
        "No supported Firebase Auth record found (0 IndexedDB, 0 local storage).",
    });
  });
});
