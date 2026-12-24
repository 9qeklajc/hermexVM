import {
  Capacitor,
  registerPlugin,
  type PluginListenerHandle,
} from "@capacitor/core";
import type {
  SpeakOptions,
  SpeechOutput,
  SpeechVoice,
  SpeakResult,
} from "./speech";
import { speechPieces, type SpeechPiece } from "./speechPieces";
import {
  SERVER_LIMIT_MS,
  serverAudio,
  serverVoices,
  serverWasLate,
} from "./speechServer";
import { replyLanguage } from "./speechText";

/**
 * A reply in several parts keeps audio focus from the first part until stop().
 * If a call or another app takes the focus in between, `next` is "stopped";
 * only a reading that was opened pauses instead.
 */
type Part = "first" | "next";
/** Where a part belongs in the text of the reading, see openReading. */
type Place = { at?: number; end?: number; again?: boolean };
const native = registerPlugin<{
  listVoices(): Promise<{ voices: SpeechVoice[] }>;
  /** Heard in the order of the calls; each resolves when it has been heard. */
  speak(
    o: Place & {
      text: string;
      voiceId: string;
      rate: number;
      allowNetwork: boolean;
      /** Missing when this is all there is to say. */
      part?: Part;
    },
  ): Promise<{ result: SpeakResult }>;
  play(
    o: Place & {
      audio: string;
      rate: number;
      part: Part;
    },
  ): Promise<{ result: SpeakResult }>;
  stop(): Promise<void>;
  /**
   * What follows may be read to its end while the screen is off. Only allowed
   * while the app is on the screen.
   */
  openReading(o: {
    id: string;
    text: string;
    /** Where sentences start; reading starts at the first one. */
    cuts: number[];
    rate: number;
  }): Promise<void>;
  /** Reads the rest if Android freezes this page before it is handed over. */
  restVoice(o: {
    id: string;
    voiceId: string;
    allowNetwork: boolean;
  }): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  lastPlace(): Promise<{ id: string; at: number; done: boolean }>;
  addListener(
    event: "place",
    listener: (place: { id: string; at: number }) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    event: "reading",
    listener: (event: { state: "playing" | "paused" | "ended" }) => void,
  ): Promise<PluginListenerHandle>;
}>("SpeechOutput");
const android = () => Capacitor.getPlatform() === "android";
const synth = () => globalThis.speechSynthesis;
export type Preferences = {
  /** Read new replies aloud. */
  auto: boolean;
  rate: number;
  /** The chosen voice by language, such as `de`; none means automatic. */
  voices: Record<string, string>;
};
const KEY = "speech-settings";
const speed = (rate: number) => Math.min(2, Math.max(0.5, rate));
export const languageOf = (tag: string) => tag.toLowerCase().split(/[-_]/)[0]!;

export function preferences(): Preferences {
  let saved: Partial<Preferences> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(KEY) ?? "null");
  } catch {
    // Unreadable settings count as none.
  }
  return {
    auto: saved?.auto === true,
    rate: speed(Number(saved?.rate) || 1),
    voices: saved?.voices ?? {},
  };
}
export function savePreferences(preferences: Preferences) {
  localStorage.setItem(KEY, JSON.stringify(preferences));
}
async function phoneVoices(): Promise<SpeechVoice[]> {
  if (android()) return (await native.listVoices()).voices;
  return (synth()?.getVoices() ?? []).map((v) => ({
    id: v.voiceURI,
    name: v.name,
    lang: v.lang,
    offline: v.localService,
  }));
}

async function listVoices(): Promise<SpeechVoice[]> {
  const [server, phone] = await Promise.all([serverVoices(), phoneVoices()]);
  return [...server, ...phone];
}

/**
 * The chosen voice, or else the server's, or else an offline one; never of
 * another language. For the phone's voices, the
 * region the user knows comes first: the phone's own, or else the common one.
 */
export function selectVoice(voices: SpeechVoice[], lang: string, id?: string) {
  const language = languageOf(lang);
  const matching = voices.filter(
    (voice) => languageOf(voice.lang) === language,
  );
  const chosen = id && matching.find((voice) => voice.id === id);
  if (chosen) return chosen;
  const server = matching.find((voice) => voice.server);
  if (server) return server;
  const offline = matching.filter((voice) => voice.offline);
  const own = [lang, ...(globalThis.navigator?.languages ?? [])];
  const regions = [
    ...own.filter((tag) => /[-_]/.test(tag)),
    language === "en" ? "en-US" : `${language}-${language}`,
  ].map((tag) => tag.toLowerCase().replace("_", "-"));
  for (const region of regions) {
    const voice = offline.find(
      ({ lang }) => lang.toLowerCase().replace("_", "-") === region,
    );
    if (voice) return voice;
  }
  return offline[0];
}

