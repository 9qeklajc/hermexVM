import {
  Capacitor,
  registerPlugin,
  type PluginListenerHandle,
} from "@capacitor/core";
import type {
  HermesDirectPort,
  HermesTransferMode,
  HermesTransferRoute,
} from "@contexcgi/client";
import type { HermesDirectTicket } from "@contexcgi/protocol";

type DirectPlugin = {
  /** The VPN that leads to private mesh addresses, if one is on. */
  network(): Promise<{ network?: string }>;
  probe(options: HermesDirectTicket): Promise<void>;
  /** Appends to the partial file; it must have `offset` bytes. */
  download(
    options: HermesDirectTicket & {
      path: string;
      offset: number;
      sizeBytes: number;
    },
  ): Promise<void>;
  upload(
    options: HermesDirectTicket & { first: number; contentBase64: string },
  ): Promise<void>;
  /** Ends the transfer of this ticket; its call then rejects. */
  cancel(options: { ticket: string }): Promise<void>;
  addListener(
    event: "progress",
    listener: (event: { ticket: string; bytes: number }) => void,
  ): Promise<PluginListenerHandle>;
};

export const directNative = registerPlugin<DirectPlugin>("Direct");
export const hasDirect = Capacitor.isPluginAvailable("Direct");

const KEY = "file-transfer";
const MODES: readonly string[] = ["auto", "fips", "contextvm"];

export function transferMode(): HermesTransferMode {
  const saved = localStorage.getItem(KEY);
  return saved && MODES.includes(saved)
    ? (saved as HermesTransferMode)
    : "auto";
}

export function saveTransferMode(mode: HermesTransferMode) {
  localStorage.setItem(KEY, mode);
}

export const routeLabel = (route: HermesTransferRoute) =>
  route === "fips" ? "via FIPS" : "via ContextVM";

/** Runs one native transfer and waits until it has really ended. */
async function cancellable(
  ticket: string,
  signal: AbortSignal | undefined,
  run: () => Promise<void>,
) {
  signal?.throwIfAborted();
  const cancel = () => void directNative.cancel({ ticket }).catch(() => {});
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    await run();
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 32 * 1024;
  for (let at = 0; at < bytes.length; at += step)
    binary += String.fromCharCode(...bytes.subarray(at, at + step));
  return btoa(binary);
}

export const directPort: HermesDirectPort = {
  mode: transferMode,
  network: async () => (await directNative.network()).network ?? null,
  probe: (ticket) => directNative.probe(ticket),
  send: (ticket, first, bytes, signal) =>
    cancellable(ticket.ticket, signal, () =>
      directNative.upload({ ...ticket, first, contentBase64: toBase64(bytes) }),
    ),
};

/** Native code writes to disk; the bytes never pass through the WebView. */
export async function downloadDirect(
  ticket: HermesDirectTicket,
  file: { path: string; offset: number; sizeBytes: number },
  signal: AbortSignal,
  progress: (bytes: number) => void,
) {
  const listener = await directNative.addListener("progress", (event) => {
    if (event.ticket === ticket.ticket) progress(event.bytes);
  });
  try {
    await cancellable(ticket.ticket, signal, () =>
      directNative.download({ ...ticket, ...file }),
    );
  } finally {
    void listener.remove();
  }
}
