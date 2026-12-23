import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App } from "@capacitor/app";
import { Preferences } from "@capacitor/preferences";
import type { HermesChatClient } from "@contexcgi/client";
import { channelNative, hasNativeChannel } from "../lib/channel-native";
import type { ChannelSync } from "../lib/channel";
import type { ChatViewState } from "../lib/chat";
import { getSpeechOutput } from "../lib/speech";
import {
  idleTalk,
  isLive,
  TalkError,
  TalkSession,
  type TalkAsk,
  type TalkPhase,
  type TalkProblem,
} from "../lib/talk";
import { askChannel, askChat, type SendOutcome } from "../lib/talk-ask";
import { recordUtterance } from "../lib/talk-record";
import { blobToBase64, type VoiceRecorderResult } from "../lib/voice";
import { LANGUAGE_STORAGE_KEY } from "./VoiceRecorder";
import "./talk.css";

const en = {
  open: "Talk hands-free",
  busy: "Talk is available when Hermes is not working",
  close: "Stop Talk",
  you: "You",
  interrupt: "Interrupt and speak",
  again: "Speak again",
  show: "Show the request",
  stopTask: "Stop the agent's task",
  preparing: "One moment…",
  hint: "Stop Talk turns the microphone off. The agent's task goes on.",
  phase: {
    idle: "Ready",
    listening: "Listening…",
    transcribing: "Recognising…",
    sending: "Sending…",
    waiting: "Hermes is working…",
    speaking: "Hermes is speaking",
    paused: "A tap is needed",
    error: "Talk stopped",
  } satisfies Record<TalkPhase, string>,
  tap: "Hermes asks for a decision. Answer it on the screen; Talk never does.",
  problem: {
    noVoice: "This phone has no voice for spoken answers.",
    noTranscription: "Speech recognition is not available.",
    microphone: "The microphone is not available. Check the permission.",
    silence: "I heard no speech. Nothing was sent.",
    transcription: "The speech could not be recognised. Nothing was sent.",
    busy: "Hermes is still working on something. Nothing was sent.",
    unknownState:
      "The state of this channel is unknown. Send the first message by typing.",
    offline: "The connection was lost.",
    unconfirmed:
      "No confirmed answer. Look in the conversation before you say it again.",
    failed: "Hermes could not answer.",
    timeout:
      "This took too long. Look in the conversation before you say it again.",
    speech: "The answer could not be read to the end.",
    taskStopped: "You stopped the task.",
  } satisfies Record<TalkProblem, string>,
};
const de: typeof en = {
  open: "Freihändig sprechen",
  busy: "Sprechen geht, wenn Hermes gerade nicht arbeitet",
  close: "Gespräch beenden",
  you: "Du",
  interrupt: "Unterbrechen und sprechen",
  again: "Noch einmal sprechen",
  show: "Anfrage zeigen",
  stopTask: "Aufgabe des Agenten abbrechen",
  preparing: "Einen Moment…",
  hint: "„Gespräch beenden“ schaltet das Mikrofon aus. Die Aufgabe des Agenten läuft weiter.",
  phase: {
    idle: "Bereit",
    listening: "Ich höre zu…",
    transcribing: "Ich erkenne den Text…",
    sending: "Wird gesendet…",
    waiting: "Hermes arbeitet…",
    speaking: "Hermes spricht",
    paused: "Bitte antippen",
    error: "Gespräch angehalten",
  },
  tap: "Hermes braucht eine Entscheidung. Antworte auf dem Bildschirm; per Sprache geht das nicht.",
  problem: {
    noVoice: "Dieses Telefon hat keine Stimme für gesprochene Antworten.",
    noTranscription: "Die Spracherkennung ist nicht verfügbar.",
    microphone:
      "Das Mikrofon ist nicht verfügbar. Prüfe die Berechtigung der App.",
    silence: "Ich habe nichts gehört. Es wurde nichts gesendet.",
    transcription: "Die Sprache wurde nicht erkannt. Es wurde nichts gesendet.",
    busy: "Hermes arbeitet noch an etwas. Es wurde nichts gesendet.",
    unknownState:
      "Der Zustand dieses Kanals ist unbekannt. Schreibe die erste Nachricht.",
    offline: "Die Verbindung ist abgebrochen.",
    unconfirmed:
      "Keine bestätigte Antwort. Sieh im Verlauf nach, bevor du es wiederholst.",
    failed: "Hermes konnte nicht antworten.",
    timeout:
      "Das hat zu lange gedauert. Sieh im Verlauf nach, bevor du es wiederholst.",
    speech: "Die Antwort konnte nicht zu Ende vorgelesen werden.",
    taskStopped: "Du hast die Aufgabe abgebrochen.",
  },
};

