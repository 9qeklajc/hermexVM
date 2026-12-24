import {
  useCallback,
  useEffect,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

/** The sheet with what can be done with one message; children are buttons. */
export function MessageActions({
  onClose,
  children,
}: {
  onClose: () => void;
  children: ReactNode;
}) {
  // Letting go after the long press that opened this can count as a click here.
  const pressed = useRef(false);
  return (
    <div
      className="modal-backdrop"
      onPointerDown={() => {
        pressed.current = true;
      }}
      onClick={() => {
        if (pressed.current) onClose();
      }}
    >
      <div
        className="message-actions"
        role="dialog"
        aria-modal="true"
        aria-label="Message actions"
        onClick={(event) => event.stopPropagation()}
      >
        {children}
      </div>
    </div>
  );
}

/** Props for a message row: long press, right click or Enter opens its actions. */
export function useMessagePress({
  author,
  text,
  enabled,
  onOpen,
}: {
  author: string;
  text: string;
  enabled: boolean;
  onOpen: () => void;
}) {
  const pressHandlers = useLongPress(onOpen, enabled);
  if (!enabled) return pressHandlers;
  const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 80);
  return {
    ...pressHandlers,
    role: "button",
    tabIndex: 0,
    "aria-label": `${author}: ${excerpt}. Open message actions`,
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      // A focused link or button inside the message handles its own keys.
      if (event.target !== event.currentTarget) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      onOpen();
    },
  };
}

function useLongPress(action: () => void, enabled: boolean) {
  const actionRef = useRef(action);
  actionRef.current = action;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const triggeredAtRef = useRef(0);

  const cancel = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = null;
    startRef.current = null;
  }, []);

  useEffect(() => cancel, [cancel]);

  const trigger = () => {
    const now = Date.now();
    if (now - triggeredAtRef.current < 700) return;
    triggeredAtRef.current = now;
    actionRef.current();
  };

  const begin = (event: PointerEvent<HTMLDivElement>) => {
    if (!enabled || (event.pointerType === "mouse" && event.button !== 0))
      return;
    cancel();
    startRef.current = { x: event.clientX, y: event.clientY };
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      navigator.vibrate?.(20);
      trigger();
    }, 550);
  };

  const move = (event: PointerEvent<HTMLDivElement>) => {
    const start = startRef.current;
    if (
      start &&
      Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10
    ) {
      cancel();
    }
  };

  const context = (event: MouseEvent<HTMLDivElement>) => {
    if (!enabled) return;
    event.preventDefault();
    cancel();
    trigger();
  };

  return {
    onPointerDown: begin,
    onPointerMove: move,
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onContextMenu: context,
  };
}
