# tor in the tab

`tor` 0.4.9.18, OpenSSL 3.5.10, libevent 2.1.12 and zlib 1.3.1, compiled with Emscripten 7.0.5. `tor/build.sh` downloads the sources
and checks their hashes. The same sources and tools give the same `tor.js` byte for byte.

## What the browser needs instead of the system

- `workqueue.c` takes the place of one module of `tor`. The original gives heavy work to threads, ours does it in turn: threads in
  a browser need special server headers. It repeats an internal interface (`src/lib/evloop/workqueue.h`), so compare it when `tor`
  is updated.
- `sockopt.c` answers success to `setsockopt`. Without it `tor` closes accepted connections.
- `pre.js` replaces `listen` and `accept`, because a tab cannot listen on a port, and puts our class in place of `WebSocket`.

## How the page talks to it

- `src/tor/worker.ts` runs `tor` in a Web Worker: a hidden tab slows down the timers of a page, but not of a Worker.
- Other addresses are opened through `SocksPort`. The lane is the SOCKS user name, so different lanes take different circuits.
- Our own addresses are made with `ADD_ONION` through `ControlPort`. Both ports are visible only inside the tab.
- An address counts as ready when three relays have accepted its descriptor.
- Sometimes the first connection hangs for 45 to 120 seconds: a circuit is not built, or a relay does not give the descriptor.
  After 10 seconds the page starts another attempt on a new circuit, four at most. The parameters of `tor` are not changed.
- The Tor Project has two Snowflake bridges. The page takes the second one only when the first does not open a connection: in three
  measurements of each on 31 December 2026 the second was about half as fast, with twice the delay.
- By itself the Snowflake bridge sends a third of its packets twice, because it takes late answers for losses. `src/tor/snowflake.ts`
  makes it more patient. This layer is below `tor` and changes nothing in it.
- `src/tor/saved-state.ts` keeps the entry guards and the network directory in IndexedDB, about 9 MB, apart for every bridge.
  Lasting guards matter for anonymity. No `.onion` keys are stored. One tab writes, the others read.
- Any bridge sees the IP address of the tab and the amount of traffic. If both sides use one bridge, it can link them by time.

## Rules

- Do not shorten circuits, change the windows or parameters of `tor`, or turn off the saved guards for the sake of speed.
- Do not write links, seeds, tokens or IP addresses to the log.
- Rebuild after every security fix in `tor` or OpenSSL.

## Checked on 31 December 2026

| Real Tor network, 5 MB | Result |
|---|---|
| Snowflake, two tabs | whole, 24 to 28 s |
| Own bridge, two tabs | whole, 18 to 21 s |
| Tor Browser 16 on Linux downloads and shares | whole, 18 to 28 s |
| Return after a reload | the same entry guards |

On the private network 20 MB arrive whole even when the bridge breaks or goes silent halfway.

Not checked: a real phone, Safari, a tab hidden for hours, files over 50 MB, sleep and network changes, a damaged saved state.
OpenSSL is built without assembler, and its protection against timing attacks in WebAssembly was not examined.
