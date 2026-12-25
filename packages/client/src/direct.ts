import type { HermesDirectTicket } from "@contexcgi/protocol";

/** "auto" uses the direct path when it answers, and ContextVM otherwise. */
export type HermesTransferMode = "auto" | "fips" | "contextvm";
export type HermesTransferRoute = "fips" | "contextvm";

/** What the device can do; only the Android app has it. */
export type HermesDirectPort = {
  mode(): HermesTransferMode;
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

/** Remembers, for all transfers of one client, whether the direct path answers. */
export class DirectPath {
  private lastNetwork: string | null = null;
  private retryAt = 0;
  private retryMs = RETRY_MS;

  constructor(readonly port: HermesDirectPort) {}

  async open(
    ask: () => Promise<HermesDirectTicket | null>,
  ): Promise<HermesDirectTicket | null> {
    try {
      const network = await this.port.network();
      if (!network) return null;
      if (network !== this.lastNetwork) {
        this.lastNetwork = network;
        this.worked();
      }
      if (this.port.mode() === "auto" && Date.now() < this.retryAt) return null;
      const ticket = await ask();
      if (ticket) {
        await this.port.probe(ticket);
        return ticket;
      }
    } catch {
      // An old bridge, no answer in time or a wrong host: all mean "not now".
    }
    this.failed();
    return null;
  }

  worked(): void {
    this.retryAt = 0;
    this.retryMs = RETRY_MS;
  }

  failed(): void {
    this.retryAt = Date.now() + this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }
}

/** The route of one transfer. It may change between any two pieces. */
export class DirectRoute {
  private ticket: HermesDirectTicket | null = null;
  private renewAt = 0;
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
    if (this.ticket && Date.now() >= this.renewAt) {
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

  failed(): void {
    this.failures++;
    this.ticket = null;
    this.path.failed();
  }

  private async connect(): Promise<void> {
    const ticket = await this.path.open(this.ask);
    if (!ticket) return;
    this.renewAt = Date.now() + ticket.expiresInMs - RENEW_BEFORE_MS;
    this.ticket = ticket;
  }
}
