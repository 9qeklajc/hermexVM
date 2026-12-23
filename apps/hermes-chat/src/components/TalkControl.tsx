import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { App } from "@capacitor/app";
import { Preferences } from "@capacitor/preferences";
import type { HermesChatClient } from "@contexcgi/client";
import { channelNative, hasNativeChannel } from "../lib/channel-native";
import type { ChannelSync } from "../lib/channel";
import type { ChatViewState } from "../lib/chat";
import { getSpeechOutput } from "../lib/speech";
import {
  heardText,
  idleTalk,
  isLive,
  TalkError,
  TalkSession,
  type TalkAsk,
  type TalkJob,
  type TalkPhase,
  type QuestionStep,
  type TalkIO,
  type TalkProblem,
} from "../lib/talk";
import {
  askChannel,
  askChat,
  channelRequest,
  chatRequest,
  type SendOutcome,
} from "../lib/talk-ask";
import { labelShown, type OpenRequest } from "../lib/spoken-answer";
import { recordUtterance } from "../lib/talk-record";
import { blobToBase64, type VoiceRecorderResult } from "../lib/voice";
import { questionAfterName, type HeardName } from "../lib/wake";
import { LANGUAGE_STORAGE_KEY } from "./VoiceRecorder";
import { useWake, WakeNotice } from "./Wake";
import "./talk.css";

