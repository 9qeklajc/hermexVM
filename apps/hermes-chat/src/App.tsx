import type { Screen } from "./lib/navigation";
import { AppProvider, useConnectionState, useNav } from "./lib/store";
import { ConnectScreen } from "./screens/Connect";
import { AgentsScreen } from "./screens/Agents";
import { ArtifactsScreen } from "./screens/Artifacts";
import { ChannelScreen } from "./screens/Channel";
import { ChannelsScreen } from "./screens/Channels";
import { ChatsScreen } from "./screens/Chats";
import { CachedChatScreen, ChatScreen } from "./screens/Chat";
import { SettingsScreen } from "./screens/Settings";
import { ProfileSettingsScreen } from "./screens/ProfileSettings";
import { SpendingScreen } from "./screens/Spending";
import { TabBar } from "./components/TabBar";
import { Spinner } from "./components/ui";
import { connectionGate } from "@contexcgi/client";

function renderScreen(screen: Screen, hasClient: boolean) {
  switch (screen.kind) {
    case "connect":
      return <ConnectScreen />;
    case "agents":
      return <AgentsScreen />;
    case "channels":
      return <ChannelsScreen />;
    case "channel":
      return <ChannelScreen id={screen.channel} seq={screen.seq} />;
    case "artifacts":
      return <ArtifactsScreen view={screen.view} />;
    case "settings":
      return <SettingsScreen />;
    case "spending":
      return <SpendingScreen />;
    case "profile-settings":
      return (
        <ProfileSettingsScreen
          agentId={screen.agentId}
          agentName={screen.agentName}
          currentModel={screen.currentModel}
        />
      );
    case "chats":
      return (
        <ChatsScreen agentId={screen.agentId} agentName={screen.agentName} />
      );
    case "chat":
      return !hasClient && screen.chatId ? (
        <CachedChatScreen
          agentId={screen.agentId}
          agentName={screen.agentName}
          chatId={screen.chatId}
          title={screen.title}
        />
      ) : (
        <ChatScreen
          agentId={screen.agentId}
          agentName={screen.agentName}
          chatId={screen.chatId}
          title={screen.title}
          find={screen.find}
        />
      );
  }
}

function Shell() {
  const nav = useNav();
  const {
    ready,
    config,
    client,
    status,
    transportReplacing,
    error,
    reconnect,
    disconnect,
    bridges,
    activeBridgeId,
    activeBridgeName,
    switchBridge,
  } = useConnectionState();
  const gate = connectionGate({
    ready,
    hasConfig: Boolean(config),
    hasClient: Boolean(client),
    status,
  });
  const top = nav.stack[nav.stack.length - 1] ?? { kind: "connect" as const };
  // Channels and their files are listed offline; the rest needs the bridge.
  const offlineScreen =
    ready &&
    Boolean(config) &&
    (top.kind === "channels" ||
      top.kind === "channel" ||
      top.kind === "artifacts");
  if (gate === "loading" && !offlineScreen) {
    return (
      <div className="app app--loading">
        <Spinner />
      </div>
    );
  }
  if (gate === "recovery" && !offlineScreen) {
    return (
      <div className="app">
        <div className="connect-screen">
          <div className="connect-form">
            <h2>{activeBridgeName ?? "Bridge"} is offline</h2>
            <div className="form-error" style={{ whiteSpace: "pre-wrap" }}>
              {error ?? "Connection interrupted. Your session is saved."}
            </div>
            <button className="button primary" onClick={reconnect}>
              Retry connection
            </button>
            {bridges.length > 1 ? (
              <div className="recovery-bridges">
                <span>Or switch bridge</span>
                {bridges
                  .filter((bridge) => bridge.id !== activeBridgeId)
                  .map((bridge) => (
                    <button
                      type="button"
                      className="button secondary"
                      key={bridge.id}
                      onClick={() => switchBridge(bridge.id)}
                    >
                      Connect to {bridge.name}
                    </button>
                  ))}
              </div>
            ) : null}
            <button
              className="button secondary"
              onClick={() => void disconnect()}
            >
              Remove saved bridges
            </button>
          </div>
        </div>
        <TabBar current="agents" />
      </div>
    );
  }
  if (client && config && top.kind === "connect") {
    return (
      <div className="app app--loading">
        <Spinner />
      </div>
    );
  }
  const screen =
    config || top.kind === "connect" ? top : { kind: "connect" as const };
  return (
    <div
      className="app"
      key={
        screen.kind === "channel"
          ? `channel:${screen.channel}`
          : `${screen.kind}:${nav.stack.length}`
      }
    >
      {gate === "recovery" ? (
        <div className="connection-banner">
          {activeBridgeName ?? "Bridge"} is offline.{" "}
          <button type="button" onClick={reconnect}>
            Retry
          </button>
        </div>
      ) : (gate === "reconnecting" ||
          transportReplacing ||
          (offlineScreen && !client)) &&
        screen.kind !== "chat" ? (
        <div className="connection-banner">Reconnecting in the background…</div>
      ) : null}
      {renderScreen(screen, Boolean(client))}
    </div>
  );
}

export function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
