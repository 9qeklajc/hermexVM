import asyncio
import importlib
import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest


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


def record(seq, text, files=None):
    return {"seq": seq, "id": f"msg-{seq}", "from": "display name", "text": text, "files": files or [],
            "at": 1_700_000_000_012}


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
        assert [call["after"] for call in hermex.fake.calls("listen")] == [3, 6, 0]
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
