import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageActions, useMessagePress } from "./components/MessageActions";
import {
  EMPTY_CHANNEL,
  MAIN_CHANNEL,
  type ChannelSnapshot,
} from "./lib/channel";
import { updateChannelDraft } from "./lib/channel-draft";
import { formatReplyMessage } from "./lib/chat";
import { queryKeys } from "./lib/query";
import { channelVoiceKey } from "./lib/voice-draft";
import { ChannelScreen } from "./screens/Channel";
import { ChatScreen } from "./screens/Chat";

const mocks = vi.hoisted(() => ({
  client: {} as object | null,
  state: {} as unknown,
}));

vi.mock("./lib/store", () => {
  const connection = () => ({
    client: mocks.client,
    waitForClient: vi.fn(),
    activeBridgeId: "bridge",
    isClientCurrent: () => true,
    transportReplacing: false,
  });
  return {
    activityKey: (agent: string, chat: string) => `${agent}/${chat}`,
    useActivity: () => ({ running: new Set(), snapshotSeq: 0 }),
    useConnection: connection,
    useConnectionState: connection,
    useNav: () => ({ stack: [], push: vi.fn(), pop: vi.fn() }),
  };
});
vi.mock("./lib/channel-context", () => ({
  useChannel: () => ({
    engine: { snapshot: () => mocks.state },
    namespace: "bridge",
    state: mocks.state,
    active: true,
  }),
}));

const file = (name: string) => ({
  ...{ name, mimeType: "", sizeBytes: 1, sha256: name },
});
const show = (change: Partial<ChannelSnapshot> = {}) => {
  mocks.state = {
    ...EMPTY_CHANNEL,
    availability: "available",
    cursor: { storeId: "s", seq: 3 },
    ...change,
  } satisfies ChannelSnapshot;
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ChannelScreen id="phone" />
    </QueryClientProvider>,
  );
};
const draftKey = channelVoiceKey("bridge", "phone");
const sendButton = (html: string) =>
  /<button[^>]*aria-label="Send message"[^>]*>/.exec(html)?.[0];

beforeEach(() => {
  mocks.client = {};
  updateChannelDraft(draftKey, () => ({ text: "", files: [], reply: null }));
});
afterEach(() => vi.useRealTimers());

describe("channel composer", () => {
  it("has the controls of the agent chat in the same order", () => {
    const html = show();
    const at = [
      "<textarea",
      'aria-label="Attach"',
      'aria-label="Preparing voice recording"',
      'aria-label="Send message"',
    ].map((part) => html.indexOf(part));
    expect(at.every((index) => index > 0)).toBe(true);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(html).toContain('enterKeyHint="enter"');
  });

  it("can send an attachment without text", () => {
    expect(sendButton(show())).toContain("disabled");
    updateChannelDraft(draftKey, () => ({
      files: [{ id: "f", filename: "photo.jpg", sizeBytes: 3 } as never],
    }));
    const html = show();
    expect(html).toContain("Remove photo.jpg");
    expect(sendButton(html)).not.toContain("disabled");
  });

  it("keeps the draft but sends nothing while offline", () => {
    updateChannelDraft(draftKey, () => ({ text: "for later" }));
    mocks.client = null;
    const html = show();
    expect(html).toContain("for later</textarea>");
    expect(sendButton(html)).toContain("disabled");
  });

  it("has no composer or reply preview in an archived channel", () => {
    updateChannelDraft(draftKey, () => ({
      reply: { author: "You", text: "old" },
    }));
    expect(show()).toContain("Reply to You");
    const html = show({ channels: [{ ...MAIN_CHANNEL, archivedAt: 1 }] });
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("Reply to You");
  });
});

