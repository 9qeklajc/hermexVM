import asyncio
import importlib
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import threading
import time
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml


@pytest.fixture(scope="session")
def plugin_home():
    home = Path(os.environ["HERMES_HOME"]).resolve()
    assert home.is_dir() and not list(home.iterdir()), "Run with a fresh temporary HERMES_HOME"
    (home / "plugins").mkdir()
    (home / "plugins" / "hermes-channel").symlink_to(Path(__file__).resolve().parents[1], target_is_directory=True)
    (home / "config.yaml").write_text("plugins:\n  enabled: [hermes-channel]\n")
    return home


class FakeHermex:
    def __init__(self, state):
        self.state = state
        self.set_inbox()

    def set_inbox(self, *records, store_id="store-1", latest_seq=None):
        def write(name, data):
            temp = self.state / (name + ".tmp")
            temp.write_text(json.dumps(data))
            temp.replace(self.state / name)

        write("queue.json", records)
        write("status.json", {"storeId": store_id, "latestSeq": max((r["seq"] for r in records), default=0)
                              if latest_seq is None else latest_seq, "clients": []})

    def calls(self, command):
        path = self.state / "calls.jsonl"
        if not path.exists():
            return []
        lines = path.read_text().splitlines(keepends=True)
        return [call for line in lines if line.endswith("\n") and (call := json.loads(line))["command"] == command]


@pytest.fixture
def hermex(plugin_home, monkeypatch, tmp_path):
    monkeypatch.setenv("HERMEX_CLI", str(Path(__file__).with_name("fake_hermex.py").resolve()))
    monkeypatch.setenv("FAKE_HERMEX_STATE", str(tmp_path))
    monkeypatch.delenv("HERMEX_HOME_CHANNEL", raising=False)
    from gateway.config import Platform, load_gateway_config
    from gateway.platform_registry import platform_registry

    config = load_gateway_config()
    platform = Platform("hermex")
    entry = platform_registry.get("hermex")
    adapter = platform_registry.create_adapter("hermex", config.platforms[platform])
    return SimpleNamespace(
        fake=FakeHermex(tmp_path), entry=entry, adapter=adapter, platform=platform, config=config,
        module=importlib.import_module(type(adapter).__module__),
        cursor=plugin_home / "plugin-data" / "hermes-channel" / "cursor.json",
    )


def test_user_plugin_discovery_registration_and_cron_default(hermex):
    from cron.scheduler_delivery import _resolve_delivery_target
    from hermes_cli.plugins import get_plugin_manager

    plugin = get_plugin_manager()._plugins["hermes-channel"]
    assert plugin.enabled and plugin.manifest.source == "user"
    assert hermex.entry.plugin_name == "hermes-channel"
    assert hermex.entry.cron_deliver_env_var == "HERMEX_HOME_CHANNEL"
    assert hermex.config.get_home_channel(hermex.platform).chat_id == "phone"
    target = _resolve_delivery_target({"deliver": "hermex"})
    assert (target["platform"], target["chat_id"]) == ("hermex", "phone")


def test_gateway_delegates_only_hermex_authorization(hermex):
    from gateway.authz_mixin import GatewayAuthorizationMixin
    from gateway.config import Platform
    from gateway.session import SessionSource

    runner = GatewayAuthorizationMixin()
    runner.adapters = {hermex.platform: hermex.adapter}
    source = hermex.adapter.build_source(chat_id="phone", chat_type="dm", user_id="phone")
    assert runner._is_user_authorized(source)
    assert not runner._is_user_authorized(source, allow_adapter_delegation=False)
    assert not runner._is_user_authorized(SessionSource(
        platform=Platform.TELEGRAM, chat_id="phone", chat_type="dm", user_id="phone",
    ))


def test_send_message_tool_routes_text_and_multiple_files(hermex):
    from tools.send_message_tool import send_message_tool

    text = "private **markdown** $(not-a-shell)"
    response = json.loads(send_message_tool({"target": "hermex", "message": text}))
    assert response["success"], response
    paths = [hermex.fake.state / "build output.apk", hermex.fake.state / "voice.wav"]
    for i, path in enumerate(paths):
        path.write_text(f"file {i}")
    media = "\n".join(f'MEDIA:"{path}"' for path in paths)
    caption = "**Both** files"
    response = json.loads(send_message_tool({"target": "hermex", "message": f"{caption}\n{media}"}))
    assert response.get("success") and response.get("media_delivered"), response
    first, second = hermex.fake.calls("send")
    assert first["text"] == text and first["files"] == [] and text not in first["argv"]
    assert second["text"].strip() == caption and caption not in second["argv"]
    assert second["file"] == list(map(str, paths)) and second["files"] == ["file 0", "file 1"]


def test_send_message_and_cron_reach_the_addressed_channel(hermex):
    from cron.scheduler_delivery import _resolve_delivery_target
    from tools.send_message_tool import send_message_tool

    path = hermex.fake.state / "plan.pdf"
    path.write_text("plan")
    response = json.loads(send_message_tool({"target": "hermex:home-office", "message": f'Plan\nMEDIA:"{path}"'}))
    assert response.get("success") and response.get("media_delivered"), response
    asyncio.run(hermex.adapter.send("garden", "live"))
    asyncio.run(hermex.adapter.send_document("garden", str(path)))
    asyncio.run(hermex.adapter.send("phone", "main"))
    assert [(call["channel"], call["files"]) for call in hermex.fake.calls("send")] == [
        ("home-office", ["plan"]), ("garden", []), ("garden", ["plan"]), ("phone", [])]
    assert "--channel=phone" not in hermex.fake.calls("send")[-1]["argv"]  # A CLI from before channels works for Main.
    target = _resolve_delivery_target({"deliver": "hermex:home-office"})
    assert (target["platform"], target["chat_id"]) == ("hermex", "home-office")
    origin = {"platform": "hermex", "chat_id": "garden"}
    assert _resolve_delivery_target({"deliver": "origin", "origin": origin})["chat_id"] == "garden"


def test_send_via_live_adapter_native_media(hermex, monkeypatch):
    from gateway import run
    from tools.send_message_tool import _send_via_adapter

    monkeypatch.setattr(run, "_gateway_runner_ref", lambda: SimpleNamespace(adapters={hermex.platform: hermex.adapter}))
    files = [hermex.fake.state / f"attachment.{ext}" for ext in ("png", "mp4", "wav", "pdf")]
    for file in files:
        file.write_text(file.suffix)

    async def send():
        pconfig = hermex.config.platforms[hermex.platform]
        text = await _send_via_adapter(hermex.platform, pconfig, "phone", "live text")
        assert text["success"], text
        for file in files:
            response = await _send_via_adapter(
                hermex.platform, pconfig, "phone", f"{file.suffix} caption",
                media_files=[(str(file), file.suffix == ".wav")],
            )
            assert response.get("success") and response.get("media_delivered"), response

    asyncio.run(send())
    first, *media = hermex.fake.calls("send")
    assert first["text"] == "live text" and first["files"] == []
    assert [(call["text"], call["files"]) for call in media] == [
        (".png caption", [".png"]), (".mp4 caption", [".mp4"]),
        (".wav caption", []), ("", [".wav"]), (".pdf caption", [".pdf"]),
    ]


def test_image_urls_and_animation_are_native_attachments(hermex, monkeypatch):
    gif = hermex.fake.state / "sample.gif"
    gif.write_text("GIF data")
    downloads = []

    async def download(url, *, ext):
        downloads.append((url, ext))
        return str(gif)

    monkeypatch.setattr(hermex.module, "cache_image_from_url", download)
    url = "https://example.com/sample.gif?image=1"
    result = asyncio.run(hermex.adapter.send_multiple_images("phone", [(url, "alt caption")]))
    assert result.success, result.error
    assert downloads == [(url, ".gif")]
    call, = hermex.fake.calls("send")
    assert (call["text"], call["files"]) == ("alt caption", ["GIF data"])


def test_send_timeout_kills_child_and_retries_with_same_id(hermex, monkeypatch):
    (hermex.fake.state / "hang-after-send").touch()
    monkeypatch.setattr(hermex.module, "_CLI_TIMEOUT", 0.3)
    result = asyncio.run(hermex.adapter.send("phone", "retry me"))
    assert result.success, result.error
    first, second = hermex.fake.calls("send")
    assert first["id"] == second["id"] == result.message_id
    assert first["text"] == second["text"] == "retry me"
    assert first["pid"] != second["pid"]
    with pytest.raises(ProcessLookupError):
        os.kill(first["pid"], 0)


