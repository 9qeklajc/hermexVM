import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { HERMES_CHANNEL_REQUEST_NOTICE } from "@contexcgi/protocol";

const read = (path: string) =>
  readFileSync(
    new URL(`../android/app/src/main/${path}`, import.meta.url),
    "utf8",
  );

it("keeps the Android service in step with the protocol and the app", () => {
  const java = (name: string) => read(`java/ai/hermex/vm/${name}.java`);
  expect(java("ChannelDoorbell")).toContain(
    `"${HERMES_CHANNEL_REQUEST_NOTICE}"`,
  );
  const store = readFileSync(new URL("lib/store.tsx", import.meta.url), "utf8");
  const key = /const STORAGE_KEY = "([^"]+)"/.exec(store)![1]!;
  expect(java("ChannelState")).toContain(`"${key}"`);
});

it("has buttons that need an unlocked phone and cannot be reached from outside", () => {
  const notices = read("java/ai/hermex/vm/ApprovalNotices.java");
  expect(notices).toContain(".setAuthenticationRequired(true)");
  expect(notices).toContain("VISIBILITY_PRIVATE");
  expect(notices).toContain(".setLocalOnly(true)");
  expect(notices).not.toMatch(/RemoteInput|FLAG_MUTABLE|CarExtender/);
  const service = /<service\s+android:name="\.ChannelService"[^>]*>/.exec(
    read("AndroidManifest.xml"),
  )![0];
  expect(service).toContain('android:exported="false"');
});

it("has every text in German too", () => {
  const names = (path: string) =>
    [...read(`res/${path}/approval.xml`).matchAll(/name="(\w+)"/g)].map(
      (match) => match[1],
    );
  expect(names("values-de")).toEqual(names("values"));
});
