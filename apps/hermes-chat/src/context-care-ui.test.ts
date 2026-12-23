import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatContextCare, ContextCare } from "./components/ContextCare";

const gauge = (
  context: ComponentProps<typeof ContextCare>["context"],
  showPercent = false,
) =>
  renderToStaticMarkup(
    createElement(ContextCare, {
      context,
      showPercent,
      busy: false,
      disabled: false,
      conversation: "c",
      onTidy: async () => {},
      onFresh: () => {},
      freshHelp: "",
    }),
  );

describe("context gauge", () => {
  const opus = { size: 1_000_000, compressAt: 500_000 };

  it("has a text alternative and speaks up near Hermes' threshold", () => {
    expect(gauge({ ...opus, used: 178_235 })).toContain(
      'aria-label="Context: 18 percent full"',
    );
    expect(gauge({ ...opus, used: 470_000 })).toMatch(
      /context-gauge near".*47 percent full, nearly time to tidy up/,
    );
    expect(gauge({ ...opus, used: 90_000 }, true)).toContain("9%");
  });

  it("never shows a percentage it does not know", () => {
    for (const context of [{}, opus, { used: 5_000 }]) {
      const markup = gauge(context, true);
      expect(markup).toContain("fill level not known right now");
      expect(markup).not.toMatch(/\d%|percent/);
    }
    expect(gauge({ ...opus, used: 31_000, estimated: true })).toContain(
      "roughly 3 percent",
    );
  });

  it("is absent in a chat until the bridge has answered", () => {
    expect(
      renderToStaticMarkup(
        createElement(ChatContextCare, {
          client: {} as never,
          agentId: "default",
          chatId: "c",
          model: "m",
          running: false,
          disabled: false,
          onFresh: () => {},
        }),
      ),
    ).toBe("");
  });
});
