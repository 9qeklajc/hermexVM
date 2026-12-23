"""Run with: python3 -m unittest discover integrations/hermes-speech/tests

Uses a fake engine, so it needs neither the model nor its Python packages.
"""

import http.client
import io
import json
import sys
import threading
import time
import unittest
from contextlib import redirect_stderr
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1]))
import server  # noqa: E402

SECRET = "Geheimer Satz über Zürich."


class Engine:
    rate = 1000

    def __init__(self):
        self.spoken, self.running, self.most = [], 0, 0
        self.go = threading.Event()
        self.go.set()
        self.fail = False

    def clean(self, text):
        return text.replace("☃", "").strip()

    def speak(self, text, lang, voice, check):
        self.running += 1
        self.most = max(self.most, self.running)
        try:
            while not self.go.wait(0.01):
                check()
            if self.fail:
                raise ValueError(text)
            self.spoken.append((text, lang, voice))
            return b"x" * 2000
        finally:
            self.running -= 1


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.engine, self.lines = Engine(), []
        self.service = server.Service(
            self.engine,
            encode=lambda samples, *_: b"OggS" + samples[:4],
            log=lambda line, **_: self.lines.append(line),
        )
        self.http = server.Server(0, self.service)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()
        self.addCleanup(self.http.server_close)
        self.addCleanup(self.http.shutdown)
        self.addCleanup(self.engine.go.set)

    def open(self, body, kind="application/json"):
        call = http.client.HTTPConnection(*self.http.server_address, timeout=5)
        call.request("POST", "/speak", body, {"Content-Type": kind})
        return call

    def speak(self, text=SECRET, lang="de", voice="matilde", **more):
        reply = self.open(
            json.dumps({"text": text, "lang": lang, "voice": voice}), **more
        ).getresponse()
        body = reply.read()
        return reply, body if reply.status == 200 else json.loads(body)["code"]

    def in_background(self, count):
        results = []
        threads = [
            threading.Thread(target=lambda: results.append(self.speak()[1]))
            for _ in range(count)
        ]
        for thread in threads:
            thread.start()
        return threads, results

    def wait(self, true):
        end = time.monotonic() + 5
        while not true():
            self.assertLess(time.monotonic(), end)
            time.sleep(0.005)

    def test_listens_on_this_machine_only(self):
        self.assertEqual(self.http.server_address[0], "127.0.0.1")

    def test_health_names_the_voice(self):
        call = http.client.HTTPConnection(*self.http.server_address)
        call.request("GET", "/health")
        health = json.loads(call.getresponse().read())
        self.assertEqual(health["maxChars"], 400)
        self.assertEqual(
            health["voices"],
            [{"id": "matilde", "name": "Matilde", "languages": ["de", "en"]}],
        )

    def test_speaks_german_and_english(self):
        reply, audio = self.speak()
        self.assertEqual(reply.getheader("Content-Type"), "audio/ogg")
        self.assertEqual(reply.getheader("X-Audio-Seconds"), "2.00")
        self.assertTrue(audio.startswith(b"OggS"))
        self.assertEqual(self.speak("Hello there.", "en")[0].status, 200)
        self.assertEqual([lang for _, lang, _ in self.engine.spoken], ["de", "en"])

    def test_rejects_what_it_cannot_speak(self):
        for given, code in (
            ({"text": "a" * 401}, "TOO_LARGE"),
            ({"text": "  "}, "INVALID_TEXT"),
            ({"text": 7}, "INVALID_TEXT"),
            ({"text": "☃"}, "INVALID_TEXT"),
            ({"lang": "ar"}, "UNSUPPORTED"),
            ({"lang": ["de"]}, "UNSUPPORTED"),
            ({"voice": "../F1"}, "UNSUPPORTED"),
            ({"voice": ["matilde"]}, "UNSUPPORTED"),
        ):
            with self.subTest(given):
                self.assertEqual(self.speak(**given)[1], code)
        self.assertEqual(self.speak(kind="text/plain")[0].status, 415)
        self.assertEqual(self.open("[1]").getresponse().status, 400)
        self.assertEqual(self.open("{").getresponse().status, 400)
        self.assertEqual(self.open("x" * 9000).getresponse().status, 413)
        self.assertEqual(self.engine.spoken, [])

    def test_one_at_a_time_and_three_waiting(self):
        self.engine.go.clear()
        threads, results = self.in_background(4)
        self.wait(lambda: len(self.service.turns.queue) == 4)
        reply, code = self.speak()
        self.assertEqual((reply.status, code), (503, "BUSY"))
        self.engine.go.set()
        for thread in threads:
            thread.join(5)
        self.assertEqual(len([r for r in results if r[:4] == b"OggS"]), 4)
        self.assertEqual(self.engine.most, 1)

    def test_a_caller_that_leaves_frees_its_place(self):
        self.engine.go.clear()
        running, waiting = (
            self.open(json.dumps({"text": "Hallo", "lang": "de", "voice": "matilde"}))
            for _ in range(2)
        )
        self.wait(lambda: len(self.service.turns.queue) == 2)
        waiting.close()
        self.wait(lambda: len(self.service.turns.queue) == 1)
        running.close()
        self.wait(lambda: not self.service.turns.queue)
        self.assertEqual(self.engine.spoken, [])
        self.assertTrue(all("CANCELLED" in line for line in self.lines))

    def test_gives_up_after_the_timeout(self):
        self.service.timeout = 0.1
        self.engine.go.clear()
        reply, code = self.speak()
        self.assertEqual((reply.status, code), (504, "TIMEOUT"))
        self.engine.go.set()
        self.assertEqual(self.speak()[0].status, 200)

    def test_never_logs_the_text(self):
        self.speak()
        self.engine.fail = True
        errors = io.StringIO()
        with redirect_stderr(errors):
            self.assertEqual(self.speak()[1], "SYNTHESIS_FAILED")
        log = "\n".join(self.lines) + errors.getvalue()
        self.assertIn(f"chars={len(SECRET)}", log)
        self.assertNotIn("Geheim", log)
        self.assertNotIn("Zürich", log)


if __name__ == "__main__":
    unittest.main()
