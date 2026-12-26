import { useEffect, useRef, useState } from "react";
import type {
  HermesChannelAnswer,
  HermesChannelChoice,
  HermesChannelRequest,
} from "@contexcgi/protocol";
import { isOpen } from "../lib/channel-request";
import type { ChatItem } from "../lib/chat";

const EN = {
  approval: "Hermes wants to run a command",
  confirm: "Hermes asks you to confirm",
  clarify: "Hermes has a question",
  why: "Why Hermes asks",
  choices: {
    once: "Allow once",
    session: "Allow for this session",
    always: "Always allow",
    deny: "Deny",
    cancel: "Cancel",
  },
  always: "Hermes will not ask again for this kind of action.",
  results: {
    once: "Allowed once",
    session: "Allowed for this session",
    always: "Always allowed",
    deny: "Denied",
    cancel: "Cancelled",
  },
  answered: "Answered",
  timeUp: "Time ran out.",
  notRun: "Time ran out. The command was not run.",
  closed: "No longer open.",
  sending: "Sending your answer…",
  unconfirmed: "Hermes has not confirmed your answer.",
  offline: "Reconnect to answer",
  noAnswer:
    "You cannot answer here: the bridge does not say which request it is. Update the bridge, or stop the task.",
  late: "This request was no longer open. Your tap changed nothing.",
  failed: "Your answer was not confirmed. Check the connection.",
  left: (time: string) => `${time} left to answer`,
  until: (time: string) => `Open until ${time}`,
  placeholder: "Type your answer…",
  other: "Another answer…",
  send: "Send",
};
const DE: typeof EN = {
  approval: "Hermes möchte einen Befehl ausführen",
  confirm: "Hermes bittet um deine Bestätigung",
  clarify: "Hermes hat eine Frage",
  why: "Warum Hermes fragt",
  choices: {
    once: "Einmal erlauben",
    session: "Für diese Sitzung erlauben",
    always: "Immer erlauben",
    deny: "Ablehnen",
    cancel: "Abbrechen",
  },
  always: "Hermes fragt bei dieser Art von Aktion nicht mehr nach.",
  results: {
    once: "Einmal erlaubt",
    session: "Für diese Sitzung erlaubt",
    always: "Immer erlaubt",
    deny: "Abgelehnt",
    cancel: "Abgebrochen",
  },
  answered: "Beantwortet",
  timeUp: "Die Zeit ist abgelaufen.",
  notRun: "Die Zeit ist abgelaufen. Der Befehl wurde nicht ausgeführt.",
  closed: "Nicht mehr offen.",
  sending: "Deine Antwort wird gesendet…",
  unconfirmed: "Hermes hat deine Antwort nicht bestätigt.",
  offline: "Zum Antworten neu verbinden",
  noAnswer:
    "Hier kannst du nicht antworten: Die Bridge sagt nicht, welche Anfrage es ist. Aktualisiere die Bridge oder stoppe die Aufgabe.",
  late: "Die Anfrage war nicht mehr offen. Dein Tippen hat nichts geändert.",
  failed: "Deine Antwort wurde nicht bestätigt. Prüfe die Verbindung.",
  left: (time) => `Noch ${time} zum Antworten`,
  until: (time) => `Offen bis ${time}`,
  placeholder: "Antwort eingeben…",
  other: "Andere Antwort…",
  send: "Senden",
};
const words = () => (/^de\b/i.test(navigator.language) ? DE : EN);

