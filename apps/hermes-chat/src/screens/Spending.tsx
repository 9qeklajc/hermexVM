import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  HermesCost,
  HermesCostsSource,
  HermesCostsSummaryResult,
} from "@contexcgi/protocol";
import { ModelCosts, ROUGH_NOTE, UnpricedNote } from "../components/Costs";
import { EmptyState, Spinner, TopBar } from "../components/ui";
import { formatCost, formatDay } from "../lib/costs";
import { isTransientTransportError } from "../lib/errors";
import { queryKeys } from "../lib/query";
import { useConnectionState } from "../lib/store";

const DAYS_SHOWN = 14;
const LOADING_REFRESH_MS = 5_000;

function Total({
  label,
  source,
  loading,
}: {
  label: string;
  source: HermesCostsSource;
  loading?: boolean;
}) {
  return (
    <section className="settings-section cost-total">
      <h2>{label}</h2>
      <strong className="context-headline">
        {formatCost(source.total, loading)}
      </strong>
      <p className="field-help">All usage recorded so far, estimated</p>
      {loading ? (
        <p className="field-help" role="status">
          Still reading the session files…
        </p>
      ) : null}
      <UnpricedNote total={source.total} />
    </section>
  );
}

export function SpendingView({
  summary,
}: {
  summary: HermesCostsSummaryResult;
}) {
  const [allDays, setAllDays] = useState(false);
  const { hermes, days, recordedSince } = summary;
  const pi =
    summary.pi && (summary.pi.loading || summary.pi.total.tokens)
      ? summary.pi
      : undefined;
  const cell = (cost?: HermesCost, partial = false) => (
    <td>{cost ? formatCost(cost, partial) : "–"}</td>
  );
  const undated = hermes.undated ?? pi?.undated;
  return (
    <div className="settings-content">
      <p className="field-help">
        Estimated value at public API prices. Not a bill: models on a
        subscription cost nothing extra. Payments to Routstr are not shown here.
      </p>
      <Total label="Hermes" source={hermes} />
      {pi ? (
        <Total
          label="Pi coding sessions"
          source={pi}
          loading={pi.loading ?? false}
        />
      ) : null}
      <section className="settings-section">
        <h2>Per day</h2>
        <table className="cost-days">
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Hermes</th>
              {pi ? <th scope="col">Pi</th> : null}
            </tr>
          </thead>
          <tbody>
            {(allDays ? days : days.slice(0, DAYS_SHOWN)).map((day) => (
              <tr key={day.day}>
                <th scope="row">{formatDay(day.day)}</th>
                {cell(
                  day.hermes,
                  Boolean(hermes.undated) && day.day <= recordedSince,
                )}
                {pi ? cell(day.pi, pi.loading) : null}
              </tr>
            ))}
            {undated ? (
              <tr>
                <th scope="row">Day unknown</th>
                {cell(hermes.undated)}
                {pi ? cell(pi.undated) : null}
              </tr>
            ) : null}
          </tbody>
        </table>
        {!allDays && days.length > DAYS_SHOWN ? (
          <button
            type="button"
            className="button secondary compact"
            onClick={() => setAllDays(true)}
          >
            Show all {days.length} days
          </button>
        ) : null}
        {summary.olderDays ? (
          <p className="field-help">
            The totals above also include older days.
          </p>
        ) : null}
        {hermes.undated ? (
          <p className="field-help">
            Hermes is recorded day by day since {formatDay(recordedSince)}.
            Before that, conversations that ran over several days can’t be
            split. They are under “Day unknown”, and “+” means at least this
            much.
          </p>
        ) : null}
        <p className="field-help">
          Days follow the bridge’s clock ({summary.timeZone}).
        </p>
      </section>
      <section className="settings-section">
        <h2>Hermes per model</h2>
        <ModelCosts models={hermes.models} />
        {summary.rough ? <p className="field-help">{ROUGH_NOTE}</p> : null}
      </section>
      {pi?.models.length ? (
        <section className="settings-section">
          <h2>Pi per model</h2>
          <ModelCosts models={pi.models} />
        </section>
      ) : null}
    </div>
  );
}

export function SpendingScreen() {
  const { activeBridgeId, activeBridgeName, client, transportReplacing } =
    useConnectionState();
  const { data, error } = useQuery({
    queryKey: [...queryKeys.costs(activeBridgeId ?? "unconfigured"), "summary"],
    queryFn: () => {
      if (!client) throw new Error("Bridge is reconnecting");
      return client.costsSummary();
    },
    enabled: Boolean(activeBridgeId && client && !transportReplacing),
    refetchInterval: ({ state }) =>
      state.data?.pi?.loading ? LOADING_REFRESH_MS : false,
  });
  return (
    <div className="screen settings-screen">
      <TopBar title="Spending" subtitle={activeBridgeName ?? undefined} back />
      {data ? (
        <SpendingView summary={data} />
      ) : !error || isTransientTransportError(error) ? (
        <Spinner />
      ) : /not found|unknown tool/i.test(error.message) ? (
        <EmptyState
          title="This bridge can't tell yet"
          hint="Update the bridge to see spending."
        />
      ) : (
        <EmptyState title="Could not load spending" hint={error.message} />
      )}
    </div>
  );
}