let paused = false;
const pauseListeners = new Set<() => void>();
function setPaused(now: boolean) {
  if (now === paused) return;
  paused = now;
  for (const listener of pauseListeners) listener();
}
/** The reading that runs now. */
let reading: { id: string; onPlace?: (at: number) => void } | undefined;
let listening = false;
function listenToPhone() {
  if (listening) return;
  listening = true;
  void native
    .addListener("place", ({ id, at }) => {
      if (reading?.id === id) reading.onPlace?.(at);
    })
    .catch(() => {});
  void native
    .addListener("reading", ({ state }) => setPaused(state === "paused"))
    .catch(() => {});
}

/** How far the last reading came, also if the app was closed during it. */
export async function lastPlace() {
  return android() ? native.lastPlace().catch(() => null) : null;
}

let generation = 0;
let cancelPending: (() => void) | undefined;
let browserAudio: HTMLAudioElement | undefined;
async function stop() {
  generation++;
  cancelPending?.();
  cancelPending = undefined;
  browserAudio?.pause();
  browserAudio = undefined;
  reading = undefined;
  setPaused(false);
  if (android()) await native.stop().catch(() => {});
  else synth()?.cancel();
}

function playInBrowser(text: string, voice: SpeechVoice, rate: number) {
  return new Promise<SpeakResult>((resolve) => {
    const chosen = synth()
      .getVoices()
      .find(({ voiceURI }) => voiceURI === voice.id);
    if (!chosen) return resolve("error");
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = chosen;
    utterance.lang = voice.lang;
    utterance.rate = rate;
    utterance.onend = () => resolve("done");
    utterance.onerror = () => resolve("error");
    synth().speak(utterance);
  });
}

function playAudioInBrowser(audio: string, rate: number) {
  return new Promise<SpeakResult>((resolve) => {
    const player = new Audio(`data:audio/ogg;base64,${audio}`);
    browserAudio = player;
    player.playbackRate = rate;
    player.onended = () => resolve("done");
    player.onerror = () => resolve("error");
    player.play().catch(() => resolve("error"));
  });
}

type Options = SpeakOptions & { lang: string };
/** Requested at the same time. */
const AHEAD = 2;
/**
 * So many parts wait on the phone while the app is on the screen, enough for
 * about a minute. Without the screen all are fetched at once: after some
 * minutes Android freezes this page.
 */
const READY = 8;

/**
 * `null` if the audio does not arrive within `ms` after it is `due`, nothing if
 * there is `trouble` before.
 */
function inTime(
  audio: Promise<string>,
  due: Promise<unknown>,
  ms: number,
  trouble: Promise<undefined>,
): Promise<string | null | undefined> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const settle = (value: string | null | undefined) => {
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    audio.then(settle, () => settle(null));
    void trouble.then(settle);
    void due.then(() => {
      if (settled) return;
      timer = setTimeout(() => {
        serverWasLate();
        settle(null);
      }, ms);
    });
  });
}

type Sound = () => Promise<SpeakResult>;
type Taken = SpeechPiece & {
  audio: Promise<string> | null;
  /** Its place in the text, and where its sentence starts. */
  at: number;
  end: number;
  sentence: number;
  /** The beginning of its sentence, spoken before it. */
  before: string;
};

/** Where the sentences of `text` start from `from` on. */
function sentenceStarts(text: string, from: number): number[] {
  const starts = [from];
  let at = from;
  for (const piece of speechPieces(text.slice(from))) {
    const start = text.indexOf(piece.text, at);
    at = start + piece.text.length;
    const next = text.slice(at).search(/\S/);
    if (piece.ends && next >= 0) starts.push(at + next);
  }
  return starts;
}

/**
 * Speaks one reply. `pieces` says what, once it is known whose voice reads it.
 * The parts are fetched and handed to the phone ahead, which plays them one
 * after the other. If the server fails, the phone's voice reads the rest, from
 * the start of the sentence.
 */