const en = {
  open: "Talk hands-free",
  unavailable: "Talk is not available right now",
  close: "Stop Talk",
  you: "You",
  interrupt: "Interrupt and speak",
  again: "Speak again",
  more: "Say something else",
  resend: "Send again",
  resume: "Go on",
  discard: "Do not send",
  working: "Hermes is working. What you say now is sent when it is done.",
  held: "Not sent yet: Hermes finishes its task first. If you close Talk, the message waits here until you open Talk again.",
  uploading: (percent: number) => `Sending the recording… ${percent}%`,
  slowUpload: "The connection is slow. Your recording is still being sent.",
  slow: "This takes longer than usual.",
  kept: "Your recording is kept.",
  show: "Show the request",
  stopTask: "Stop the agent's task",
  preparing: "One moment…",
  hint: "Stop Talk turns the microphone off. The agent's task goes on.",
  phase: {
    idle: "Ready",
    listening: "Listening…",
    transcribing: "Recognising…",
    sending: "Sending…",
    holding: "Your message waits",
    waiting: "Hermes is working…",
    speaking: "Hermes is speaking",
    question: "Hermes asks you",
    paused: "A tap is needed",
    error: "Talk stopped",
  } satisfies Record<TalkPhase, string>,
  step: {
    reading: "Listen to the question first.",
    listening: "Speak your answer now.",
    transcribing: "Recognising your answer…",
    sending: "Sending your answer…",
  } satisfies Record<QuestionStep, string>,
  byTap: "Answer on the screen",
  tap: "Hermes needs a decision. Answer it by tapping or typing, not by voice.",
  problem: {
    noVoice: "This phone has no voice for spoken answers.",
    noTranscription: "Speech recognition is not available.",
    microphone: "The microphone is not available. Check the permission.",
    silence: "I heard no speech. Nothing was sent.",
    transcription: "The speech could not be recognised. Nothing was sent.",
    noQuestion: "I heard no question. Nothing was sent.",
    outbox:
      "An earlier message is not sent yet. Send or discard it in the conversation first.",
    ambiguous:
      "Another message was sent meanwhile, so I cannot tell which answer is yours. Look in the conversation.",
    unknownState:
      "The state of this channel is unknown. Send the first message by typing.",
    offline: "The connection was lost.",
    unconfirmed:
      "No confirmed answer. Look in the conversation before you say it again.",
    failed: "Hermes could not answer.",
    timeout:
      "This took too long. Look in the conversation before you say it again.",
    speech: "The answer could not be read to the end.",
    answerUnconfirmed:
      "Your answer was not confirmed. Look at the question on the screen.",
    taskStopped: "You stopped the task.",
  } satisfies Record<TalkProblem, string>,
};
const de: typeof en = {
  open: "Freihändig sprechen",
  unavailable: "Sprechen geht gerade nicht",
  close: "Gespräch beenden",
  you: "Du",
  interrupt: "Unterbrechen und sprechen",
  again: "Noch einmal sprechen",
  more: "Noch etwas sagen",
  resend: "Erneut senden",
  resume: "Weitermachen",
  discard: "Nicht senden",
  working: "Hermes arbeitet gerade. Was du jetzt sagst, wird danach gesendet.",
  held: "Noch nicht gesendet: Hermes beendet erst seine Aufgabe. Schließt du das Gespräch, wartet die Nachricht hier, bis du es wieder öffnest.",
  uploading: (percent) => `Aufnahme wird gesendet… ${percent} %`,
  slowUpload: "Die Verbindung ist langsam. Deine Aufnahme wird noch gesendet.",
  slow: "Das dauert länger als sonst.",
  kept: "Deine Aufnahme ist noch da.",
  show: "Anfrage zeigen",
  stopTask: "Aufgabe des Agenten abbrechen",
  preparing: "Einen Moment…",
  hint: "„Gespräch beenden“ schaltet das Mikrofon aus. Die Aufgabe des Agenten läuft weiter.",
  phase: {
    idle: "Bereit",
    listening: "Ich höre zu…",
    transcribing: "Ich erkenne den Text…",
    sending: "Wird gesendet…",
    holding: "Deine Nachricht wartet",
    waiting: "Hermes arbeitet…",
    speaking: "Hermes spricht",
    question: "Hermes fragt dich",
    paused: "Bitte antippen",
    error: "Gespräch angehalten",
  },
  step: {
    reading: "Hör dir erst die Frage an.",
    listening: "Sprich jetzt deine Antwort.",
    transcribing: "Ich erkenne deine Antwort…",
    sending: "Deine Antwort wird gesendet…",
  },
  byTap: "Auf dem Bildschirm antworten",
  tap: "Hermes braucht eine Entscheidung. Das geht nur durch Tippen oder Schreiben, nicht per Sprache.",
  problem: {
    noVoice: "Dieses Telefon hat keine Stimme für gesprochene Antworten.",
    noTranscription: "Die Spracherkennung ist nicht verfügbar.",
    microphone:
      "Das Mikrofon ist nicht verfügbar. Prüfe die Berechtigung der App.",
    silence: "Ich habe nichts gehört. Es wurde nichts gesendet.",
    transcription: "Die Sprache wurde nicht erkannt. Es wurde nichts gesendet.",
    noQuestion: "Ich habe keine Frage gehört. Es wurde nichts gesendet.",
    outbox:
      "Eine frühere Nachricht ist noch nicht gesendet. Sende oder verwirf sie zuerst im Verlauf.",
    ambiguous:
      "Inzwischen kam eine andere Nachricht dazu. Ich weiß nicht, welche Antwort zu deiner Frage gehört. Sieh im Verlauf nach.",
    unknownState:
      "Der Zustand dieses Kanals ist unbekannt. Schreibe die erste Nachricht.",
    offline: "Die Verbindung ist abgebrochen.",
    unconfirmed:
      "Keine bestätigte Antwort. Sieh im Verlauf nach, bevor du es wiederholst.",
    failed: "Hermes konnte nicht antworten.",
    timeout:
      "Das hat zu lange gedauert. Sieh im Verlauf nach, bevor du es wiederholst.",
    speech: "Die Antwort konnte nicht zu Ende vorgelesen werden.",
    answerUnconfirmed:
      "Deine Antwort wurde nicht bestätigt. Sieh dir die Frage auf dem Bildschirm an.",
    taskStopped: "Du hast die Aufgabe abgebrochen.",
  },
};

/** Messages without an answer yet, by conversation; they outlive the panel. */
type Jobs = Map<string, TalkJob>;
export const chatJobs: Jobs = new Map();
const channelJobs = new WeakMap<ChannelSync, Jobs>();
const NEW_CHAT = "new";

