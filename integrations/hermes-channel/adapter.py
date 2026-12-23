"""Hermes messaging adapter backed by the local hermex channel CLI."""

import asyncio
import json
import logging
import mimetypes
import os
import random
import re
import shlex
import shutil
import tempfile
import time
from collections import defaultdict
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

try:
    from gateway.session_ingress_burst import when_returned_inputs_durable
except ImportError:  # Older Hermes versions do not track returned-but-uncommitted inputs.
    when_returned_inputs_durable = None

from . import cards

logger = logging.getLogger(__name__)

_MAIN_CHANNEL = "phone"  # Hermes chat id = channel id, so each channel is its own conversation.
_CLI_TIMEOUT = 30.0
_LISTENER_LIMIT = 4 * 1024 * 1024  # JSON escaping can expand a 300 KiB text payload.
_RECORD_SEQ_PREFIX = re.compile(rb'^\s*\{\s*"seq"\s*:\s*([0-9]{1,16})\s*[,}]')
_BACKOFF_INITIAL = 1.0
_BACKOFF_MAX = 60.0
_REQUEST_POLL = 0.5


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


async def _discard_overlong_line(reader: asyncio.StreamReader, consumed: int) -> int | None:
    # readuntil() leaves the buffer intact. The CLI puts seq first, so keep only a small prefix.
    prefix = await reader.readexactly(min(consumed, 128))
    consumed -= len(prefix)
    while True:
        while consumed:
            discard = min(consumed, 64 * 1024)
            await reader.readexactly(discard)
            consumed -= discard
        try:
            await reader.readuntil(b"\n")
        except asyncio.LimitOverrunError as exc:
            consumed = exc.consumed
        else:
            match = _RECORD_SEQ_PREFIX.match(prefix)
            return int(match[1]) if match else None


