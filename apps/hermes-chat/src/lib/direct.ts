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

/** Calls that fail reject with a `code`: one of the client's failures. */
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

/** A mesh address; without a port, the one the bridge announces is used. */
export type FipsAddress = { host: string; port?: number };

/**
 * Reads what the user typed; null when it is empty. Only literal addresses in
 * fd00::/8 pass: a name could be answered by a resolver outside the mesh.
 */
export function parseFipsAddress(text: string): FipsAddress | null {
  const typed = text.trim();
  if (!typed) return null;
  const bracketed = /^\[([^[\]]*)\](?::(.*))?$/.exec(typed);
  const literal = bracketed?.[1] ?? typed;
  let host = "";
  if (/^[\da-f:]+$/i.test(literal))
    try {
      host = new URL(`http://[${literal}]/`).hostname.slice(1, -1);
    } catch {
      // Not an IPv6 address.
    }
  if (!host)
    throw new Error("Enter an IPv6 address, for example [fd00::1]:13010.");
  if (!/^fd[\da-f]{2}:/.test(host))
    throw new Error("Only FIPS addresses work here. They start with fd.");
  const end = /::(?:.*:)?(\d{4})$/.exec(literal)?.[1];
  if (!bracketed && end)
    throw new Error(
      `If ${end} is the port, put the address in brackets: [address]:${end}. If not, write [${literal}].`,
    );
  if (bracketed?.[2] === undefined) return { host };
  const port = Number(bracketed[2]);
  if (!/^\d{1,5}$/.test(bracketed[2]) || port < 1 || port > 65_535)
    throw new Error("The port must be a number from 1 to 65535.");
  return { host, port };
}

export const formatFipsAddress = ({ host, port }: FipsAddress) =>
  `[${host}]${port ? `:${port}` : ""}`;

/** Each bridge is another machine in the mesh, so each has its own address. */
const SET_KEY = "fips-address:";
const ANNOUNCED_KEY = "fips-announced:";

function storedAddress(key: string): FipsAddress | null {
  try {
    return parseFipsAddress(localStorage.getItem(key) ?? "");
  } catch {
    return null;
  }
}

/** The address set by the user, and the one the bridge announced last. */
export const fipsAddresses = (bridge: string) => ({
  set: storedAddress(SET_KEY + bridge),
  announced: storedAddress(ANNOUNCED_KEY + bridge),
});

export function saveFipsAddress(bridge: string, address: FipsAddress | null) {
  if (address)
    localStorage.setItem(SET_KEY + bridge, formatFipsAddress(address));
  else localStorage.removeItem(SET_KEY + bridge);
}

/** Forgets the addresses of all bridges that are not in the list. */
export function keepFipsAddresses(bridges: string[]) {
  for (const key of Object.keys(localStorage)) {
    const prefix = [SET_KEY, ANNOUNCED_KEY].find((p) => key.startsWith(p));
    if (prefix && !bridges.includes(key.slice(prefix.length)))
      localStorage.removeItem(key);
  }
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

export const directPort = (bridge: string): HermesDirectPort => ({
  mode: transferMode,
  address: () => fipsAddresses(bridge).set,
  announced: (address) =>
    localStorage.setItem(ANNOUNCED_KEY + bridge, formatFipsAddress(address)),
  network: async () => (await directNative.network()).network ?? null,
  probe: (ticket) => directNative.probe(ticket),
  send: (ticket, first, bytes, signal) =>
    cancellable(ticket.ticket, signal, () =>
      directNative.upload({ ...ticket, first, contentBase64: toBase64(bytes) }),
    ),
});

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
