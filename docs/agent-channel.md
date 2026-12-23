# Agent channel

A durable inbox between local agents and the Hermes Chat app.

```
hermex send / Hermes send_message
        │
        ▼
 channel.db + file copies ──▶ bridge ──ContextVM──▶ app (sync by cursor)
                                 └──── doorbell ──▶ Android service (notification)
```

The store is the source of truth. The live event and the doorbell only say
"sync now", so losing either one never loses a message.

## Command

```bash
hermex send "Build finished" --file app.apk --file demo.mp4 [--from builder] [--id KEY]
echo "long text" | hermex send -          # text from stdin
hermex listen [--after SEQ] [--store ID]  # JSON line per message from the phone
hermex status                             # JSON store and per-phone cursors
```

`send` prints `{"id","seq"}` as JSON. It writes straight to the store, so it
works while the bridge is down. Re-using `--id` returns the original message;
an id already used by another sender (the phone, or a different phone) is an error.
`--file` takes regular files (a symlink is followed) and infers the MIME type
from the name.
Without `--after`, `listen` starts at the end of the store. Each reply is one
JSON line with `seq`, `id`, `from`, `text`, `files` and `at` (epoch ms). File
entries contain `name`, `mimeType`, `sizeBytes`, `sha256` and an absolute `path`.
With `--store`, `listen` exits 1 before printing any message if the store it
opened has another `storeId`. Pass the id your cursor came from, so that a cursor
is never applied to a recreated store.
`status` prints one JSON object with `storeId`, `latestSeq` (0 when empty),
and `clients`, an array of `{pubkey,syncedSeq,rungSeq}`. It also works while
the bridge is down, creating the store if necessary.
Failures print one line to stderr and exit 1; usage errors exit 2.

## Store

`<HERMES_BRIDGE_DATA_ROOT>/channel/channel.db` (default `~/.hermes-bridge/data`),
SQLite in WAL mode. Files are copied to `channel/files/<uuid>/<index>`
before the row is inserted, so a visible message always has complete files.
Any file type is accepted, up to 256 MiB each and 20 per message. Ids are limited
to 128 characters, `--from` to 64, file names to 255 bytes and text to 256 KiB.

## Tools

| Tool                  | Purpose                                           |
| --------------------- | ------------------------------------------------- |
| `hermes.channel.sync` | Messages with `seq > after`; registers the client |
| `hermes.channel.send` | Store a message from the app, idempotent by `id`  |
| `hermes.channel.file` | One range (at most 36 KiB) of one attachment      |

Sync pages are capped by count and by bytes, so a reply stays within the
transport limits. If `storeId` changes, the app starts again from 0.
File reads echo `offsetBytes` and report the total attachment `sizeBytes`;
advance by the decoded length of `contentBase64`. Lengths over 36 KiB are
clamped. A read at the end returns an empty slice; an offset past it is an error.

## Model

The conversation belongs to the Hermes gateway, not to the bridge's own Hermes
process, so `hermes.model.switch` does not reach it. The app's model button
sends `/model <id> --provider <slug> --session` (or `--global`) as an ordinary
channel message, and Hermes answers it.

`hermes.channel.sync` adds `agent: {model?, provider?, busy}`, which the bridge
reads from Hermes' `state.db` (read only): the conversation's own override, else
the default in `config.yaml`. The field is absent until the conversation exists;
the app then shows "Model" without a name. While `busy`, Hermes refuses the
switch, and the app offers to send `/stop` first.

## Doorbell

When agent messages arrive, the bridge publishes one event for the newest
message to every client that has synced before: kind 1059, signed by the bridge,
`["p", client]`, a 30-day `expiration`, and NIP-44 v2 content holding
`HermesChannelDoorbell`. The bridge remembers the last seq rung per client and
retries until a relay accepts it, including after a restart.

Relay policy requires kind 1059; the usual app-data kinds are rejected. Real
gift wraps have random authors, so `{kinds:[1059], authors:[bridge], #p:[client]}`
matches doorbells only.

The Android service receives the NIP-44 _conversation key_, never the private
key. The NIP-44 MAC authenticates the bridge; `seq` stops replays.
