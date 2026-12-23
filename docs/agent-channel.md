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
hermex listen [--after SEQ]               # JSON line per message from the phone
hermex status                             # latest message and what each phone has synced
```

`send` prints `{"id","seq"}` as JSON. It writes straight to the store, so it
works while the bridge is down. Re-using `--id` returns the original message.
Without `--after`, `listen` starts at the end of the store.
Failures print one line to stderr and exit 1; usage errors exit 2.

## Store

`<HERMES_BRIDGE_DATA_ROOT>/channel/channel.db` (default `~/.hermes-bridge/data`),
SQLite in WAL mode. Files are copied to `channel/files/<uuid>/<index>`
before the row is inserted, so a visible message always has complete files.
Any file type is accepted, up to 256 MiB each.

## Tools

| Tool                  | Purpose                                           |
| --------------------- | ------------------------------------------------- |
| `hermes.channel.sync` | Messages with `seq > after`; registers the client |
| `hermes.channel.send` | Store a message from the app, idempotent by `id`  |
| `hermes.channel.file` | One range (at most 36 KiB) of one attachment      |

Sync pages are capped by count and by bytes, so a reply stays within the
transport limits. If `storeId` changes, the app starts again from 0.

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
