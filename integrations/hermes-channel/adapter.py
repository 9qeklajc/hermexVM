"""Hermes messaging adapter backed by the local hermex channel CLI."""

import asyncio
import json
import logging
import mimetypes
import os
import random
import shutil
import tempfile
import time
from contextlib import suppress
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from gateway.config import Platform, PlatformConfig
from gateway.platforms._shared import get_scoped_secret, seed_extra_from_env
from gateway.platforms.base import (
    BasePlatformAdapter, SendResult, cache_image_from_url, get_document_cache_dir,
)
from gateway.platforms.event import MessageEvent, MessageType, clean_attachment_filename
from gateway.platforms.send_targets import StandaloneSendPolicy, parse_nonempty
from hermes_constants import get_hermes_home
from utils import atomic_json_write

logger = logging.getLogger(__name__)

_CHAT_ID = "phone"
_CLI_TIMEOUT = 30.0
_LISTENER_LIMIT = 4 * 1024 * 1024  # JSON escaping can expand a 300 KiB text payload.
_BACKOFF_INITIAL = 1.0
_BACKOFF_MAX = 60.0


class HermexCLIError(RuntimeError):
    pass


def _cli_command() -> str:
    return get_scoped_secret("HERMEX_CLI", "").strip() or "hermex"


def _check_requirements() -> bool:
    return shutil.which(_cli_command()) is not None


async def _spawn(command: str, *args: str, **kwargs) -> asyncio.subprocess.Process:
    try:
        return await asyncio.create_subprocess_exec(command, *args, **kwargs)
    except (OSError, ValueError) as exc:
        raise HermexCLIError(f"Could not start hermex {args[0]} (check PATH or HERMEX_CLI): {exc}") from exc