def record(seq, text, files=None, channel=None):
    return {"seq": seq, "id": f"msg-{seq}", "from": "display name", "text": text, "files": files or [],
            "at": 1_700_000_000_012, **({"channel": channel, "channelName": channel.title(),
                                         "channelPurpose": f"All about the {channel}."} if channel else {})}


async def eventually(predicate):
    deadline = time.monotonic() + 5
    while not predicate():
        assert time.monotonic() < deadline, "Timed out waiting for listener"
        await asyncio.sleep(0.02)


def cursor_is(path, store_id, seq):
    return path.exists() and json.loads(path.read_text()) == {"storeId": store_id, "seq": seq}


def test_listener_tails_first_run_resumes_large_messages_in_order_and_handles_store_reset(hermex):
    from gateway.platforms.event import MessageType

    hermex.cursor.unlink(missing_ok=True)
    old = record(3, "before installation")
    hermex.fake.set_inbox(old)
    staged_file = hermex.fake.state / "0"
    staged_file.write_bytes(b"abc")
    attachment = {"name": "clip.mp4", "mimeType": "video/mp4", "sizeBytes": 3, "sha256": "unused",
                  "path": str(staged_file)}
    large = "\x01" * (300 * 1024)  # Worst-case JSON escaping, well over asyncio's default 64 KiB limit.
    events = []

    async def collect(event):
        events.append(event)

    async def listen():
        adapter = hermex.adapter
        adapter.handle_message = collect
        assert await adapter.connect()
        try:
            await eventually(lambda: len(hermex.fake.calls("listen")) == 1)
            assert cursor_is(hermex.cursor, "store-1", 3)
            first = record(5, large, [attachment])
            second = record(6, "after the large message")
            hermex.fake.set_inbox(old, first, second)
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 6))
            assert [event.message_id for event in events] == ["msg-5", "msg-6"]
        finally:
            await adapter.disconnect()
        pid = hermex.fake.calls("listen")[0]["pid"]
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)

        third = record(7, "while gateway was down")
        hermex.fake.set_inbox(old, first, second, third)
        fresh_adapter = hermex.entry.adapter_factory(hermex.config.platforms[hermex.platform])
        fresh_adapter.handle_message = collect
        assert await fresh_adapter.connect()
        try:
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 7))
            assert [event.message_id for event in events] == ["msg-5", "msg-6", "msg-7"]
        finally:
            await fresh_adapter.disconnect()

        hermex.fake.set_inbox(record(1, "new store"), store_id="store-2")
        assert await fresh_adapter.connect()
        try:
            await eventually(lambda: cursor_is(hermex.cursor, "store-2", 1))
        finally:
            await fresh_adapter.disconnect()
        assert [(call["store"], call["after"]) for call in hermex.fake.calls("listen")] == [
            ("store-1", 3), ("store-1", 6), ("store-2", 0)]
        assert len(hermex.fake.calls("status")) == 3

    asyncio.run(listen())
    event = events[0]
    assert event.text == large and event.message_type is MessageType.VIDEO
    assert event.timestamp == datetime.fromtimestamp(1700000000.012, tz=timezone.utc)
    assert event.source.chat_id == event.source.user_id == "phone"
    assert event.raw_message["from"] == "display name"
    assert event.media_filenames == ["clip.mp4"] and event.media_types == ["video/mp4"]
    assert Path(event.media_urls[0]).read_bytes() == b"abc"
    assert events[-1].text == "new store"


def test_listener_child_crashes_back_off_and_keep_initial_cursor(hermex, monkeypatch):
    hermex.cursor.unlink(missing_ok=True)
    (hermex.fake.state / "crashes-left").write_text("2")
    monkeypatch.setattr(hermex.module, "_BACKOFF_INITIAL", 0.06)
    hermex.fake.set_inbox(record(1, "before installation"))
    events = []

    async def collect(event):
        events.append(event.text)

    async def listen():
        hermex.adapter.handle_message = collect
        assert await hermex.adapter.connect()
        try:
            await eventually(lambda: len(hermex.fake.calls("listen")) >= 1)
            hermex.fake.set_inbox(record(2, "during backoff"))
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 2))
        finally:
            await hermex.adapter.disconnect()

    asyncio.run(listen())
    first, second, third = hermex.fake.calls("listen")
    assert [first["after"], second["after"], third["after"]] == [1, 1, 1]
    assert second["time"] - first["time"] >= 0.06
    assert third["time"] - second["time"] >= 0.12
    assert events == ["during backoff"]


def test_listener_retries_dispatch_failure_before_skipping(hermex, monkeypatch, caplog):
    hermex.cursor.unlink(missing_ok=True)
    hermex.fake.set_inbox()
    monkeypatch.setattr(hermex.module, "_BACKOFF_INITIAL", 0.02)
    seen = []

    async def collect(event):
        seen.append(event.message_id)
        if event.message_id == "msg-1":
            assert cursor_is(hermex.cursor, "store-1", 0)
            raise RuntimeError("private content")

    async def listen():
        hermex.adapter.handle_message = collect
        assert await hermex.adapter.connect()
        try:
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 0))
            hermex.fake.set_inbox(record(1, "failing event"), record(2, "next event"))
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 2))
        finally:
            await hermex.adapter.disconnect()

    asyncio.run(listen())
    assert seen == ["msg-1", "msg-1", "msg-1", "msg-2"]
    assert "Skipping seq 1 after three dispatch failures" in caplog.text
    assert "private content" not in caplog.text


def test_listener_rechecks_status_when_store_changes_before_listen_opens_it(hermex, monkeypatch):
    hermex.cursor.unlink(missing_ok=True)
    monkeypatch.setattr(hermex.module, "_BACKOFF_INITIAL", 0.02)
    hermex.fake.set_inbox(record(1, "first in new store"), store_id="store-1", latest_seq=100)
    (hermex.fake.state / "replacement-status.json").write_text(
        json.dumps({"storeId": "store-2", "latestSeq": 1, "clients": []}))
    events = []

    async def collect(event):
        events.append(event.text)

    async def listen():
        hermex.adapter.handle_message = collect
        assert await hermex.adapter.connect()
        try:
            await eventually(lambda: cursor_is(hermex.cursor, "store-2", 1))
        finally:
            await hermex.adapter.disconnect()

    asyncio.run(listen())
    assert [(call["store"], call["after"]) for call in hermex.fake.calls("listen")] == [
        ("store-1", 100), ("store-2", 0)]
    assert events == ["first in new store"]


def test_oversized_records_are_logged_and_skipped(hermex, monkeypatch, caplog):
    hermex.cursor.unlink(missing_ok=True)
    monkeypatch.setattr(hermex.module, "_LISTENER_LIMIT", 16 * 1024)
    hermex.fake.set_inbox()
    known = record(1, "private content " * 20_000)
    unknown = dict(reversed(record(2, "private content " * 20_000).items()))  # seq is not first.
    events = []

    async def collect(event):
        events.append(event.message_id)

    async def listen():
        hermex.adapter.handle_message = collect
        assert await hermex.adapter.connect()
        try:
            await eventually(lambda: hermex.fake.calls("listen"))
            hermex.fake.set_inbox(known)
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 1))
            hermex.fake.set_inbox(known, unknown, record(3, "fits"))
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 3))
        finally:
            await hermex.adapter.disconnect()

    asyncio.run(listen())
    assert events == ["msg-3"] and len(hermex.fake.calls("listen")) == 1
    assert "Skipping oversized listen record (seq 1)" in caplog.text
    assert "Skipping oversized listen record (seq unknown)" in caplog.text
    assert "private content" not in caplog.text


