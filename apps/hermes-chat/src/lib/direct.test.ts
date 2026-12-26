// @vitest-environment jsdom
import { beforeEach, expect, it } from "vitest";
import {
  directPort,
  fipsAddresses,
  formatFipsAddress,
  keepFipsAddresses,
  parseFipsAddress,
  saveFipsAddress,
} from "./direct";

beforeEach(() => localStorage.clear());

it("reads an address with or without a port", () => {
  const read = (text: string) => parseFipsAddress(text);
  expect(read("[fd00::1]:13010")).toEqual({ host: "fd00::1", port: 13010 });
  expect(read("  [FD00:0:0::1]:1 \n")).toEqual({ host: "fd00::1", port: 1 });
  expect(read("fd00::1")).toEqual({ host: "fd00::1" });
  expect(read("[fd00::1]")).toEqual({ host: "fd00::1" });
  expect(read("fd00:1:2:3:4:5:6:1234")?.host).toBe("fd00:1:2:3:4:5:6:1234");
  for (const empty of ["", "  \n"]) expect(read(empty)).toBeNull();
});

it.each([
  ["192.0.2.1:13010", "IPv6"],
  ["192.0.2.1", "IPv6"],
  ["[::ffff:192.0.2.1]:13010", "IPv6"],
  ["fd00::1:13010", "IPv6"],
  ["fd00::1 :13010", "IPv6"],
  ["[fd00:: 1]:13010", "IPv6"],
  ["[fd00::1:13010", "IPv6"],
  ["[fd00::1%25tun0]:13010", "IPv6"],
  ["http://[fd00::1]:13010", "IPv6"],
  ["bridge.fips:13010", "IPv6"],
  ["[]:13010", "IPv6"],
  ["[fd00::1::2]:13010", "IPv6"],
  ["[2001:db8::1]:13010", "start with fd"],
  ["[fe80::1]:13010", "start with fd"],
  ["[fc00::1]:13010", "start with fd"],
  ["fd::1", "start with fd"],
  ["::1", "start with fd"],
  // A valid address by itself, but hardly what was meant.
  ["fd00::1:9000", "in brackets: [address]:9000"],
  ["[fd00::1]:", "port"],
  ["[fd00::1]:0", "port"],
  ["[fd00::1]:65536", "port"],
  ["[fd00::1]: 80", "port"],
  ["[fd00::1]:80a", "port"],
])("refuses %s", (text, message) => {
  expect(() => parseFipsAddress(text)).toThrow(message);
});

it("keeps the address of each bridge apart", () => {
  const port = directPort("one");
  expect(port.address()).toBeNull();
  port.announced({ host: "fd00::1", port: 13010 });
  saveFipsAddress("one", { host: "fd00::2" });
  expect(port.address()).toEqual({ host: "fd00::2" });
  expect(formatFipsAddress(fipsAddresses("one").announced!)).toBe(
    "[fd00::1]:13010",
  );
  expect(directPort("two").address()).toBeNull();
  saveFipsAddress("two", { host: "fd00::3", port: 1 });
  localStorage.setItem("file-transfer", "fips");
  keepFipsAddresses(["two"]);
  expect(Object.keys(localStorage).sort()).toEqual([
    "file-transfer",
    "fips-address:two",
  ]);
  saveFipsAddress("two", null);
  expect(directPort("two").address()).toBeNull();
  // Whatever is stored passes the same check again.
  localStorage.setItem("fips-address:two", "[2001:db8::1]:1");
  expect(directPort("two").address()).toBeNull();
});
