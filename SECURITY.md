# Security Policy

Video Studio is a **local desktop application**. It runs on your machine, talks
to a model gateway over the network, and stores API keys on disk.

## Supported versions

| Version | Supported |
|---|---|
| `main` (latest release) | ✅ |
| Older commits | ❌ |

## Reporting a vulnerability

Please open a **private security advisory** on GitHub (Security → Report a
vulnerability) rather than a public issue. Include the reproduction path and
the commit you tested.

You can expect an acknowledgement within 72 hours and an assessment within 7
days.

## Scope and threat model

The server binds to `127.0.0.1` only and rejects requests whose `Host` header
is not a loopback name. This is a deliberate defence against DNS rebinding, and
it is the right shape for a local tool: **keep it that way.**

In scope:

- **Bypassing the loopback bind or the Host check**, which would let a
  malicious web page reach the local server from a browser.
- **Path traversal in media upload, download or the `_download` endpoint**, or
  serving files outside the data directory.
- **API key exposure** — a key leaking into a log, an error message, an SSE
  payload, or a file that gets committed.
- **Request smuggling or a body-size bypass** that defeats the 8 MB upload cap.
- **Command injection** in any path that shells out (model discovery, download
  handling).

Out of scope:

- The server running on a non-loopback interface. It is designed not to; if
  you deliberately reconfigure it, you own the exposure.
- The security of the upstream model gateway (`tokendance.space`). Report those
  to them.
- Denial of service from a local user who already owns the machine.

## Guidance for users

- The application stores your gateway key in the local user-data directory.
  Treat that directory as a secret: back it up carefully, do not sync it to a
  public location, and do not commit it.
- If the machine is shared, use a per-user OS account — the app has no
  multi-tenant authentication by design.
- The OAuth one-click authorisation flow uses a loopback callback to the system
  browser. If that flow ever requests a callback on a non-loopback address,
  treat it as a vulnerability and report it.
