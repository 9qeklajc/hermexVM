import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { HermesContext } from "@contexcgi/protocol";
import { hermesGatewayCommand } from "./gateway.js";

export type ContextWindow = Pick<HermesContext, "size" | "compressAt">;
export type ContextRoute = {
  /** HERMES_HOME of the profile that serves the conversation. */
  home: string;
  model: string;
  provider?: string;
  /** Set if Hermes has already told the window; only the threshold is missing. */
  size?: number;
};
/** Nothing is returned for a window that Hermes does not know. */
export type ResolveContextWindow = (
  route: ContextRoute,
) => Promise<ContextWindow>;

/**
 * Asks Hermes' own code, because window and threshold depend on the provider,
 * its live model list, per-model settings and floors that change with Hermes.
 * It is the function behind `/context` in the gateway. "default" marks its
 * generic 256K fallback for an unknown model, which is a guess, so it is left out.
 */
const RESOLVE = `
import json, sys
from types import SimpleNamespace
out, sys.stdout = sys.stdout, sys.stderr
from agent import model_metadata
model_metadata.save_context_length = lambda *args, **kwargs: None
from agent.agent_init import _compressor_max_tokens, _parse_compression_config
from agent.context_compressor import ContextCompressor
from gateway.run import (_load_gateway_config, _resolve_gateway_model_context,
                         _resolve_runtime_agent_kwargs_for_provider)
model, provider, size = sys.argv[1], sys.argv[2], int(sys.argv[3])
base_url = ""
if not size:
    route = _resolve_runtime_agent_kwargs_for_provider(provider, model) if provider else None
    found = _resolve_gateway_model_context(model, route)
    provider, base_url = provider or found.provider, found.base_url
    size = 0 if found.context_source == "default" else found.context_length
result = {}
if size > 0:
    result["size"] = size
    agent = SimpleNamespace(model=model, provider=provider, base_url=base_url, api_mode=None, max_tokens=None)
    settings = _parse_compression_config(agent, _load_gateway_config())
    if settings.enabled:
        result["compressAt"] = ContextCompressor(
            model, provider=provider, base_url=base_url, quiet_mode=True, config_context_length=size,
            threshold_percent=settings.threshold, model_thresholds=settings.model_thresholds,
            threshold_tokens_cap=settings.threshold_tokens, max_tokens=_compressor_max_tokens(agent),
        ).threshold_tokens
print(json.dumps(result), file=out)
`;

/** Runs a short-lived Python of the Hermes install; no model is called. */
export function hermesContextWindow(agentRoot: string): ResolveContextWindow {
  return ({ home, model, provider = "", size = 0 }) => {
    const { command, cwd, env } = hermesGatewayCommand(agentRoot, home);
    return new Promise((resolve, reject) => {
      execFile(
        command,
        ["-c", RESOLVE, model, provider, String(size)],
        {
          cwd,
          env: { ...process.env, ...env, HERMES_DISABLE_LAZY_INSTALLS: "1" },
          timeout: 60_000,
        },
        (error, stdout) => {
          try {
            if (error) throw error;
            resolve(JSON.parse(stdout) as ContextWindow);
          } catch (cause) {
            reject(cause instanceof Error ? cause : new Error(String(cause)));
          }
        },
      );
    });
  };
}

const KEEP_MS = 60 * 60_000;
const RETRY_MS = 5 * 60_000;

/**
 * Remembers the windows, so that reading a context never waits for Python: an
 * unknown one is looked up in the background and there on a later read.
 */
export class ContextWindows {
  private readonly known = new Map<
    string,
    { value: ContextWindow; until: number }
  >();
  private readonly pending = new Map<string, Promise<void>>();
  /** One lookup at a time. */
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly resolve?: ResolveContextWindow) {}

  get(route: ContextRoute): ContextWindow {
    const key = this.key(route);
    const entry = this.known.get(key);
    if (!entry || entry.until < Date.now()) void this.lookUp(key, route);
    return entry?.value ?? {};
  }

  /** Like get(), but waits for the first lookup. */
  async load(route: ContextRoute): Promise<ContextWindow> {
    const key = this.key(route);
    if (!this.known.has(key)) await this.lookUp(key, route);
    return this.get(route);
  }

  private key({ home, model, provider, size }: ContextRoute): string {
    let changed = 0;
    try {
      changed = statSync(join(home, "config.yaml")).mtimeMs;
    } catch {
      // Hermes then runs on its defaults.
    }
    return JSON.stringify([home, changed, model, provider, size]);
  }

  private lookUp(key: string, route: ContextRoute): Promise<void> {
    const { resolve } = this;
    if (!resolve) return Promise.resolve();
    let lookup = this.pending.get(key);
    if (!lookup) {
      const result = this.last.then(() => resolve(route));
      this.last = result.catch(() => undefined);
      lookup = result
        .catch((error: unknown) => {
          console.warn(
            `[bridge] context window of ${route.model} unknown: ${String(error).trim().split("\n").at(-1)}`,
          );
          return {};
        })
        .then((value: ContextWindow) => {
          this.known.set(key, {
            value,
            until: Date.now() + (value.size ? KEEP_MS : RETRY_MS),
          });
          this.pending.delete(key);
        });
      this.pending.set(key, lookup);
    }
    return lookup;
  }
}
