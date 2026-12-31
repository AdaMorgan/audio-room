# audio-room

Voice, camera and files between browsers through Tor. Everything runs inside the tab: nothing to install and no server.

- **Room**: https://adamorgan.github.io/audio-room/. The creator's tab is the room, others come by a link. The sound and the picture
  go through Tor. If both sides agree, they go directly over WebRTC: faster, but the members see each other's IP addresses. Tor then
  only introduces the two sides. If the direct connection does not open, the page says why and offers to continue through Tor.
- **File page**: `out/files.html`, one file that opens from the disk. The tab shares a file at an `.onion` address, and another tab
  or Tor Browser downloads it.

## How it works

```
tab ─► bridge ─► Tor network ◄─ bridge ◄─ tab
```

The official `tor` runs in the tab, compiled to WebAssembly from unchanged sources. A browser cannot open TCP connections, so `tor`
reaches the network over a WebSocket bridge: Snowflake of the Tor Project by default, or your own from `server/`.
Details are in [docs/tor.md](docs/tor.md).

| Folder | What is inside |
|---|---|
| `src/room/` | the room: page, sound, picture, direct connection, debug panel |
| `src/files/` | the file page, a small HTTP server inside the tab, download over four circuits |
| `src/tor/` | `connectTor()`, the Worker with `tor`, Snowflake, saved entry guards |
| `tor/` | the compiled `tor.js`, its build script and three small replacements for the browser |
| `server/` | your own bridge |
| `test/` | tests |
| `site/` | what GitHub Pages publishes, built by `npm run build` |

## Build

```sh
npm install
npm run build        # site/ and out/files.html
npm run check        # types
bash tor/build.sh    # only to rebuild tor.js: Linux or WSL
```

A push to `main` publishes `site/`.

## Test

```sh
npm test                      # the bridge, the file transfer, calls on the real page. Nothing leaves the computer
node test/live.mjs            # a call through the real Tor network
node test/live-files.mjs      # a file through the real Tor network
```

A private Tor network, on Linux or WSL with `tor` and Chrome installed:

```sh
cd test && npm install && npm run up
node e2e.mjs                                  # Snowflake
node e2e.mjs --bridge relay                   # your own bridge
node e2e.mjs --mb 20 --delay 150 --fault kill # a slow network and a break, or --fault freeze
npm run down
```

## Your own bridge

`npm run files` serves the file page and the bridge on `localhost:8080` (`HOST`, `PORT`). It must stand where Tor is not blocked,
behind HTTPS. Its address is `wss://<your host>/tor`; enter it on the file page or in the room, each member only for themselves. The bridge connects only to Tor relays, so it is not an open proxy. It sees the IP address of the tab and the amount
of traffic, but not the content. Do not put it on a server whose address must stay hidden.

## Your own STUN or TURN server

For direct rooms only. Some networks drop direct packets, and then a call can go through a TURN server, for example
[coturn](https://github.com/coturn/coturn). The creator enters it on the page before opening the room: `turn:relay.example.com:3478`
with a login and a password. Guests who join directly get it through Tor and type nothing, so both sides use port 3478, which is often
open where others are closed. A guest may also enter a TURN server of their own, which then comes first. The page still tries the
direct way first.

The password is not in the room link, but anyone who joins an open room directly can read it, so use one made only for this and change
it from time to time. The browser keeps it without encryption. The server sees both IP addresses, but not the content.

## Limits

- There was no independent audit. The Tor Project does not support `tor` in a browser.
- An address answers only while its tab is open.
- The public Snowflake bridge lives on donations and is not meant for large files.

## Third-party code

`tor/tor.js` contains tor, OpenSSL, libevent, zlib and the Emscripten runtime, see `tor/licenses/`. The Snowflake protocol comes from
[tor-ts](https://github.com/kumavis/tor-ts) (MIT).
