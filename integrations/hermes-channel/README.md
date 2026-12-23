# Hermex channel for Hermes Agent

This user plugin adds the `hermex` messaging platform. It uses the local `hermex` CLI to send Markdown and attachments (up to 256 MiB each) to Hermes Chat and to receive messages and files from the app. It trusts the bridge's phone npub allowlist; it does not change authorization for any other platform.

## Install

Install the `hermex` CLI from this project, and make it available on the Hermes gateway and scheduler's `PATH`. If needed, set `HERMEX_CLI` to the executable's absolute path in your Hermes profile's `.env`. Use the same channel store as your bridge.

```sh
mkdir -p ~/.hermes/plugins
ln -s /absolute/path/to/checkout/integrations/hermes-channel ~/.hermes/plugins/hermes-channel
hermes plugins enable hermes-channel
```

For a named profile, symlink into that profile's `plugins/` directory and enable the plugin in that profile. On the next gateway start, the plugin listens for new messages. Use `send_message` with `target="hermex"` or set `deliver=hermex` on a cron job; both default to the single `phone` chat with no home-channel setting required. Outbound delivery writes to the store even when the gateway is down.

## Inbound delivery

The first run starts at the end of the channel store. Later runs resume from an atomic cursor at `<Hermes home>/plugin-data/hermes-channel/cursor.json`; if the store is recreated, the new store is read from the beginning. An event that fails dispatch three times is logged by sequence number and skipped.

On an abrupt gateway kill in the short gap after hand-off, Hermes can miss an agent turn; the message itself remains in the channel store and the app. Normal stops, restarts, and listener crashes resume from the checkpoint without that gap.

## Tests

Run with the Hermes Agent checkout on `PYTHONPATH`, using its venv with pytest available. Use a fresh temporary home and disable Hermes dependency installation so the live install is not used:

```sh
agent=/path/to/hermes-agent
sandbox=$(mktemp -d)
mkdir "$sandbox/hermes"
HOME="$sandbox" HERMES_HOME="$sandbox/hermes" HERMES_DISABLE_LAZY_INSTALLS=1 \
  PYTHONPATH="$agent${PYTHONPATH:+:$PYTHONPATH}" PYTHONDONTWRITEBYTECODE=1 \
  "$agent/venv/bin/python" -m pytest -p no:cacheprovider --basetemp "$sandbox/pytest" \
  integrations/hermes-channel/tests
```