/** Characters that hide or reorder text are shown by their code instead. */
export const plain = (text: string) =>
  text.replace(
    /[\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
    (char) => `⟨U+${char.charCodeAt(0).toString(16).toUpperCase()}⟩`,
  );

const known = (table: Record<string, string>, id: string) =>
  Object.hasOwn(table, id) ? table[id] : undefined;

/** A command or an action with the choices the gateway offers. */
export function ApprovalCard({
  title,
  command,
  prose,
  description,
  choices,
  status,
  hint,
  negative,
  onChoose,
}: {
  title?: string;
  command: string;
  /** The body is a sentence, not a command. */
  prose?: boolean;
  description?: string;
  choices: HermesChannelChoice[];
  /** Replaces the buttons. */
  status?: string;
  hint?: string;
  negative?: boolean;
  onChoose: (id: string) => void;
}) {
  const t = words();
  const button = ({ id, label }: HermesChannelChoice, style: string) => (
    <button
      key={id}
      type="button"
      className={`button compact ${style}`}
      onClick={() => onChoose(id)}
    >
      {known(t.choices, id) ?? label}
    </button>
  );
  const always = choices.find(({ id }) => id === "always");
  return (
    <div className="approval-card">
      <div className="approval-title">{title ?? t.approval}</div>
      {prose ? (
        <div className="clarify-question">{plain(command)}</div>
      ) : (
        <code className="approval-command">{plain(command)}</code>
      )}
      {description ? (
        <div className="approval-desc">
          <strong>{t.why}:</strong> {plain(description)}
        </div>
      ) : null}
      {status ? (
        <div className={`approval-resolved${negative ? " negative" : ""}`}>
          {status}
        </div>
      ) : (
        <>
          {hint ? <div className="approval-desc">{hint}</div> : null}
          <div className="approval-actions">
            {choices
              .filter((choice) => choice !== always)
              .map((choice) =>
                button(
                  choice,
                  choice.id === "deny" || choice.id === "cancel"
                    ? "danger"
                    : choice.id === "once"
                      ? "primary"
                      : "secondary",
                ),
              )}
          </div>
          {always ? (
            <div className="approval-always">
              {button(always, "secondary")}
              <span>{t.always}</span>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** A question with choices, an own answer, or both. */
export function ClarifyCard({
  title,
  question,
  choices,
  multiple = false,
  freeText,
  status,
  hint,
  negative,
  onAnswer,
}: {
  title?: string;
  question: string;
  choices: HermesChannelChoice[];
  multiple?: boolean;
  freeText: boolean;
  status?: string;
  hint?: string;
  negative?: boolean;
  onAnswer: (answer: HermesChannelAnswer) => void;
}) {
  const t = words();
  const [draft, setDraft] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  return (
    <div className="clarify-card">
      <div className="clarify-title">{title ?? t.clarify}</div>
      <div className="clarify-question">{plain(question)}</div>
      {status ? (
        <div className={`clarify-resolved${negative ? " negative" : ""}`}>
          {status}
        </div>
      ) : (
        <>
          {hint ? <div className="approval-desc">{hint}</div> : null}
          {choices.length ? (
            <div className="clarify-actions">
              {choices.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  className={`button compact ${picked.includes(id) ? "primary" : "secondary"}`}
                  aria-pressed={multiple ? picked.includes(id) : undefined}
                  onClick={() =>
                    multiple
                      ? setPicked((now) =>
                          now.includes(id)
                            ? now.filter((item) => item !== id)
                            : [...now, id],
                        )
                      : onAnswer({ choices: [id] })
                  }
                >
                  {plain(label)}
                </button>
              ))}
            </div>
          ) : null}
          {multiple ? (
            <button
              type="button"
              className="button compact primary"
              disabled={!picked.length}
              onClick={() => onAnswer({ choices: picked })}
            >
              {t.send}
            </button>
          ) : null}
          {freeText ? (
            <form
              className="clarify-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (draft.trim()) onAnswer({ text: draft });
              }}
            >
              <input
                className="clarify-input"
                value={draft}
                aria-label={t.placeholder}
                placeholder={choices.length ? t.other : t.placeholder}
                onChange={(event) => setDraft(event.target.value)}
              />
              <button
                type="submit"
                className="button compact secondary"
                disabled={!draft.trim()}
              >
                {t.send}
              </button>
            </form>
          ) : null}
        </>
      )}
    </div>
  );
}

/** Render again every second while the time to answer runs. */
function useNow(running: boolean): number {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => tick((count) => count + 1), 1_000);
    return () => clearInterval(timer);
  }, [running]);
  return Date.now();
}