async def _send_cli(channel: str, text: str, paths: list[str], *, sender: str = "hermes") -> dict:
    command = _cli_command()
    args = ["send", "-"]
    if channel != _MAIN_CHANNEL:  # The default, which a CLI from before channels also understands.
        args.append(f"--channel={channel}")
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
        self._channel_names = {_MAIN_CHANNEL: "Main"}
        self._listener: asyncio.Task | None = None
        # One reader and one cursor serve every channel. Messages are handed over in order within a channel and
        # independently between channels, so the position is the last seq before which nothing is outstanding.
        self._read: tuple[str, int] | None = None
        self._outstanding: set[int] = set()
        self._handovers: set[asyncio.Task] = set()
        self._channel_locks: defaultdict[str, asyncio.Lock] = defaultdict(asyncio.Lock)  # Waiters are served in order.
        self._position: tuple[str, int] | None = None  # Handed to Hermes; the saved cursor may lag behind.
        self._unsaved_cursor: tuple[str, int] | None = None
        self._cursor_retry: asyncio.Task | None = None
        # Requests Hermes waits for, by the id on their card. They live as long as this adapter: the next one has
        # another owner id, and the CLI then closes the cards nobody waits for any more.
        self._requests: dict[str, cards.Request] = {}
        self._request_owner = str(uuid4())
        self._request_support = False  # Whether the installed CLI knows requests.
        self._request_watch: asyncio.Task | None = None
        self._request_tasks: set[asyncio.Task] = set()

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
        self._watch_requests()
        return True

    async def _stop_listener(self) -> None:
        # The listener first, as it starts the others.
        for tasks in ({self._listener}, self._handovers, {self._cursor_retry}, self._request_tasks, {self._request_watch}):
            if tasks := {task for task in tasks if task is not None}:
                for task in tasks:
                    task.cancel()
                await asyncio.wait(tasks)  # Never raises a task's own failure into Hermes's teardown.
        self._listener = self._cursor_retry = self._request_watch = None

    async def cancel_background_tasks(self) -> None:
        # Hermes calls this before disconnect() and it drops held inputs, so stop reading (and checkpointing) first.
        await self._stop_listener()
        await super().cancel_background_tasks()

    async def disconnect(self) -> None:
        self._mark_disconnected()
        await self._stop_listener()
        if self._unsaved_cursor is not None:
            self._write_cursor()
        self._read = self._position = self._unsaved_cursor = None  # A reconnect resumes from the saved cursor.

    def _write_cursor(self) -> bool:
        store_id, seq = self._unsaved_cursor
        try:
            atomic_json_write(self._cursor_path, {"storeId": store_id, "seq": seq}, mode=0o600, fsync_dir=True)
        except OSError as exc:
            logger.warning("[hermex] Could not save cursor at seq %d (%s)", seq, type(exc).__name__)
            return False
        self._unsaved_cursor = None
        return True

    async def _retry_cursor_write(self) -> None:
        delay = _BACKOFF_INITIAL
        while self._unsaved_cursor is not None:
            await asyncio.sleep(delay + random.uniform(0, delay / 4))
            if self._unsaved_cursor is not None:
                self._write_cursor()
            delay = min(delay * 2, _BACKOFF_MAX)

    def _save_cursor(self, store_id: str, seq: int) -> None:
        """Save the cursor, retrying only the write in the background if it fails."""
        if self._position is None or self._position[0] != store_id:
            return  # Deferred by Hermes until after a disconnect or store change.
        self._unsaved_cursor = (store_id, seq)
        if not self._write_cursor() and (self._cursor_retry is None or self._cursor_retry.done()):
            self._cursor_retry = asyncio.create_task(self._retry_cursor_write())

    async def _checkpoint(self, store_id: str, seq: int) -> None:
        self._position = (store_id, seq)

        async def persist() -> None:
            self._save_cursor(store_id, seq)

        if when_returned_inputs_durable is None:
            await persist()
        else:
            # Hermes may run this later; keep reading so a held busy-session burst can still merge.
            await when_returned_inputs_durable(self, persist)

    async def _resume_cursor(self, command: str) -> tuple[str, int]:
        status = await _cli_json(command, "status")
        store_id, latest = status.get("storeId"), status.get("latestSeq")
        if not isinstance(store_id, str) or not store_id or not _is_seq(latest):
            raise HermexCLIError("hermex status returned an invalid storeId or latestSeq")
        self._request_support = status.get("requests") is True
        if self._read is not None and self._read[0] == store_id:
            return self._read
        try:
            cursor = json.loads(self._cursor_path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            cursor = None
        else:
            if (not isinstance(cursor, dict) or not isinstance(cursor.get("storeId"), str)
                    or not _is_seq(cursor.get("seq"))):
                raise ValueError("invalid hermex listener cursor")
        if cursor is not None and cursor["storeId"] == store_id:
            self._position = (store_id, cursor["seq"])
        else:
            first_run = cursor is None and self._position is None
            self._position = (store_id, latest if first_run else 0)
            self._save_cursor(*self._position)
        self._read, self._outstanding = self._position, set()
        return self._read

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
        requests = ("--requests", self._request_owner) if self._request_support else ()
        process = await _spawn(
            command, "listen", "--store", store_id, "--after", str(seq), *requests, stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, limit=_LISTENER_LIMIT,
        )
        try:
            while True:
                try:
                    line = await process.stdout.readuntil(b"\n")
                except asyncio.LimitOverrunError as exc:
                    next_seq = await _discard_overlong_line(process.stdout, exc.consumed)
                    logger.warning("[hermex] Skipping oversized listen record (seq %s)",
                                   next_seq if next_seq is not None else "unknown")
                    if next_seq is None or next_seq <= seq:
                        continue
                    self._read = (store_id, next_seq)
                    await self._advance(store_id, self._outstanding)
                else:
                    record = json.loads(line)
                    if "request" in record:  # An answer from a card; it is no message and has no seq.
                        self._in_background(self._answer_card(record))
                        continue
                    next_seq = record["seq"]
                    if not _is_seq(next_seq):
                        raise HermexCLIError("hermex listen returned an invalid seq")
                    if next_seq <= seq:
                        continue
                    self._read = (store_id, next_seq)
                    self._hand_over(record, next_seq)
                seq = next_seq
        except asyncio.IncompleteReadError as exc:
            if exc.partial:
                raise HermexCLIError("hermex listen ended with a partial JSON line") from None
            raise HermexCLIError(f"hermex listen ended (exit {await process.wait()})") from None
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

    def _hand_over(self, record: dict, seq: int) -> None:
        """Give Hermes the message without waiting: a channel that is slow to take one must not hold up the others."""
        self._outstanding.add(seq)
        task = asyncio.create_task(self._dispatch_in_order(record, seq, self._read[0], self._outstanding))
        self._handovers.add(task)
        task.add_done_callback(self._handovers.discard)

    async def _dispatch_in_order(self, record: dict, seq: int, store_id: str, outstanding: set[int]) -> None:
        async with self._channel_locks[record.get("channel") or _MAIN_CHANNEL]:
            await self._dispatch_or_skip(record, seq)
        outstanding.discard(seq)
        await self._advance(store_id, outstanding)

    async def _dispatch_or_skip(self, record: dict, seq: int) -> None:
        delay = _BACKOFF_INITIAL
        for attempt in range(3):
            try:
                return await self._dispatch(record)
            except Exception as exc:
                if attempt == 2:
                    logger.error("[hermex] Skipping seq %d after three dispatch failures (%s)", seq, type(exc).__name__)
                    return
                logger.warning("[hermex] Dispatch failed for seq %d (%s); retrying", seq, type(exc).__name__)
            await asyncio.sleep(delay + random.uniform(0, delay / 4))
            delay *= 2

    async def _advance(self, store_id: str, outstanding: set[int]) -> None:
        if outstanding is not self._outstanding or self._position is None:
            return  # The store changed or the adapter disconnected.
        seq = min(outstanding) - 1 if outstanding else self._read[1]
        if seq > self._position[1]:
            await self._checkpoint(store_id, seq)

    async def _dispatch(self, record: dict) -> None:
        message_id, text = record["id"], record["text"]
        if not record["files"] and await self._answer_typed(record):
            return
        timestamp = datetime.fromtimestamp(record["at"] / 1000, tz=timezone.utc)
        channel = record.get("channel") or _MAIN_CHANNEL
        name, prompt = record.get("channelName"), None
        if name:
            self._channel_names[channel] = name
            prompt = f'This conversation is the Hermex channel "{name}" (id: {channel}).'
            if purpose := record.get("channelPurpose"):
                prompt += f" Its purpose: {purpose}"
        source = self._phone_source(channel, message_id)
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
            channel_prompt=prompt, media_filenames=media_filenames, media_text_inlined=[False] * len(media),
        ))

    def _phone_source(self, channel: str, message_id: str | None = None):
        return self.build_source(
            chat_id=channel, chat_name=self._channel_names.get(channel, channel), chat_type="dm",
            user_id=_MAIN_CHANNEL, user_name="Phone", message_id=message_id,
        )

    # --- Approvals, confirmations and questions ---

    def _in_background(self, work) -> None:
        task = asyncio.create_task(work)
        self._request_tasks.add(task)
        task.add_done_callback(self._request_tasks.discard)

    async def _open_request(self, request: cards.Request, text: str, body: str, *, title: str | None = None,
                            description: str | None = None, free_text: bool = False) -> SendResult:
        """Send the message and its card in one step. On failure Hermes sends its own text instead."""
        if not self._request_support or len(body) > cards.MAX_BODY_CHARS:
            return SendResult(success=False, error="No card for this request")
        details = {
            "id": request.id, "owner": self._request_owner, "kind": request.kind, "body": body,
            "choices": [{"id": id, "label": label} for id, label in request.choices],
            **({"title": title} if title else {}), **({"description": description} if description else {}),
            **({"multiple": True} if request.multiple else {}), **({"freeText": True} if free_text else {}),
            **({"timeoutMs": max(1, round((request.deadline - time.time()) * 1000))} if request.deadline else {}),
        }
        args = ["request", "open", "--id", str(uuid4()), "--from", "hermes"]
        if request.channel != _MAIN_CHANNEL:
            args.append(f"--channel={request.channel}")
        stdin = json.dumps({"text": text, "request": details}).encode()
        self._requests[request.id] = request  # First, because an answer can be faster than the receipt.
        try:
            receipt = await _cli_json(_cli_command(), *args, stdin=stdin)
        except (HermexCLIError, TimeoutError) as exc:
            logger.warning("[hermex] Could not show a request as a card (%s)", type(exc).__name__)
            self._requests.pop(request.id, None)
            self._in_background(self._settle(request, "closed", None))  # It may have been stored after all.
            return SendResult(success=False, error="The request card could not be stored")
        self._watch_requests()
        return SendResult(success=True, message_id=receipt.get("id"), raw_response=receipt)

    async def _send_exec_approval_prompt(self, prompt) -> SendResult:
        if not prompt.request_id or not cards.can_answer_by_id():
            return SendResult(success=False, error="Hermes gave no id for this approval")
        from gateway.run import _format_exec_approval_fallback
        offered = set(prompt.choices)
        # The same words as without a card, for an app that does not know cards.
        text = _format_exec_approval_fallback(
            prompt.command, prompt.description, "/", allow_permanent="always" in offered,
            allow_session="session" in offered, smart_denied=prompt.smart_denied)
        entry, timeout = cards.approval_entry(prompt.session_key, prompt.request_id)
        request = cards.Request(
            "approval", str(prompt.chat_id), prompt.session_key, prompt.request_id,
            [(choice, label) for label, choice, _ in prompt.actions], entry=entry,
            deadline=time.time() + timeout if timeout and timeout > 0 else None)
        return await self._open_request(request, text, prompt.command, description=prompt.description)

    async def send_slash_confirm(self, chat_id, title, message, session_key, confirm_id, metadata=None) -> SendResult:
        from tools.slash_confirm import DEFAULT_TIMEOUT_SECONDS
        request = cards.Request(
            "confirm", str(chat_id), session_key, str(confirm_id), cards.CONFIRM_CHOICES,
            deadline=time.time() + DEFAULT_TIMEOUT_SECONDS)
        return await self._open_request(request, message, message, title=title)

    async def send_clarify(self, chat_id, question, choices, clarify_id, session_key, metadata=None) -> SendResult:
        from tools.clarify_gateway import get_clarify_timeout, get_pending
        entry = get_pending(clarify_id)
        if entry is not None and self._request_support:
            timeout = get_clarify_timeout()
            request = cards.Request(
                "clarify", str(chat_id), session_key, clarify_id,
                [(str(index), str(choice)) for index, choice in enumerate(choices or [])], entry=entry,
                multiple=bool(choices) and bool(entry.multi_select),
                deadline=time.time() + timeout if timeout > 0 else None)
            lines = [f"❓ {question}", *([""] if choices else []),
                     *(f"{index}. {choice}" for index, choice in enumerate(choices or [], start=1))]
            result = await self._open_request(request, "\n".join(lines), question, free_text=True)
            if result.success:
                return result
        return await super().send_clarify(chat_id, question, choices, clarify_id, session_key, metadata)

    def _may_answer(self, request: cards.Request) -> bool:
        """The checks Hermes makes for a typed /approve; the bridge has already checked the phone's key."""
        runner = self.gateway_runner
        if runner is None:
            return True  # As for messages: the local listener only passes on what the bridge admitted.
        source = self._phone_source(request.channel)
        return runner._is_user_authorized(source) and (
            request.kind == "clarify" or runner._check_slash_access(source, "approve") is None)

    async def _answer_card(self, record: dict) -> None:
        request = self._requests.get(record["request"])
        if request is None:
            return  # Its card is being closed already.
        try:
            if self._may_answer(request):
                await self._resolve(request, {key: record[key] for key in ("choices", "text") if key in record})
                return
            logger.warning("[hermex] Refused an answer from a user who may not approve")
        except Exception as exc:
            logger.error("[hermex] Could not pass on an answer (%s)", type(exc).__name__)
        await self._finish(request, "closed", None)

    async def _resolve(self, request: cards.Request, answer: dict) -> bool:
        """Give Hermes the answer to exactly this request. False if it no longer waits for it."""
        choices = answer.get("choices")
        choice = choices[0] if isinstance(choices, list) and len(choices) == 1 else None
        if request.kind == "clarify":
            from tools.clarify_gateway import resolve_gateway_clarify
            response = cards.clarify_response(request, answer)
            done = response is not None and resolve_gateway_clarify(request.native_id, response)
        elif choice is None or not request.offers(choice):
            done = False
        elif request.kind == "approval":
            from tools.approval import resolve_gateway_approval
            done = resolve_gateway_approval(request.session_key, choice, request_id=request.native_id) == 1
        else:
            done = cards.pending(request)
            if done:  # The command may run for long.
                self._in_background(self._run_confirmed(request, choice))
        if not done:
            # Answered elsewhere, timed out or withdrawn. The watcher records which, unless the answer was invalid.
            if cards.pending(request):
                await self._finish(request, "closed", None)
            return False
        logger.info("[hermex] Request answered (kind=%s, choice=%s)", request.kind, choice or "text")
        self.resume_typing_for_chat(request.channel)
        await self._finish(request, "answered", answer)
        return True

    async def _run_confirmed(self, request: cards.Request, choice: str) -> None:
        from tools import slash_confirm
        if reply := await slash_confirm.resolve(request.session_key, request.native_id, choice):
            await self.send(request.channel, reply)

    async def _answer_typed(self, record: dict) -> bool:
        """Take a bare "yes", "no", "ja" or "nein" while a card is open. True if the message was used up."""
        text, channel = record["text"], record.get("channel") or _MAIN_CHANNEL
        waiting = [item for item in self._requests.values() if item.channel == channel and cards.pending(item)]
        if not waiting:
            return False
        request = waiting[0]
        if len(waiting) == 1 and request.kind == "clarify":
            if (label := cards.german_label(request, text)) is None or not self._may_answer(request):
                return False  # Hermes matches the other answers to a question itself.
            return await self._resolve(request, {"choices": [label]})
        if not cards.is_decision(text):
            return False
        if not self._may_answer(request):
            return False  # Hermes refuses it with its own words.
        choice = cards.typed_choice(request.kind, text)
        written_before = record["at"] / 1000 < request.opened_at
        several = len(waiting) > 1 or cards.others_waiting(request)
        if several or written_before or choice is None or not request.offers(choice):
            await self.send(channel, "Bitte tippe auf der Karte, was du meinst." if cards.german(text)
                            else "Please tap your choice on the card you mean.")
            return True
        done = await self._resolve(request, {"choices": [choice]})
        if done and request.kind == "approval" and (receipt := cards.typed_receipt(choice)):
            await self.send(channel, receipt)
        return True

    def _watch_requests(self) -> None:
        if self._running and self._requests and (self._request_watch is None or self._request_watch.done()):
            self._request_watch = asyncio.create_task(self._close_ended_requests())

    async def _close_ended_requests(self) -> None:
        """Follow answers by text or from elsewhere, timeouts, /stop and /new, which Hermes does not announce."""
        while self._requests:
            for request in list(self._requests.values()):
                if request.id in self._requests and not cards.pending(request):
                    await self._finish(request, *cards.outcome(request))
            await asyncio.sleep(_REQUEST_POLL)

    async def _finish(self, request: cards.Request, state: str, answer: dict | None) -> None:
        if self._requests.pop(request.id, None) is not None:
            await self._settle(request, state, answer)

    async def _settle(self, request: cards.Request, state: str, answer: dict | None) -> None:
        stdin = json.dumps({"id": request.id, "state": state, **({"answer": answer} if answer else {})}).encode()
        for attempt in range(3):
            try:
                await _cli_json(_cli_command(), "request", "settle", stdin=stdin)
                return
            except (HermexCLIError, TimeoutError) as exc:
                logger.warning("[hermex] Could not update a request card (%s)", type(exc).__name__)
            await asyncio.sleep(_BACKOFF_INITIAL * 2**attempt)

    async def _send(self, chat_id: str, text: str, paths: list[str]) -> SendResult:
        try:
            receipt = await _send_cli(chat_id, text, paths)
        except HermexCLIError as exc:
            return SendResult(success=False, error=str(exc))
        return SendResult(success=True, message_id=receipt["id"], raw_response=receipt)

    async def send(self, chat_id, content, reply_to=None, metadata=None) -> SendResult:
        return await self._send(chat_id, content, [])

    async def send_document(self, chat_id, file_path, caption=None, file_name=None, reply_to=None, metadata=None,
                            **kwargs) -> SendResult:
        return await self._send(chat_id, caption or "", [file_path])

    async def send_image_file(self, chat_id, image_path, caption=None, reply_to=None, metadata=None,
                              **kwargs) -> SendResult:
        return await self._send(chat_id, caption or "", [image_path])

    async def send_video(self, chat_id, video_path, caption=None, reply_to=None, metadata=None, **kwargs) -> SendResult:
        return await self._send(chat_id, caption or "", [video_path])

    async def send_voice(self, chat_id, audio_path, caption=None, reply_to=None, metadata=None, **kwargs) -> SendResult:
        return await self._send(chat_id, caption or "", [audio_path])

    async def send_image(self, chat_id, image_url, caption=None, reply_to=None, metadata=None) -> SendResult:
        try:
            ext = Path(urlsplit(image_url).path).suffix.lower()
            if ext not in {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif"}:
                ext = ".jpg"
            path = await cache_image_from_url(image_url, ext=ext)
        except Exception as exc:
            return SendResult(success=False, error=f"Could not download image for hermex: {exc}")
        return await self._send(chat_id, caption or "", [path])

    async def send_animation(self, chat_id, animation_url, caption=None, reply_to=None, metadata=None) -> SendResult:
        return await self.send_image(chat_id, animation_url, caption=caption, reply_to=reply_to, metadata=metadata)

    async def get_chat_info(self, chat_id: str) -> dict:
        return {"name": self._channel_names.get(chat_id, chat_id), "type": "dm", "chat_id": chat_id}


async def _standalone_send(pconfig, chat_id, message, *, thread_id=None,
                           media_files: list[tuple[str, bool]] | None = None, force_document=False) -> dict:
    try:
        receipt = await _send_cli(chat_id, message, [path for path, _ in media_files or []])
    except HermexCLIError as exc:
        return {"error": str(exc)}
    return {"success": True, "platform": "hermex", "chat_id": chat_id, "message_id": receipt["id"],
            **({"media_delivered": True} if media_files else {})}


def _home_channel() -> dict:
    return seed_extra_from_env((), home_env="HERMEX_HOME_CHANNEL", home_default=_MAIN_CHANNEL)


_PLATFORM_HINT = """\
You can send Markdown and attach any file up to 256 MiB per file. The user talks to you in channels: topics that each \
have their own conversation. Your answer goes to the channel of the message you answer.
You are the orchestrator in every channel. Answer simple requests yourself. Hire helpers for work that takes minutes \
or splits into parallel parts: delegate_task for short work, kanban tasks for long work or work for another profile. \
Tell the user at once what you started, then end your turn; results come back to this channel, so report them here.
Create a channel only when the user asks, or for a separate purpose that lasts: \
`{hermex} channel create "NAME" --purpose "ONE OR TWO SENTENCES"` prints its id, and `{hermex} channel list` shows \
the existing ones. Write to another channel with send_message(target="hermex:ID"). A printed id or a \
successful tool result confirms delivery; no further check is needed. Channels are topics, not agents or profiles."""


def register(ctx) -> None:
    ctx.register_platform(
        name="hermex", label="Hermex", adapter_factory=HermexAdapter, check_fn=_check_requirements,
        install_hint="Install the hermex CLI or set HERMEX_CLI to its executable.",
        env_enablement_fn=_home_channel, cron_deliver_env_var="HERMEX_HOME_CHANNEL",
        standalone_sender_fn=_standalone_send, standalone_send=StandaloneSendPolicy(media=True),
        target_ref_syntax_fn=parse_nonempty,
        platform_hint=_PLATFORM_HINT.format(hermex=shlex.quote(_cli_command())),
    )
