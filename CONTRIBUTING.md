# Contributing

Thanks for helping. Video Studio is a local desktop app that wraps a paid model
gateway, so the bar for "does it still work for someone else" is high.

## Setup

```bash
git clone https://github.com/HankGuo/video-studio.git
cd video-studio
npm ci
npm start          # runs the local server and opens the workbench
```

For the desktop shell:

```bash
npm run dev        # if you have an Electron dev setup
npm run pack:mac   # or pack:win / pack:linux
```

## Before a PR

```bash
npm test           # server smoke test: 36 assertions
npm run pack       # make sure the desktop build still packages
```

CI runs the smoke test plus a syntax check over every `.js` file on every push.
The smoke test boots the real server on an ephemeral port against an isolated
temporary data directory, so it needs no API key and no model gateway.

## What the smoke test covers

Read `test/server.js` before changing behaviour. It already pins:

- path-traversal rejection and the "outside the data directory" 403,
- DNS-rebinding protection via the `Host` header check,
- the 8 MB upload cap,
- `Range` request handling,
- SSE event streaming,
- the `.part` cleanup guarantee (no orphaned files after deleting a task),
- draft persistence across a restart.

**If you change one of these behaviours, update the smoke test in the same
commit.** A green suite that no longer describes the app is worse than no suite.

## Design rules

- **Local first.** The server binds to `127.0.0.1` and the `Host` check is not
  optional. Do not relax either without a security discussion.
- **No secrets in the repository.** API keys live in the user-data directory,
  never in `main/`, `renderer/` or `desktop/`.
- **Downloads are streamed.** Do not buffer a whole video into memory; use the
  `.part` + stream pattern so a failed download leaves no garbage behind.
- **Every network call needs a timeout.** The gateway can half-open; an
  unbounded `fetch` will hang the UI forever.
- Keep the app dependency-light. The runtime has no npm dependencies —
  Electron is dev-only. Do not add production dependencies without a reason.

## Commit messages

Use conventional prefixes, e.g. `feat:`, `fix:`, `docs:`, `test:`, `refactor:`.
One logical change per commit.

## Reporting security issues

Please follow [SECURITY.md](./SECURITY.md) instead of opening a public issue.

## License

MIT — see [LICENSE](./LICENSE).