function timeHint(expiresAt: number | undefined, now: number) {
  if (expiresAt === undefined) return undefined;
  const t = words();
  const seconds = Math.ceil((expiresAt - now) / 1_000);
  if (seconds < 600)
    return t.left(
      `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
    );
  return t.until(
    new Date(expiresAt).toLocaleTimeString(undefined, { timeStyle: "short" }),
  );
}

function outcome(
  { kind, state, answer, choices }: HermesChannelRequest,
  now: { open: boolean; late: boolean },
): string | undefined {
  const t = words();
  if (state === "answering") return now.late ? t.unconfirmed : t.sending;
  if (state === "closed") return t.closed;
  if (state === "expired") return kind === "approval" ? t.notRun : t.timeUp;
  if (state === "open") return now.open ? undefined : t.timeUp;
  const given = answer?.choices
    ?.map(
      (id) =>
        (kind === "clarify" ? undefined : known(t.results, id)) ??
        choices.find((choice) => choice.id === id)?.label ??
        id,
    )
    .join(", ");
  if (kind !== "clarify") return given ?? t.answered;
  const said = given ?? answer?.text;
  return said ? `${t.answered}: ${plain(said)}` : t.answered;
}

/** What Hermes asks. An answer goes to this request only. */
export function RequestCard({
  request,
  online,
  onAnswer,
}: {
  request: HermesChannelRequest;
  online: boolean;
  /** False if the request was no longer open. */
  onAnswer: (id: string, answer: HermesChannelAnswer) => Promise<boolean>;
}) {
  const t = words();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // State only changes with the next render; a second tap can come before it.
  const busy = useRef(false);
  const { kind, state, expiresAt } = request;
  const now = useNow(
    expiresAt !== undefined && (state === "open" || state === "answering"),
  );
  const open = isOpen(request, now);
  const waiting = sending && state === "open";
  const status = waiting
    ? t.sending
    : (outcome(request, {
        open,
        late: expiresAt !== undefined && now > expiresAt,
      }) ?? (online ? undefined : t.offline));

  async function answer(value: HermesChannelAnswer) {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    setProblem(null);
    try {
      if (await onAnswer(request.id, value)) return; // The next sync shows it.
      setProblem(t.late);
    } catch {
      setProblem(t.failed);
    }
    busy.current = false;
    setSending(false);
  }

  const denied = ["deny", "cancel"].includes(
    request.answer?.choices?.[0] ?? "",
  );
  const shared = {
    title: request.title ? plain(request.title) : t[kind],
    choices: request.choices,
    status,
    hint: timeHint(expiresAt, now),
    negative: state !== "answered" || (kind !== "clarify" && denied),
  };
  return (
    <div
      className="request-card"
      role="group"
      aria-label={t[kind]}
      data-open-request={open || undefined}
    >
      {kind === "clarify" ? (
        <ClarifyCard
          {...shared}
          question={request.body}
          multiple={request.multiple}
          freeText={Boolean(request.freeText)}
          onAnswer={(value) => void answer(value)}
        />
      ) : (
        <ApprovalCard
          {...shared}
          command={request.body}
          prose={kind === "confirm"}
          description={request.description}
          onChoose={(id) => void answer({ choices: [id] })}
        />
      )}
      {problem && state === "open" ? (
        <div className="channel-file-error" role="alert">
          {problem}
        </div>
      ) : null}
    </div>
  );
}

/** A command approval in an agent chat, which has no list of requests to sync. */
export function ChatApproval({
  item: { requestId = "", command, description, choices, ...item },
  online,
  onAnswer,
}: {
  item: ChatItem & { kind: "approval" };
  online: boolean;
  /** False if the request was no longer open. */
  onAnswer: (requestId: string, choice: string) => Promise<boolean>;
}) {
  const { closed, outcome, openedAt, expiresAt } = item;
  const offered = choices.map((id) => ({ id, label: id }));
  if (!closed && !(requestId && offered.length))
    return (
      <ApprovalCard
        {...{ command, description, choices: offered }}
        status={words().noAnswer}
        negative
        onChoose={() => {}}
      />
    );
  const chosen = outcome && outcome !== "expired" ? outcome : undefined;
  return (
    <RequestCard
      request={{
        ...{ id: requestId, messageId: "", channel: "", kind: "approval" },
        ...{ body: command, description, choices: offered },
        ...{ openedAt, expiresAt },
        state: chosen
          ? "answered"
          : outcome === "expired"
            ? "expired"
            : closed
              ? "closed"
              : "open",
        answer: chosen && { choices: [chosen] },
      }}
      online={online}
      onAnswer={(id, answer) => onAnswer(id, answer.choices?.[0] ?? "")}
    />
  );
}
