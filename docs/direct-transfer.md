# Direct file transfer over FIPS

Files and recordings normally travel through ContextVM as small encrypted pieces,
one after another, over Nostr relays. When the phone and the bridge are nodes of
one private FIPS mesh, the bytes can take a direct path instead. Chat, approvals
and all control calls stay on ContextVM.

```
app ── ContextVM: "open this file or upload" ──▶ bridge
    ◀─ address, port, ticket, secret, expiry ──
    ── HTTP over the mesh: probe, then bytes ──▶
    ── ContextVM: finish the upload ───────────▶  (checksum, exactly once)
```

## Setup

1. Set `HERMES_BRIDGE_DIRECT_ADDRESS=[mesh address]:port` for the bridge. The
   address must be the machine's own one in `fd00::/8`.
2. If a forwarder owns the mesh port and passes it on to this machine, as FIPSNet
   does on Linux devices it manages, also set
   `HERMES_BRIDGE_DIRECT_LISTEN=127.0.0.1:port`. Without it the bridge listens on
   the mesh address itself. Other addresses, `0.0.0.0` and `::` are refused.
3. Allow the phone, and only the phone, to reach the port in the mesh's policy.
4. On the phone, select the app in the mesh VPN and keep the VPN on.

The bridge logs `[direct] ready`. Without its mesh address it logs that it waits,
tries again every 15 seconds and otherwise works as usual. Every direct transfer
leaves a line with its size and duration, without names.

Settings → File transfer has three choices: **Automatic** (default), **FIPS only**
and **ContextVM only**. Progress shows "via FIPS" or "via ContextVM".

## How the route is chosen

- In Automatic, a transfer over 64 KiB asks for a ticket if the phone has a VPN
  with a mesh address. The bridge must then prove itself within 2 seconds.
- If that fails, the transfer runs over ContextVM and the app looks again in the
  background after 15 seconds, then less often, up to every 2 minutes. When the
  path appears, the same transfer moves to it. Another network resets the wait.
- If the direct path breaks off, or is silent for 10 seconds, ContextVM goes on
  from the bytes on disk (download) or the chunks the bridge has (upload).
- The SHA-256 of the whole file is checked on every route. A direct download with
  a wrong one is loaded once more over ContextVM.
- Old apps never ask for tickets; old bridges do not know the call. Both use
  ContextVM.

## Protocol

`hermes.direct.open` takes a `target` (`channel`, `file` or `upload`) and returns
a ticket, or null while the bridge does not listen. The checks are those of the
ContextVM tools for the same target; an upload belongs to the client that began it.

| Request                     | Meaning                                          |
| --------------------------- | ------------------------------------------------ |
| `GET /v1/hello`             | prove that the bridge knows the secret           |
| `GET /v1/file?from=BYTE`    | the ticket's file from this byte to its end      |
| `PUT /v1/chunks?from=INDEX` | whole chunks of the ticket's upload, up to 2 MiB |

Requests carry `Authorization: Hermex TICKET:NONCE:MAC`, where MAC is
HMAC-SHA256 with the ticket's secret over method, path and nonce. The answer's
`X-Hermex-Proof` is the same over `answer` and the nonce. The secret itself is
never sent over HTTP. A nonce works once; a ticket lasts 10 minutes, for one file
or upload. Requests with an `Origin` header are refused: only native code connects.

Limits: 256 MiB per file, one running transfer per ticket, 32 connections, 30
seconds of silence, 2 minutes per upload request, one hour per download.

## Security

- FIPS encrypts between the two nodes; HTTP inside it is not encrypted again. The
  app therefore accepts only literal addresses in `fd00::/8` and binds every
  connection to a VPN that has such an address and a route to the bridge. If the
  VPN goes away, the transfer fails instead of using another network.
- A wrong host at the same address cannot answer the probe, so it gets no file
  content and no secret. It learns a ticket id and that a transfer was tried.
- What remains: someone who can read or change traffic inside the VPN itself, for
  example the operator of a different VPN that claims the same addresses and
  relays them, could read file contents. Changed contents fail the checksum.
- A bridge without required ContextVM encryption refuses to offer the path,
  because relays would see the secrets.