def test_failed_cursor_write_is_retried_without_dispatching_again(hermex, monkeypatch):
    hermex.cursor.unlink(missing_ok=True)
    hermex.fake.set_inbox()
    monkeypatch.setattr(hermex.module, "_BACKOFF_INITIAL", 0.02)
    real_write, failures, disk_full = hermex.module.atomic_json_write, [], False
    events = []

    def write(path, data, **kwargs):
        if disk_full:
            failures.append(data["seq"])
            raise OSError("disk full")
        real_write(path, data, **kwargs)

    async def collect(event):
        events.append(event.message_id)

    async def listen():
        nonlocal disk_full
        hermex.adapter.handle_message = collect
        assert await hermex.adapter.connect()
        try:
            await eventually(lambda: hermex.fake.calls("listen"))
            disk_full = True
            hermex.fake.set_inbox(record(1, "accepted once"))
            await eventually(lambda: failures.count(1) >= 3)
            os.kill(hermex.fake.calls("listen")[0]["pid"], signal.SIGKILL)  # Restart before the write succeeds.
            await eventually(lambda: len(hermex.fake.calls("listen")) == 2)
            assert cursor_is(hermex.cursor, "store-1", 0)
            disk_full = False
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 1))
        finally:
            await hermex.adapter.disconnect()

    monkeypatch.setattr(hermex.module, "atomic_json_write", write)
    asyncio.run(listen())
    assert events == ["msg-1"]
    assert [call["after"] for call in hermex.fake.calls("listen")] == [0, 1]


def test_blocked_channel_delays_neither_the_others_nor_loses_its_place(hermex, monkeypatch):
    hermex.cursor.unlink(missing_ok=True)
    hermex.fake.set_inbox()
    monkeypatch.setattr(hermex.module, "_BACKOFF_INITIAL", 0.02)
    inbox = [record(1, "blocks"), record(2, "waits"), record(3, "a", channel="garden"),
             record(4, "fails", channel="shed"), record(5, "b", channel="garden")]
    events, release = [], asyncio.Event()

    async def collect(event):
        events.append((event.source.chat_id, event.text))
        if event.text == "fails":
            raise RuntimeError
        if event.text == "blocks":
            await release.wait()

    async def listen():
        adapter = hermex.adapter
        adapter.handle_message = collect
        assert await adapter.connect()
        try:
            await eventually(lambda: hermex.fake.calls("listen"))
            hermex.fake.set_inbox(*inbox)
            await eventually(lambda: events.count(("shed", "fails")) == 3 and ("garden", "b") in events)
            assert events[0] == ("phone", "blocks") and ("phone", "waits") not in events
            assert events.index(("garden", "a")) < events.index(("garden", "b"))
            assert cursor_is(hermex.cursor, "store-1", 0)
            # A restarted listener goes on after what was read, not after the cursor.
            os.kill(hermex.fake.calls("listen")[0]["pid"], signal.SIGKILL)
            await eventually(lambda: len(hermex.fake.calls("listen")) == 2)
            assert hermex.fake.calls("listen")[-1]["after"] == 5
            await adapter.disconnect()
            assert cursor_is(hermex.cursor, "store-1", 0)

            # A new start replays everything after the cursor.
            events.clear()
            release.set()
            assert await adapter.connect()
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 5))
            assert [text for channel, text in events if channel == "phone"] == ["blocks", "waits"]
        finally:
            await adapter.disconnect()

    asyncio.run(listen())


def test_older_hermes_without_durable_hook_checkpoints_after_return(hermex, monkeypatch):
    hermex.cursor.unlink(missing_ok=True)
    hermex.fake.set_inbox()
    monkeypatch.setattr(hermex.module, "when_returned_inputs_durable", None)

    async def collect(_event):
        assert cursor_is(hermex.cursor, "store-1", 0)

    async def listen():
        hermex.adapter.handle_message = collect
        assert await hermex.adapter.connect()
        try:
            await eventually(lambda: hermex.fake.calls("listen"))
            hermex.fake.set_inbox(record(1, "hello"))
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 1))
        finally:
            await hermex.adapter.disconnect()

    asyncio.run(listen())


class BusyGateway:
    """Real runner, session authority and base handler; only the agent turn is a stand-in."""

    def __init__(self, hermex, monkeypatch):
        self.hermex, self.monkeypatch, self.executed = hermex, monkeypatch, []
        self.events = []
        self.prefix = hermex.fake.state.name  # Hermes refuses to run an id twice, and the tests share its database.

    def record(self, *args, **kwargs):
        message = record(*args, **kwargs)
        return {**message, "id": f"{self.prefix}-{message['seq']}"}

    async def start(self):
        """Hold the turn for msg-1 open, then hold photos msg-2 and msg-3 as one busy burst."""
        from gateway.config import GatewayConfig
        from gateway.run import GatewayRunner
        from gateway.session_authority import initialize_session_authority
        from gateway.session_results import execution_result

        self.hermex.cursor.unlink(missing_ok=True)
        self.running, self.finish = asyncio.Event(), asyncio.Event()

        async def turn(event, source, quick_key, run_generation):
            self.executed.append((event.text, len(event.media_urls)))
            self.events.append(event)
            await self.runner._mark_durable_active_turn(event, quick_key)  # As every real turn does.
            if event.text == "long turn":
                self.running.set()
                await self.finish.wait()
            execution_result.get()["result"] = {"final_response": "ok", "messages": []}
            return "ok"

        self.runner = GatewayRunner(GatewayConfig())
        self.monkeypatch.setattr(self.runner, "_handle_message_with_agent", turn)
        self.authority = await initialize_session_authority(self.runner, profile_id="default", instance_id="test")
        self.hermex.fake.set_inbox()
        await self.connect(self.hermex.adapter)
        await eventually(lambda: self.hermex.fake.calls("listen"))
        self.inbox = [self.record(1, "long turn")]
        self.hermex.fake.set_inbox(*self.inbox)
        await eventually(self.running.is_set)
        await eventually(lambda: cursor_is(self.hermex.cursor, "store-1", 1))
        for seq in (2, 3):
            path = self.hermex.fake.state / f"photo-{seq}"
            path.write_bytes(b"\x89PNG\r\n\x1a\n" + bytes(24) + bytes([seq]))
            self.inbox.append(self.record(seq, "", [{"name": f"{seq}.png", "mimeType": "image/png", "path": str(path)}]))
        self.hermex.fake.set_inbox(*self.inbox)
        # The reader must go on while msg-2 is held, or msg-3 could never join its burst.
        await eventually(lambda: [len(burst.absorbed) for burst in getattr(
            self.hermex.adapter, "_shared_bursts", {}).values()] == [1])
        await eventually(lambda: self.hermex.adapter._position == ("store-1", 3))
        assert cursor_is(self.hermex.cursor, "store-1", 1) and self.admitted() == [1]

    async def connect(self, adapter):
        self.runner.adapters = {adapter.platform: adapter}
        adapter.gateway_runner = self.runner
        self.runner._wire_adapter_handlers(adapter)
        adapter._busy_text_debounce_seconds = adapter._busy_text_hard_cap_seconds = 60
        assert await adapter.connect()

    def rows(self):
        from hermes_state_runtime import list_session_admissions
        return [row for session in list(self.authority.sessions) for row in list_session_admissions(
            self.authority.db, session_id=session, pending_only=False) if row["request_id"].startswith(self.prefix)]

    def admitted(self):
        return sorted(int(row["request_id"].rsplit("-", 1)[1]) for row in self.rows())

    async def settle(self):
        self.finish.set()
        await eventually(lambda: all(row["status"] == "terminal" for row in self.rows()))

    async def stop(self, adapter):
        self.finish.set()
        await self.runner._bounded_adapter_teardown(adapter, adapter.platform)


def test_normal_disconnect_replays_held_busy_burst_after_restart(hermex, monkeypatch):
    gateway = BusyGateway(hermex, monkeypatch)

    async def scenario():
        adapter = hermex.adapter
        try:
            await gateway.start()
            # Hermes drops the held burst here, before disconnect(): nothing may move the cursor past it meanwhile.
            await adapter.cancel_background_tasks()
            hermex.fake.set_inbox(*gateway.inbox, gateway.record(4, "after restart"))
            await asyncio.sleep(0.3)
            await gateway.runner._bounded_adapter_teardown(adapter, adapter.platform)
            assert cursor_is(hermex.cursor, "store-1", 1) and gateway.admitted() == [1]

            adapter = hermex.entry.adapter_factory(hermex.config.platforms[hermex.platform])
            await gateway.connect(adapter)
            await eventually(lambda: hermex.fake.calls("listen")[-1]["after"] == 1)
            await eventually(lambda: len(hermex.fake.calls("listen")) == 2)
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 4))
            await gateway.settle()
        finally:
            await gateway.stop(adapter)
            await asyncio.to_thread(gateway.authority.db.close)

    asyncio.run(scenario())
    assert sum(files for _, files in gateway.executed) == 2
    assert [text for text, _ in gateway.executed if text] == ["long turn", "after restart"]


