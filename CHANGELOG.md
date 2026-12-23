# Changelog

## Unreleased

- Agent channel: a durable inbox between local agents and the app. Agents send text and files with `hermex send` or Hermes `send_message`; an Android background service notifies while the app is closed. See `docs/agent-channel.md`.
- The channel shows the conversation's current model and switches it from the model picker. Model search now matches words in any order, across provider and model names.
- A gauge in channels and chats shows how full the agent's context is. Its sheet summarises older messages ("Tidy up") or starts fresh, using Hermes' own commands.
- Several channels: topics with a name, a purpose and their own Hermes conversation, created in the app or with `hermex channel create`. The app starts at the channels; Hermes profiles have their own Agents section.
- Channels have the composer and message actions of the agent chat: record a voice message, long-press any message to copy or reply, and keep an unsent draft per channel until the app closes. Upload and recording notices no longer leave a narrow screen on the left, in both chats.
- Replies can be read aloud with a natural voice for German and English from an optional speech service on the bridge's machine. The phone's voice takes over when the service is missing or slow. See `integrations/hermes-speech`.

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