function TalkControl({
  client,
  conversation,
  online,
  busy,
  blocked,
  ask,
  onStopTask,
}: {
  client: HermesChatClient;
  /** null until a new conversation has its id. */
  conversation: string | null;
  online: boolean;
  busy: boolean;
  /** An approval or a question waits for a tap. */
  blocked: boolean;
  ask: TalkAsk;
  onStopTask: () => void;
}) {
  const german = navigator.language.toLowerCase().startsWith("de");
  const t = german ? de : en;
  const dialog = useRef<HTMLDialogElement>(null);
  const session = useRef<TalkSession<VoiceRecorderResult> | null>(null);
  const [state, setState] = useState(idleTalk);
  const maxDurationMs = useRef<number | null>(null);
  const current = useRef({ client, ask });
  current.current = { client, ask };

  const close = useCallback(() => {
    session.current?.stop();
    session.current = null;
    dialog.current?.close();
  }, []);

  // Leaving the conversation or the app releases the microphone at once.
  useEffect(() => {
    const hidden = () => {
      if (document.hidden) close();
    };
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", close);
    const app = App.addListener("appStateChange", ({ isActive }) => {
      if (!isActive) close();
    });
    return () => {
      close();
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", close);
      void app.then((listener) => listener.remove()).catch(() => {});
    };
  }, [close]);

  const opened = useRef(conversation);
  useEffect(() => {
    if (opened.current !== null && opened.current !== conversation) close();
    opened.current = conversation;
  }, [close, conversation]);
  useEffect(() => session.current?.setOnline(online), [online]);
  useEffect(() => {
    if (blocked) session.current?.pause();
  }, [blocked]);

  const awake = isLive(state.phase);
  useEffect(() => {
    if (!awake || !hasNativeChannel) return;
    const keep = (on: boolean) =>
      void channelNative.keepScreenOn({ on }).catch(() => {});
    keep(true);
    return () => keep(false);
  }, [awake]);

  async function start() {
    if (document.hidden) return;
    session.current?.stop();
    const talk = new TalkSession<VoiceRecorderResult>(
      {
        speech: getSpeechOutput(),
        language: german ? "de" : "en",
        record: async (signal, opened) => {
          if (maxDurationMs.current === null) {
            const caps =
              await current.current.client.transcriptionCapabilities();
            if (!caps.available) throw new TalkError("noTranscription");
            maxDurationMs.current = caps.maxDurationSeconds * 1000;
          }
          return recordUtterance(signal, maxDurationMs.current, opened);
        },
        transcribe: async (clip, signal) => {
          const [contentBase64, { value }] = await Promise.all([
            blobToBase64(clip.blob),
            Preferences.get({ key: LANGUAGE_STORAGE_KEY }).catch(() => ({
              value: null,
            })),
          ]);
          signal.throwIfAborted();
          const { transcript } = await current.current.client.transcribeAudio(
            {
              contentBase64,
              mimeType: clip.mimeType,
              durationMs: clip.durationMs,
              language: value === "de" || value === "en" ? value : "auto",
            },
            { signal },
          );
          return transcript;
        },
        ask: (text, turn) => current.current.ask(text, turn),
      },
      (next) => {
        if (session.current === talk) setState(next);
      },
    );
    session.current = talk;
    if (!dialog.current?.open) dialog.current?.showModal();
    talk.start();
    talk.setOnline(online);
  }

  const { phase, problem } = state;
  const preparing = phase === "listening" && !state.open;
  const unavailable = busy || blocked || !online;
  return (
    <>
      <button
        type="button"
        className="talk-launch"
        aria-label={t.open}
        title={unavailable ? t.busy : t.open}
        disabled={unavailable}
        onClick={() => void start()}
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" />
        </svg>
      </button>
      <dialog
        ref={dialog}
        className="talk-panel"
        aria-label={t.open}
        onCancel={close}
      >
        <h2 role="status" data-phase={phase}>
          {preparing ? t.preparing : t.phase[phase]}
        </h2>
        {phase === "paused" ? <p>{t.tap}</p> : null}
        {phase === "error" && problem ? <p>{t.problem[problem]}</p> : null}
        <dl>
          <dt>{t.you}</dt>
          <dd>{state.transcript || "–"}</dd>
          <dt>Hermes</dt>
          <dd>{state.answer || "–"}</dd>
        </dl>
        {phase === "speaking" ? (
          <button
            type="button"
            className="button primary"
            onClick={() => session.current?.interrupt()}
          >
            {t.interrupt}
          </button>
        ) : null}
        {phase === "error" ? (
          <button
            type="button"
            className="button primary"
            disabled={unavailable}
            onClick={() => void start()}
          >
            {t.again}
          </button>
        ) : null}
        {phase === "paused" ? (
          <button type="button" className="button primary" onClick={close}>
            {t.show}
          </button>
        ) : null}
        <button type="button" className="button secondary" onClick={close}>
          {t.close}
        </button>
        {phase === "waiting" ? (
          <button
            type="button"
            className="button danger"
            disabled={!online}
            onClick={() => {
              session.current?.fail("taskStopped");
              onStopTask();
            }}
          >
            {t.stopTask}
          </button>
        ) : null}
        <small>{t.hint}</small>
      </dialog>
    </>
  );
}