def test_held_busy_burst_merges_and_checkpoints_once_committed(hermex, monkeypatch):
    monkeypatch.setattr(hermex.module, "_BACKOFF_INITIAL", 0.02)
    gateway = BusyGateway(hermex, monkeypatch)

    async def scenario():
        try:
            await gateway.start()
            os.kill(hermex.fake.calls("listen")[0]["pid"], signal.SIGKILL)
            await eventually(lambda: len(hermex.fake.calls("listen")) == 2)
            assert hermex.fake.calls("listen")[-1]["after"] == 3  # Not dispatched again.
            assert cursor_is(hermex.cursor, "store-1", 1)
            hermex.fake.set_inbox(*gateway.inbox, gateway.record(4, "different kind"))  # Commits the held burst.
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 4))
            assert len(gateway.admitted()) == 3
            await gateway.settle()
        finally:
            await gateway.stop(hermex.adapter)
            await asyncio.to_thread(gateway.authority.db.close)

    asyncio.run(scenario())
    assert gateway.executed == [("long turn", 0), ("", 2), ("different kind", 0)]


def test_busy_channel_does_not_block_another_one(hermex, monkeypatch):
    gateway = BusyGateway(hermex, monkeypatch)

    async def scenario():
        adapter = hermex.adapter
        try:
            await gateway.start()  # Main is in a turn and holds a burst, seq 2 and 3.
            hermex.fake.set_inbox(*gateway.inbox, gateway.record(4, "water?", channel="garden"))
            await eventually(lambda: [call["channel"] for call in hermex.fake.calls("send")] == ["garden"])
            assert not gateway.finish.is_set() and gateway.executed == [("long turn", 0), ("water?", 0)]
            assert cursor_is(hermex.cursor, "store-1", 1)  # The held burst comes first.
            event = gateway.events[-1]
            assert (event.source.chat_id, event.source.chat_name) == ("garden", "Garden")
            assert "id: garden" in event.channel_prompt and "All about the garden." in event.channel_prompt
            assert gateway.events[0].channel_prompt is None
            assert set(gateway.runner.session_store._entries) >= {
                "agent:main:hermex:dm:phone", "agent:main:hermex:dm:garden"}

            await adapter.cancel_background_tasks()
            await gateway.runner._bounded_adapter_teardown(adapter, adapter.platform)
            assert cursor_is(hermex.cursor, "store-1", 1)
            adapter = hermex.entry.adapter_factory(hermex.config.platforms[hermex.platform])
            await gateway.connect(adapter)
            hermex.fake.set_inbox(*gateway.inbox, gateway.record(4, "water?", channel="garden"),
                                  gateway.record(5, "last"))
            await eventually(lambda: cursor_is(hermex.cursor, "store-1", 5))
            await gateway.settle()
        finally:
            await gateway.stop(adapter)
            await asyncio.to_thread(gateway.authority.db.close)

    asyncio.run(scenario())
    texts = [text for text, _ in gateway.executed]
    assert texts.count("water?") == 1 and texts[-1] == "last"  # Hermes recognised the replayed message.
    assert sum(files for _, files in gateway.executed) == 2


def test_delegation_result_returns_to_the_channel_that_asked(hermex, monkeypatch):
    from tools import async_delegation
    from tools.process_registry import process_registry

    gateway = BusyGateway(hermex, monkeypatch)

    async def scenario():
        try:
            await gateway.start()
            hermex.fake.set_inbox(*gateway.inbox, gateway.record(4, "compare pumps", channel="garden"))
            await eventually(lambda: len(hermex.fake.calls("send")) == 1)
            key = "agent:main:hermex:dm:garden"
            handle = async_delegation.dispatch_async_delegation(
                goal="compare pumps", context=None, toolsets=None, role="leaf", model="m", session_key=key,
                parent_session_id=gateway.runner.session_store._entries[key].session_id,
                runner=lambda: {"status": "completed", "summary": "pump B wins"})
            assert handle["status"] == "dispatched", handle
            result = await asyncio.to_thread(process_registry.completion_queue.get, timeout=5)
            assert result["delegation_id"] == handle["delegation_id"]
            assert await gateway.runner._deliver_completion_notification("[result] pump B wins", result)
            await eventually(lambda: len(hermex.fake.calls("send")) == 2)
            assert "pump B wins" in gateway.events[-1].text
            assert gateway.events[-1].source.chat_id == "garden"
            assert [call["channel"] for call in hermex.fake.calls("send")] == ["garden", "garden"]
            await gateway.settle()
        finally:
            await gateway.stop(hermex.adapter)
            await asyncio.to_thread(gateway.authority.db.close)

    asyncio.run(scenario())


# The app's model picker sends `/model` as a channel message; Hermes' own command code answers it below.
# Hermes derives these slugs from the names; the app sends them back unchanged.
COMPLETIONS = []  # What Hermes asked the stand-in model below.
SLUGS = {"claude-bridge": "custom:claude-bridge", "Claude Code (localhost:8009)": "custom:claude-code-(localhost:8009)"}


@pytest.fixture
def providers(plugin_home):
    class Models(BaseHTTPRequestHandler):
        def do_GET(self):
            self.answer(200 if self.path.startswith("/v1/models") else 404, {"object": "list", "data": [
                {"id": "model-a", "context_length": 1_000_000}, {"id": "@model-b", "context_length": 200_000},
                {"id": "model-unknown"}]})

        def do_POST(self):
            """A model that answers everything, summaries included, with one sentence."""
            if not self.path.endswith("/chat/completions"):
                return self.answer(404, {})
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            COMPLETIONS.append(request)
            choice = {"index": 0, "finish_reason": "stop"}
            message = {"role": "assistant", "content": "SUMMARY OR ANSWER"}
            if "ASK me" in str(request["messages"][-1].get("content")) and request.get("tools"):
                call = {"name": "clarify", "arguments": json.dumps({"questions": [
                    {"question": "Which city?", "choices": ["Berlin", "Hamburg"]}, {"question": "What name?"}]})}
                message = {"role": "assistant", "content": None, "tool_calls": [
                    {"index": 0, "id": "call-1", "type": "function", "function": call}]}
                choice["finish_reason"] = "tool_calls"
            said = request["messages"][-1]
            if said["role"] == "user" and str(said["content"]).startswith("RUN [") and request.get("tools"):
                message = {"role": "assistant", "content": None, "tool_calls": [
                    {"index": n, "id": f"run-{n}", "type": "function",
                     "function": {"name": "terminal", "arguments": json.dumps({"command": command})}}
                    for n, command in enumerate(json.JSONDecoder().raw_decode(said["content"][4:])[0])]}
                choice["finish_reason"] = "tool_calls"
            usage = {"prompt_tokens": 90_000, "completion_tokens": 5, "total_tokens": 90_005}
            base = {"id": "1", "created": 1, "model": request["model"]}
            if request.get("stream"):
                self.answer(200, *({**base, "object": "chat.completion.chunk", **chunk} for chunk in (
                    {"choices": [{**choice, "delta": message}]}, {"choices": [], "usage": usage})))
            else:
                self.answer(200, {**base, "object": "chat.completion", "usage": usage,
                                  "choices": [{**choice, "message": message}]})

        def answer(self, status, *data):
            stream = len(data) > 1
            body = "".join(f"data: {json.dumps(item)}\n\n" for item in data) + "data: [DONE]\n\n" if stream \
                else json.dumps(data[0])
            self.send_response(status)
            self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body.encode())

        def log_message(self, *args):
            pass

    COMPLETIONS.clear()
    server = ThreadingHTTPServer(("127.0.0.1", 0), Models)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    path = plugin_home / "config.yaml"
    before = path.read_text()
    url = f"http://127.0.0.1:{server.server_port}/v1"
    path.write_text(yaml.safe_dump({
        **yaml.safe_load(before), "model": {"default": "model-a", "provider": "custom:claude-bridge"},
        "custom_providers": [{"name": name, "base_url": url, "api_key": "test", "model": "model-a"} for name in SLUGS],
    }))
    yield path
    path.write_text(before)
    server.shutdown()


