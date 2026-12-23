import { useState } from "react";
import {
  HERMES_MAIN_CHANNEL_ID,
  type HermesChannel,
} from "@contexcgi/protocol";
import { ChannelSheet } from "../components/ChannelSheet";
import { TabBar, UnreadBadge } from "../components/TabBar";
import {
  Avatar,
  EmptyState,
  HermesMark,
  SettingsButton,
  TopBar,
  WorkingDot,
} from "../components/ui";
import { channelList, newChannelId } from "../lib/channel";
import { useChannel } from "../lib/channel-context";
import { messagePreview } from "../lib/channel-model";
import { formatChatTime } from "../lib/chat";
import { useConnectionState, useNav } from "../lib/store";

/** The start screen: every topic the user talks about with the main agent. */
export function ChannelsScreen() {
  const { engine, state } = useChannel();
  const { activeBridgeName } = useConnectionState();
  const nav = useNav();
  const [creating, setCreating] = useState(false);
  const { active, archived } = channelList(state);
  const online = Boolean(state.connection);

  const row = (channel: HermesChannel) => {
    const { last, unread = 0 } = state.summaries.get(channel.id) ?? {};
    const working =
      online && !channel.archivedAt && state.agents[channel.id]?.busy;
    return (
      <button
        type="button"
        className="row"
        key={channel.id}
        onClick={() => nav.push({ kind: "channel", channel: channel.id })}
      >
        <Avatar name={channel.name} />
        <div className="row-body">
          <div className="row-top">
            <span className="row-title">{channel.name}</span>
            {working ? <WorkingDot /> : null}
            {last ? (
              <span className="row-time">{formatChatTime(last.at / 1000)}</span>
            ) : null}
          </div>
          <div className="row-preview channel-preview">
            {working ? (
              <span className="working-text">working…</span>
            ) : last ? (
              messagePreview(last)
            ) : channel.id === HERMES_MAIN_CHANNEL_ID ? (
              "Talk to your main agent about anything"
            ) : (
              channel.purpose || "No messages yet"
            )}
          </div>
        </div>
        {channel.archivedAt ? null : <UnreadBadge count={unread} />}
      </button>
    );
  };

  return (
    <div className="screen">
      <TopBar
        title="Channels"
        subtitle={activeBridgeName ?? undefined}
        leading={
          <div className="topbar-logo">
            <HermesMark size={28} />
          </div>
        }
        trailing={
          <>
            {state.multiple ? (
              <button
                type="button"
                className="button primary compact"
                disabled={!online}
                onClick={() => setCreating(true)}
              >
                New channel
              </button>
            ) : null}
            <SettingsButton />
          </>
        }
      />
      {state.availability === "unavailable" ? (
        <div className="list">
          <EmptyState
            title="This bridge has no channels"
            hint="Update the bridge to use them. Your profiles are under Agents."
          />
        </div>
      ) : (
        <div className="list">
          {active.map(row)}
          {archived.length ? (
            <details className="channel-archive">
              <summary>Archived ({archived.length})</summary>
              {archived.map(row)}
            </details>
          ) : null}
        </div>
      )}
      <TabBar current="channels" />
      {creating && engine ? (
        <ChannelSheet
          onClose={() => setCreating(false)}
          onSave={async (name, purpose) => {
            const id = newChannelId(name, engine.snapshot().channels);
            await engine.saveChannel({ id, name, purpose });
            nav.push({ kind: "channel", channel: id });
          }}
        />
      ) : null}
    </div>
  );
}