/** Talk in an agent chat. */
export function ChatTalk({
  send,
  chat,
  online,
  busy,
  recording,
  ...props
}: {
  client: HermesChatClient;
  conversation: string | null;
  chat: ChatViewState;
  online: boolean;
  /** A turn runs here or elsewhere, or messages are queued. */
  busy: boolean;
  /** The manual recorder has the microphone. */
  recording: boolean;
  send: (text: string, accepted: () => void) => Promise<SendOutcome>;
  onStopTask: () => void;
}) {
  const latest = useRef({ chat: { online, busy, items: chat.items }, send });
  latest.current = { chat: { online, busy, items: chat.items }, send };
  const ask = useMemo(
    () =>
      askChat(
        () => latest.current.chat,
        (text, accepted) => latest.current.send(text, accepted),
      ),
    [],
  );
  return (
    <TalkControl
      {...props}
      ask={ask}
      online={online}
      busy={busy || recording}
      // A question that is still open after its turn no longer waits.
      blocked={
        busy &&
        chat.items.some(
          (item) =>
            (item.kind === "approval" || item.kind === "clarify") &&
            !item.resolved,
        )
      }
    />
  );
}

/** Talk in a channel. */
export function ChannelTalk({
  engine,
  channel,
  ...props
}: {
  client: HermesChatClient;
  engine: ChannelSync;
  channel: string;
  online: boolean;
  busy: boolean;
}) {
  const ask = useMemo(() => askChannel(engine, channel), [engine, channel]);
  return (
    <TalkControl
      {...props}
      conversation={channel}
      ask={ask}
      blocked={false}
      onStopTask={() =>
        void engine.enqueueInOrder(channel, ["/stop"]).catch(() => {})
      }
    />
  );
}
