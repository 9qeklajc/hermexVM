import { homedir } from "node:os";
import { join } from "node:path";

export function bridgeDataRoot(env: NodeJS.ProcessEnv = process.env): string {
  return (
    env.HERMES_BRIDGE_DATA_ROOT?.trim() ||
    join(homedir(), ".hermes-bridge", "data")
  );
}
