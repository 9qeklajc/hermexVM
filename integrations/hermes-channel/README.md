# Hermex channel for Hermes Agent

This user plugin adds the `hermex` messaging platform. It uses the local `hermex` CLI to send Markdown and attachments (up to 256 MiB each) to Hermes Chat and to receive messages and files from the app. It trusts the bridge's phone npub allowlist; it does not change authorization for any other platform.

## Install

Install the `hermex` CLI from this project, and make it available on the Hermes gateway and scheduler's `PATH`. If needed, set `HERMEX_CLI` to the executable's absolute path in your Hermes profile's `.env`. Use the same channel store as your bridge.

```sh
mkdir -p ~/.hermes/plugins
ln -s /absolute/path/to/checkout/integrations/hermes-channel ~/.hermes/plugins/hermes-channel
hermes plugins enable hermes-channel
```

For a named profile, symlink into that profile's `plugins/` directory and enable the plugin in that profile. On the next gateway start, the plugin listens for new messages. Use `send_message` with `target="hermex:<channel id>"` or set `deliver=hermex:<channel id>` on a cron job. Without an id both go to `phone`, the main channel, or to the id in `HERMEX_HOME_CHANNEL`. An unknown channel is an error; an archived one is restored. Outbound delivery writes to the store even when the gateway is down.

Build the CLI before you restart the gateway with a new plugin version: channels other than `phone` need a CLI that knows `--channel`.

## Channels and helpers

The channel id is the Hermes chat id. So every channel is a conversation of its own (`agent:main:hermex:dm:<id>`), with its own history, `/model` and running turn, all served by the profile that runs the plugin. The agent gets a channel's name and purpose through Hermes' channel prompt; the main channel has none.

The main agent is the orchestrator in all of them. The platform hint tells it when to answer itself, when to hire helpers and when to create a channel. Hermes does the rest: a `delegate_task` result re-enters the session that started it, and a kanban task reports to the chat that created it. Helpers cannot send messages themselves; the main agent reports for them.

## Approvals and questions

Approvals, slash-command confirmations and questions go out as cards (see "Requests" in `docs/agent-channel.md`). An answer is passed to Hermes' own resolver by the id of the request, after the same user check as a typed `/approve`. The plugin follows Hermes every half second, so a card also closes after a typed answer, a timeout, `/stop` or `/new`. It falls back to Hermes' text if the CLI does not report `requests` in `hermex status`, if Hermes cannot resolve an approval by id, or if the command is over 32,000 characters, because a card must show all of it.

## Inbound delivery

The first run starts at the end of the channel store. Later runs resume from an atomic cursor at `<Hermes home>/plugin-data/hermes-channel/cursor.json`; if the store is recreated, the new store is read from the beginning. The listener needs a `hermex` CLI that supports `listen --store`. Oversized records and events that fail dispatch three times are logged and skipped.

One listener and one cursor serve all channels. Messages are handed to Hermes in order within a channel; a channel that is slow to take one does not hold up the others. The cursor only passes a message once it and every earlier one, in any channel, was handed over. After a stop in between, later messages of other channels are therefore handed over again at the next start; Hermes versions with a durable queue recognise their ids and do not run them twice.

The cursor moves only after a message was handed to Hermes. While a session is busy, Hermes can hold a message briefly to merge it with the next one; if Hermes reports when such messages are committed (`when_returned_inputs_durable`), the cursor waits for that, while the listener reads on. A normal stop during this time therefore replays the held messages at the next start. Older Hermes versions without that report move the cursor right after hand-off, so they can lose a held message.

If the cursor cannot be saved, only the write is retried; the message is not handed over again while the gateway runs. It can be handed over again after a restart, where Hermes versions that keep a durable queue recognise its id.

One gap remains: Hermes does not report on a message that starts a turn in an idle session. If the gateway stops in the instant between that hand-off and Hermes saving the message, the agent misses it. In every case the message stays in the channel store and in the app.

## Tests

From the repository root, set `HERMES_AGENT` to the Hermes Agent checkout. Pytest is installed into a temporary directory, not into the Hermes venv. The tests use a fresh home and disable Hermes dependency installation. The tests using the real CLI are skipped if it has not been built (`pnpm bridge:build`); the inbound one is also skipped while the built CLI lacks `listen --store`. Pip may warn about a `packaging` version conflict; it only affects the temporary directory.

```sh
agent=${HERMES_AGENT:?Set HERMES_AGENT to the Hermes Agent checkout}
python="$agent/venv/bin/python"
[ -x "$python" ] || python="$agent/.venv/bin/python"
sandbox=$(mktemp -d)
mkdir "$sandbox/hermes"
(
  export HOME="$sandbox" HERMES_HOME="$sandbox/hermes" HERMES_DISABLE_LAZY_INSTALLS=1
  export PYTHONDONTWRITEBYTECODE=1
  "$python" -m pip --disable-pip-version-check install --no-cache-dir --target "$sandbox/deps" 'pytest>=8,<10' &&
    PYTHONPATH="$agent:$sandbox/deps" "$python" -m pytest -p no:cacheprovider \
      --basetemp "$sandbox/pytest" integrations/hermes-channel/tests
)
result=$?
rm -rf "$sandbox"
[ "$result" -eq 0 ]
```
