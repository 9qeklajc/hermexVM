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
  expect(read("http://[FD00::1]:13010/")).toEqual(read("[fd00::1]:13010"));
  expect(read("http://fd00::1")).toEqual({ host: "fd00::1" });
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
  ["http://", "IPv6"],
  ["http:///", "IPv6"],
  ["https://my-server.fips:13010", "Only http://"],
  ["https://[fd00::1]:13010", "Only http://"],
  ["ftp://my-server.fips", "Only http://"],
  ["http://me:pw@my-server.fips:13010", "user name"],
  ["me@[fd00::1]:13010", "user name"],
  ["http://my-server.fips:13010/files", "everything after"],
  ["my-server.fips//", "everything after"],
  ["my-server.fips?a=1", "everything after"],
  ["[fd00::1]:13010/#a", "everything after"],
  ["my-server", "end in .fips"],
  ["localhost:13010", "end in .fips"],
  ["my-server.fips.example.com:13010", "end in .fips"],
  ["my-server.fips.", "end in .fips"],
  ["my-serverfips", "end in .fips"],
  [".fips", "not a valid name"],
  ["a..fips", "not a valid name"],
  ["-a.fips", "not a valid name"],
  ["my server.fips", "not a valid name"],
  ["b\u00fccher.fips", "not a valid name"],
  [`${"a".repeat(64)}.fips`, "not a valid name"],
  ["my-server.fips:", "port"],
  ["http://my-server.fips:0/", "port"],
  ["my-server.fips:65536", "port"],
  ["my-server.fips:13010:1", "IPv6"],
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

it.each([
  ["my-server.fips", "my-server.fips"],
  ["my-server.fips:13010", "my-server.fips:13010"],
  ["http://my-server.fips:13010", "my-server.fips:13010"],
  [" HTTP://My-Server.FIPS:13010/ ", "my-server.fips:13010"],
  // Not port 80: a missing port is always the one of the bridge.
  ["http://my-server.fips/", "my-server.fips"],
  ["http://my-server.fips:80", "my-server.fips:80"],
  ["files.my-server.fips/", "files.my-server.fips"],
  [`npub1${"q".repeat(58)}.fips:1`, `npub1${"q".repeat(58)}.fips:1`],
  ["http://[fd00::1]", "[fd00::1]"],
])("stores %s as %s", (typed, stored) => {
  saveFipsAddress("one", parseFipsAddress(typed));
  expect(localStorage.getItem("fips-address:one")).toBe(stored);
  expect(formatFipsAddress(directPort("one").address()!)).toBe(stored);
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