def recorded(home):
    """The columns the bridge reads (apps/hermes-bridge/src/channel-agent.ts)."""
    with sqlite3.connect(f"file:{home}/state.db?mode=ro", uri=True) as db:
        return db.execute(
            "SELECT json_extract(entry_json, '$.model_override.model'),"
            " json_extract(entry_json, '$.model_override.provider'),"
            " json_extract(entry_json, '$.active_turn_token') IS NOT NULL"
            " FROM gateway_routing WHERE scope = ? AND session_key = 'agent:main:hermex:dm:phone'",
            (str(home / "sessions"),)).fetchone()


def test_model_command_switches_refuses_while_busy_and_follows_stop(hermex, providers, plugin_home, monkeypatch):
    gateway = BusyGateway(hermex, monkeypatch)
    replies = lambda: [call["text"] for call in hermex.fake.calls("send")]  # noqa: E731
    code = SLUGS["Claude Code (localhost:8009)"]

    async def scenario():
        async def say(*texts):
            for text in texts:
                gateway.inbox.append(gateway.record(len(gateway.inbox) + 1, text))
            hermex.fake.set_inbox(*gateway.inbox)

        try:
            await gateway.start()
            count = len(replies())
            await say(f"/model @model-b --provider {code} --session")
            await eventually(lambda: len(replies()) > count)
            assert "/stop" in replies()[-1]
            assert recorded(plugin_home) == (None, None, 1)

            await say("/stop", f"/model @model-b --provider {code} --session")
            await eventually(lambda: recorded(plugin_home)[:2] == ("@model-b", code))
            await eventually(lambda: "@model-b" in replies()[-1])
            assert yaml.safe_load(providers.read_text())["model"]["default"] == "model-a"
            gateway.finish.set()  # The stand-in turn does not notice /stop itself.
            await eventually(lambda: recorded(plugin_home)[2] == 0)

            await say(f"/model @model-b --provider {SLUGS['claude-bridge']} --global")
            await eventually(lambda: yaml.safe_load(providers.read_text())["model"]["default"] == "@model-b")
            await eventually(lambda: recorded(plugin_home)[:2] == (None, None))
            assert yaml.safe_load(providers.read_text())["model"]["provider"] == SLUGS["claude-bridge"]
        finally:
            await gateway.stop(hermex.adapter)
            await asyncio.to_thread(gateway.authority.db.close)

    asyncio.run(scenario())


# The app's context sheet sends `/compress here 3` and `/new`; Hermes' own command code answers them below.
COMPRESS = "/compress here 3"


def context(home):
    """The columns behind the app's context gauge."""
    with sqlite3.connect(f"file:{home}/state.db?mode=ro", uri=True) as db:
        return db.execute(
            "SELECT json_extract(entry_json, '$.last_prompt_tokens'), json_extract(entry_json, '$.session_id'),"
            " typeof(json_extract(entry_json, '$.active_turn_started_at'))"
            " FROM gateway_routing WHERE scope = ? AND session_key = 'agent:main:hermex:dm:phone'",
            (str(home / "sessions"),)).fetchone()


def test_context_commands_compress_and_start_fresh(hermex, providers, plugin_home, monkeypatch):
    gateway = BusyGateway(hermex, monkeypatch)
    replies = lambda: [call["text"] for call in hermex.fake.calls("send")]  # noqa: E731

    async def scenario():
        async def ask(command):
            """Hermes' answer to the command; the stand-in turns say "ok" at any time."""
            count = len(replies())
            gateway.inbox.append(gateway.record(len(gateway.inbox) + 1, command))
            hermex.fake.set_inbox(*gateway.inbox)
            new = lambda: [text for text in replies()[count:] if text != "ok"]  # noqa: E731
            await eventually(new)
            return new()[0]

        try:
            await gateway.start()
            store = gateway.runner.session_store
            _, session, started = context(plugin_home)
            assert started == "text"  # Only then can the bridge tell a new model's first turn from later ones.

            refused = await ask(COMPRESS)
            assert "/stop" in refused and "/compress" in refused and not COMPLETIONS
            await gateway.settle()
            await eventually(lambda: context(plugin_home)[2] == "null")
            assert "Not enough conversation to compress" in await ask(COMPRESS)

            turns = [f"{role} {number}" + " detail" * 400 for number in range(12) for role in ("user", "assistant")]
            store._db_for_session_id(session).append_messages_batch(
                session, [{"role": text.split()[0], "content": text} for text in turns])
            await gateway.runner.async_session_store.update_session(
                "agent:main:hermex:dm:phone", last_prompt_tokens=432_100)
            assert context(plugin_home)[0] == 432_100

            answer = await ask(COMPRESS)
            assert answer.startswith("🗜️ Compressed: 24 → "), answer
            assert len(COMPLETIONS) == 1 and "user 4" in json.dumps(COMPLETIONS[0])
            # Unknown until the next answer, not the old figure; and no gauge of zero either.
            assert context(plugin_home)[0] == 0
            kept = [message["content"] for message in store.load_transcript(context(plugin_home)[1])]
            assert kept[-6:] == turns[-6:]
            assert len(kept) < len(turns) and "SUMMARY OR ANSWER" in json.dumps(kept[:-6])

            before = context(plugin_home)[1]
            gateway.finish.clear()
            gateway.running.clear()
            gateway.inbox.append(gateway.record(len(gateway.inbox) + 1, "long turn"))
            hermex.fake.set_inbox(*gateway.inbox)
            await eventually(gateway.running.is_set)
            answer = await ask("/new")  # Hermes interrupts the running task by itself.
            assert answer.startswith("✨"), answer  # The app draws its divider at this answer.
            assert context(plugin_home) == (0, context(plugin_home)[1], "null")
            assert context(plugin_home)[1] != before and not store.load_transcript(context(plugin_home)[1])
        finally:
            await gateway.stop(hermex.adapter)
            await asyncio.to_thread(gateway.authority.db.close)

    before = providers.read_text()
    providers.write_text(before + "approvals: {destructive_slash_confirm: false}\n")
    asyncio.run(scenario())


def test_new_asks_first_where_hermes_is_configured_to(hermex, providers, monkeypatch):
    gateway = BusyGateway(hermex, monkeypatch)

    async def scenario():
        try:
            await gateway.start()
            await gateway.settle()
            hermex.fake.set_inbox(*gateway.inbox, gateway.record(4, "/new"))
            questions = lambda: [call["text"] for call in hermex.fake.calls("send") if call["text"] != "ok"]  # noqa: E731
            await eventually(questions)
            question, = questions()
            assert "/approve" in question and not question.startswith("✨")  # Hence no divider yet.
        finally:
            await gateway.stop(hermex.adapter)
            await asyncio.to_thread(gateway.authority.db.close)

    asyncio.run(scenario())


_CLI = Path(__file__).resolve().parents[3] / "apps" / "hermes-bridge" / "dist" / "cli.js"


@pytest.fixture
def real_cli(hermex, monkeypatch, tmp_path):
    if not _CLI.is_file() or shutil.which("node") is None:
        pytest.skip("Real hermex CLI is not built (run pnpm bridge:build)")
    monkeypatch.setenv("HERMEX_CLI", str(_CLI))
    monkeypatch.setenv("HERMES_BRIDGE_DATA_ROOT", str(tmp_path / "bridge"))
    return lambda *args: subprocess.run([str(_CLI), *args], capture_output=True, text=True, timeout=20)


def test_real_cli_outbound_text_and_file(hermex, real_cli, tmp_path):
    source = tmp_path / "report.txt"
    source.write_text("file body")
    result = asyncio.run(hermex.adapter.send_document("phone", str(source), caption="**Done** $(not-a-shell)"))
    assert result.success, result.error
    assert json.loads(real_cli("status").stdout)["latestSeq"] == result.raw_response["seq"] == 1
    script = """
        const { ChannelStore } = await import(process.argv[1]);
        const store = new ChannelStore(process.argv[2]);
        console.log(JSON.stringify(store.get(process.argv[3])));
        store.close();
    """
    message = json.loads(run_node(script, tmp_path / "bridge", result.message_id))
    assert (message["from"], message["sender"], message["text"]) == ("agent", "hermes", "**Done** $(not-a-shell)")
    assert [(file["name"], file["sizeBytes"]) for file in message["files"]] == [("report.txt", 9)]
    stored, = (tmp_path / "bridge" / "channel" / "files").glob("*/0")
    assert stored.read_text() == "file body"

    unknown = asyncio.run(hermex.adapter.send("garden", "hello"))
    assert not unknown.success and "Unknown channel: garden" in unknown.error
    assert real_cli("channel", "create", "Garden", "--purpose", "Plants").returncode == 0
    assert asyncio.run(hermex.adapter.send("garden", "hello")).success


