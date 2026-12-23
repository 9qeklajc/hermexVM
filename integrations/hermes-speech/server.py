"""Local speech service: one natural voice for German and English.

GET  /health                      the voices, once the model is ready
POST /speak {text, lang, voice}   one sentence as Ogg Opus

It listens on 127.0.0.1 only and logs lengths and times, never text.
"""

import json
import os
import select
import signal
import socket
import subprocess
import sys
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

# Voice C of the listening test: this style, speed and number of steps.
VOICES = {"matilde": {"name": "Matilde", "style": "F4", "speed": 1.05, "steps": 8}}
LANGUAGES = ("de", "en")
WARM_UP = {"de": "Hallo, ich bin bereit.", "en": "Hello, I am ready."}

MAX_CHARS = 400
MAX_BODY = 8 * 1024
WAITING = 3
TIMEOUT_S = 15.0
BITRATE = 24_000
# The size one encrypted reply of the bridge carries safely (as for channel
# files). A long text gets a lower bitrate instead of an undeliverable reply.
MAX_AUDIO_BYTES = 36 * 1024
# The model speaks at about -25 LUFS. One fixed gain keeps all sentences equal.
FILTER = "volume=8.8dB,alimiter=limit=0.84:level=false"
# The model has no sign for these German quotation marks.
QUOTES = str.maketrans({"\u201e": '"', "\u201a": "'"})


