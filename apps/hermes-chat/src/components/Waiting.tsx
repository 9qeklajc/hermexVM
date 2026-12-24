import {
  releaseSpoken,
  removeSpoken,
  useSpoken,
  type Hold,
  type Spoken,
} from "../lib/talk-outbox";
import { formatElapsed } from "../lib/voice";

const en = {
  list: "Spoken messages that wait",
  recording: (time: string) => `Recording, ${time}`,
  waiting: "waiting",
  sending: "sending",
  hold: {
    asked: "cut off, not sent",
    unsure: "may have arrived",
    silence: "nothing recognised",
    failed: "not sent",
    elsewhere: "not sent",
  } satisfies Record<Hold, string>,
  send: "Send",
  again: "Send again",
  retry: "Try again",
  remove: "Delete this message",
};
const de: typeof en = {
  list: "Gesprochene Nachrichten, die warten",
  recording: (time) => `Aufnahme, ${time}`,
  waiting: "wartet",
  sending: "wird gesendet",
  hold: {
    asked: "abgebrochen, nicht gesendet",
    unsure: "vielleicht angekommen",
    silence: "nichts erkannt",
    failed: "nicht gesendet",
    elsewhere: "nicht gesendet",
  },
  send: "Senden",
  again: "Erneut senden",
  retry: "Noch einmal versuchen",
  remove: "Diese Nachricht löschen",
};

/** What was said in Talk and is not sent yet, above the composer. */
export function WaitingSpeech({ conversation }: { conversation: string }) {
  const messages = useSpoken(conversation).filter(({ claimed }) => !claimed);
  const t = navigator.language.toLowerCase().startsWith("de") ? de : en;
  if (!messages.length) return null;
  const label = ({ hold, sent }: Spoken) =>
    hold ? t.hold[hold] : sent ? t.sending : t.waiting;
  return (
    <div className="queue-row" role="list" aria-label={t.list}>
      {messages.map((message) => (
        <div key={message.id} className="queue-chip" role="listitem">
          <span className="queue-chip__label">{label(message)}</span>
          <span className="queue-chip__text">
            {message.transcript ||
              t.recording(formatElapsed(message.saved.durationMs))}
          </span>
          {message.hold ? (
            <button
              type="button"
              className="button secondary compact"
              onClick={() => releaseSpoken(message)}
            >
              {message.hold === "unsure"
                ? t.again
                : message.transcript || message.hold === "asked"
                  ? t.send
                  : t.retry}
            </button>
          ) : null}
          {message.sent && !message.hold ? null : (
            <button
              type="button"
              className="icon-button"
              aria-label={t.remove}
              onClick={() => removeSpoken(message)}
            >
              ×
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
