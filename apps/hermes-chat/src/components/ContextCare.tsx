import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  HERMES_COMPRESS_KEEP,
  type HermesChatContextResult,
  type HermesContext,
  type HermesContextParts,
} from "@contexcgi/protocol";
import type { HermesChatClient } from "../lib/api";
import {
  contextLevel,
  contextPercent,
  formatTokens,
  takeContextHint,
  thresholdPercent,
  tidyOutcome,
} from "../lib/context-care";
import { isTransientTransportError } from "../lib/errors";

type Outcome = { failed: boolean; text: string; detail?: string };
type Actions = {
  /** Resolves with Hermes' answer, or with nothing if it appears in the chat. */
  onTidy: (stopFirst: boolean) => Promise<string | void>;
  onFresh: () => Promise<void> | void;
  /** What starting fresh means here. */
  freshHelp: string;
  /** Asked before starting fresh; needed where it cannot be undone. */
  freshWarning?: string;
};

const PARTS: [keyof HermesContextParts, string][] = [
  ["conversation", "Conversation"],
  ["tools", "Tools"],
  ["instructions", "Instructions and skills"],
  ["memory", "Memory"],
];

function Ring({ percent }: { percent?: number }) {
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
      <circle className="context-ring-track" cx="10" cy="10" r="7.5" />
      {percent === undefined ? null : (
        <circle
          className="context-ring-value"
          cx="10"
          cy="10"
          r="7.5"
          pathLength="100"
          strokeDasharray={`${percent} 100`}
          transform="rotate(-90 10 10)"
        />
      )}
      <circle className="context-ring-dot" cx="10" cy="10" r="3" />
    </svg>
  );
}

function headline(context: HermesContext): string {
  const percent = contextPercent(context);
  if (percent !== undefined)
    return context.estimated ? `Roughly ${percent}% full` : `${percent}% full`;
  return context.used
    ? `${formatTokens(context.used)} tokens in use`
    : "Not known right now";
}

function meaning(context: HermesContext): string {
  const threshold = thresholdPercent(context);
  switch (contextLevel(context)) {
    case "unknown":
      return context.used
        ? "Hermes doesn't know the limit of this model."
        : "Hermes reports it with the agent's next answer.";
    case "near":
      return `Hermes soon tidies up by itself, at ${threshold}%. Do it now if you'd rather choose the moment, for example between two topics.`;
    case "full":
      return `Hermes tidies up by itself from ${threshold}%, so expect that with your next message.`;
    case "calm":
      return threshold === undefined
        ? "There is room left."
        : `There is room left. Hermes tidies up by itself at ${threshold}%.`;
  }
}

