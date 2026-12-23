import { useLayoutEffect, useRef, useState } from "react";
import { App } from "@capacitor/app";
import { Preferences } from "@capacitor/preferences";
import type { HermesChatClient } from "@contexcgi/client";
import { getSpeechOutput } from "../lib/speech";
import { TalkSession, idleTalk, type TalkIO } from "../lib/talk";
import { blobToBase64, type VoiceRecorderResult } from "../lib/voice";
import { recordUtterance } from "../lib/talk-record";
import "./talk.css";
const en = {
  idle: "Ready",
  listening: "Listening",
  transcribing: "Transcribing",
  sending: "Sending",
  waiting: "Waiting for Hermes",
  speaking: "Speaking",
  paused: "Answer on screen",
  error: "Talk stopped",
};
const de = {
  idle: "Bereit",
  listening: "Ich höre zu",
  transcribing: "Transkribiere",
  sending: "Wird gesendet",
  waiting: "Warte auf Hermes",
  speaking: "Hermes spricht",
  paused: "Auf dem Bildschirm antworten",
  error: "Gespräch angehalten",
};
export function TalkControl({
  client,
  disabled,
  blocked,
  send,
}: {
  client: HermesChatClient;
  disabled: boolean;
  blocked: boolean;
  send: TalkIO<VoiceRecorderResult>["send"];
}) {
  const dialog = useRef<HTMLDialogElement>(null),
    session = useRef<TalkSession<VoiceRecorderResult> | null>(null),
    generation = useRef(0);
  const [state, set] = useState(idleTalk);
  const deutsch = navigator.language.startsWith("de");
  const t = deutsch ? de : en;
  const latest = useRef({ send, blocked, client });
  latest.current = { send, blocked, client };
  function close() {
    generation.current++;
    session.current?.stop();
    session.current = null;
    dialog.current?.close();
  }
  useLayoutEffect(() => {
    const hidden = () => {
      if (document.hidden) close();
    };
    const leave = () => close();
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", leave);
    window.addEventListener("offline", leave);
    let disposed = false;
    const sub = App.addListener("appStateChange", ({ isActive }) => {
      if (!disposed && !isActive) close();
    });
    return () => {
      disposed = true;
      close();
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("offline", leave);
      void sub.then((s) => s.remove()).catch(() => {});
    };
  }, [client]);
  useLayoutEffect(() => {
    if (blocked && dialog.current?.open) {
      generation.current++;
      session.current?.stop("paused", t.paused);
    }
  }, [blocked, t]);
  async function start() {
    if (disabled || blocked || document.hidden) return;
    const ticket = ++generation.current;
    if (!dialog.current?.open) dialog.current?.showModal();
    set({ ...idleTalk, phase: "listening" });
    const pref = await Preferences.get({
      key: "hermes.chat.voice.language",
    }).catch(() => ({ value: null }));
    if (
      ticket !== generation.current ||
      latest.current.blocked ||
      document.hidden
    )
      return;
    const language =
      pref.value === "de" || pref.value === "en" ? pref.value : "auto";
    const owner = client;
    const s = new TalkSession<VoiceRecorderResult>(
      {
        speech: getSpeechOutput(),
        lang: language === "auto" ? navigator.language : language,
        record: recordUtterance,
        transcribe: async (clip, signal) => {
          const contentBase64 = await blobToBase64(clip.blob);
          signal.throwIfAborted();
          return (
            await owner.transcribeAudio(
              {
                contentBase64,
                mimeType: clip.mimeType,
                durationMs: clip.durationMs,
                language,
              },
              { signal },
            )
          ).transcript;
        },
        send: (text, wait, pause) => {
          if (
            latest.current.blocked ||
            owner !== latest.current.client ||
            document.hidden
          ) {
            pause();
            return Promise.resolve(undefined);
          }
          return latest.current.send(text, wait, pause);
        },
      },
      set,
    );
    session.current = s;
    void s.start();
  }
  return (
    <>
      <button
        type="button"
        className="button secondary compact"
        disabled={disabled || blocked}
        onClick={() => void start()}
      >
        Talk
      </button>
      <dialog
        ref={dialog}
        className="talk-panel"
        aria-label="Talk"
        onCancel={close}
      >
        <header>
          <strong>Talk</strong>
          <button type="button" autoFocus onClick={close}>
            {deutsch ? "Talk beenden" : "Stop Talk"}
          </button>
        </header>
        <h2 role="status">{t[state.phase]}</h2>
        <p>{state.detail}</p>
        <small>{deutsch ? "Du" : "You"}</small>
        <p>{state.transcript || "—"}</p>
        <small>Hermes</small>
        <p>{state.answer || "—"}</p>
        {state.phase === "speaking" && (
          <button onClick={() => void session.current?.interrupt()}>
            {deutsch ? "Unterbrechen und sprechen" : "Interrupt and speak"}
          </button>
        )}
        {state.phase === "error" && (
          <button disabled={disabled || blocked} onClick={() => void start()}>
            {deutsch ? "Erneut sprechen" : "Retry with new speech"}
          </button>
        )}
        <footer>
          {deutsch
            ? "Talk beenden stoppt nicht die Aufgabe."
            : "Stopping Talk does not cancel the task."}
        </footer>
      </dialog>
    </>
  );
}