function TalkControl({
  client,
  conversation,
  jobs,
  online,
  busy,
  occupied,
  request,
  answer,
  ask,
  onStopTask,
}: {
  client: HermesChatClient;
  /** null until a new conversation has its id. */
  conversation: string | null;
  jobs: Jobs;
  online: boolean;
  /** Hermes works; a message waits until it is done. */
  busy: boolean;
  /** Something else has the microphone or the composer. */
  occupied: boolean;
  /** What Hermes waits for at this moment. */
  request: () => OpenRequest;
  /** Answer a question exactly as a tap on its card does. */
  answer: NonNullable<TalkIO<never>["answer"]>;
  ask: TalkAsk;
  onStopTask: () => void;
}) {
  const german = navigator.language.toLowerCase().startsWith("de");
  const t = german ? de : en;
  const dialog = useRef<HTMLDialogElement>(null);
  const session = useRef<TalkSession<VoiceRecorderResult> | null>(null);
  const [state, setState] = useState(idleTalk);
  const maxDurationMs = useRef<number | null>(null);
  const current = useRef({ client, ask, request, answer });
  current.current = { client, ask, request, answer };
  const open = request();
  const waitsFor = open === "tap" ? open : (open?.id ?? null);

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
    const job = jobs.get(NEW_CHAT);
    if (opened.current === null && conversation !== null && job)
      jobs.set(conversation, job);
    jobs.delete(NEW_CHAT);
    opened.current = conversation;
  }, [close, conversation, jobs]);
  useEffect(() => session.current?.setOnline(online), [online]);
  useEffect(() => {
    if (waitsFor !== null) session.current?.requested();
  }, [waitsFor]);

  const awake = isLive(state.phase);
  useEffect(() => {
    if (!awake || !hasNativeChannel) return;
    const keep = (on: boolean) =>
      void channelNative.keepScreenOn({ on }).catch(() => {});
    keep(true);
    return () => keep(false);
  }, [awake]);

  /** Go on with an earlier message, or listen; `heard` asks one question. */
  function start(speakNew = false, heard?: HeardName) {
    if (document.hidden) return;
    session.current?.stop();
    const key = () => opened.current ?? NEW_CHAT;
    const job = jobs.get(key()) ?? null;
    // The recording after the name is the question only; an answer to something
    // Hermes asks meanwhile is recorded as usual.
    let name = heard;
    let named: VoiceRecorderResult | undefined;
    const talk = new TalkSession<VoiceRecorderResult>(
      {
        speech: getSpeechOutput(),
        language: german ? "de" : "en",
        once: Boolean(heard),
        record: async (signal, opened, limit = Infinity) => {
          if (name) {
            const { record } = name;
            name = undefined;
            return (named = await record(signal, opened));
          }
          if (maxDurationMs.current === null) {
            const caps =
              await current.current.client.transcriptionCapabilities();
            if (!caps.available) throw new TalkError("noTranscription");
            maxDurationMs.current = caps.maxDurationSeconds * 1000;
          }
          return recordUtterance(
            signal,
            Math.min(maxDurationMs.current, limit),
            opened,
          );
        },
        transcribe: async (clip, signal, uploaded, spoken) => {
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
              language:
                value === "de" || value === "en" ? value : (spoken ?? "auto"),
            },
            {
              signal,
              onProgress: ({ phase, percent }) =>
                uploaded(phase === "uploading" ? Math.floor(percent) : 100),
            },
          );
          if (clip !== named) return transcript;
          const question = questionAfterName(transcript);
          if (!heardText(question)) throw new TalkError("noQuestion");
          return question;
        },
        ask: (message, turn) => current.current.ask(message, turn),
        request: () => current.current.request(),
        answer: (id, value) => current.current.answer(id, value),
        keep: (message) => {
          if (message) jobs.set(key(), message);
          else jobs.delete(key());
        },
      },
      (next) => {
        if (session.current !== talk) return;
        setState(next);
        // After one question, or none, the phone waits for the name again.
        if (heard && (next.phase === "idle" || next.problem === "noQuestion"))
          close();
      },
      job,
    );
    session.current = talk;
    if (!dialog.current?.open) dialog.current?.showModal();
    if (request()) {
      name = undefined;
      heard?.cancel();
      talk.startRequest();
    } else if (job && !speakNew) talk.resume();
    else talk.start();
    talk.setOnline(online);
  }

  function discard() {
    close();
    jobs.delete(conversation ?? NEW_CHAT);
  }

  const { phase, problem } = state;
  const wake = useWake(phase === "idle" && online && !occupied, (question) => {
    if (document.hidden) question.cancel();
    else start(true, question);
  });
  const preparing = phase === "listening" && !state.open;
  const unavailable = occupied || !online;
  const uploading =
    phase === "transcribing" && state.percent !== null && state.percent < 100;
  const waiting = jobs.get(conversation ?? NEW_CHAT);
  const resumable = Boolean(waiting);
  const unsent = waiting?.sent === false;
  return (
    <>
      <WakeNotice status={wake} />
      <button
        type="button"
        className="talk-launch"
        aria-label={t.open}
        title={unavailable ? t.unavailable : t.open}
        disabled={unavailable}
        onClick={() => start()}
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
          {preparing
            ? t.preparing
            : uploading
              ? t.uploading(state.percent!)
              : t.phase[phase]}
        </h2>
        {phase === "listening" && busy ? <p>{t.working}</p> : null}
        {phase === "holding" ? <p>{t.held}</p> : null}
        {phase === "transcribing" && state.slow ? (
          <p role="status">{uploading ? t.slowUpload : t.slow}</p>
        ) : null}
        {phase === "paused" ? <p>{t.tap}</p> : null}
        {phase === "question" && state.question ? (
          <>
            <p className="talk-step" data-open={state.open}>
              {state.step === "listening" && !state.open
                ? t.preparing
                : t.step[state.step]}
            </p>
            <p className="talk-question">{state.question.text}</p>
            {state.question.choices.length ? (
              <ol>
                {state.question.choices.map(({ id, label }) => (
                  <li key={id}>
                    {labelShown(label, state.question!.language)}
                  </li>
                ))}
              </ol>
            ) : null}
          </>
        ) : null}
        {phase === "error" && problem ? (
          <p>
            {t.problem[problem]} {state.retry ? t.kept : null}
          </p>
        ) : null}
        <dl>
          {phase === "question" && !state.transcript ? null : (
            <>
              <dt>{t.you}</dt>
              <dd>{state.transcript || "–"}</dd>
            </>
          )}
          {phase === "question" ? null : (
            <>
              <dt>Hermes</dt>
              <dd>{state.answer || "–"}</dd>
            </>
          )}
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
        {phase === "error" && state.retry ? (
          <button
            type="button"
            className="button primary"
            disabled={!online}
            onClick={() => session.current?.retry()}
          >
            {t.resend}
          </button>
        ) : null}
        {phase === "error" && !state.retry && resumable ? (
          <button
            type="button"
            className="button primary"
            disabled={unavailable}
            onClick={() => start()}
          >
            {t.resume}
          </button>
        ) : null}
        {phase === "error" || phase === "holding" || phase === "waiting" ? (
          <button
            type="button"
            className={`button ${phase === "error" && !state.retry && !resumable ? "primary" : "secondary"}`}
            disabled={unavailable}
            onClick={() => start(true)}
          >
            {phase === "error" ? t.again : t.more}
          </button>
        ) : null}
        {unsent && (phase === "holding" || phase === "error") ? (
          <button type="button" className="button danger" onClick={discard}>
            {t.discard}
          </button>
        ) : null}
        {phase === "paused" || phase === "question" ? (
          <button type="button" className="button primary" onClick={close}>
            {phase === "paused" ? t.show : t.byTap}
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
  onClarify,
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
  /** False if the question was no longer open. */
  onClarify: (requestId: string, answer: string) => Promise<boolean>;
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
      jobs={chatJobs}
      ask={ask}
      online={online}
      busy={busy}
      occupied={recording}
      request={() => chatRequest(latest.current.chat)}
      answer={(id, { choices, text }) =>
        onClarify(id, choices?.[0] ?? text ?? "")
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
  occupied: boolean;
}) {
  const ask = useMemo(() => askChannel(engine, channel), [engine, channel]);
  // Renders with every change of the requests.
  useSyncExternalStore(engine.subscribe, engine.snapshot, engine.snapshot);
  let jobs = channelJobs.get(engine);
  if (!jobs) channelJobs.set(engine, (jobs = new Map()));
  return (
    <TalkControl
      {...props}
      conversation={channel}
      jobs={jobs}
      ask={ask}
      request={() => {
        const state = engine.snapshot();
        return state.viewed === channel ? channelRequest(state, channel) : null;
      }}
      answer={(id, answer) => engine.answer(id, answer)}
      onStopTask={() =>
        void engine.enqueueInOrder(channel, ["/stop"]).catch(() => {})
      }
    />
  );
}
