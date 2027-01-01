// node --test test/unit.mjs: the bridge, the file transfer and what the two sides of a call tell each other, without any network
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { test } from "node:test";
import { attachRelayBridge } from "../server/relay-bridge.mjs";
import { fetchFile } from "../src/files/fetch-file.ts";
import { serveFile } from "../src/files/serve-file.ts";
import { explain, onlyRelay } from "../src/room/relay.ts";
import { reachable } from "../src/tor/public-bridges.ts";

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));

test("the bridge survives broken requests and resets, a live relay answers", async () => {
  const relay = net.createServer((s) => s.on("error", () => {}).pipe(s));
  const target = `127.0.0.1:${await listen(relay)}`;
  const server = http.createServer();
  attachRelayBridge(server, { isRelay: (address) => address === target });
  server.on("upgrade", (request, socket) => request.url.split("?")[0] !== "/tor" && socket.destroy());
  const port = await listen(server);
  const upgrade = (url, headers = "") =>
    `GET ${url} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${headers}\r\n`;

  for (const url of ["//", "http://", "/tor", "/tor?to=1.2.3.4:5", `/tor?to=${target}`]) {
    for (const reset of [false, true]) {
      const socket = net.connect(port, "127.0.0.1").on("error", () => {});
      const closed = new Promise((resolve) => socket.on("close", resolve));
      socket.resume().write(upgrade(url));
      if (reset) setTimeout(() => socket.resetAndDestroy(), 5);
      await closed;
    }
  }
  const ws = new WebSocket(`ws://127.0.0.1:${port}/tor?to=${encodeURIComponent(target)}`);
  ws.binaryType = "arraybuffer";
  const echo = await new Promise((resolve, reject) => {
    ws.onopen = () => ws.send(new Uint8Array([1, 2, 3]));
    ws.onmessage = (event) => resolve(new Uint8Array(event.data));
    ws.onerror = () => reject(new Error("the bridge did not answer"));
  });
  assert.deepEqual([...echo], [1, 2, 3]);
  ws.close();
  server.close();
  relay.close();
});

const bytes = crypto.getRandomValues(new Uint8Array(65536));
const file = new File(Array(40).fill(bytes), "a.bin", { lastModified: 1 });
const link = { onion: "x.onion", path: "/token/a.bin", name: "a.bin" };
function sender(silent = () => false) {
  const lanes = [];
  let closed = 0;
  const connect = async (lane) => {
    lanes.push(lane);
    const quiet = silent(lane, lanes.length);
    let request;
    const queue = [];
    let wake = () => {};
    let ended = false;
    let sent = 0;
    const server = {
      receive: () => new Promise((resolve) => (request = resolve)),
      sendBytes: async (data) => {
        if (quiet && sent++ > 1) return new Promise(() => {});
        queue.push(data.slice());
        wake();
      },
      close: async () => ((ended = true), wake()),
    };
    void serveFile(server, file, "token");
    return {
      sendBytes: async (data) => request(data),
      async receive() {
        while (queue.length === 0) {
          if (ended) return null;
          await new Promise((resolve) => (wake = resolve));
        }
        return queue.shift();
      },
      close: async () => void closed++,
    };
  };
  return { connect, lanes, closedCount: () => closed };
}
const memory = () => {
  const data = new Uint8Array(file.size);
  return { data, sink: { write: async (chunk, at) => data.set(chunk, at) } };
};
const whole = async () => new Uint8Array(await file.arrayBuffer());
const fast = { pauseMs: 1, stallMs: 100 };

test("the file arrives whole", async () => {
  const { data, sink } = memory();
  await fetchFile(sender().connect, link, sink, undefined, fast);
  assert.deepEqual(data, await whole());
});

test("a silent circuit is replaced with a new one, the file is whole", async () => {
  const { data, sink } = memory();
  const from = sender((_lane, count) => count <= 3);
  await fetchFile(from.connect, link, sink, undefined, fast);
  assert.deepEqual(data, await whole());
  assert.ok(from.lanes.some((lane) => lane >= 4));
});

test("a silent sender gives an error, not an endless wait", async () => {
  await assert.rejects(
    fetchFile(async () => ({ sendBytes: async () => {}, receive: () => new Promise(() => {}), close: async () => {} }),
      link, memory().sink, undefined, { ...fast, stallMs: 20 }),
    /does not answer/,
  );
});

test("a cancel stops at once and closes the streams", async () => {
  const cancel = new AbortController();
  const from = sender(() => true);
  const result = fetchFile(from.connect, link, memory().sink, () => cancel.abort(), {
    pauseMs: 60_000, stallMs: 60_000, signal: cancel.signal,
  });
  await assert.rejects(result, { name: "AbortError" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(from.closedCount(), from.lanes.length);
  await assert.rejects(fetchFile(from.connect, link, memory().sink, undefined, { signal: cancel.signal }), { name: "AbortError" });
});

test("the second public bridge is used only when the first one is closed", async () => {
  const real = globalThis.WebSocket, tried = [], said = [];
  const choose = (...open) => {
    tried.length = said.length = 0;
    globalThis.WebSocket = class {
      constructor(url) { tried.push(url); if (open.includes(url)) setTimeout(() => this.onopen(), 5); else if (url === "refused") setTimeout(() => this.onerror(), 5); }
      close() {}
    };
    return reachable([{ url: "refused" }, { url: "silent" }, { url: "last" }], (text) => said.push(text), 30);
  };
  try {
    assert.equal((await choose("refused", "silent")).url, "refused");
    assert.deepEqual([tried, said], [["refused"], []]);
    assert.equal((await choose("silent")).url, "silent");
    assert.equal((await choose("last")).url, "last");
    assert.match(said.at(-1), /bridge 3 answers/);
    assert.equal((await choose()).url, "refused");
  } finally { globalThis.WebSocket = real; }
});

test("nothing but the address at the TURN server goes to the other side", () => {
  const relay = "a=candidate:1 1 udp 9 198.51.100.7 5000 typ relay raddr", rest = "rport 0 generation 0";
  const sdp = ["v=0", "c=IN IP4 203.0.113.5", "a=candidate:2 1 udp 9 192.168.0.2 4000 typ host", `${relay} 203.0.113.5 rport 4001 generation 0`,
    "a=candidate:3 1 udp 9 203.0.113.5 4001 typ srflx raddr 192.168.0.2 rport 4000", "a=candidate:4 1 udp 9 2001:db8::5 4001 typ host", "a=mid:0", ""].join("\r\n");
  assert.equal(onlyRelay(sdp), ["v=0", "c=IN IP4 0.0.0.0", `${relay} 0.0.0.0 ${rest}`, "a=mid:0", ""].join("\r\n"));
});

test("a reason from the other side is shown only when it is a known one", () => {
  assert.match(explain("refused", "the side of Max"), /^the side of Max: the TURN server refuses it/);
  for (const why of ["<img>", "toString", undefined, {}]) assert.equal(explain(why, "the side of Max"), "the side of Max: something went wrong");
});

test("a write error stops all circuits", async () => {
  const sink = { write: async () => { throw new Error("the disk is full"); } };
  await assert.rejects(fetchFile(sender().connect, link, sink, undefined, fast), /the disk is full/);
});
