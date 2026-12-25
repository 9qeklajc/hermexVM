import { useState } from "react";
import type { HermesTransferMode } from "@contexcgi/client";
import { hasDirect, saveTransferMode, transferMode } from "../lib/direct";

const MODES: Record<HermesTransferMode, { name: string; note: string }> = {
  auto: {
    name: "Automatic",
    note: "Uses FIPS, your private network, while its VPN is on and the bridge answers there. If FIPS is missing or breaks off, ContextVM goes on from the same point.",
  },
  fips: {
    name: "FIPS only",
    note: "Without FIPS, no files or recordings are sent or loaded. Messages still arrive.",
  },
  contextvm: {
    name: "ContextVM only",
    note: "Works without the VPN, but large files take much longer.",
  },
};

export function FileTransferSettings() {
  const [mode, setMode] = useState(transferMode);
  if (!hasDirect) return null;
  return (
    <section className="settings-section speech-settings">
      <div className="settings-section-heading">
        <h2>File transfer</h2>
        <p>
          How files and recordings travel between this phone and the bridge.
        </p>
      </div>
      <label>
        <span>Route</span>
        <select
          value={mode}
          onChange={(event) => {
            const next = event.target.value as HermesTransferMode;
            saveTransferMode(next);
            setMode(next);
          }}
        >
          {Object.entries(MODES).map(([id, { name }]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <p className="settings-note">{MODES[mode].note}</p>
    </section>
  );
}
