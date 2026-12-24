import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import type {
  HermesCost,
  HermesCostsChatInput,
  HermesCostsChatResult,
  HermesModelCost,
} from "@contexcgi/protocol";
import { formatCost, formatUsage } from "../lib/costs";
import { queryKeys } from "../lib/query";
import { useConnectionState } from "../lib/store";

const REFRESH_MS = 60_000;

export function CostRow({
  label,
  cost,
  usage = true,
}: {
  label: string;
  cost: HermesCost;
  usage?: boolean;
}) {
  return (
    <div className="cost-row">
      <dt>
        <span>{label}</span>
        {usage ? (
          <span className="field-help">{formatUsage(cost.tokens)}</span>
        ) : null}
      </dt>
      <dd>{formatCost(cost)}</dd>
    </div>
  );
}

const MODELS_SHOWN = 8;

export function ModelCosts({ models }: { models: HermesModelCost[] }) {
  const [all, setAll] = useState(false);
  return (
    <>
      <dl className="cost-list">
        {(all ? models : models.slice(0, MODELS_SHOWN)).map((cost) => (
          <CostRow
            key={cost.model}
            label={cost.model || "Unknown model"}
            cost={cost}
          />
        ))}
      </dl>
      {!all && models.length > MODELS_SHOWN ? (
        <button
          type="button"
          className="button secondary compact"
          onClick={() => setAll(true)}
        >
          Show all {models.length} models
        </button>
      ) : null}
    </>
  );
}

/** Says so when a total leaves something out. */
export function UnpricedNote({ total }: { total: HermesCost }) {
  return total.unpricedTokens ? (
    <p className="cost-incomplete">
      Incomplete: {formatUsage(total.unpricedTokens)} have no known price and
      are not in the total.
    </p>
  ) : null;
}

export const ROUGH_NOTE =
  "Older Claude usage is less exact, because new and saved text were recorded as one number.";

function CostSheet({
  costs,
  subject,
  onClose,
}: {
  costs: HermesCostsChatResult;
  subject: string;
  onClose: () => void;
}) {
  const title = useId();
  const { total, own, agents, models } = costs;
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
          <h2 id={title}>Estimated value</h2>
          <button
            type="button"
            className="button secondary compact"
            onClick={onClose}
          >
            Close
          </button>
        </div>
        <div className="channel-sheet-fields context-sheet">
          <div>
            <strong className="context-headline">{formatCost(total)}</strong>
            <p className="field-help">
              What this would cost at public API prices. Not a bill: models on a
              subscription cost nothing extra.
            </p>
          </div>
          <UnpricedNote total={total} />
          <dl className="cost-list">
            <CostRow label={subject} cost={own} />
            {agents.count ? (
              <CostRow label={`Hired agents (${agents.count})`} cost={agents} />
            ) : null}
          </dl>
          <section>
            <h3>By model</h3>
            <ModelCosts models={models} />
          </section>
          {costs.rough ? <p className="field-help">{ROUGH_NOTE}</p> : null}
        </div>
      </div>
    </div>
  );
}

/** The figure in a header, which opens the breakdown. */
export function CostFigure({
  costs,
  subject,
  onOpen,
}: {
  costs: HermesCostsChatResult;
  /** What the conversation itself is called in the breakdown. */
  subject: string;
  onOpen?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { total } = costs;
  if (!total.tokens) return null;
  const figure = formatCost(total);
  return (
    <>
      <button
        type="button"
        className="cost-figure"
        aria-label={`Estimated value at API prices: ${figure}${
          total.usd !== undefined && total.unpricedTokens ? ", incomplete" : ""
        }. Show details`}
        onClick={() => {
          const active = document.activeElement;
          if (active instanceof HTMLElement) active.blur();
          setOpen(true);
          onOpen?.();
        }}
      >
        {total.usd === undefined ? figure : `≈${figure}`}
      </button>
      {open
        ? createPortal(
            <CostSheet
              costs={costs}
              subject={subject}
              onClose={() => setOpen(false)}
            />,
            document.body,
          )
        : null}
    </>
  );
}

/**
 * The estimated value of a conversation or channel. Nothing is shown with a
 * bridge that cannot tell.
 */
export function ConversationCost({
  target,
  running,
}: {
  target: HermesCostsChatInput;
  running: boolean;
}) {
  const { activeBridgeId, client, transportReplacing } = useConnectionState();
  const query = useQuery({
    queryKey: [...queryKeys.costs(activeBridgeId ?? "unconfigured"), target],
    queryFn: () => {
      if (!client) throw new Error("Bridge is reconnecting");
      return client.chatCosts(target);
    },
    enabled: Boolean(activeBridgeId && client && !transportReplacing),
    refetchInterval: ({ state }) =>
      running && state.status !== "error" ? REFRESH_MS : false,
  });
  const { refetch } = query;
  const before = useRef(running);
  useEffect(() => {
    if (before.current === running) return;
    before.current = running;
    // Also joins no read that began before the turn ended.
    if (client) void refetch({ cancelRefetch: true });
  }, [client, refetch, running]);
  return query.data ? (
    <CostFigure
      costs={query.data}
      subject={"channel" in target ? "This channel" : "This chat"}
      onOpen={() => void refetch()}
    />
  ) : null;
}
