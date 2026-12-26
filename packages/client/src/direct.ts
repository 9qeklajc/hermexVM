import type { HermesDirectTicket } from "@contexcgi/protocol";

/** "auto" uses the direct path when it answers, and ContextVM otherwise. */
export type HermesTransferMode = "auto" | "fips" | "contextvm";
export type HermesTransferRoute = "fips" | "contextvm";

/** The first step that failed. Those from "name-not-found" on come from the device. */
export type HermesDirectFailure =
  | "no-vpn"
  | "no-ticket"
  | "not-offered"
  | "not-listening"
  | (typeof NATIVE_FAILURES)[number];

const NATIVE_FAILURES = [
  "name-not-found",
  "no-route",
  "not-allowed",
  "no-answer",
  "refused",
  "wrong-host",
  "failed",
] as const;

/** What the device can do; only the Android app has it. */
export type HermesDirectPort = {
  mode(): HermesTransferMode;
  /**
   * Where the user wants to connect instead of the address in the ticket: a
   * mesh address or a name ending in .fips. A missing port is the ticket's. The
   * ticket's proof stays the same.
   */
  address(): { host: string; port?: number } | null;
  /** Tells where the bridge says it is. */
  announced(address: { host: string; port: number }): void;
  /** Names the current network that leads to the mesh, or null. */
  network(): Promise<string | null>;
  /** Resolves once the bridge proved that it knows the ticket's secret. */
  probe(ticket: HermesDirectTicket): Promise<void>;
  /** Uploads whole chunks, starting with chunk `first`. */
  send(
    ticket: HermesDirectTicket,
    first: number,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void>;
};

const MESH_ADDRESS = /^fd[\da-f]{2}:[\da-f:]+$/i;
const RETRY_MS = 15_000;
const MAX_RETRY_MS = 120_000;
/** Below this, asking for the direct path costs more than it saves. */
const WORTHWHILE_BYTES = 64 * 1024;
const RENEW_BEFORE_MS = 30_000;
const MAX_FAILURES = 3;

export class DirectUnavailableError extends Error {
  constructor() {
    super(
      "The bridge does not answer over FIPS. Turn on the FIPS VPN, or set File transfer to Automatic.",
    );
    this.name = "DirectUnavailableError";
  }
}

/** A failure with a known reason, in the form in which native errors arrive. */
export class DirectFailure extends Error {
  constructor(readonly code: HermesDirectFailure) {
    super(`No direct path: ${code}`);
  }
}

export function directFailure(cause: unknown): HermesDirectFailure {
  if (cause instanceof DirectFailure) return cause.code;
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  return NATIVE_FAILURES.find((known) => known === code) ?? "failed";
}

/** Remembers, for all transfers of one client, whether the direct path answers. */
export class DirectPath {
  private failure: { reason: HermesDirectFailure; target: string } | null =
    null;
  private lastPlace = "";
  private retryAt = 0;
  private retryMs = RETRY_MS;

  constructor(readonly port: HermesDirectPort) {}

  /** Changes when the user sets another address. */
  get target(): string {
    const { host = "", port = "" } = this.port.address() ?? {};
    return `${host} ${port}`;
  }

  /** Why the path to the current address did not work the last time. */
  get problem(): HermesDirectFailure | null {
    return this.failure?.target === this.target ? this.failure.reason : null;
  }

  async open(
    ask: () => Promise<HermesDirectTicket | null>,
  ): Promise<HermesDirectTicket | null> {
    try {
      const network = await this.port.network();
      if (!network) {
        this.failure = { reason: "no-vpn", target: this.target };
        return null;
      }
      const place = `${network} ${this.target}`;
      if (place !== this.lastPlace) {
        this.lastPlace = place;
        this.worked();
      }
      if (this.port.mode() === "auto" && Date.now() < this.retryAt) return null;
      const ticket = await this.connect(ask);
      this.failure = null;
      return ticket;
    } catch (cause) {
      // An old bridge, no answer in time or a wrong host: all mean "not now".
      this.failed(cause);
      return null;
    }
  }

  /** Takes every step now, whatever failed before. Resolves with the round trip. */
  async test(ask: () => Promise<HermesDirectTicket | null>): Promise<number> {
    if (!(await this.port.network())) throw new DirectFailure("no-vpn");
    const ticket = await this.connect(ask);
    // The connection is open now, so this one is a single round trip.
    const started = performance.now();
    await this.port.probe(ticket);
    const ms = Math.max(1, Math.round(performance.now() - started));
    this.worked();
    return ms;
  }

  private async connect(
    ask: () => Promise<HermesDirectTicket | null>,
  ): Promise<HermesDirectTicket> {
    const ticket = await ask();
    if (!ticket) throw new DirectFailure("not-listening");
    // Only the user may choose a name; the device would look it up.
    if (!MESH_ADDRESS.test(ticket.host)) throw new DirectFailure("not-offered");
    this.port.announced({ host: ticket.host, port: ticket.port });
    const { host = ticket.host, port = ticket.port } =
      this.port.address() ?? {};
    const reached = { ...ticket, host, port };
    await this.port.probe(reached);
    return reached;
  }

  worked(): void {
    this.failure = null;
    this.retryAt = 0;
    this.retryMs = RETRY_MS;
  }

  failed(cause: unknown): void {
    this.failure = { reason: directFailure(cause), target: this.target };
    this.retryAt = Date.now() + this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }
}

/** The route of one transfer. It may change between any two pieces. */
export class DirectRoute {
  private ticket: HermesDirectTicket | null = null;
  private renewAt = 0;
  private target = "";
  private attempt: Promise<void> | null = null;
  private waited = false;
  private failures = 0;

  constructor(
    private readonly path: DirectPath,
    private readonly ask: () => Promise<HermesDirectTicket | null>,
  ) {}

  /** Whether ContextVM must not take over. */
  get required(): boolean {
    return this.path.port.mode() === "fips";
  }

  /**
   * The ticket for the next piece, or null for ContextVM. Only the first call
   * waits for an answer; later ones look again while ContextVM goes on.
   */
  async next(remainingBytes: number): Promise<HermesDirectTicket | null> {
    if (this.path.port.mode() === "contextvm") return null;
    if (
      this.ticket &&
      (Date.now() >= this.renewAt || this.target !== this.path.target)
    ) {
      this.ticket = null;
      this.waited = false;
    }
    const { required } = this;
    if (!this.ticket && (required || remainingBytes > WORTHWHILE_BYTES)) {
      const wait = required || !this.waited;
      this.waited = true;
      this.attempt ??= this.connect().finally(() => (this.attempt = null));
      if (wait) await this.attempt;
    }
    if (required && (!this.ticket || this.failures >= MAX_FAILURES))
      throw new DirectUnavailableError();
    return this.ticket;
  }

  worked(): void {
    this.failures = 0;
    this.path.worked();
  }

  failed(cause: unknown): void {
    this.failures++;
    this.ticket = null;
    this.path.failed(cause);
  }

  private async connect(): Promise<void> {
    const { target } = this.path;
    const ticket = await this.path.open(this.ask);
    if (!ticket) return;
    this.target = target;
    this.renewAt = Date.now() + ticket.expiresInMs - RENEW_BEFORE_MS;
    this.ticket = ticket;
  }
}
