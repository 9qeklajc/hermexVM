import { useState } from "react";
import {
  HERMES_CHANNEL_NAME_CHARS,
  HERMES_CHANNEL_PURPOSE_CHARS,
  type HermesChannel,
} from "@contexcgi/protocol";

/** Name and purpose of a new channel, or of the given one. */
export function ChannelSheet({
  channel,
  onSave,
  onArchive,
  onClose,
}: {
  channel?: HermesChannel;
  onSave: (name: string, purpose: string) => Promise<void>;
  onArchive?: () => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(channel?.name ?? "");
  const [purpose, setPurpose] = useState(channel?.purpose ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = channel ? "Edit channel" : "New channel";

  async function run(action: () => Promise<void>) {
    setSaving(true);
    setError(null);
    try {
      await action();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="modal-sheet channel-sheet"
        role="dialog"
        aria-label={title}
        onClick={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          void run(() => onSave(name.trim(), purpose.trim()));
        }}
      >
        <div className="modal-handle" />
        <div className="modal-header">
          <h2>{title}</h2>
          <button
            type="button"
            className="button secondary compact"
            onClick={onClose}
          >
            Cancel
          </button>
        </div>
        <div className="channel-sheet-fields">
          <label>
            Name
            <input
              value={name}
              maxLength={HERMES_CHANNEL_NAME_CHARS}
              placeholder="Home office"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label>
            Purpose
            <textarea
              rows={3}
              value={purpose}
              maxLength={HERMES_CHANNEL_PURPOSE_CHARS}
              placeholder="Plan the room and find furniture under €800."
              onChange={(event) => setPurpose(event.target.value)}
            />
          </label>
          <p className="field-help">
            The agent reads the purpose with every message in this channel.
          </p>
          {error ? (
            <div className="form-error" role="alert">
              {error}
            </div>
          ) : null}
          <button
            type="submit"
            className="button primary"
            disabled={saving || !name.trim()}
          >
            {saving ? "Saving…" : channel ? "Save" : "Create channel"}
          </button>
          {onArchive ? (
            <>
              <button
                type="button"
                className="button danger"
                disabled={saving}
                onClick={() => void run(onArchive)}
              >
                Archive channel
              </button>
              <p className="field-help">
                Archiving keeps the history. You can restore the channel.
              </p>
            </>
          ) : null}
        </div>
      </form>
    </div>
  );
}
