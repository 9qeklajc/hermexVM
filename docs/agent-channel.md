# Agent channels

A durable inbox between local agents and the Hermes Chat app, divided into
channels. A channel is a topic you talk about, with its own Hermes conversation
(own history, own model). An agent is a Hermes profile; those stay in the app's
Agents section and have nothing to do with channels.

`phone` is the built-in channel, shown as "Main". It always exists and cannot be
changed or archived. Every other channel has an id (lower-case letters, digits
and hyphens, up to 32), a name (64 characters) and a purpose (500 characters)
that Hermes gives the agent as context.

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
hermex send "Build finished" --file app.apk --file demo.mp4 [--channel ID] [--from builder] [--id KEY]
echo "long text" | hermex send -          # text from stdin
hermex listen [--after SEQ] [--store ID] [--requests OWNER]  # JSON line per message from the phone
hermex status                             # JSON store and per-phone cursors
hermex channel create "Home office" --purpose "Plan and buy the furniture." [--id home-office]
hermex channel list                       # JSON line per channel, archived ones included
hermex channel archive home-office
hermex request open --id KEY [--channel ID] [--from NAME] < request.json   # see Requests
hermex request settle < outcome.json
```

`channel create` prints the channel as JSON. The default id is made from the
name. An id that exists returns that channel unchanged, so creation can be
repeated; an archived one is an error. `send` uses `phone` without `--channel`;
an unknown channel is an error. A message to an archived channel restores it, so
an answer that finishes after the user archived the channel is not lost. The
phone cannot write to an archived channel until it is restored.

`send` prints `{"id","seq"}` as JSON. It writes straight to the store, so it
works while the bridge is down. Re-using `--id` returns the original message;
an id already used by another sender (the phone, or a different phone) is an error.
`--file` takes regular files (a symlink is followed) and infers the MIME type
from the name.
Without `--after`, `listen` starts at the end of the store. Each reply is one
JSON line with `seq`, `id`, `from`, `channel`, `text`, `files` and `at` (epoch
ms), and `channelName` and `channelPurpose` for channels other than `phone`. File
entries contain `name`, `mimeType`, `sizeBytes`, `sha256` and an absolute `path`.
With `--store`, `listen` exits 1 before printing any message if the store it
opened has another `storeId`. Pass the id your cursor came from, so that a cursor
is never applied to a recreated store.
`status` prints one JSON object with `storeId`, `latestSeq` (0 when empty),
`clients`, an array of `{pubkey,syncedSeq,rungSeq}`, and `requests: true`. It also works while
the bridge is down, creating the store if necessary.
Failures print one line to stderr and exit 1; usage errors exit 2.

## Store

`<HERMES_BRIDGE_DATA_ROOT>/channel/channel.db` (default `~/.hermes-bridge/data`),
SQLite in WAL mode. Files are copied to `channel/files/<uuid>/<index>`
before the row is inserted, so a visible message always has complete files.
All channels share one `seq` and one cursor per reader.

The first start of a version with channels adds the column
`channel_message.channel` (default `phone`), an index and the table `channel`, in
one transaction. Older versions ignore them, so old and new processes can use the
store at the same time and a rollback needs no step. An older bridge or plugin
treats the messages of all channels as one conversation.

The app upgrades its own cache in the same way, but Android's WebView cannot open
it with an older app version again. After an app downgrade, remove and add the
bridge connection; the history then syncs from the store.
Any file type is accepted, up to 256 MiB each and 20 per message. Ids are limited
to 128 characters, `--from` to 64, file names to 255 bytes and text to 256 KiB.

## Tools

| Tool                    | Purpose                                           |
| ----------------------- | ------------------------------------------------- |
| `hermes.channel.sync`   | Messages with `seq > after`; registers the client |
| `hermes.channel.send`   | Store a message from the app, idempotent by `id`  |
| `hermes.channel.file`   | One range (at most 36 KiB) of one attachment      |
| `hermes.channel.save`   | Create, change, archive or restore a channel      |
| `hermes.channel.answer` | Answer one open request by its id                 |

Every message has a `channel`. Sync also returns the channels changed after
`channelsAfter` with their own cursor `channelsSeq`, and the app syncs until
neither messages nor channels remain. An app without channels ignores these
fields and shows everything in one list; it replies to `phone`. An app that gets
no `channelsSeq` shows only Main and cannot create channels.

Sync pages are capped by count and by bytes, so a reply stays within the
transport limits. If `storeId` changes, the app starts again from 0.
File reads echo `offsetBytes` and report the total attachment `sizeBytes`;
advance by the decoded length of `contentBase64`. Lengths over 36 KiB are
clamped. A read at the end returns an empty slice; an offset past it is an error.

## Requests

When Hermes waits for an approval, a confirmation or the answer to a question, the
plugin sends a message and, in the same transaction, a _request_: kind, the whole
command or question, the choices Hermes offers, and the time limit. The app shows a
card instead of the message. The message text is what Hermes writes without cards,
so an older app shows that and `/approve` works as before.

A request has its own id, which is never used again, and one of these states:
`open`, `answering` (the bridge has an answer, the gateway has not confirmed it),
`answered`, `expired` or `closed` (withdrawn, e.g. by `/stop` or a restart).

`hermes.channel.answer` takes that id and the chosen `choices`, or `text` for a
question. The bridge accepts only the first answer, only while the request is open
and within its time, and only a choice it offers. `hermex listen --requests OWNER`
then prints `{"request",…}` for the process that asked, which gives the answer to
Hermes' own resolver **by id** and reports the outcome with `request settle`. So a
late, repeated or second tap changes nothing, and never reaches another request.
The app sends a tap at once or not at all; it is not in the outbox. An
older Hermes that cannot resolve approvals by id gets no card, only the text.

Hermes keeps waiting requests in memory. `OWNER` is therefore new for every
gateway start, and `listen` first closes what other owners left open.

A bare "yes", "ok", "ja", "no" or "nein" answers the only open approval or
confirmation, never for longer than once. With several open requests, or if it was
written before the request, nobody guesses: the app or the plugin asks for a tap.
A spoken word carries the mark `🎙️` and never answers a request.

Sync returns the requests changed after `requestsAfter` with their own cursor
`requestsSeq`, and `now`, the bridge's clock. Without that argument it leaves all
three out. Requests are in the additional table `channel_request`, which older
versions ignore. A doorbell for a request does not contain the command or question.

## Model

A conversation belongs to the Hermes gateway, not to the bridge's own Hermes
process, so `hermes.model.switch` does not reach it. The app's model button
sends `/model <id> --provider <slug> --session` (or `--global`) as an ordinary
channel message, and Hermes answers it.

`hermes.channel.sync` adds `agents`, by channel id `{model?, provider?, busy}`
(and `agent`, the same for `phone`, for older apps), which the bridge
reads from Hermes' `state.db` (read only): the conversation's own override, else
the default in `config.yaml`. An entry is absent until its conversation exists;
the app then shows "Model" without a name. While `busy`, Hermes refuses the
switch, and the app offers to send `/stop` first.

## Context

The gauge next to the model button shows how full the conversation's context is.
Its sheet can tidy up (`/compress here 3`: Hermes summarises the older messages
and keeps the last three exchanges) or start fresh (`/new`). Like `/model`, both
are ordinary channel messages that Hermes answers. Nothing is compressed or reset
without a tap; Hermes' own automatic compression is unchanged.

`agents[id].context` in `hermes.channel.sync` is `{used?, size?, compressAt?}` in
tokens. A missing value is unknown, and the app then says so:

- `used` is the size of the last request, from Hermes' `state.db` (read only). It
  is missing until the next answer after compressing, a reset or a model switch.
  Hermes keeps the old figure through a switch, so the bridge compares the current
  model with the one that answered last (`session_model_usage`).
- `size` is the context window of that model on that provider, and `compressAt`
  is where Hermes compresses by itself. Both come from Hermes' own code: the
  bridge runs a short Python of the Hermes install in the background, at most once
  an hour per model and after a change of `config.yaml`. No model is called.
  Hermes' generic fallback for an unknown model is left out.

The gauge changes from 12 % below `compressAt` on, where Hermes itself starts to
prepare a compression, and again at `compressAt`. The first change also shows one
hint, which returns only after the context had room in between.

While a task runs, Hermes refuses `/compress`, and the app offers to send `/stop`
first; `/new` stops the task by itself. The divider "Agent started fresh here"
is derived from `/new` and Hermes' confirmation (it starts with "✨"), so it is the
same after a reload and on every device. If `approvals.destructive_slash_confirm`
is on, Hermes asks once more in the channel, and the divider waits for the answer.

Chats with an agent run in the bridge's own Hermes process and use two tools
instead: `hermes.chat.context` and `hermes.chat.compress`. They add an estimate of
what takes up the space, and Hermes' own rough figure (`estimated`) until the next
answer. Starting fresh opens a new conversation there; the old one stays as it is.

## Voice and replies

Neither needs anything from the protocol. A voice message is transcribed by the
bridge and its text is added to the draft of the channel it was recorded in. A
reply carries its quote as plain text, exactly as in the agent chat:
`Replying to <author>:`, the quoted lines behind `> `, an empty line, the answer.

### Talk

Talk is a hands-free loop in the app: listen, transcribe on the bridge, send,
wait, read the answer aloud with the phone's voice, listen again. Every spoken
message starts with `🎙️`, so the agent and other devices can see that it was spoken.

The microphone is open only while the app is on the screen. When the screen turns
off or another app opens, recording stops at once and what was said is kept; the
user decides whether to send it or to go on speaking. An answer that is being read
is read to its end by a foreground service (`ReadingService`), whose notification
never shows its text. After that Talk rests until a tap. An answer that arrives
meanwhile is read when the app is visible again.

A finished recording belongs to its conversation, not to the panel
(`talk-outbox.ts`). Closing the panel does not cancel it: messages are recognised
and sent in order, one turn after the other, while their conversation is open. They
are listed above the composer, where each can be deleted, and survive a restart of
the app. If the app ended while a message left, nobody knows whether it arrived, so
it is sent again only on request.

A channel message does not say whether it is a final answer, a remark in the
middle of a turn or a request for approval. Talk therefore relies on `busy`: it
sends only after a fresh sync that reports no running turn, because Hermes waits
for approvals and choices only during one, and it reads the last message after the
turn ended. Where the bridge reports requests, their state decides whether Hermes
waits for something (`hasOpenRequest` in the app); without them, a message that
names `/approve`, `/deny`, `/always` or `/cancel`, or starts with `❓`. The mark
keeps a spoken "yes" from matching the bare words Hermes accepts as approval. It
does not protect a question, which takes any text as its answer, so Talk holds
every message while a request is open. Without `busy` (before the first message, or
with an older bridge) Talk is off.

### Answers by voice

Talk may answer one kind of request: a single open question (`clarify`) that looks
ordinary (`spokenQuestion` in `apps/hermes-chat/src/lib/spoken-answer.ts`). It reads
the question and its choices to the end, only then opens the microphone, and submits
the answer to that request id exactly as a tap does.

- A choice counts if the whole utterance is its name, its number or a clear yes or
  no, and fits no other choice. Other words count only where the question takes
  them, and only after Talk has read them back and heard a clear yes.
- After two unclear answers it asks for a tap. If the request expires, is answered
  elsewhere or is joined by another one, Talk submits nothing.
- Approvals, slash confirmations, questions with several answers and several open
  requests always need a tap or a typed answer.

A question also needs a tap if it, a choice or the user's own words contain a term
for deleting, publishing, deploying, merging, sending, paying, permissions,
credentials, running or "go ahead", in German or English; if it is in another
language; or if it contains code, a path, a link or a sign that a voice would not
say. **This list cannot be complete.** A dangerous question in harmless words gets
through ("Shall I let the old database vanish?"), and so does one that only refers
to an earlier message ("Is option two fine with you?"). A television that says
exactly "yes" or the name of a choice at that moment is taken as the answer. So the
real protection for a dangerous action is Hermes' own command approval, which voice
can never give.

A flag from Hermes would be better than a list, because the agent knows what the
answer sets off. It needs an optional `needs_tap` in the schema of the `clarify`
tool, kept in its pending entry, handed to `send_clarify` and to the `clarify`
server request, and passed on in `HermesChannelRequest` and `clarify.request`. It may
only ever add a tap: the agent can forget it, so the list has to stay.

### How long a request stays open

The card counts down `expiresAt`, which the plugin takes from what Hermes really
waits.

| Request          | Limit in Hermes                                                   |
| ---------------- | ----------------------------------------------------------------- |
| Command approval | `approvals.timeout`, 300 s by default                             |
| Slash confirm    | 300 s, fixed in Hermes (`slash_confirm.DEFAULT_TIMEOUT_SECONDS`)  |
| Question         | `agent.clarify_timeout` (or `clarify.timeout`), 3600 s by default |

In agent chats Hermes says how long it waits only for an approval. Questions have no
countdown there; they close when Hermes withdraws them.

### Approvals in agent chats

An agent chat runs in the bridge's own Hermes process, which asks with a JSON-RPC
request named `approval`. The bridge turns it into an `approval.request` stream
event with a `requestId`, the choices Hermes offers and `secondsLeft`. The same card
as in a channel shows it.

`hermes.chat.approve` needs that `requestId`. The bridge accepts it once, only while
Hermes waits, only in the chat it belongs to and only with a choice it offers, and
gives it to Hermes with Hermes' own id. Without a `requestId`, as from an older app,
it approves nothing: Hermes would then take the oldest request, whatever the user saw.
That app shows "Update the app to answer this approval".

`closedRequest` in a `status` event ends the card on every device, with the `outcome`
if it is known. A device that joins a running turn gets the approvals that are still
open, with the time that is left. History never contains any.

Only a tap answers. Typed and spoken words go nowhere, because a chat takes no
message during a turn, and the tool that Talk uses for questions refuses approvals.

### Approvals in Android notifications

While the app is in the background or closed, a command approval has its own
notification with "Allow once", "Deny" and "Review in app". There is no "Always
allow", no way to answer by voice or text, and no answer without a tap. Tapping
the notification itself opens the app.

The doorbell still does not contain the command. When it says that Hermes asks,
`ChannelService` loads `approvals.html` in a WebView without a window. That page
is the app's own code (`approval-session.ts`) and uses the same ContextVM
connection. It reads the open requests with `hermes.channel.sync` and answers with
`hermes.channel.answer`. The bridge needs no update. While an approval is open, the
service reads again every 15 seconds, for at most five minutes, so an answer given
elsewhere takes the notification down. Until the details are there, and if they
cannot be loaded, the plain notice stays.

- **What it shows:** the channel or agent, Hermes' reason and the whole command.
  `approval-notice.ts` gives buttons only to a command that is short, consists of
  ordinary characters, hides nothing (`| sh`, `base64`, `eval`, `$(…)`, variables, …), contains
  nothing like a secret, and offers both `once` and `deny`. Everything else says
  why and offers only the app. **These lists cannot be complete**, but they only
  ever take buttons away.
- **Locked phone:** the notification says only that Hermes waits, whatever the
  lock screen settings allow, and has no buttons. A tap that arrives anyway sends
  nothing. From Android 12 on, the system also asks to unlock.
- **Which request:** each button is an immutable, one-time intent for one request
  id, choice, account, chat and deadline. Before answering, the page reads the
  request again and compares it with what was shown. If it ended, changed or
  belongs to another account, nothing is sent.
- **Once:** the service records an answer before it is sent, also over a restart.
  If the bridge could not be reached, nothing was sent and the buttons return. If
  the reply was lost, the page asks the bridge what became of it. If that fails
  too, the notification says that the outcome is not known, and has no buttons.
- **Time:** buttons work for five minutes after the request was opened, or less if
  Hermes waits less. After a longer limit the request can still be answered in the
  app.
- **Logout, another account, notifications off:** the notifications and their
  buttons go away at once. An answer on its way is cut off.

Approvals in agent chats have no doorbell. They get a notification only if the
chat was open when the app went to the background and its process still runs. A tap
works also after that. The page then joins the turn (`hermes.chat.watch`) to check
that the same request is still open, and answers with `hermes.chat.approve`.

Limits: Android may delay the network of a sleeping phone, and no notification can
come while the service is not running. An app that the user gave access to all
notifications can read them and press their buttons while the phone is unlocked;
Android offers no protection against that. If the WebView ends the process while
the page loads, the page is not tried again for 15 minutes.

`ApprovalNotificationTest` checks the service and its notifications on a device.
It clears the channel state and changes the screen lock, so use an empty emulator:
`cd apps/hermes-chat/android && ./gradlew connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=ai.hermex.vm.ApprovalNotificationTest`.

## Doorbell

When agent messages arrive, the bridge publishes one event per channel, for its
newest message, to every client that has synced before: kind 1059, signed by the bridge,
`["p", client]`, a 30-day `expiration`, and NIP-44 v2 content holding
`HermesChannelDoorbell`, whose `channel` selects the notification to replace and
the channel a tap opens. The bridge remembers the last seq rung per client and
retries until a relay accepts it, including after a restart.

Relay policy requires kind 1059; the usual app-data kinds are rejected. Real
gift wraps have random authors, so `{kinds:[1059], authors:[bridge], #p:[client]}`
matches doorbells only.

The Android service stores the NIP-44 _conversation key_, never the private
key. The NIP-44 MAC authenticates the bridge; `seq` stops replays. Only the page
that reads and answers approvals (see below) uses the app's stored connection.

## Conversations and helpers

The `hermex` plugin uses the channel id as the Hermes chat id, so the session key
is `agent:main:hermex:dm:<id>`. All channels are conversations of the default
profile: the main agent answers simple requests and hires helpers with Hermes'
own tools (`delegate_task` for short work, kanban for long work), whose results
return to the channel that asked. See `integrations/hermes-channel/README.md`.