def run_node(script, *args):
    return subprocess.run(
        ["node", "--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script,
         _CLI.with_name("channel-store.js").as_uri(), *map(str, args)],
        capture_output=True, text=True, timeout=20, check=True,
    ).stdout


def test_real_cli_inbound_message_with_attachment(hermex, real_cli, tmp_path):
    mismatch = real_cli("listen", "--store", "another-store", "--after", "0")
    if mismatch.returncode == 2:
        pytest.skip("Built hermex CLI does not support listen --store yet (exit 2)")
    assert (mismatch.returncode, mismatch.stdout, len(mismatch.stderr.splitlines())) == (1, "", 1)

    hermex.cursor.unlink(missing_ok=True)
    source = tmp_path / "upload"
    source.write_bytes(b"photo bytes")
    script = """
        const { ChannelStore } = await import(process.argv[1]);
        const store = new ChannelStore(process.argv[2]);
        await store.send({ id: "from-phone", from: "client", text: "see photo" },
            () => [{ path: process.argv[3], name: "photo.png", mimeType: "image/png" }]);
        store.close();
    """
    events = []

    async def collect(event):
        events.append((event, Path(event.media_urls[0]).read_bytes()))

    async def listen():
        hermex.adapter.handle_message = collect
        assert await hermex.adapter.connect()
        try:
            await eventually(hermex.cursor.exists)
            await asyncio.to_thread(run_node, script, tmp_path / "bridge", source)
            await eventually(lambda: json.loads(hermex.cursor.read_text())["seq"] == 1)
        finally:
            await hermex.adapter.disconnect()

    asyncio.run(listen())
    (event, content), = events
    assert (event.message_id, event.text, content) == ("from-phone", "see photo", b"photo bytes")
    assert event.media_filenames == ["photo.png"] and event.media_types == ["image/png"]


def test_real_chat_context_and_compression(real_cli, providers, plugin_home):
    """The bridge's own Hermes process, which serves the agents' chats, with the stand-in model."""
    import gateway

    result = subprocess.run(
        ["node", "--disable-warning=ExperimentalWarning", str(Path(__file__).with_name("chat_context.mjs")),
         str(_CLI.parent), str(Path(gateway.__file__).parents[1]), str(plugin_home), "@model-b"],
        capture_output=True, text=True, timeout=180)
    assert result.returncode == 0, result.stderr[-4000:]
    steps = json.loads(result.stdout)
    known = {"size": 1_000_000, "compressAt": 500_000, "model": "model-a", "busy": False}
    assert steps["short"]["message"].startswith("No changes from compression: 2 messages")
    for step in ("answered", "again"):  # As the stand-in model reported it.
        assert 90_000 <= steps[step]["used"] < 91_000 and "estimated" not in steps[step]
        assert steps[step] | known == steps[step]
    assert steps["compress"]["message"].startswith("Compressed: 24 → ")
    assert steps["history"] == [text for n in range(12) for text in (f"question {n} "[:11], "SUMMARY OR ")]
    # Hermes' estimate until the next answer, and nothing left of the model before.
    for step in ("compressed", "switched"):
        assert steps[step]["estimated"] and 10_000 < steps[step]["used"] < 40_000
    assert steps["switched"]["model"] == "@model-b" and steps["switched"]["size"] == 200_000
    assert steps["windows"] == [
        {"size": 1_000_000, "compressAt": 500_000},
        {"size": 200_000, "compressAt": 150_000},  # Hermes waits longer in windows below 512K.
        {},  # Not Hermes' 256K fallback, which is a guess.
    ]


def test_real_chat_questions_are_answered_by_id_and_only_once(real_cli, providers, plugin_home):
    """Hermes asks in an agent chat with a JSON-RPC request of its own; the bridge must show it and answer it."""
    import gateway

    result = subprocess.run(
        ["node", "--disable-warning=ExperimentalWarning", str(Path(__file__).with_name("chat_clarify.mjs")),
         str(_CLI.parent), str(Path(gateway.__file__).parents[1]), str(plugin_home)],
        capture_output=True, text=True, timeout=180)
    assert result.returncode == 0, result.stderr[-4000:]
    seen = json.loads(result.stdout)
    assert [(q["question"], q.get("choices")) for q in seen["questions"]] == [
        ("Which city?", ["Berlin (Recommended)", "Hamburg"]), ("What name?", None)]
    assert seen["accepted"] == [True, False, True, False] and seen["closed"] == [0, 1]
    assert seen["text"] == "SUMMARY OR ANSWER"
    answered = json.loads(next(
        m["content"] for request in COMPLETIONS for m in request["messages"] if m["role"] == "tool"))
    assert [item["user_response"] for item in answered["responses"]] == ["Berlin", "Otter"]


def test_real_chat_approvals_need_a_tap_on_exactly_that_request(real_cli, providers, plugin_home, tmp_path):
    """A real Hermes process that really deletes folders, or not. Voice is tried on every way there is."""
    import gateway

    providers.write_text(yaml.safe_dump({**yaml.safe_load(providers.read_text()),
                                         "approvals": {"mode": "manual", "timeout": 60}}))
    box = tmp_path / "box"
    box.mkdir()
    result = subprocess.run(
        ["node", "--disable-warning=ExperimentalWarning", str(Path(__file__).with_name("chat_approval.mjs")),
         str(_CLI.parent), str(Path(gateway.__file__).parents[1]), str(plugin_home), str(box), spoken("")],
        capture_output=True, text=True, timeout=240)
    assert result.returncode == 0, result.stderr[-4000:]
    seen = json.loads(result.stdout)
    assert seen["card"]["command"] == f"rm -rf {box}/a" and seen["card"]["description"]
    assert seen["card"]["choices"] == ["once", "session", "always", "deny"] and seen["card"]["secondsLeft"] == 60

    assert not any(seen["voice"]) and seen["openAfterVoice"] == "open"
    assert seen["pastBridge"] in ("open", "closed") and seen["keptAfterVoice"] == ["voice", "a", "b", "c"]

    assert seen["taps"] == [False, False, False, True, False, True, True]
    assert seen["joined"] == [True] and seen["keptWhileOpen"] == ["a", "b", "c"]
    assert seen["outcomes"] == ["once", "deny", "once"] and seen["kept"] == ["b"]
    assert seen["late"] == ["closed", "expired", False, False, False]
    assert seen["keptAtEnd"] == ["b", "stopped", "late", "voice"]


# --- Requests as cards. Hermes' own approval, confirmation and question code runs for real in the temporary home. ---

SESSION = "agent:main:hermex:dm:phone"
_STORE = """
    const { ChannelStore } = await import(process.argv[1]);
    const store = new ChannelStore(process.argv[2], "bridge");
    const input = JSON.parse(process.argv[3]);
    let result;
    if (input.answer) result = await store.answerRequest(input.phone ?? "phone-key", input.answer);
    else if (input.say) result = await store.send({ id: crypto.randomUUID(), from: "client", text: input.say });
    else result = await store.sync("phone-key", 0, 50, 0, 0);
    console.log(JSON.stringify(result));
    await store.close();
"""


