# Estimated costs

The figure next to a channel's subtitle or a chat's model says what its AI usage
would cost at public API prices. It is not a bill: a model on a subscription costs
nothing extra. Settings → Spending has everything per day and per model.

## Where the numbers come from

- **Hermes:** `session_model_usage` in each profile's `state.db`, opened read only.
  It includes helper tasks (vision, compression, approvals). Hermes' own
  `estimated_cost_usd` is not used.
- **Prices:** Hermes' copy of the models.dev list (`models_dev_cache.json`): the
  maker's price, else OpenRouter's. Today's prices apply to old usage too. Surcharges
  for very long requests are not in the estimate. Text that Claude saves is priced at
  the one-hour rate, twice the input price, because Claude Code saves nearly all of it
  that way; the list only has the five-minute rate.
- **No known price:** the tokens are shown without an amount, and the total gets a
  "+" and a note. They never count as 0.
- **Pi:** the session files under `~/.pi/agent/sessions`
  (`HERMES_BRIDGE_PI_SESSIONS`). Pi is a separate figure and never part of the Hermes
  one. Calls that are in several files (forks, subagent transcripts) count once.
  Summaries that Pi writes when compacting appear as "Unknown model".
- **Routstr:** real payments in sats are not shown or mixed in.

## What belongs to a conversation

The conversation, what it continued as after a compression, and every agent it
hired, at any depth. Branches and fresh starts are conversations of their own; a
channel adds up all conversations it has had.

## Days

Hermes only keeps running totals per conversation. The bridge reads them every five
minutes and books the growth on that day, in `costs.db` in its data directory. The
record stays when a conversation is deleted. Usage from before the first reading has a
day only if it began and ended on the same one; the rest is under "Day unknown".
The same goes for usage while the bridge was off for more than a day. Pi's entries
have a time of their own, so their days are exact. The first read of the Pi files
runs in the background.

## Claude through hermes-claude-bridge

Older versions of that bridge reported new and cached-for-later input as one number.
All of it is priced as cache writes, which is what nearly all of it is. The app
mentions this while such usage is part of a figure.

## Protocol

- `hermes.costs.chat` with `{agentId, chatId}` or `{channel}`
- `hermes.costs.summary`

Both need an allowlisted client and return model names and numbers, no text. The app
shows no figure with a bridge that lacks them; older apps never ask.
