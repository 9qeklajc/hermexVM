import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { App } from "@capacitor/app";
import { Preferences } from "@capacitor/preferences";
import type { HermesChatClient, HermesTransferRoute } from "@contexcgi/client";
import type { ChannelSync } from "../lib/channel";
import type { ChatViewState } from "../lib/chat";
import { routeLabel } from "../lib/direct";
import { holdScreen } from "../lib/screen";
import { getSpeechOutput } from "../lib/speech";
import {
  dismissReading,
  forgetReading,
  offeredReading,
  readAloud,
} from "../lib/reading";
import {
  addRecording,
  addSpoken,
  claimSpoken,
  deliverSpoken,
  holdSpoken,
  moveSpoken,
  recogniseSpoken,
  removeSpoken,
  spokenIn,
  SpokenQueue,
  type Spoken,
} from "../lib/talk-outbox";
import {
  idleTalk,
  isLive,
  TalkError,
  TalkSession,
  type TalkAsk,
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

const speech = getSpeechOutput();
const watchPause = (listener: () => void) =>
  speech.onPaused?.(listener) ?? (() => {});
const isPaused = () => speech.isPaused?.() ?? false;
const readingScope = (key: string) => `talk:${key}`;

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
  continueAnswer: "Continue the answer",
  startOver: "Read it from the start",
  speakNow: "Speak",
  sendKept: "Send the recording",
  goOn: "Go on speaking",
  resting:
    "Talk paused because the app was not on the screen. The microphone is off.",
  cutOff:
    "The microphone was turned off while you were speaking. What you had said is kept. Nothing was sent.",
  unread: "The last answer was not read to its end.",
  discard: "Do not send",
  working: "Hermes is working. What you say now is sent when it is done.",
  held: "Not sent yet: Hermes finishes its task first. You can close Talk; the message then waits in the conversation and is sent afterwards.",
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
    resting: "Talk is paused",
    kept: "Your recording was cut off",
    ready: "The answer is here",
    unread: "Continue the answer?",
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
  continueAnswer: "Antwort weiterlesen",
  startOver: "Von vorn vorlesen",
  speakNow: "Sprechen",
  sendKept: "Aufnahme senden",
  goOn: "Weitersprechen",
  resting:
    "Das Gespräch macht Pause, weil die App nicht auf dem Bildschirm war. Das Mikrofon ist aus.",
  cutOff:
    "Das Mikrofon ging aus, während du gesprochen hast. Das Gesagte ist noch da. Es wurde nichts gesendet.",
  unread: "Die letzte Antwort wurde nicht zu Ende vorgelesen.",
  discard: "Nicht senden",
  working: "Hermes arbeitet gerade. Was du jetzt sagst, wird danach gesendet.",
  held: "Noch nicht gesendet: Hermes beendet erst seine Aufgabe. Du kannst das Gespräch schließen; die Nachricht wartet dann im Verlauf und wird danach gesendet.",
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
    resting: "Gespräch macht Pause",
    kept: "Deine Aufnahme wurde abgebrochen",
    ready: "Die Antwort ist da",
    unread: "Antwort weiterlesen?",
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

/** The last message that Hermes has, by conversation; Talk can read its answer. */
type Jobs = Map<string, Spoken>;
export const chatJobs: Jobs = new Map();
const channelJobs = new WeakMap<ChannelSync, Jobs>();
/** An answer that came without the panel is no longer news after this time. */
const NEWS_MS = 10 * 60_000;

/** Where the messages of this conversation wait; null is a new conversation. */
export const talkKey = (scope: string, conversation: string | null) =>
  `${scope}${conversation ?? "new"}`;

/** What was recorded; an answer to a question of Hermes is not kept. */
type Take = { message: Spoken } | { clip: VoiceRecorderResult };

function TalkControl({
  client,
  scope = "",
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
  /** Tells the conversations of several bridges and agents apart. */
  scope?: string;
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
  const session = useRef<TalkSession<Take> | null>(null);
  const queue = useRef<SpokenQueue | null>(null);
  /** The message that the open panel takes care of. */
  const mine = useRef<Spoken | null>(null);
  /** Ends a recording at once, but keeps it. */
  const cut = useRef(new AbortController());
  const away = useRef(false);
  const [state, setState] = useState(idleTalk);
  const maxDurationMs = useRef<number | null>(null);
  const current = useRef({ client, online, ask, request, answer });
  current.current = { client, online, ask, request, answer };
  const open = request();
  const waitsFor = open === "tap" ? open : (open?.id ?? null);

  const opened = useRef(conversation);
  const key = useCallback(() => talkKey(scope, opened.current), [scope]);
  const claim = useCallback((message: Spoken | null) => {
    if (mine.current && mine.current !== message)
      claimSpoken(mine.current, false);
    mine.current = message;
    if (message) claimSpoken(message, true);
  }, []);

  // What was said is still sent; only the microphone and the voice stop.
  const close = useCallback(() => {
    const last = session.current;
    session.current = null;
    cut.current.abort();
    last?.stop();
    setState((now) => (now.phase === "idle" ? now : { ...now, phase: "idle" }));
    claim(null);
    dialog.current?.close();
  }, [claim]);

  // The microphone stops at once when the app leaves the screen. The rest goes
  // on, and the same panel is there when the user comes back.
  useEffect(() => {
    const show = (visible: boolean) => {
      if (away.current !== visible) return;
      away.current = !visible;
      if (visible) return session.current?.show();
      cut.current.abort();
      session.current?.hide();
    };
    const visibility = () => show(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", close);
    const app = App.addListener("appStateChange", ({ isActive }) =>
      show(isActive && !document.hidden),
    );
    return () => {
      close();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", close);
      void app.then((listener) => listener.remove()).catch(() => {});
    };
  }, [close]);

  // Before anything else runs: what is said here must not go out there.
  useLayoutEffect(() => {
    const unnamed = talkKey(scope, null);
    if (opened.current !== null && opened.current !== conversation) {
      close();
      queue.current?.leave();
    }
    if (opened.current === null && conversation !== null) {
      const named = talkKey(scope, conversation);
      const job = jobs.get(unnamed);
      if (job) jobs.set(named, job);
      moveSpoken(unnamed, named);
    }
    jobs.delete(unnamed);
    opened.current = conversation;
  }, [close, conversation, jobs, scope]);

  const [route, setRoute] = useState<HermesTransferRoute>();
  const transcribe = useCallback(
    async (
      clip: VoiceRecorderResult,
      signal: AbortSignal,
      uploaded?: (percent: number) => void,
      spoken?: "de" | "en",
    ) => {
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
          onProgress: ({ phase, percent, route }) => {
            setRoute(route);
            uploaded?.(phase === "uploading" ? Math.floor(percent) : 100);
          },
        },
      );
      return transcript;
    },
    [],
  );

  // Sends what waits here, also while the panel is closed.
  useEffect(() => {
    // Whatever waited for a new conversation was meant for another one.
    if (opened.current === null)
      for (const message of spokenIn(key()))
        if (!message.hold) holdSpoken(message, "elsewhere");
    const sender = new SpokenQueue({
      conversation: key,
      ready: () => current.current.online,
      recognise: transcribe,
      withoutName: questionAfterName,
      ask: (message, turn) => current.current.ask(message, turn),
      arrived: (message) => jobs.set(key(), message),
    });
    queue.current = sender;
    return () => sender.stop();
  }, [jobs, key, transcribe]);

  useEffect(() => session.current?.setOnline(online), [online]);
  useEffect(() => {
    if (waitsFor !== null) session.current?.requested();
  }, [waitsFor]);

  const paused = useSyncExternalStore(watchPause, isPaused, isPaused);
  const awake = isLive(state.phase) && !paused;
  useEffect(() => {
    if (awake) return holdScreen();
  }, [awake]);

  /**
   * Go on with what is unfinished here, or listen. `heard` asks one question;
   * `more` is a recording that was cut off and goes on.
   */
  function start(speakNew = false, heard?: HeardName, more?: Spoken) {
    if (document.hidden) return;
    away.current = false;
    session.current?.stop();
    claim(more ?? null);
    const waiting = spokenIn(key());
    const kept = waiting.filter(({ hold }) => hold === "asked").at(-1);
    const unsent = waiting.filter(({ hold }) => !hold).at(-1);
    const last = jobs.get(key());
    const sent =
      last && (!last.answered || Date.now() - last.answered < NEWS_MS)
        ? last
        : undefined;
    const unread = offeredReading(readingScope(key()));
    const job = speakNew ? null : unsent?.transcript ? unsent : (sent ?? null);
    // The recording after the name is the question only; an answer to something
    // Hermes asks meanwhile is recorded as usual.
    let name = heard;
    const talk: TalkSession<Take> = new TalkSession<Take>(
      {
        speech,
        language: german ? "de" : "en",
        once: Boolean(heard),
        visible: () => !away.current && !document.hidden,
        record: async (signal, opened, limit) => {
          const ending = (cut.current = new AbortController());
          const named = Boolean(name);
          let clip: VoiceRecorderResult;
          if (name) {
            const { record } = name;
            name = undefined;
            clip = await record(signal, opened, ending.signal);
          } else {
            if (maxDurationMs.current === null) {
              const caps =
                await current.current.client.transcriptionCapabilities();
              if (!caps.available) throw new TalkError("noTranscription");
              maxDurationMs.current = caps.maxDurationSeconds * 1000;
            }
            signal.throwIfAborted();
            clip = await recordUtterance(
              signal,
              Math.min(maxDurationMs.current, limit ?? Infinity),
              opened,
              ending.signal,
            );
          }
          // Only an answer to a question has a limit of its own.
          if (limit !== undefined) {
            if (clip.cut) throw new Error("Stopped");
            return { clip };
          }
          const cutOff = clip.cut || signal.aborted;
          const hold = cutOff ? ("asked" as const) : undefined;
          let message = more;
          more = undefined;
          if (message) {
            addRecording(message, clip);
            holdSpoken(message, hold);
          } else message = addSpoken(key(), clip, { hold, named });
          if (session.current === talk) {
            claim(message);
            if (cutOff) talk.kept({ message });
          }
          if (cutOff) throw new Error("Stopped");
          return { message };
        },
        transcribe: async (take, signal, uploaded, spoken) =>
          "message" in take
            ? recogniseSpoken(
                take.message,
                (clip) => transcribe(clip, signal, uploaded, spoken),
                questionAfterName,
              )
            : transcribe(take.clip, signal, uploaded, spoken),
        job: () => mine.current!,
        ask: async (job, turn) => {
          const message = job as Spoken;
          const asking = current.current.ask;
          if (!message.sent)
            await queue.current?.turn(message, turn.signal, turn.held);
          return deliverSpoken(message, asking, turn, () =>
            jobs.set(key(), message),
          );
        },
        request: () => current.current.request(),
        answer: (id, value) => current.current.answer(id, value),
        keep: (message) => {
          if (!message) jobs.delete(key());
        },
        read: (text, again) => {
          const scope = readingScope(key());
          const saved = again ? undefined : offeredReading(scope);
          return readAloud(speech, { scope, text }, saved?.at);
        },
      },
      (next) => {
        if (session.current !== talk) return;
        setState(next);
        const nothing =
          next.problem === "noQuestion" || next.problem === "silence";
        // The user is told so; there is nothing in it to send.
        const empty = mine.current;
        if (nothing && empty && !empty.transcript && empty !== more) {
          claim(null);
          removeSpoken(empty);
        }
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
      if (job && job === unsent) claim(unsent);
      talk.startRequest();
    } else if (speakNew) talk.start();
    else if (unread) talk.offer(unread.text);
    else if (kept) {
      claim(kept);
      talk.kept({ message: kept });
    } else if (unsent) {
      claim(unsent);
      if (unsent.transcript) talk.resume();
      else talk.recognise({ message: unsent });
    } else if (sent) talk.resume();
    else talk.start();
    talk.setOnline(online);
  }

  function discard() {
    const message = mine.current;
    close();
    if (message) removeSpoken(message);
  }

  /** The user has heard enough of this answer. */
  function interrupt() {
    session.current?.interrupt();
    const unread = offeredReading(readingScope(key()));
    if (unread) forgetReading(unread.id);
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
  const unsent = mine.current !== null && !mine.current.sent;
  const resumable =
    mine.current?.delivered === false || jobs.has(talkKey(scope, conversation));
  /** An answer that was not read to its end. */
  const unread =
    phase === "unread" || (phase === "error" && problem === "speech");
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
        {uploading && route ? <p>{routeLabel(route)}</p> : null}
        {phase === "listening" && busy ? <p>{t.working}</p> : null}
        {phase === "holding" ? <p>{t.held}</p> : null}
        {phase === "transcribing" && state.slow ? (
          <p role="status">{uploading ? t.slowUpload : t.slow}</p>
        ) : null}
        {phase === "paused" ? <p>{t.tap}</p> : null}
        {phase === "resting" ? <p>{t.resting}</p> : null}
        {phase === "kept" ? <p>{t.cutOff}</p> : null}
        {phase === "unread" ? <p>{t.unread}</p> : null}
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
        {phase === "speaking" && paused ? (
          <button
            type="button"
            className="button primary"
            onClick={() => void speech.resume?.()}
          >
            {t.continueAnswer}
          </button>
        ) : null}
        {phase === "speaking" ? (
          <button
            type="button"
            className={`button ${paused ? "secondary" : "primary"}`}
            onClick={interrupt}
          >
            {t.interrupt}
          </button>
        ) : null}
        {unread ? (
          <>
            <button
              type="button"
              className="button primary"
              onClick={() => session.current?.read()}
            >
              {t.continueAnswer}
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() => session.current?.read(true)}
            >
              {t.startOver}
            </button>
          </>
        ) : null}
        {phase === "kept" ? (
          <>
            <button
              type="button"
              className="button primary"
              disabled={!online}
              onClick={() => {
                if (mine.current) holdSpoken(mine.current, undefined);
                session.current?.retry();
              }}
            >
              {t.sendKept}
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={unavailable}
              onClick={() => start(true, undefined, mine.current ?? undefined)}
            >
              {t.goOn}
            </button>
          </>
        ) : null}
        {phase === "resting" || phase === "unread" ? (
          <button
            type="button"
            className={`button ${phase === "resting" ? "primary" : "secondary"}`}
            disabled={unavailable}
            onClick={() => {
              const read = offeredReading(readingScope(key()));
              if (read) dismissReading(read.id);
              start(!request());
            }}
          >
            {t.speakNow}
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
        {phase === "error" && !state.retry && resumable && !unread ? (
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
            className={`button ${phase === "error" && !state.retry && !resumable && !unread ? "primary" : "secondary"}`}
            disabled={unavailable}
            onClick={() => start(true)}
          >
            {phase === "error" ? t.again : t.more}
          </button>
        ) : null}
        {unsent && ["holding", "kept", "error"].includes(phase) ? (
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
  scope?: string;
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
  scope?: string;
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
