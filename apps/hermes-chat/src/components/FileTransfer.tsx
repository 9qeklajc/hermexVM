import { useEffect, useRef, useState } from "react";
import type {
  HermesChatClient,
  HermesDirectFailure,
  HermesTransferMode,
} from "@contexcgi/client";
import {
  fipsAddresses,
  formatFipsAddress,
  hasDirect,
  parseFipsAddress,
  saveFipsAddress,
  saveTransferMode,
  transferMode,
} from "../lib/direct";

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

const FAILURES: Record<HermesDirectFailure, string> = {
  "no-vpn":
    "No VPN with a FIPS address is on. Turn on FIPS on this phone, then test again.",
  "no-ticket":
    "The bridge did not prepare the test over ContextVM. Check that the app is connected to it, then test again.",
  "not-offered":
    "This bridge does not offer FIPS. It needs an update, or its FIPS address is not set up.",
  "not-listening":
    "The bridge is set up for FIPS but is not listening there now. Start FIPS on the bridge's machine, then test again.",
  "name-not-found":
    "FIPS does not know this name. Check the spelling, that the VPN is on, and that hermexVM is selected in the VPN app.",
  "no-route":
    "The VPN has no route to this address. Check the address, and that the bridge's machine is online in FIPS.",
  "not-allowed":
    "Android does not let this app use the VPN. Allow hermexVM in the VPN app's list of apps, then test again.",
  "no-answer":
    "No answer in time. Often a firewall on the bridge's machine drops the connection. Allow this phone to reach the port there.",
  refused:
    "The connection was refused. Check the port, and that the bridge is running.",
  "wrong-host":
    "Something answered at this address, but it is not this bridge. Check the address. The port must be the file port that the bridge announces, not that of another service; leave the port out to use it.",
  failed:
    "The connection broke off. Check that the bridge is running, then test again.",
};

type Result = Awaited<ReturnType<HermesChatClient["testDirect"]>>;
type Props = {
  /** The key under which this bridge's addresses are stored. */
  bridge: string;
  client: Pick<HermesChatClient, "testDirect" | "directProblem"> | null;
};

export function FileTransferSettings(props: Props) {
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
      {mode !== "contextvm" ? <FipsConnection {...props} mode={mode} /> : null}
    </section>
  );
}

function FipsConnection({
  bridge,
  client,
  mode,
}: Props & { mode: HermesTransferMode }) {
  const { announced } = fipsAddresses(bridge);
  const [set, setSet] = useState(() => fipsAddresses(bridge).set);
  const [draft, setDraft] = useState(set ? formatFipsAddress(set) : "");
  const [error, setError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<Result | null>(null);

  /** Whether the typed address is in use now. */
  const apply = () => {
    try {
      const next = parseFipsAddress(draft);
      const text = next ? formatFipsAddress(next) : "";
      if (text !== (set ? formatFipsAddress(set) : "")) {
        saveFipsAddress(bridge, next);
        setSet(next);
        setResult(null);
      }
      setDraft(text);
      setError(null);
      return true;
    } catch (cause) {
      setError((cause as Error).message);
      return false;
    }
  };
  // Android's back gesture leaves the screen without a blur.
  const applyLast = useRef(apply);
  useEffect(() => {
    applyLast.current = apply;
  });
  useEffect(() => () => void applyLast.current(), []);

  const test = async () => {
    if (!client || !apply()) return;
    setResult(null);
    setTesting(true);
    try {
      setResult(await client.testDirect());
    } finally {
      setTesting(false);
    }
  };

  const address = set
    ? { host: set.host, port: set.port ?? announced?.port }
    : announced;
  const problem = mode === "auto" && !testing ? client?.directProblem : null;
  return (
    <>
      <label>
        <span>FIPS address</span>
        <input
          type="text"
          style={{ textOverflow: "ellipsis" }}
          autoCapitalize="off"
          autoCorrect="off"
          autoComplete="off"
          spellCheck={false}
          value={draft}
          placeholder="Automatic, or my-server.fips"
          disabled={testing}
          aria-invalid={error !== null}
          onChange={(event) => {
            setDraft(event.target.value);
            setError(null);
          }}
          onBlur={apply}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
      </label>
      {error ? (
        <div className="form-error" role="alert">
          {error}
        </div>
      ) : null}
      <p className="settings-note">
        {address ? (
          <>
            In use: <code>{formatFipsAddress(address)}</code>,{" "}
            {set ? "set manually" : "announced by the bridge"}.
          </>
        ) : (
          "The bridge announces its address with the first test or transfer."
        )}
      </p>
      <button
        type="button"
        className="button secondary"
        disabled={!client || testing}
        // Leaving the field here would move the button away under the finger.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => void test()}
      >
        {testing ? "Testing…" : "Test connection"}
      </button>
      {result?.ok ? (
        <p className="settings-note" role="status">
          FIPS works. The bridge answered in {result.ms} ms.
        </p>
      ) : result ? (
        <div className="form-error" role="status">
          {FAILURES[result.reason]}
        </div>
      ) : problem ? (
        <p className="settings-note">
          The last transfer used ContextVM. {FAILURES[problem]}
        </p>
      ) : null}
    </>
  );
}
