# Changelog

## Unreleased

- Agent chats and channels now remember your reading position on this device. A divider shows where new messages begin, and a button jumps to the latest reply and marks the skipped ones as read.
- Agent channel: a durable inbox between local agents and the app. Agents send text and files with `hermex send` or Hermes `send_message`; an Android background service notifies while the app is closed. See `docs/agent-channel.md`.
- The channel shows the conversation's current model and switches it from the model picker. Model search now matches words in any order, across provider and model names.
- A gauge in channels and chats shows how full the agent's context is. Its sheet summarises older messages ("Tidy up") or starts fresh, using Hermes' own commands.
- Several channels: topics with a name, a purpose and their own Hermes conversation, created in the app or with `hermex channel create`. The app starts at the channels; Hermes profiles have their own Agents section.
- Channels have the composer and message actions of the agent chat: record a voice message, long-press any message to copy or reply, and keep an unsent draft per channel until the app closes. Upload and recording notices no longer leave a narrow screen on the left, in both chats.
- Approvals, confirmations and questions from Hermes appear in channels as cards with buttons. A tap answers exactly that request; a typed "yes", "no", "ja" or "nein" works while one is open. Notifications for them do not show the command.
- Talk reads an ordinary question from Hermes aloud and takes a spoken answer to it. Approvals, confirmations and questions about risky actions still need a tap or a typed answer. See `docs/agent-channel.md`.
- Fixed: command approvals show in agent chats, as the same cards as in channels. A tap answers exactly that request; voice never does. Older app versions show them but cannot answer; update the app and the bridge.
- Fixed: questions from the agent show in agent chats again. Newer Hermes versions send them in a form the bridge ignored, so the agent waited for an answer nobody could give.
- Chats and channels no longer read new replies aloud by themselves; the switch for it is gone. Hold a message and choose “Read aloud” to hear it. Talk, also after the name “Matilde”, still speaks its answers.
- Replies can be read aloud with a natural voice for German and English from an optional speech service on the bridge's machine. The phone's voice takes over when the service is missing or slow. See `integrations/hermes-speech`.
- Copying is easier: code blocks have a copy button, a tap copies short code such as paths and keys, and holding a message offers “Select text” to copy a part of it.
- Channels and chats show what they would cost at public API prices, including the agents they hired. A tap shows the parts and models. Settings → Spending has the totals per day and model, with Pi coding sessions apart. These are estimates, not bills; usage without a known price or day is marked. The bridge needs the update too and records days from then on. See `docs/costs.md`.
- Reading aloud keeps the screen on, and goes on when the screen turns off or another app opens, with a notification to pause or stop it. After a call, a stop or a restart of the app, “Continue reading” goes on at the sentence where it ended.
- Talk stays open when the screen turns off, and reads an answer that arrived meanwhile when you are back. The microphone is still never open in the background; a recording that was cut off is kept and offered.
- Fixed: messages spoken while Hermes works are sent also after Talk is closed, in order and each once. Until then they are listed above the composer and can be deleted there.
- Files and recordings can travel directly between the phone and the bridge over a private FIPS mesh, which is much faster. The app chooses the route per transfer, changes it on the way when needed, and goes on over ContextVM from the same point. Settings → File transfer has the choice. The bridge needs the update and one setting; it is off by default. See `docs/direct-transfer.md`.
- Settings → File transfer shows the FIPS address in use and takes another one by hand, per bridge. “Test connection” says which step fails and what to do, and why the last transfer went over ContextVM. The bridge needs no update for it.
- The FIPS address can be a name, such as `my-server.fips:13010`, also with `http://` in front. The app looks it up only inside the mesh VPN.
- Android: command approval notifications offer Allow once and Deny on an unlocked phone for up to five minutes. Long, unclear or secret commands have to be read in the app. See `docs/agent-channel.md`.
- Images, videos and audio in agent chats are stored on the phone while they load, like channel files, so that large ones need little memory and an interrupted one resumes.
- Artifacts: a third section lists the files sent and received in all channels and agent chats, old and archived ones included. Search by name, filter by type or chat, open or share a file, and jump to the message it came with. Nothing is downloaded until you ask for it. Files that were deleted, expired or lie outside the shared folder say so. Agent chats need the bridge update too; with an older bridge only the channels are listed.

## [0.1.4]

### Fixed

- Added the validated one-relay-per-line editor to first-time bridge setup.
- Allowed users to replace a broken relay list from Settings while disconnected.

## [0.1.3]

### Fixed

- Made mobile chat startup faster by restoring cached UI state while authoritative Hermes history loads.
- Improved reconnect safety and conversation history refresh behavior.
- Improved camera uploads with clearer progress feedback.
- Preserved responsive chat rendering and profile state during reconnects.

[0.1.4]: https://github.com/9qeklajc/hermexVM/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/9qeklajc/hermexVM/compare/v0.1.2...v0.1.3
