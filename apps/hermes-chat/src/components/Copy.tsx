import { useEffect, useId, useState, type SyntheticEvent } from "react";
import { copyText } from "../lib/clipboard";
import { Markdown } from "./Markdown";

/** Copies on a tap and says so for a moment. */
function useCopy(text: string) {
  const [state, setState] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!state) return;
    const timer = setTimeout(() => setState(null), 1500);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = () =>
    void copyText(text).then(
      () => setState("copied"),
      () => setState("failed"),
    );
  return { state, copy };
}

const stop = (event: SyntheticEvent) => event.stopPropagation();

export function CodeBlock({ code }: { code: string }) {
  const { state, copy } = useCopy(code);
  return (
    <div className="md-pre-wrap">
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
      <button
        type="button"
        className="md-copy"
        aria-label="Copy code"
        // Holding the button must not open the actions of the message.
        onPointerDown={stop}
        onClick={copy}
      >
        <span aria-live="polite">
          {state === "copied" ? "Copied" : state ? "Failed" : "Copy"}
        </span>
      </button>
    </div>
  );
}

/** Short code such as a path or key: a tap copies it, a long press does not. */
export function InlineCode({ code }: { code: string }) {
  const { state, copy } = useCopy(code);
  return (
    <code
      className={`md-code md-code-tap${state ? ` ${state}` : ""}`}
      title="Tap to copy"
      onClick={() => {
        // Dragging over text to select it also ends in a click.
        if (window.getSelection()?.isCollapsed !== false) copy();
      }}
    >
      {code}
      {state ? (
        <span className="md-code-note" role="status">
          {state === "copied" ? "Copied" : "Copy failed"}
        </span>
      ) : null}
    </code>
  );
}

/** One message with selectable text, to copy a part of it. */
export function SelectTextSheet({
  text,
  onClose,
}: {
  text: string;
  onClose: () => void;
}) {
  const title = useId();
  const { state, copy } = useCopy(text);
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-sheet select-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={title}
        onClick={stop}
      >
        <div className="modal-handle" />
        <div className="modal-header">
          <h2 id={title}>Select text</h2>
          <div className="select-sheet-buttons">
            <button
              type="button"
              className="button secondary compact"
              onClick={copy}
            >
              {state === "copied" ? "Copied" : state ? "Failed" : "Copy all"}
            </button>
            <button
              type="button"
              className="button secondary compact"
              onClick={onClose}
            >
              Close
            </button>
          </div>
        </div>
        <div className="select-sheet-text">
          <p className="field-help">Hold a word, then drag the handles.</p>
          <Markdown text={text} />
        </div>
      </div>
    </div>
  );
}