class Failure(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


class Turns:
    """One at a time, in order of arrival, with a short queue."""

    def __init__(self, waiting=WAITING):
        self.waiting, self.queue, self.changed = waiting, deque(), threading.Condition()

    def enter(self, check):
        """Wait for the turn; `check` raises when waiting is no longer useful."""
        ticket = object()
        with self.changed:
            if len(self.queue) > self.waiting:
                raise Failure(503, "BUSY")
            self.queue.append(ticket)
            try:
                while self.queue[0] is not ticket:
                    check()
                    self.changed.wait(0.05)
                check()
            except BaseException:
                self.queue.remove(ticket)
                self.changed.notify_all()
                raise

    def leave(self):
        with self.changed:
            self.queue.popleft()
            self.changed.notify_all()


class Stoppable:
    """Runs a check before every step of the slowest network."""

    def __init__(self, session):
        self.session, self.check = session, lambda: None

    def run(self, *args):
        self.check()
        return self.session.run(*args)


class Supertonic:
    """Text to samples. Only one thread may use it at a time."""

    def __init__(self, model_dir, threads):
        from supertonic import TTS

        self.tts = TTS(
            model="supertonic-3",
            model_dir=model_dir,
            auto_download=False,
            intra_op_num_threads=threads,
            inter_op_num_threads=1,
        )
        self.rate = self.tts.sample_rate
        self.styles = {
            id: self.tts.get_voice_style(voice["style"]) for id, voice in VOICES.items()
        }
        self.steps = self.tts.model.vector_est_ort = Stoppable(
            self.tts.model.vector_est_ort
        )

    def clean(self, text):
        text = " ".join(text.translate(QUOTES).split())
        _, unknown = self.tts.model.text_processor.validate_text(text)
        text = " ".join("".join(" " if c in unknown else c for c in text).split())
        return text if any(c.isalnum() for c in text) else ""

    def speak(self, text, lang, voice, check):
        self.steps.check = check
        try:
            samples, _ = self.tts.synthesize(
                text,
                voice_style=self.styles[voice],
                total_steps=VOICES[voice]["steps"],
                speed=VOICES[voice]["speed"],
                lang=lang,
            )
        finally:
            self.steps.check = lambda: None
        return trim(samples.reshape(-1).astype("<f4"), self.rate, text)


def trim(samples, rate, text):
    """The model ends with 0.4 s of silence; keep a pause that fits the text."""
    loud = abs(samples) > 0.004
    if not loud.any():
        return samples
    pause = 0.25 if text[-1:] in ".!?…\"'" else 0.1
    return samples[: len(samples) - loud[::-1].argmax() + int(pause * rate)]


def encode(samples, rate, timeout, ffmpeg="ffmpeg"):
    """Ogg Opus that always fits into one reply of the bridge."""
    seconds = len(samples) / rate
    bitrate = min(BITRATE, int(MAX_AUDIO_BYTES * 8 / seconds * 0.85))
    command = [ffmpeg, "-v", "error", "-nostdin", "-f", "f32le", "-ar", str(rate)]
    command += ["-ac", "1", "-i", "pipe:0", "-map_metadata", "-1", "-af", FILTER]
    command += ["-c:a", "libopus", "-b:a", str(bitrate), "-f", "ogg", "pipe:1"]
    done = subprocess.run(
        command, input=samples.tobytes(), capture_output=True, timeout=timeout
    )
    if done.returncode or not done.stdout:
        raise RuntimeError("encoder failed")
    if len(done.stdout) > MAX_AUDIO_BYTES:
        raise Failure(413, "TOO_LARGE")
    return done.stdout


class Service:
    """The rules around the engine; tests use it with a fake engine."""

    def __init__(self, engine, encode=encode, timeout=TIMEOUT_S, log=print):
        self.engine, self.encode, self.timeout, self.log = engine, encode, timeout, log
        self.turns = Turns()

    def warm_up(self):
        for lang, text in WARM_UP.items():
            self.speak({"text": text, "lang": lang, "voice": next(iter(VOICES))})

    def speak(self, request, gone=lambda: False):
        text, lang, voice = (request.get(key) for key in ("text", "lang", "voice"))
        if not isinstance(text, str) or not text.strip():
            raise Failure(400, "INVALID_TEXT")
        if len(text) > MAX_CHARS:
            raise Failure(413, "TOO_LARGE")
        if (
            not isinstance(voice, str)
            or lang not in LANGUAGES
            or voice not in VOICES
        ):
            raise Failure(400, "UNSUPPORTED")
        started = time.monotonic()
        code, seconds, size, waited = "FAILED", 0.0, 0, 0.0

        def check():
            if gone():
                raise Failure(499, "CANCELLED")
            if time.monotonic() - started > self.timeout:
                raise Failure(504, "TIMEOUT")

        try:
            self.turns.enter(check)
            try:
                waited = time.monotonic() - started
                speakable = self.engine.clean(text)
                if not speakable:
                    raise Failure(400, "INVALID_TEXT")
                samples = self.engine.speak(speakable, lang, voice, check)
                check()
            finally:
                self.turns.leave()
            seconds = len(samples) / self.engine.rate
            left = max(0.1, self.timeout - (time.monotonic() - started))
            try:
                audio = self.encode(samples, self.engine.rate, left)
            except subprocess.TimeoutExpired:
                raise Failure(504, "TIMEOUT") from None
            code, size = "OK", len(audio)
            return audio, seconds
        except Failure as failure:
            code = failure.code
            raise
        finally:
            self.log(
                f"speak {code} lang={lang} chars={len(text)} audio={seconds:.1f}s"
                f" bytes={size} waited={waited:.2f}s"
                f" total={time.monotonic() - started:.2f}s",
                flush=True,
            )


class Handler(BaseHTTPRequestHandler):
    timeout = 10  # for a client that connects and says nothing
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def reply(self, status, body, kind="application/json", headers=()):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode()
        self.close_connection = True
        try:
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            for name, value in headers:
                self.send_header(name, value)
            self.end_headers()
            self.wfile.write(body)
        except OSError:
            pass  # The caller has gone.

    def do_GET(self):
        if self.path != "/health":
            return self.reply(404, {"code": "NOT_FOUND"})
        voices = [
            {"id": id, "name": voice["name"], "languages": LANGUAGES}
            for id, voice in VOICES.items()
        ]
        self.reply(200, {"status": "ok", "maxChars": MAX_CHARS, "voices": voices})

    def gone(self):
        """The caller closed the connection."""
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            return bool(readable) and not self.connection.recv(1, socket.MSG_PEEK)
        except (OSError, ValueError):
            return True

    def do_POST(self):
        if self.path != "/speak":
            return self.reply(404, {"code": "NOT_FOUND"})
        try:
            # Also keeps web pages out: they may not send JSON to another site.
            if self.headers.get_content_type() != "application/json":
                raise Failure(415, "INVALID_REQUEST")
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                raise Failure(411, "INVALID_REQUEST") from None
            if not 0 < length <= MAX_BODY:
                raise Failure(413, "TOO_LARGE")
            try:
                request = json.loads(self.rfile.read(length))
            except (ValueError, OSError):
                raise Failure(400, "INVALID_REQUEST") from None
            if not isinstance(request, dict):
                raise Failure(400, "INVALID_REQUEST")
            audio, seconds = self.server.service.speak(request, self.gone)
        except Failure as failure:
            return self.reply(failure.status, {"code": failure.code})
        except Exception as error:
            # The message may hold the text; the type is enough.
            print(f"speak failed: {type(error).__name__}", file=sys.stderr, flush=True)
            return self.reply(500, {"code": "SYNTHESIS_FAILED"})
        self.reply(200, audio, "audio/ogg", [("X-Audio-Seconds", f"{seconds:.2f}")])


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port, service):
        self.service = service
        super().__init__(("127.0.0.1", port), Handler)


def main():
    model_dir = os.environ.get("HERMES_SPEECH_MODEL_DIR")
    if not model_dir:
        sys.exit("HERMES_SPEECH_MODEL_DIR is not set")
    port = int(os.environ.get("HERMES_SPEECH_PORT", "8021"))
    threads = min(4, max(1, int(os.environ.get("HERMES_SPEECH_THREADS", "3"))))
    ffmpeg = os.environ.get("HERMES_SPEECH_FFMPEG", "ffmpeg")
    started = time.monotonic()
    service = Service(
        Supertonic(model_dir, threads), lambda *args: encode(*args, ffmpeg=ffmpeg)
    )
    service.warm_up()
    # Listen only now, so an answer from /health means ready.
    server = Server(port, service)
    print(
        f"ready on 127.0.0.1:{port} after {time.monotonic() - started:.1f}s"
        f" threads={threads}",
        flush=True,
    )
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    server.serve_forever()


if __name__ == "__main__":
    main()