function speakReply(
  pieces: (
    server: boolean,
  ) => Iterable<SpeechPiece> | AsyncIterable<SpeechPiece>,
  {
    lang,
    voiceId,
    rate: wantedRate,
    id: readingId,
    from = 0,
    onPlace,
  }: Options,
  /** All of it; the phone's voice then gets it in one piece. */
  whole?: string,
): Promise<SpeakResult> {
  const stopping = stop();
  const turn = generation;
  const abort = new AbortController();
  const stopped = new Promise<SpeakResult>((resolve) => {
    cancelPending = () => {
      abort.abort();
      resolve("stopped");
    };
  });
  /** Only this may go on without the screen, and only if it began on it. */
  const lasting = readingId !== undefined && whole !== undefined;
  const over = () => turn !== generation || (!lasting && document.hidden);

  const play = async (): Promise<SpeakResult> => {
    if (document.hidden) return "stopped";
    await stopping;
    if (over()) return "stopped";
    const saved = preferences();
    const id = voiceId ?? saved.voices[languageOf(lang)];
    const rate = speed(wantedRate ?? saved.rate);
    // Also wakes the phone's voice up, in case it has to take over.
    const phone = phoneVoices();
    phone.catch(() => {});
    const onPhone = async () => selectVoice(await phone, lang, id);
    if (lasting) {
      reading = { id: readingId, onPlace };
      if (android()) {
        listenToPhone();
        const cuts = sentenceStarts(whole, from);
        const plan = { id: readingId, text: whole, cuts, rate };
        // Refused only if the screen went off just now; then no part is heard.
        void native.openReading(plan).catch(() => {});
        void onPhone()
          .then(
            (voice) =>
              voice &&
              native.restVoice({
                ...{ id: readingId, voiceId: voice.id },
                allowNetwork: id === voice.id,
              }),
          )
          .catch(() => {});
      }
    }
    const find = async () => {
      const server = await serverVoices();
      const voice = server.length && selectVoice(server, lang, id);
      if (!voice) return undefined;
      // A phone voice that the user chose stays the choice.
      const chosen =
        id && id !== voice.id && (await onPhone().catch(() => null));
      return chosen && chosen.id === id ? undefined : voice;
    };
    const asked = Date.now();
    let server = await find();
    // The first piece shares its limit with the search for the voice.
    let limit = SERVER_LIMIT_MS - (Date.now() - asked);
    if (over()) return "stopped";

    async function* take() {
      yield* pieces(Boolean(server));
    }
    const source = take();
    let cursor = from;
    let sentence = from;
    let before = "";
    const next = async (): Promise<Taken | null> => {
      const { value } = await source.next();
      if (!value) return null;
      const audio =
        server && !abort.signal.aborted
          ? serverAudio(value.text, server, abort.signal)
          : null;
      audio?.catch(() => {});
      const at =
        whole === undefined ? cursor : whole.indexOf(value.text, cursor);
      cursor = at + value.text.length;
      if (!before) sentence = at;
      const taken = { ...value, audio, at, end: cursor, sentence, before };
      before = value.ends ? "" : `${before} ${value.text}`.trim();
      return taken;
    };
    const all: Promise<Taken | null>[] = [];
    const request = (index: number) => {
      while (all.length <= index) all.push(next());
      return all[index]!;
    };
    const single = whole !== undefined && !server;
    let result = "done" as SpeakResult;
    let started = false;
    /** Grows when the parts that were handed over have to be replaced. */
    let run = 0;
    /** The first part that could not be played. */
    let broken = -1;
    let halted = false;
    let waiting = 0;
    /** When the part handed over last has been heard. */
    let last: Promise<unknown> = Promise.resolve();
    let alarm!: (nothing: undefined) => void;
    let trouble!: Promise<undefined>;
    const watch = () => (trouble = new Promise((resolve) => (alarm = resolve)));
    watch();
    let news = () => {};
    const ended = new AbortController();
    document.addEventListener("visibilitychange", () => news(), {
      signal: ended.signal,
    });

    const handOver = (piece: Taken, index: number, sound: Sound) => {
      const [due, own] = [last, run];
      const fits = () => own === run && broken < 0 && !halted && !over();
      started = true;
      waiting++;
      void due.then(() => {
        if (lasting && fits()) onPlace?.(piece.sentence);
      });
      // The phone keeps the order itself.
      const heard = android()
        ? sound()
        : due.then(() => (fits() ? sound() : "stopped"));
      last = heard
        .catch(() => "error" as const)
        .then((how) => {
          if (own !== run) return;
          waiting--;
          news();
          if (how === "done" || broken >= 0 || halted) return;
          if (how === "error") broken = index;
          else halted = true;
          alarm(undefined);
        });
    };

    const speakAll = async (): Promise<SpeakResult> => {
      /** The phone begins a sentence again; two voices in one sound broken. */
      let restart = false;
      let again = false;
      for (let index = 0; ;) {
        if (over() || halted) return "stopped";
        if (broken >= 0) {
          if (!server) return "error";
          [index, broken, waiting] = [broken, -1, 0];
          [restart, again, server] = [true, true, undefined];
          run++;
          last = Promise.resolve();
          abort.abort();
          watch();
        }
        void request(index + AHEAD);
        const piece = await Promise.race([request(index), trouble]);
        if (piece === undefined) continue;
        if (!piece) {
          await last;
          if (over() || halted || broken >= 0) continue;
          return "done";
        }
        while (waiting >= READY && !document.hidden && !halted && broken < 0)
          await new Promise<void>((resolve) => (news = resolve));
        let audio: string | null = null;
        if (server && piece.audio) {
          const got = await inTime(piece.audio, last, limit, trouble);
          if (got === undefined) continue;
          limit = SERVER_LIMIT_MS;
          audio = got;
        }
        if (server && !audio) {
          server = undefined;
          abort.abort();
          restart = true;
        }
        const voice = audio
          ? undefined
          : await onPhone().catch(() => undefined);
        if (over() || halted || broken >= 0) continue;
        const text = restart
          ? `${piece.before} ${piece.text}`.trim()
          : piece.text;
        const order = {
          ...(!single && { part: (started ? "next" : "first") as Part }),
          ...(again && { again }),
          ...(lasting && {
            ...{ at: restart ? piece.sentence : piece.at, end: piece.end },
          }),
        };
        if (audio) {
          const sound = audio;
          const part = started ? "next" : "first";
          handOver(piece, index, () =>
            android()
              ? native
                  .play({ ...order, audio: sound, rate, part })
                  .then((played) => played.result)
              : playAudioInBrowser(sound, rate),
          );
        } else {
          if (!voice || !text.trim()) {
            await last;
            if (!halted) started = true;
            return halted ? "stopped" : "error";
          }
          handOver(piece, index, () =>
            android()
              ? native
                  .speak({
                    ...order,
                    ...{ text, rate, voiceId: voice.id },
                    allowNetwork: id === voice.id,
                  })
                  .then((spoken) => spoken.result)
              : playInBrowser(text, voice, rate),
          );
        }
        restart = again = false;
        index++;
      }
    };
    try {
      result = await speakAll();
    } finally {
      ended.abort();
      void source.return().catch(() => {});
    }
    if (over()) return "stopped" as const;
    // Gives audio focus back; what was playing before may go on.
    if (android() && !single && result !== "stopped")
      await native.stop().catch(() => {});
    return started ? result : "error";
  };
  return Promise.race([
    stopped,
    play()
      .catch(() => "error" as const)
      .finally(() => abort.abort()),
  ]);
}