describe("message actions", () => {
  it("open from received, sent and pending channel messages", () => {
    const html = show({
      messages: [
        {
          ...{ seq: 1, id: "a", from: "agent", sender: "builder", at: 1 },
          ...{ text: "It is done", files: [] },
        },
        {
          ...{ seq: 2, id: "b", from: "client", at: 2, files: [] },
          text: "/model glm-5 --provider z --session",
        },
        {
          ...{ seq: 3, id: "c", from: "client", at: 3, text: "" },
          files: [file("a.pdf")],
        },
      ],
      replies: [{ id: "d", text: "not sent yet", fileIds: [], at: 4 }],
    });
    for (const label of [
      "builder: It is done",
      "You: Switch to GLM 5 (z)",
      "You: a.pdf",
      "You: not sent yet",
    ])
      expect(html).toContain(`aria-label="${label}. Open message actions"`);
    expect(html.match(/message-pressable/g)).toHaveLength(4);
  });

  it("open from commands and answers about the context, not from the divider", () => {
    const html = show({
      messages: [
        {
          ...{ seq: 1, id: "a", from: "client", at: 1, files: [] },
          text: "/compress here 3",
        },
        {
          ...{ seq: 2, id: "b", from: "agent", at: 2, files: [] },
          text: "Compressed: 9 → 4 messages",
        },
        {
          ...{ seq: 3, id: "c", from: "client", at: 3, files: [] },
          text: "/new",
        },
        {
          ...{ seq: 4, id: "d", from: "agent", at: 4, files: [] },
          text: "✨ Session reset!",
        },
      ],
    });
    expect(html).toContain("<strong>Tidied up.</strong>");
    for (const label of ["You: Tidy up", "You: Start fresh"])
      expect(html).toContain(`aria-label="${label}. Open message actions"`);
    expect(html).toContain(
      '<div class="fresh-start-divider">Agent started fresh here</div><div class="bubble-row assistant message-pressable"',
    );
    expect(html.match(/message-pressable/g)).toHaveLength(4);
  });

  it("shows a sent reply with its quote, also without text", () => {
    const target = { author: "Agent", text: "one\ntwo" };
    for (const answer of ["my answer", ""]) {
      const html = show({
        replies: [{ id: "d", text: formatReplyMessage(target, answer), at: 4 }],
      });
      expect(html).toContain(
        '<div class="sent-reply"><strong>Agent</strong><span>one\ntwo</span></div>',
      );
      expect(html).not.toContain("Replying to Agent:\n");
      expect(html).toContain(answer);
    }
  });

  it("open on a long press, a right click or Enter", () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    vi.stubGlobal("navigator", {});
    const onOpen = vi.fn();
    let props = {} as ReturnType<typeof useMessagePress>;
    const Row = () => {
      props = useMessagePress({
        ...{ author: "You", text: "x", enabled: true },
        onOpen,
      });
      return null;
    };
    renderToStaticMarkup(<Row />);
    const at = (clientX: number) =>
      ({ clientX, clientY: 0, pointerType: "touch" }) as never;

    props.onPointerDown(at(0));
    vi.advanceTimersByTime(300);
    props.onPointerUp();
    props.onPointerDown(at(0));
    props.onPointerMove(at(20)); // scrolling
    vi.advanceTimersByTime(1_000);
    expect(onOpen).not.toHaveBeenCalled();

    props.onPointerDown(at(0));
    vi.advanceTimersByTime(600);
    expect(onOpen).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    const preventDefault = vi.fn();
    props.onContextMenu({ preventDefault } as never);
    expect(onOpen).toHaveBeenCalledTimes(2);

    const { onKeyDown } = props as unknown as {
      onKeyDown: (event: object) => void;
    };
    const row = {};
    const key = { key: "Enter", currentTarget: row, preventDefault };
    onKeyDown({ ...key, target: {} }); // a button inside the message
    expect(onOpen).toHaveBeenCalledTimes(2);
    onKeyDown({ ...key, target: row });
    expect(onOpen).toHaveBeenCalledTimes(3);
    vi.unstubAllGlobals();
  });

  it("keep their markup in the agent chat", () => {
    const queries = new QueryClient();
    queries.setQueryData(queryKeys.history("bridge", "default", "c1"), {
      chatId: "c1",
      messages: [
        { role: "user", text: "hi there", ordinal: 1 },
        { role: "assistant", text: "hello", ordinal: 2 },
      ],
    });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queries}>
        <ChatScreen agentId="default" agentName="Hermes" chatId="c1" />
      </QueryClientProvider>,
    );
    expect(html).toContain(
      '<div class="bubble-row user message-pressable" role="button" tabindex="0" aria-label="You: hi there. Open message actions">',
    );
    expect(html).toContain(
      '<div class="bubble-row assistant message-pressable" role="button" tabindex="0" aria-label="Assistant: hello. Open message actions">',
    );
    expect(
      renderToStaticMarkup(
        <MessageActions onClose={() => {}}>
          <button type="button">Copy</button>
        </MessageActions>,
      ),
    ).toBe(
      '<div class="modal-backdrop"><div class="message-actions" role="dialog" aria-modal="true" aria-label="Message actions"><button type="button">Copy</button></div></div>',
    );
  });
});