class Cards:
    """The gateway's side of a request, and the bridge's side of its card."""

    def __init__(self, hermex, root):
        self.adapter, self.root, self.events, self.waits = hermex.adapter, root, [], []

    async def __aenter__(self):
        async def collect(event):
            self.events.append(event.text)

        self.adapter.handle_message = collect
        assert await self.adapter.connect()
        await eventually(lambda: self.adapter._request_support)
        return self

    async def __aexit__(self, *_):
        from tools import approval, clarify_gateway, slash_confirm
        approval.clear_session(SESSION)
        clarify_gateway.clear_session(SESSION)
        slash_confirm.clear(SESSION)
        await asyncio.gather(*self.waits)
        await self.adapter.disconnect()

    async def bridge(self, **request):
        return json.loads(await asyncio.to_thread(run_node, _STORE, self.root, json.dumps(request)))

    async def cards(self):
        return (await self.bridge()).get("requests", [])

    async def card(self, body, *states):
        deadline = time.monotonic() + 10
        while True:
            found = next((card for card in await self.cards() if card["body"] == body), None)
            if found and (not states or found["state"] in states):
                return found
            assert time.monotonic() < deadline, f"No card {body!r} in {states}: {found}"
            await asyncio.sleep(0.05)

    async def tap(self, card, *choices, **answer):
        return await self.bridge(answer={"id": card["id"], **({"choices": choices} if choices else answer)})

    async def texts(self):
        return [m["text"] for m in (await self.bridge())["messages"] if m["from"] == "agent"]

    def approval(self, command, description="shell command via -c", **flags):
        """Block a thread on Hermes' own approval queue, as a tool call does."""
        from tools.approval_gateway_wait import _await_gateway_decision
        loop = asyncio.get_running_loop()

        def notify(data):
            sent = asyncio.run_coroutine_threadsafe(self.adapter.send_exec_approval(
                chat_id="phone", command=data["command"], session_key=SESSION, description=description,
                request_id=data["request_id"], **flags), loop).result(10)
            assert sent.success, sent.error

        wait = asyncio.create_task(asyncio.to_thread(
            _await_gateway_decision, SESSION, notify, {"command": command, "pattern_keys": [command]}))
        self.waits.append(wait)
        return wait

    async def clarify(self, question, choices, multi=False, name="q1"):
        from tools import clarify_gateway
        clarify_gateway.register(name, SESSION, question, choices, multi)
        wait = asyncio.create_task(asyncio.to_thread(clarify_gateway.wait_for_response, name, 30))
        self.waits.append(wait)
        assert (await self.adapter.send_clarify("phone", question, choices, name, SESSION)).success
        return wait


@pytest.fixture
def cards(hermex, real_cli, tmp_path, monkeypatch):
    if not json.loads(real_cli("status").stdout).get("requests"):
        pytest.skip("Built hermex CLI has no requests")
    monkeypatch.setattr("tools.approval_context._get_approval_timeout", lambda: 30)
    hermex.cursor.unlink(missing_ok=True)
    return Cards(hermex, tmp_path / "bridge")


def test_two_approvals_are_answered_by_id_in_any_order_and_only_once(cards):
    async def scenario():
        async with cards:
            command = "echo '**bold** <b>x</b>' && rm -rf /tmp/a"
            first, second = cards.approval(command), cards.approval("rm -rf /tmp/b")
            one, two = await cards.card(command, "open"), await cards.card("rm -rf /tmp/b", "open")
            assert one["description"] == "shell command via -c"
            assert [choice["id"] for choice in one["choices"]] == ["once", "session", "always", "deny"]
            assert 0 < one["expiresAt"] - one["openedAt"] <= 30_000
            # A bare word does not say which one it means.
            for word in ("yes", "ja", "always"):
                await cards.bridge(say=word)
            await eventually(lambda: len(asyncio.all_tasks()) > 0)
            while sum("tap" in text.lower() or "tippe" in text for text in await cards.texts()) < 3:
                await asyncio.sleep(0.05)
            assert not first.done() and not second.done() and cards.events == []

            assert (await cards.tap(two, "once"))["accepted"]
            assert (await asyncio.wait_for(second, 5))["choice"] == "once"
            assert (await cards.card("rm -rf /tmp/b", "answered"))["answer"] == {"choices": ["once"]}
            again = await cards.tap(two, "always")  # A second, contradicting tap.
            assert not again["accepted"] and again["request"]["answer"] == {"choices": ["once"]}
            await asyncio.sleep(1)
            assert not first.done()
            assert (await cards.card(command))["state"] == "open"

            assert (await cards.tap(one, "deny"))["accepted"]
            assert (await asyncio.wait_for(first, 5))["choice"] == "deny"
            await cards.card(command, "answered")

    asyncio.run(scenario())


def test_a_choice_the_gateway_does_not_offer_is_refused(cards):
    async def scenario():
        async with cards:
            wait = cards.approval("rm x", smart_denied=True)
            card = await cards.card("rm x", "open")
            assert [choice["id"] for choice in card["choices"]] == ["once", "deny"]
            with pytest.raises(subprocess.CalledProcessError):
                await cards.tap(card, "always")
            # Even past the bridge, the adapter checks the choice again.
            await cards.adapter._answer_card({"request": card["id"], "choices": ["always"]})
            assert not wait.done()
            await cards.adapter._answer_card({"request": "another-id", "choices": ["once"]})
            assert not wait.done()

    asyncio.run(scenario())


@pytest.mark.parametrize("word, choice", [
    ("yes", "once"), (" Ja ", "once"), ("no", "deny"), ("nein", "deny"), ("always", "always")])
def test_a_typed_word_answers_the_only_open_approval(cards, word, choice):
    async def scenario():
        async with cards:
            await cards.bridge(say=word)  # Nothing is open yet, so this is an ordinary message.
            await eventually(lambda: cards.events == [word])
            wait = cards.approval("rm x")
            await cards.card("rm x", "open")
            await cards.bridge(say=f"🎙️ {word.strip()}")  # Spoken words never approve.
            await cards.bridge(say=f"{word.strip()}, but why?")
            await eventually(lambda: len(cards.events) == 3)
            assert not wait.done()
            await cards.bridge(say=word)
            assert (await asyncio.wait_for(wait, 5))["choice"] == choice
            card = await cards.card("rm x", "answered")
            assert card["answer"] == {"choices": [choice]} and len(cards.events) == 3

    asyncio.run(scenario())


def spoken(text):
    return f"🎙️ {text}"  # SPOKEN_MARK in apps/hermes-chat/src/lib/talk.ts.


@pytest.mark.parametrize("language", ["en", "de"])
def test_no_spoken_word_matches_the_words_the_gateway_takes_as_approval(cards, monkeypatch, language):
    """Hermes' own matching, past the plugin: a marked word approves and confirms nothing in either language."""
    from agent.i18n import reset_language_cache
    from gateway.config import GatewayConfig
    from gateway.platforms.base import MessageEvent
    from gateway.run import GatewayRunner
    from tools import slash_confirm
    from tools.approval import list_gateway_approvals

    ran = []

    async def handler(choice):
        ran.append(choice)

    async def scenario():
        async with cards:
            runner = GatewayRunner(GatewayConfig())
            monkeypatch.setattr(runner, "_delivery_adapter_for", lambda source: None)
            event = lambda text: MessageEvent(  # noqa: E731
                text=text, source=cards.adapter._phone_source("phone"), allow_gateway_control=True)
            wait = cards.approval("rm x")
            await cards.card("rm x", "open")
            words = {*runner._plaintext_approval_words(), *runner._slash_confirm_text_choices(),
                     "ja", "yes.", "Yes", "/approve", "/approve always", "/always", "/yes"}
            assert {"yes", "ok", "always"} <= words
            for word in words:
                assert not await runner._route_plaintext_approval_while_busy(event(spoken(word)), SESSION), word
                assert event(spoken(word)).get_command() is None, word
            assert len(list_gateway_approvals(SESSION)) == 1 and not wait.done()
            # The same code does take the bare word, so the test above means something.
            took = await runner._route_plaintext_approval_while_busy(event("no"), SESSION)
            assert took and (await asyncio.wait_for(wait, 5))["choice"] == "deny"

            slash_confirm.register(SESSION, "1", "reload-mcp", handler)
            for word in words:
                assert await runner._hm_slash_confirm_reply(event(spoken(word)), SESSION) is None, word
            assert ran == [] and slash_confirm.get_pending(SESSION)
            await runner._hm_slash_confirm_reply(event("cancel"), SESSION)
            assert ran == ["cancel"]

    monkeypatch.setenv("HERMES_LANGUAGE", language)
    reset_language_cache()
    asyncio.run(scenario())