async def _cli_json(command: str, *args: str, stdin: bytes | None = None) -> dict:
    process = await _spawn(
        command, *args, stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    result = asyncio.create_task(process.communicate(stdin))
    try:
        stdout, stderr = await asyncio.wait_for(asyncio.shield(result), timeout=_CLI_TIMEOUT)
    except (TimeoutError, asyncio.CancelledError):
        with suppress(ProcessLookupError):
            process.kill()
        await result
        raise
    if process.returncode:
        detail = stderr.decode(errors="replace").strip()[:500]
        raise HermexCLIError(f"hermex {args[0]} exited {process.returncode}" + (f": {detail}" if detail else ""))
    try:
        payload = json.loads(stdout)
    except ValueError as exc:
        raise HermexCLIError(f"hermex {args[0]} returned invalid JSON") from exc
    if not isinstance(payload, dict):
        raise HermexCLIError(f"hermex {args[0]} did not return a JSON object")
    return payload


def _is_seq(value: object) -> bool:
    return type(value) is int and value >= 0


async def _send_cli(text: str, paths: list[str], *, sender: str = "hermes") -> dict:
    command = _cli_command()
    args = ["send", "-"]
    for path in paths:
        args.extend(("--file", os.path.abspath(path)))
    if sender:
        args.extend(("--from", sender))
    args.extend(("--id", str(uuid4())))
    stdin = text.encode("utf-8")
    for attempt in range(2):
        try:
            receipt = await _cli_json(command, *args, stdin=stdin)
            break
        except TimeoutError as exc:
            if attempt:
                raise HermexCLIError(f"hermex send timed out twice ({_CLI_TIMEOUT:g}s per attempt)") from exc
    if not isinstance(receipt.get("id"), str) or not receipt["id"] or not _is_seq(receipt.get("seq")):
        raise HermexCLIError("hermex send returned an invalid id or seq")
    return receipt


def _cache_attachment(attachment: dict) -> tuple[str, str, str]:
    path = Path(attachment["path"])
    if not path.is_absolute() or path.is_symlink() or not path.is_file():
        raise ValueError("hermex listen attachment is not an absolute local file")
    name = clean_attachment_filename(attachment["name"])
    mime = attachment.get("mimeType") or mimetypes.guess_type(name)[0] or "application/octet-stream"
    suffix = Path(name).suffix[:16] or mimetypes.guess_extension(mime) or ""
    # The channel store names files by index; use the Hermes cache for agent/Docker access and keep the extension.
    fd, cached = tempfile.mkstemp(prefix="hermex_", suffix=suffix, dir=get_document_cache_dir())
    try:
        with os.fdopen(fd, "wb") as target, path.open("rb") as source:
            shutil.copyfileobj(source, target)
    except BaseException:
        Path(cached).unlink(missing_ok=True)
        raise
    return cached, mime, name


class HermexAdapter(BasePlatformAdapter):
    serial_receive_loop = True

    def __init__(self, config: PlatformConfig):
        super().__init__(config=config, platform=Platform("hermex"))
        self._cursor_path = get_hermes_home() / "plugin-data" / "hermes-channel" / "cursor.json"
        self._chat_id = config.home_channel.chat_id if config.home_channel else _CHAT_ID
        self._listener: asyncio.Task | None = None
        self._failed_record: tuple[str, int] | None = None
        self._dispatch_failures = 0

    @property
    def authorization_is_upstream(self) -> bool:
        # The local listener only reads phone messages admitted by the bridge's authenticated npub allowlist.
        return True

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        if self._listener is not None:
            return True
        if not _check_requirements():
            logger.error("[hermex] Could not find hermex; check PATH or HERMEX_CLI")
            return False
        self._mark_connected()
        self._listener = asyncio.create_task(self._supervise_listener(_cli_command()))
        return True

    async def disconnect(self) -> None:
        self._mark_disconnected()
        if self._listener is not None:
            self._listener.cancel()
            with suppress(asyncio.CancelledError):
                await self._listener
            self._listener = None

    def _save_cursor(self, store_id: str, seq: int) -> None:
        atomic_json_write(self._cursor_path, {"storeId": store_id, "seq": seq}, mode=0o600, fsync_dir=True)

    async def _resume_cursor(self, command: str) -> tuple[str, int]:
        status = await _cli_json(command, "status")
        store_id, latest = status.get("storeId"), status.get("latestSeq")
        if not isinstance(store_id, str) or not store_id or not _is_seq(latest):
            raise HermexCLIError("hermex status returned an invalid storeId or latestSeq")
        try:
            cursor = json.loads(self._cursor_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            self._save_cursor(store_id, latest)
            return store_id, latest
        if not isinstance(cursor, dict) or not isinstance(cursor.get("storeId"), str) or not _is_seq(cursor.get("seq")):
            raise ValueError("invalid hermex listener cursor")
        if cursor["storeId"] != store_id:
            self._save_cursor(store_id, 0)
            return store_id, 0
        return store_id, cursor["seq"]

    async def _supervise_listener(self, command: str) -> None:
        delay = _BACKOFF_INITIAL
        while self._running:
            started = time.monotonic()
            try:
                store_id, seq = await self._resume_cursor(command)
                await self._listen(command, store_id, seq)
            except (HermexCLIError, OSError, ValueError, KeyError, TypeError, TimeoutError) as exc:
                logger.warning("[hermex] listener stopped: %s", exc)
            if time.monotonic() - started >= _BACKOFF_MAX:
                delay = _BACKOFF_INITIAL
            await asyncio.sleep(delay + random.uniform(0, delay / 4))
            delay = min(delay * 2, _BACKOFF_MAX)

    async def _listen(self, command: str, store_id: str, seq: int) -> None:
        process = await _spawn(
            command, "listen", "--after", str(seq), stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=_LISTENER_LIMIT,
        )
        try:
            while line := await process.stdout.readline():
                if not line.endswith(b"\n"):
                    raise HermexCLIError("hermex listen ended with a partial JSON line")
                record = json.loads(line)
                next_seq = record["seq"]
                if not _is_seq(next_seq):
                    raise HermexCLIError("hermex listen returned an invalid seq")
                if next_seq <= seq:
                    continue
                await self._dispatch_or_retry(record, store_id, next_seq)
                self._save_cursor(store_id, next_seq)
                seq = next_seq
            raise HermexCLIError(f"hermex listen ended (exit {await process.wait()})")
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.terminate()
                drain = asyncio.create_task(process.communicate())
                try:
                    await asyncio.wait_for(asyncio.shield(drain), timeout=2.0)
                except TimeoutError:
                    with suppress(ProcessLookupError):
                        process.kill()
                    await drain

    async def _dispatch_or_retry(self, record: dict, store_id: str, seq: int) -> None:
        key = (store_id, seq)
        try:
            await self._dispatch(record)
        except Exception as exc:
            if key != self._failed_record:
                self._failed_record = key
                self._dispatch_failures = 0
            self._dispatch_failures += 1
            if self._dispatch_failures < 3:
                raise HermexCLIError(f"dispatch failed for seq {seq} ({type(exc).__name__}); retrying") from None
            logger.error("[hermex] Skipping seq %d after three dispatch failures (%s)", seq, type(exc).__name__)
        self._failed_record = None
        self._dispatch_failures = 0

    async def _dispatch(self, record: dict) -> None:
        message_id, text = record["id"], record["text"]
        timestamp = datetime.fromtimestamp(record["at"] / 1000, tz=timezone.utc)
        source = self.build_source(
            chat_id=self._chat_id, chat_name="Hermex Phone", chat_type="dm",
            user_id=_CHAT_ID, user_name="Phone", message_id=message_id,
        )
        media = []
        if record["files"]:
            media = await asyncio.to_thread(lambda: [_cache_attachment(item) for item in record["files"]])
        media_urls = [path for path, _, _ in media]
        media_types = [mime for _, mime, _ in media]
        media_filenames = [name for _, _, name in media]
        message_type = MessageType.TEXT
        if media_types:
            message_type = {"image": MessageType.PHOTO, "video": MessageType.VIDEO, "audio": MessageType.AUDIO}.get(
                media_types[0].split("/", 1)[0], MessageType.DOCUMENT,
            )
        await self.handle_message(MessageEvent(
            text=text, message_type=message_type, source=source, message_id=message_id,
            raw_message=record, timestamp=timestamp, media_urls=media_urls, media_types=media_types,
            media_filenames=media_filenames, media_text_inlined=[False] * len(media),
        ))

    async def _send(self, text: str, paths: list[str]) -> SendResult:
        try:
            receipt = await _send_cli(text, paths)
        except HermexCLIError as exc:
            return SendResult(success=False, error=str(exc))
        return SendResult(success=True, message_id=receipt["id"], raw_response=receipt)

    async def send(self, chat_id, content, reply_to=None, metadata=None) -> SendResult:
        return await self._send(content, [])

    async def send_document(self, chat_id, file_path, caption=None, file_name=None, reply_to=None, metadata=None,
                            **kwargs) -> SendResult:
        return await self._send(caption or "", [file_path])

    async def send_image_file(self, chat_id, image_path, caption=None, reply_to=None, metadata=None,
                              **kwargs) -> SendResult:
        return await self._send(caption or "", [image_path])

    async def send_video(self, chat_id, video_path, caption=None, reply_to=None, metadata=None, **kwargs) -> SendResult:
        return await self._send(caption or "", [video_path])

    async def send_voice(self, chat_id, audio_path, caption=None, reply_to=None, metadata=None, **kwargs) -> SendResult:
        return await self._send(caption or "", [audio_path])

    async def send_image(self, chat_id, image_url, caption=None, reply_to=None, metadata=None) -> SendResult:
        try:
            ext = Path(urlsplit(image_url).path).suffix.lower()
            if ext not in {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif"}:
                ext = ".jpg"
            path = await cache_image_from_url(image_url, ext=ext)
        except Exception as exc:
            return SendResult(success=False, error=f"Could not download image for hermex: {exc}")
        return await self._send(caption or "", [path])

    async def send_animation(self, chat_id, animation_url, caption=None, reply_to=None, metadata=None) -> SendResult:
        return await self.send_image(chat_id, animation_url, caption=caption, reply_to=reply_to, metadata=metadata)

    async def get_chat_info(self, chat_id: str) -> dict:
        return {"name": "Hermex Phone", "type": "dm", "chat_id": chat_id}


async def _standalone_send(pconfig, chat_id, message, *, thread_id=None,
                           media_files: list[tuple[str, bool]] | None = None, force_document=False) -> dict:
    try:
        receipt = await _send_cli(message, [path for path, _ in media_files or []])
    except HermexCLIError as exc:
        return {"error": str(exc)}
    return {"success": True, "platform": "hermex", "chat_id": chat_id, "message_id": receipt["id"],
            **({"media_delivered": True} if media_files else {})}


def _home_channel() -> dict:
    return seed_extra_from_env((), home_env="HERMEX_HOME_CHANNEL", home_default=_CHAT_ID)


def register(ctx) -> None:
    ctx.register_platform(
        name="hermex", label="Hermex", adapter_factory=HermexAdapter, check_fn=_check_requirements,
        install_hint="Install the hermex CLI or set HERMEX_CLI to its executable.",
        env_enablement_fn=_home_channel, cron_deliver_env_var="HERMEX_HOME_CHANNEL",
        standalone_sender_fn=_standalone_send, standalone_send=StandaloneSendPolicy(media=True),
        target_ref_syntax_fn=parse_nonempty,
        platform_hint="You can send Markdown and attach any file up to 256 MiB per file.",
    )