/** A small gauge that opens the sheet, and at most one hint per filling-up. */
export function ContextCare({
  context,
  parts,
  busy,
  disabled,
  conversation,
  showPercent = false,
  onOpen,
  ...actions
}: {
  context: HermesContext;
  parts?: HermesContextParts;
  busy: boolean;
  disabled: boolean;
  /** Identifies the conversation on this device, for the hint. */
  conversation: string;
  showPercent?: boolean;
  onOpen?: () => void;
} & Actions) {
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState(false);
  const [tidying, setTidying] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const level = contextLevel(context);
  const percent = contextPercent(context);

  useEffect(() => {
    if (takeContextHint(conversation, context)) setHint(true);
    else if (level === "calm" || level === "unknown") setHint(false);
  }, [conversation, context, level]);

  async function tidy(stopFirst: boolean) {
    setTidying(true);
    setOutcome(null);
    try {
      const answer = await actions.onTidy(stopFirst);
      if (answer === undefined) setOpen(false);
      else {
        const text = tidyOutcome(answer);
        setOutcome({ failed: false, text: text ?? answer, detail: answer });
      }
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      setOutcome({
        failed: true,
        ...(isTransientTransportError(cause)
          ? {
              text: "The connection was lost. Hermes may still be tidying up.",
            }
          : {
              text: tidyOutcome(detail) ?? "Tidying up did not work.",
              detail,
            }),
      });
    } finally {
      setTidying(false);
    }
  }

  const show = () => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
    setHint(false);
    setOpen(true);
    onOpen?.();
  };
  const banner =
    !open && outcome
      ? { text: outcome.text, dismiss: () => setOutcome(null) }
      : hint
        ? {
            text: "This conversation is getting long. Tidying up can help.",
            dismiss: () => setHint(false),
          }
        : null;

  return (
    <>
      <button
        type="button"
        className={`context-gauge ${level}`}
        aria-label={
          percent === undefined
            ? "Context: fill level not known right now"
            : `Context: ${context.estimated ? "roughly " : ""}${percent} percent full${
                level === "near"
                  ? ", nearly time to tidy up"
                  : level === "full"
                    ? ", time to tidy up"
                    : ""
              }`
        }
        disabled={disabled}
        onClick={show}
      >
        <Ring percent={percent} />
        {showPercent && percent !== undefined ? (
          <span aria-hidden>{percent}%</span>
        ) : null}
      </button>
      {banner ? (
        <div className="context-hint" role="status">
          <button type="button" className="context-hint-text" onClick={show}>
            {banner.text}
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Dismiss"
            onClick={banner.dismiss}
          >
            ×
          </button>
        </div>
      ) : null}
      {open
        ? createPortal(
            <ContextSheet
              context={context}
              parts={parts}
              busy={busy}
              disabled={disabled}
              tidying={tidying}
              outcome={outcome}
              {...actions}
              onTidy={tidy}
              onClose={() => {
                setOpen(false);
                setOutcome(null);
              }}
            />,
            document.body,
          )
        : null}
    </>
  );
}