def test_the_mark_does_not_protect_a_question_so_the_app_must_hold_messages(cards):
    """Any text answers an open question without choices. Talk therefore never sends while a request is open."""
    from tools.clarify_gateway import get_pending, resolve_text_response_for_session

    async def scenario():
        async with cards:
            wait = await cards.clarify("Which?", ["Yes", "No"])
            assert not resolve_text_response_for_session(SESSION, spoken("yes")) and get_pending("q1")
            await cards.tap(await cards.card("Which?", "open"), "1")
            assert await wait == "No"
            wait = await cards.clarify("Name?", None, name="q2")
            assert resolve_text_response_for_session(SESSION, spoken("something else")) and await wait

    asyncio.run(scenario())


def test_each_card_counts_down_what_hermes_really_waits(hermex, real_cli, plugin_home, tmp_path):
    """An approval follows approvals.timeout, a question agent.clarify_timeout; a confirmation is fixed at 300 s."""
    from tools import slash_confirm

    path = plugin_home / "config.yaml"
    before = path.read_text()
    hermex.cursor.unlink(missing_ok=True)

    async def scenario():
        async with Cards(hermex, tmp_path / "bridge") as cards:
            async def seconds(body):
                card = await cards.card(body, "open")
                return round((card["expiresAt"] - card["openedAt"]) / 1000, -1)

            found = []
            for number, (approval, question) in enumerate([(300, 600), (120, 900)]):
                path.write_text(yaml.safe_dump({**yaml.safe_load(before), "approvals": {"timeout": approval},
                                                "agent": {"clarify_timeout": question}}))
                cards.approval(f"rm {number}")
                await cards.clarify(f"Which {number}?", None, name=f"t{number}")
                slash_confirm.register(SESSION, f"c{number}", "reload-mcp", None)
                await cards.adapter.send_slash_confirm("phone", "/reload-mcp", f"Sure {number}?", SESSION, f"c{number}")
                found.append([await seconds(body) for body in (f"rm {number}", f"Which {number}?", f"Sure {number}?")])
            assert found == [[300, 600, 300], [120, 900, 300]]

    try:
        asyncio.run(scenario())
    finally:
        path.write_text(before)


def test_a_word_written_before_the_request_does_not_answer_it(cards):
    async def scenario():
        async with cards:
            wait = cards.approval("rm x")
            await cards.card("rm x", "open")
            old = {**record(1, "yes"), "at": (time.time() - 60) * 1000}
            await cards.adapter._dispatch(old)
            assert not wait.done() and cards.events == []

    asyncio.run(scenario())


def test_typed_commands_timeouts_and_withdrawals_close_the_card(cards, monkeypatch):
    from tools.approval import clear_session, resolve_gateway_approval

    async def scenario():
        async with cards:
            cards.approval("typed elsewhere")
            await cards.card("typed elsewhere", "open")
            resolve_gateway_approval(SESSION, "session")  # What /approve session does.
            assert (await cards.card("typed elsewhere", "answered"))["answer"] == {"choices": ["session"]}
            cards.approval("stopped")
            stopped = await cards.card("stopped", "open")
            clear_session(SESSION)  # What /new does.
            assert "answer" not in await cards.card("stopped", "closed")
            assert not (await cards.tap(stopped, "once"))["accepted"]
            monkeypatch.setattr("tools.approval_context._get_approval_timeout", lambda: 2)
            wait = cards.approval("too late")
            late = await cards.card("too late", "expired")
            assert (await wait)["choice"] is None
            assert not (await cards.tap(late, "once"))["accepted"]

    asyncio.run(scenario())


def test_an_unauthorised_sender_cannot_approve_by_tap_or_word(cards):
    class Runner:
        _is_user_authorized = staticmethod(lambda source: False)
        _check_slash_access = staticmethod(lambda source, command: None)

    async def scenario():
        async with cards:
            wait = cards.approval("rm x")
            card = await cards.card("rm x", "open")
            cards.adapter.gateway_runner = Runner()
            await cards.bridge(say="yes")
            await eventually(lambda: cards.events == ["yes"])  # Hermes itself refuses it.
            await cards.tap(card, "once")
            await cards.card("rm x", "closed")
            assert not wait.done()
            cards.adapter.gateway_runner = None

    asyncio.run(scenario())


def test_questions_take_a_choice_several_choices_or_own_words(cards):
    async def scenario():
        async with cards:
            wait = await cards.clarify("Which?", ["Staging", "Production"])
            card = await cards.card("Which?", "open")
            assert card["freeText"] and not card.get("multiple")
            await cards.tap(card, "1")
            assert await wait == "Production"
            wait = await cards.clarify("Both?", ["A", "B", "C"], multi=True, name="q2")
            await cards.tap(await cards.card("Both?", "open"), "0", "2")
            assert json.loads(await wait) == ["A", "C"]
            wait = await cards.clarify("Name?", None, name="q3")
            await cards.tap(await cards.card("Name?", "open"), text="Otter")
            assert await wait == "Otter"
            assert (await cards.card("Name?", "answered"))["answer"] == {"text": "Otter"}
            wait = await cards.clarify("Push?", ["Yes", "No"], name="q4")
            await cards.card("Push?", "open")
            await cards.bridge(say="ja")
            assert await wait == "Yes"
            wait = await cards.clarify("Typed?", ["A", "B"], name="q5")
            await cards.card("Typed?", "open")
            from tools.clarify_gateway import resolve_text_response_for_session
            assert resolve_text_response_for_session(SESSION, "2")
            assert (await cards.card("Typed?", "answered"))["answer"] == {"choices": ["1"]}

    asyncio.run(scenario())


def test_confirmations_run_once_and_a_newer_one_replaces_the_card(cards):
    from tools import slash_confirm
    ran = []

    async def ask(confirm_id, text):
        async def handler(choice):
            ran.append((confirm_id, choice))
            return f"done {confirm_id}"

        slash_confirm.register(SESSION, confirm_id, "reload-mcp", handler)
        assert (await cards.adapter.send_slash_confirm("phone", "/reload-mcp", text, SESSION, confirm_id)).success

    async def scenario():
        async with cards:
            await ask("1", "Reload?")
            old = await cards.card("Reload?", "open")
            await ask("2", "Really?")
            new = await cards.card("Really?", "open")
            await cards.card("Reload?", "answered", "closed")
            assert not (await cards.tap(old, "once"))["accepted"] and ran == []
            assert (await cards.tap(new, "once"))["accepted"]
            await cards.card("Really?", "answered")
            await eventually(lambda: ran == [("2", "once")])
            while "done 2" not in await cards.texts():
                await asyncio.sleep(0.05)
            await ask("3", "Nein?")
            await cards.card("Nein?", "open")
            await cards.bridge(say="nein")
            await cards.card("Nein?", "answered")
            await eventually(lambda: ran[-1] == ("3", "cancel"))

    asyncio.run(scenario())


def test_a_gateway_restart_closes_cards_nobody_waits_for(cards, hermex):
    async def scenario():
        async with cards:
            cards.approval("before the restart")
            card = await cards.card("before the restart", "open")
            await cards.adapter.disconnect()
            assert (await cards.tap(card, "once"))["accepted"]  # The bridge cannot know that the gateway is gone.
            fresh = hermex.entry.adapter_factory(hermex.config.platforms[hermex.platform])
            fresh.handle_message = cards.adapter.handle_message
            assert await fresh.connect()
            try:
                await cards.card("before the restart", "closed")
                assert cards.events == []
            finally:
                await fresh.disconnect()
            from tools.approval import has_blocking_approval
            assert has_blocking_approval(SESSION)  # The replayed answer approved nothing.

    asyncio.run(scenario())


def test_without_support_in_the_cli_or_for_a_huge_command_hermes_uses_its_text(hermex, cards):
    from tools.approval import resolve_gateway_approval  # noqa: F401  (the version check needs it)

    assert type(hermex.adapter).supports_exec_approval_buttons()

    async def scenario():
        send = lambda command, **ids: hermex.adapter.send_exec_approval(  # noqa: E731
            chat_id="phone", command=command, session_key=SESSION, description="why", **ids)
        assert not (await send("rm x", request_id="r")).success  # Not connected, so nothing is known about the CLI.
        async with cards:
            assert not (await send("rm x")).success  # Hermes gave no id to answer.
            assert not (await send("x" * 40_000, request_id="r")).success  # A card must show all of it.
            assert await cards.cards() == [] and await cards.texts() == []

    asyncio.run(scenario())
