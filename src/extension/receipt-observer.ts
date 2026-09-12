// Native methods must retain their unbound identity for conditional restoration.
/* eslint-disable typescript/unbound-method */
import type { ReceiptFile } from "./receipt-policy.js";

export interface UploadWatch {
  id: string;
  deadline: number;
  customerId: string;
  folder: string | null;
  originalIds: string[];
  file: ReceiptFile;
}
export interface UploadStatus {
  complete: boolean;
  error: string | null;
  objectName: string | null;
}

// This function is serialized by chrome.scripting and must be self-contained.
export function receiptObserverInMainWorld(
  command: "install" | "status" | "stop",
  watch: UploadWatch,
): UploadStatus {
  type State = {
    id: string;
    deadline: number;
    status: UploadStatus;
    stop: () => void;
    intact: () => boolean;
  };
  const root = globalThis as typeof globalThis & {
    __lemonaidReceiptWatch?: State;
  };
  if (command !== "install") {
    const state = root.__lemonaidReceiptWatch;
    if (!state || state.id !== watch.id)
      throw new Error("Upload observation lost its document identity.");
    if (command === "status" && !state.intact()) {
      state.status.error ||=
        "Upload observation hooks changed. Inspect Chrome; do not retry.";
      state.status.complete = false;
      state.stop();
    }
    if (Date.now() >= state.deadline) {
      state.status.error ||=
        "Upload observation expired. Inspect Chrome; do not retry.";
      state.stop();
    }
    if (command === "stop") state.stop();
    return { ...state.status };
  }
  if (root.__lemonaidReceiptWatch)
    throw new Error(
      "This document already attempted an upload. Inspect and reload it before another preparation.",
    );
  if (Date.now() >= watch.deadline)
    throw new Error("Preparation lifetime expired before upload.");
  const status: UploadStatus = {
    complete: false,
    error: null,
    objectName: null,
  };
  const proto = XMLHttpRequest.prototype;
  const originalOpen = proto.open;
  const originalSend = proto.send;
  const originalHeader = proto.setRequestHeader;
  type Request = {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  const requests = new WeakMap<XMLHttpRequest, Request>();
  let stopped = false;
  let objectName: string | null = null;
  let session: string | null = null;
  let offset = 0;
  let busy = false;
  let started = false;
  let observedRequests = 0;
  const listeners = new Map<XMLHttpRequest, () => void>();
  const fail = (message: string): void => {
    status.error ||= message;
    status.complete = false;
  };
  const alive = (): boolean => {
    if (stopped || Date.now() >= watch.deadline) {
      fail("Upload observation expired. Inspect Chrome; do not retry.");
      return false;
    }
    return true;
  };
  const storageUrl = (raw: string): URL | null => {
    try {
      const url = new URL(raw);
      return url.origin === "https://firebasestorage.googleapis.com" &&
        url.pathname === "/v0/b/eu-lemonaid.appspot.com/o"
        ? url
        : null;
    } catch {
      return null;
    }
  };
  const complete = (xhr: XMLHttpRequest): void => {
    try {
      if (xhr.responseText.length > 32_768) throw new Error();
      const metadata = JSON.parse(xhr.responseText) as Record<string, unknown>;
      if (
        metadata.name !== objectName ||
        metadata.bucket !== "eu-lemonaid.appspot.com" ||
        metadata.contentType !== "application/pdf" ||
        String(metadata.size) !== String(watch.file.size) ||
        metadata.md5Hash !== watch.file.md5 ||
        typeof metadata.generation !== "string"
      )
        throw new Error();
      status.objectName = objectName;
      status.complete = !status.error;
    } catch {
      fail("Storage completion metadata does not match the authorized PDF.");
    }
  };
  const wrappedOpen: typeof proto.open = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async: boolean = true,
    username?: string | null,
    password?: string | null,
  ): void {
    const raw = String(url);
    if (!stopped && raw.length <= 4096 && storageUrl(raw)) {
      observedRequests++;
      if (observedRequests > 128)
        fail("Storage observation exceeded its bounded request limit.");
      else
        requests.set(this, {
          method: method.toUpperCase(),
          url: raw,
          headers: {},
        });
    }
    originalOpen.call(this, method, url, async, username, password);
  };
  const wrappedHeader: typeof proto.setRequestHeader = function (
    this: XMLHttpRequest,
    name,
    value,
  ): void {
    const key = name.toLowerCase();
    // Credentials and arbitrary headers are never copied into observation state.
    if (
      [
        "x-goog-upload-protocol",
        "x-goog-upload-command",
        "x-goog-upload-offset",
        "x-goog-upload-header-content-length",
        "content-type",
      ].includes(key)
    ) {
      const request = requests.get(this);
      if (request) request.headers[key] = value.slice(0, 200);
    }
    originalHeader.call(this, name, value);
  };
  const wrappedSend: typeof proto.send = function (
    this: XMLHttpRequest,
    body,
  ): void {
    const request = requests.get(this);
    const url = request ? storageUrl(request.url) : null;
    if (request && url && alive()) {
      const headers = request.headers;
      const protocol = headers["x-goog-upload-protocol"];
      const commandValue = headers["x-goog-upload-command"];
      let kind: "multipart" | "start" | "chunk" | null = null;
      let final = false;
      let bytes = 0;
      if (request.method !== "POST" || busy || status.complete)
        fail(
          "Unexpected or concurrent storage operation; refusing completion.",
        );
      else if (
        !started &&
        (protocol === "multipart" || protocol === "resumable")
      ) {
        const name = url.searchParams.get("name") || "";
        const parts = name.split("/");
        const original = (parts[2] || "").replace(/\.pdf$/i, "");
        if (
          parts.length !== 3 ||
          parts[0] !== watch.customerId ||
          !/^[A-Za-z0-9_-]+$/.test(parts[1] || "") ||
          !/^[A-Za-z0-9_-]+\.pdf$/i.test(parts[2] || "") ||
          (watch.folder !== null && parts[1] !== watch.folder) ||
          watch.originalIds.includes(original)
        )
          fail(
            "Storage upload targets a different company, folder, or existing original.",
          );
        else if (
          protocol === "multipart" &&
          headers["content-type"]?.startsWith("multipart/related")
        )
          kind = "multipart";
        else if (
          protocol === "resumable" &&
          commandValue === "start" &&
          headers["x-goog-upload-header-content-length"] ===
            String(watch.file.size)
        )
          kind = "start";
        else fail("Unsupported storage upload protocol.");
        started = true;
        objectName = name;
      } else if (session && request.url === session) {
        bytes =
          body instanceof Blob
            ? body.size
            : body instanceof ArrayBuffer
              ? body.byteLength
              : ArrayBuffer.isView(body)
                ? body.byteLength
                : -1;
        final =
          commandValue === "upload, finalize" ||
          commandValue === "upload,finalize";
        if (
          (!final && commandValue !== "upload") ||
          headers["x-goog-upload-offset"] !== String(offset) ||
          bytes <= 0 ||
          offset + bytes > watch.file.size ||
          (final && offset + bytes !== watch.file.size)
        )
          fail(
            "Resumable upload has unexpected offsets, bytes, or finalization.",
          );
        else kind = "chunk";
      } else
        fail(
          "Uncorrelated storage operation or SDK retry observed; refusing completion.",
        );
      if (kind && !status.error) {
        busy = true;
        // eslint-disable-next-line typescript/no-this-alias
        const xhr: XMLHttpRequest = this;
        const onEnd = (): void => {
          listeners.delete(xhr);
          busy = false;
          if (!alive()) return;
          if (xhr.status !== 200) {
            fail("Storage upload failed. Inspect Chrome; do not retry.");
            return;
          }
          if (kind === "start") {
            const next = xhr.getResponseHeader("X-Goog-Upload-URL");
            if (!next || !storageUrl(next))
              fail("Resumable upload returned an unsupported session.");
            else session = next;
          } else if (kind === "multipart") complete(xhr);
          else {
            offset += bytes;
            if (final) complete(xhr);
          }
        };
        listeners.set(xhr, onEnd);
        xhr.addEventListener("loadend", onEnd, { once: true });
      }
    }
    originalSend.call(this, body);
  };
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    for (const [xhr, listener] of listeners)
      xhr.removeEventListener("loadend", listener);
    listeners.clear();
    if (proto.open === wrappedOpen) proto.open = originalOpen;
    if (proto.send === wrappedSend) proto.send = originalSend;
    if (proto.setRequestHeader === wrappedHeader)
      proto.setRequestHeader = originalHeader;
    session = null;
  };
  const timer = setTimeout(
    () => {
      fail("Upload observation expired. Inspect Chrome; do not retry.");
      stop();
    },
    Math.max(0, watch.deadline - Date.now()),
  );
  root.__lemonaidReceiptWatch = {
    id: watch.id,
    deadline: watch.deadline,
    status,
    stop,
    intact: () =>
      !stopped &&
      proto.open === wrappedOpen &&
      proto.send === wrappedSend &&
      proto.setRequestHeader === wrappedHeader,
  };
  proto.open = wrappedOpen;
  proto.send = wrappedSend;
  proto.setRequestHeader = wrappedHeader;
  return { ...status };
}