function ContextSheet({
  context,
  parts,
  busy,
  disabled,
  tidying,
  outcome,
  freshHelp,
  freshWarning,
  onTidy,
  onFresh,
  onClose,
}: {
  context: HermesContext;
  parts?: HermesContextParts;
  busy: boolean;
  disabled: boolean;
  tidying: boolean;
  outcome: Outcome | null;
  onTidy: (stopFirst: boolean) => Promise<void>;
  onClose: () => void;
} & Omit<Actions, "onTidy">) {
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = useId();
  const percent = contextPercent(context);
  const threshold = thresholdPercent(context);

  async function startFresh() {
    try {
      await onFresh();
      onClose();
    } catch {
      setError("Could not start fresh. Try again.");
    }
  }

  let body: ReactNode;
  if (confirming)
    body = (
      <>
        <p>{freshWarning}</p>
        {busy ? <p>The task that is running now will be stopped.</p> : null}
        <button
          type="button"
          className="button danger"
          disabled={disabled}
          onClick={() => void startFresh()}
        >
          {busy ? "Stop the task and start fresh" : "Start fresh"}
        </button>
        <button
          type="button"
          className="button secondary"
          onClick={() => setConfirming(false)}
        >
          Go back
        </button>
      </>
    );
  else
    body = (
      <>
        <div>
          <strong className="context-headline">{headline(context)}</strong>
          {percent === undefined ? null : (
            <div className={`context-bar ${contextLevel(context)}`} aria-hidden>
              <span style={{ width: `${percent}%` }} />
              {threshold === undefined ? null : (
                <i style={{ left: `${threshold}%` }} />
              )}
            </div>
          )}
          {context.used && context.size ? (
            <p className="field-help">
              About {formatTokens(context.used)} of {formatTokens(context.size)}{" "}
              tokens
              {context.estimated ? ", estimated until the next answer" : ""}
            </p>
          ) : null}
        </div>
        <p>
          {meaning(context)} The agent reads the whole conversation again for
          every answer, so a long or mixed one can make answers slower and
          worse.
        </p>
        {parts ? (
          <dl className="context-parts">
            <dt className="field-help">What takes up the space, estimated</dt>
            {PARTS.filter(([part]) => parts[part]).map(([part, label]) => (
              <div key={part}>
                <dt>{label}</dt>
                <dd>{formatTokens(parts[part])}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {outcome ? (
          <div
            className={outcome.failed ? "form-error" : "context-outcome"}
            role={outcome.failed ? "alert" : "status"}
          >
            {outcome.text}
            {outcome.detail && outcome.detail !== outcome.text ? (
              <p className="field-help">{outcome.detail}</p>
            ) : null}
          </div>
        ) : null}
        <div className="context-action">
          {busy && !tidying ? (
            <p>
              The agent is working. Wait until it is done, or stop the task.
            </p>
          ) : null}
          <button
            type="button"
            className={`button ${busy ? "secondary" : "primary"}`}
            disabled={disabled || tidying}
            onClick={() => void onTidy(busy)}
          >
            {tidying
              ? "Tidying up… this can take a minute"
              : busy
                ? "Stop the task and tidy up"
                : "Tidy up"}
          </button>
          <p className="field-help">
            Hermes summarises the older messages and keeps the last{" "}
            {HERMES_COMPRESS_KEEP} exchanges word for word. The agent can lose
            details from the older ones. You still see every message here.
          </p>
        </div>
        <div className="context-action">
          <button
            type="button"
            className="button secondary"
            disabled={disabled || tidying}
            onClick={() =>
              freshWarning ? setConfirming(true) : void startFresh()
            }
          >
            Start fresh{freshWarning ? "…" : ""}
          </button>
          <p className="field-help">{freshHelp}</p>
        </div>
      </>
    );

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-sheet channel-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-handle" />
        <div className="modal-header">
          <h2 id={title}>{confirming ? "Start fresh?" : "Context"}</h2>
          <button
            type="button"
            className="button secondary compact"
            onClick={onClose}
          >
            Close
          </button>
        </div>
        <div className="channel-sheet-fields context-sheet">
          {body}
          {error ? (
            <div className="form-error" role="alert">
              {error}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Hermes loads a reopened conversation in the background. */
const LOAD_RETRY_MS = 3_000;
const LOAD_RETRIES = 5;

/**
 * The gauge of a conversation with an agent. It stays hidden with a bridge or
 * a Hermes that cannot tell. Use the conversation as `key`.
 */
export function ChatContextCare({
  client,
  agentId,
  chatId,
  model,
  running,
  disabled,
  onFresh,
}: {
  client: HermesChatClient;
  agentId: string;
  chatId: string;
  /** The model of the next answer; a switch can be waiting for this turn. */
  model: string;
  running: boolean;
  disabled: boolean;
  onFresh: () => void;
}) {
  const [known, setKnown] = useState<HermesChatContextResult | null>(null);
  const latest = useRef(0);
  const retries = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    const result = await client
      .chatContext(agentId, chatId)
      .catch(() => undefined);
    if (result && request === latest.current) setKnown(result);
  }, [agentId, chatId, client]);

  useEffect(() => {
    if (disabled || running) return;
    void refresh();
    const requests = latest;
    return () => {
      // An answer that is still under way describes the state before.
      requests.current++;
    };
  }, [disabled, model, refresh, running]);

  useEffect(() => {
    if (!known || known.size || running || retries.current >= LOAD_RETRIES)
      return;
    const timer = setTimeout(() => {
      retries.current++;
      void refresh();
    }, LOAD_RETRY_MS);
    return () => clearTimeout(timer);
  }, [known, refresh, running]);

  if (!known) return null;
  const outdated = Boolean(known.model && known.model !== model);
  return (
    <ContextCare
      context={outdated ? {} : known}
      parts={outdated ? undefined : known.parts}
      busy={running || known.busy}
      disabled={disabled}
      conversation={`${agentId}/${chatId}`}
      showPercent
      onOpen={() => void refresh()}
      onTidy={async (stopFirst) => {
        try {
          return (await client.compressChat(agentId, chatId, stopFirst))
            .message;
        } finally {
          void refresh();
        }
      }}
      onFresh={onFresh}
      freshHelp="Opens a new, empty conversation. This one stays in your list as it is."
    />
  );
}