/**
 * Speak a reply that is still being written: yield each piece as soon as it is
 * complete. One speech at a time, like speak(); stop() ends it, and `pieces`
 * should then end too. Resolves when the last piece has been heard.
 */
export function speakPieces(
  pieces: AsyncIterable<SpeechPiece>,
  options: Options,
): Promise<SpeakResult> {
  return speakReply(() => pieces, options);
}

/** One speech at a time: a new one stops the one before. */
const driver: SpeechOutput = {
  listVoices,
  isAvailable: async () => {
    try {
      const chosen = Object.values(preferences().voices);
      const phone = await phoneVoices().catch(() => []);
      return (
        phone.some(({ id, offline }) => offline || chosen.includes(id)) ||
        (await serverVoices()).length > 0
      );
    } catch {
      return false;
    }
  },
  stop,
  speak: (text, options = {}) => {
    const rest = text.slice(options.from ?? 0);
    return speakReply(
      (server) =>
        server
          ? speechPieces(rest)
          : rest.trim()
            ? [{ text: rest, ends: true }]
            : [],
      { ...options, lang: options.lang ?? replyLanguage(text) },
      text,
    );
  },
  pause: async () => {
    if (android()) return native.pause().catch(() => {});
    browserAudio?.pause();
    synth()?.pause();
    setPaused(true);
  },
  resume: async () => {
    if (android()) return native.resume().catch(() => {});
    void browserAudio?.play().catch(() => {});
    synth()?.resume();
    setPaused(false);
  },
  isPaused: () => paused,
  onPaused: (listener) => {
    pauseListeners.add(listener);
    return () => void pauseListeners.delete(listener);
  },
};
export function getSpeechOutput(): SpeechOutput {
  return driver;
}
