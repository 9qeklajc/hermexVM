import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import type { ReplyTarget } from "../lib/chat";
import { bindVisualViewportTop } from "../visual-viewport";

/**
 * A controlled textarea does not grow with its content on its own. Resize
 * after each draft update, capped by the CSS four-row max-height; beyond
 * that cap the textarea scrolls internally.
 */
export function useAutoGrow(
  ref: RefObject<HTMLTextAreaElement | null>,
  value: string,
) {
  useLayoutEffect(() => {
    const textarea = ref.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    const maxHeight = Number.parseFloat(getComputedStyle(textarea).maxHeight);
    const nextHeight = Number.isFinite(maxHeight)
      ? Math.min(textarea.scrollHeight, maxHeight)
      : textarea.scrollHeight;
    textarea.style.height = `${nextHeight}px`;
    textarea.style.overflowY =
      textarea.scrollHeight > nextHeight ? "auto" : "hidden";
  }, [ref, value]);
}

/**
 * Android WebView may pan its visual viewport to keep the focused composer
 * above the IME. In that state a CSS-fixed header at layout-viewport top:0
 * is still above the visible screen. Track both viewport scroll and resize
 * so the header controls follow the actually visible top edge.
 */
export function useVisualViewportTop(): number {
  const [top, setTop] = useState(0);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    return bindVisualViewportTop(viewport, setTop);
  }, []);
  return top;
}

/** The message being answered, above the composer. */
export function ReplyPreview({
  target,
  onCancel,
}: {
  target: ReplyTarget;
  onCancel: () => void;
}) {
  return (
    <div className="reply-preview">
      <div className="reply-preview__body">
        <strong>Reply to {target.author}</strong>
        <span>{target.text}</span>
      </div>
      <button
        type="button"
        className="icon-button"
        aria-label="Cancel reply"
        onClick={onCancel}
      >
        ×
      </button>
    </div>
  );
}

/** The quoted message at the top of a sent reply. */
export function SentReply({
  author,
  quote,
}: {
  author: string;
  quote: string;
}) {
  return (
    <div className="sent-reply">
      <strong>{author}</strong>
      <span>{quote}</span>
    </div>
  );
}

export const SendIcon = () => (
  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor">
    <path d="M3.4 20.4 22 12 3.4 3.6 3.4 10l13 2-13 2z" />
  </svg>
);
