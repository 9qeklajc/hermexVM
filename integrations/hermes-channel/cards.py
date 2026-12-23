"""Approvals, confirmations and questions as cards in the app, each answered by its own id.

Hermes keeps every waiting request in memory; this module only shows it and hands an answer to Hermes' own resolver.
Nothing here can approve anything that Hermes did not ask, and nothing is approved without an answer.
"""

import inspect
import json
import logging
import time
from dataclasses import dataclass, field
from uuid import uuid4

logger = logging.getLogger(__name__)

MAX_BODY_CHARS = 32_000  # A longer command cannot be shown in full, so it gets no buttons.
CONFIRM_CHOICES = [("once", "Approve once"), ("always", "Always approve"), ("cancel", "Cancel")]
_GERMAN = {"ja": "yes", "nein": "no"}
_ENGLISH = {
    "approve": "approve,yes,ok,okay,confirm,y", "deny": "deny,no,reject,cancel,n",
    "always": "always,approve always,always approve", "session": "session,approve session,session approve",
    "confirm_once": "approve,approve once,once,yes,ok,confirm", "confirm_always": "always,always approve,remember",
    "confirm_cancel": "cancel,nevermind,no,deny",
}
_WORDS = {
    "approval": {"approve": "once", "deny": "deny", "always": "always", "session": "session"},
    "confirm": {"confirm_once": "once", "confirm_always": "always", "confirm_cancel": "cancel"},
}


@dataclass
class Request:
    kind: str  # approval | confirm | clarify
    channel: str
    session_key: str
    native_id: str  # The id in Hermes; confirm ids start again at 1 after a restart, so they are never shown.
    choices: list[tuple[str, str]]  # (id, label)
    entry: object = None  # Hermes' own record, which knows how the request ended.
    multiple: bool = False
    deadline: float | None = None  # time.time()
    id: str = field(default_factory=lambda: str(uuid4()))
    opened_at: float = field(default_factory=time.time)

    def offers(self, choice: str) -> bool:
        return any(choice == offered for offered, _ in self.choices)


def can_answer_by_id() -> bool:
    """Whether this Hermes resolves an approval by its id; an older one only takes the oldest."""
    from tools import approval
    return (hasattr(approval, "list_gateway_approvals")
            and "request_id" in inspect.signature(approval.resolve_gateway_approval).parameters)


def approval_entry(session_key: str, request_id: str) -> tuple[object, float | None]:
    """Hermes' record of a waiting approval, and its time limit in seconds."""
    from tools import approval
    timeout = next((item.get("timeout_s") for item in approval.list_gateway_approvals(session_key)
                    if item.get("request_id") == request_id), None)
    # Private, so optional: without it a card cannot say which choice was typed.
    queue = getattr(approval, "_gateway_queues", {}).get(session_key) or []
    entry = next((item for item in list(queue) if item.data.get("request_id") == request_id), None)
    return entry, timeout


def pending(request: Request) -> bool:
    """Whether Hermes still waits for exactly this request."""
    if request.kind == "approval":
        from tools.approval import list_gateway_approvals
        return any(item.get("request_id") == request.native_id for item in list_gateway_approvals(request.session_key))
    if request.kind == "confirm":
        from tools import slash_confirm
        entry = slash_confirm.get_pending(request.session_key)
        return (bool(entry) and entry.get("confirm_id") == request.native_id
                and (request.deadline is None or time.time() < request.deadline))
    from tools.clarify_gateway import get_pending
    return get_pending(request.native_id) is not None


def others_waiting(request: Request) -> bool:
    """Whether Hermes waits for a second approval here, perhaps one that is shown without a card."""
    from tools.approval import list_gateway_approvals
    return any(item.get("request_id") != request.native_id for item in list_gateway_approvals(request.session_key))


def outcome(request: Request) -> tuple[str, dict | None]:
    """How a request ended that was not answered on its card: typed, timed out or withdrawn."""
    late = request.deadline is not None and time.time() >= request.deadline - 1
    if request.kind == "approval":
        choice = getattr(request.entry, "result", None)
        if choice:
            return "answered", {"choices": [choice]}
        return ("expired" if late or getattr(request.entry, "expired", False) else "closed"), None
    if request.kind == "confirm":
        return ("expired" if late else "answered"), None  # Hermes does not say which word was typed.
    from tools.clarify_gateway import CANCELLED, SKIPPED
    response = getattr(request.entry, "response", None)
    if response == CANCELLED:
        return "closed", None
    if not response:
        return ("expired" if late else "closed"), None
    if response == SKIPPED:
        return "answered", {"text": "skip"}
    return "answered", _clarify_answer(request, response)


def _clarify_answer(request: Request, response: str) -> dict:
    labels = [response]
    if request.multiple:
        try:
            labels = [str(label) for label in json.loads(response)]
        except (TypeError, ValueError):
            pass
    ids = [next((id for id, offered in request.choices if offered.strip() == label.strip()), None) for label in labels]
    return {"text": response} if None in ids else {"choices": ids}


def clarify_response(request: Request, answer: dict) -> str | None:
    """The text Hermes expects for an answer from the card; None if the card does not offer it."""
    text = answer.get("text")
    if isinstance(text, str) and text.strip():
        from tools.clarify_gateway import SKIP_WORD, SKIPPED
        return SKIPPED if text.strip().casefold() == SKIP_WORD else text.strip()
    labels = dict(request.choices)
    chosen = answer.get("choices")
    if not isinstance(chosen, list) or not chosen or any(id not in labels for id in chosen):
        return None
    if request.multiple:
        return json.dumps([labels[id].strip() for id in chosen], ensure_ascii=False)
    return labels[chosen[0]] if len(chosen) == 1 else None


def _spellings(key: str) -> set[str]:
    words = set(_ENGLISH[key].split(","))
    try:
        from gateway.run_busy import approval_input_words
        words.update(approval_input_words(key))
    except Exception:  # An older Hermes; the English words are the same.
        logger.debug("[hermex] No approval words from Hermes", exc_info=True)
    return words


def typed_choice(kind: str, text: str) -> str | None:
    """The choice a bare word stands for, else None. German yes and no always work, and only once."""
    word = text.strip().lower()
    word = _GERMAN.get(word, word)
    if kind == "approval" and word in ("👍", "👎"):
        return "once" if word == "👍" else "deny"
    return next((choice for key, choice in _WORDS.get(kind, {}).items() if word in _spellings(key)), None)


def is_decision(text: str) -> bool:
    return any(typed_choice(kind, text) for kind in _WORDS)


def german_label(request: Request, text: str) -> str | None:
    """A choice "Yes" or "No" of a question for a typed "ja" or "nein"."""
    word = text.strip().lower()
    labels = {label.strip().lower(): id for id, label in request.choices}
    return None if word in labels or word not in _GERMAN else labels.get(_GERMAN[word])


def typed_receipt(choice: str) -> str | None:
    """What Hermes itself says after a typed answer, for an app without cards."""
    try:
        from agent.i18n import t
        return t("gateway.deny.denied_singular" if choice == "deny" else f"gateway.approve.{choice}_singular", count=1)
    except Exception:
        return None


def german(text: str) -> bool:
    return text.strip().lower() in _GERMAN
