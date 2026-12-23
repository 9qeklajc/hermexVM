import { describe, expect, it } from "vitest";
import { getPublicKey, nip19 } from "nostr-tools";
import { npubFromPublicKey, type HermesConfig } from "./api";
import { channelIdentity, channelNamespace } from "./channel-native";

const secret = (byte: number) => new Uint8Array(32).fill(byte);
const bridge = getPublicKey(secret(2));
const config: HermesConfig = {
  privateKey: "03".repeat(32),
  serverPubkey: bridge,
  relays: ["wss://one.example"],
};

describe("channelIdentity", () => {
  it("rejects hexadecimal keys that are not a curve point", () => {
    const invalid = "f".repeat(64);
    expect(npubFromPublicKey(invalid)).toBeNull();
    expect(npubFromPublicKey(nip19.npubEncode(invalid))).toBeNull();
    expect(channelIdentity({ ...config, serverPubkey: invalid })).toBeNull();
    expect(npubFromPublicKey(bridge)).toBe(nip19.npubEncode(bridge));
  });

  it("namespaces by canonical bridge and client, not by relays or key format", () => {
    const namespace = (change: Partial<HermesConfig> = {}) =>
      channelNamespace(channelIdentity({ ...config, ...change })!);
    expect(namespace()).toMatch(/^[0-9a-f]{64}-[0-9a-f]{64}$/);
    expect(
      namespace({
        privateKey: nip19.nsecEncode(secret(3)),
        serverPubkey: nip19.npubEncode(bridge),
        relays: ["wss://two.example"],
      }),
    ).toBe(namespace());
    expect(namespace({ privateKey: "04".repeat(32) })).not.toBe(namespace());
    expect(namespace({ serverPubkey: getPublicKey(secret(5)) })).not.toBe(
      namespace(),
    );
  });
});
