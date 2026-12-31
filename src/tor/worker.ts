// The official tor in a Web Worker. The page asks for addresses and connections; for tor these are ordinary local TCP connections.
import type { Bridge } from "./client.ts";
import { reachable } from "./public-bridges.ts";
import { connectRelay } from "./relay-socket.ts";
import { keepFiles, loadFiles } from "./saved-state.ts";
import { connectSnowflake } from "./snowflake.ts";

declare const createTor: any; // from tor/tor.js, which build.mjs puts at the start of this file

const TOR = "127.0.0.1";
const SOCKS = 9050;
const CONTROL = 9051;
// .onion addresses hand their connections over here. Not 127.0.0.1: the relays of the test network live there.
const PAGE = "127.0.0.2";
const FIRST_SERVICE = 8080;
const MAX_WAITING = 8 * 1024;

const TORRC = `DataDirectory /data
SocksPort ${TOR}:${SOCKS}
ControlPort ${TOR}:${CONTROL}
Log notice stdout
NumCPUs 1
`;

const post = (message: any, move: Transferable[] = []) => (self as any).postMessage(message, move);
const encode = (text: string) => new TextEncoder().encode(text);
const streams = new Map<number, Pipe>();
const services = new Map<number, Pipe>(); // an .onion address lives as long as its control connection
let nextStream = 1;
let tor: any;
let dial: (target: string) => Promise<{
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): void;
}>;

// One end of a connection of tor. A WebSocket for tor, reading and writing for us.
class Pipe {
  CONNECTING = 0;
  OPEN = 1;
  CLOSING = 2;
  CLOSED = 3;
  readyState = 1;
  binaryType = "";
  onopen: any;
  onclose: any;
  onmessage: any;
  onerror: any;
  private queue: Uint8Array[] = [];
  private wake?: () => void;
  private sock: any;

  send(data: any) {
    const bytes = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    this.queue.push(bytes.slice());
    this.wake?.();
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.wake?.();
    this.onclose?.({});
  }
  async receive() {
    while (!this.queue.length && this.readyState < 2) await new Promise<void>((resolve) => (this.wake = resolve));
    return this.queue.shift() ?? null;
  }
  async exactly(length: number) {
    let all = new Uint8Array(0);
    while (all.length < length) {
      const data = await this.receive();
      if (!data) throw new Error("tor closed the connection");
      const sum = new Uint8Array(all.length + data.length);
      sum.set(all);
      sum.set(data, all.length);
      all = sum;
    }
    if (all.length > length) this.queue.unshift(all.slice(length));
    return all.slice(0, length);
  }
  // Ends when tor has taken nearly everything: this is how the page learns that tor cannot keep up.
  async give(data: Uint8Array) {
    if (this.readyState !== 1) throw new Error("closed");
    this.onmessage({ data: data.slice().buffer });
    while (this.readyState === 1 && this.waiting() > MAX_WAITING) await new Promise((r) => setTimeout(r, 5));
  }
  async finish() {
    while (this.readyState === 1 && this.waiting()) await new Promise((r) => setTimeout(r, 20));
    this.close();
  }
  private waiting(): number {
    this.sock ??= tor.FS.streams
      .map((s: any) => s?.node?.sock)
      .find((sock: any) => sock && [...sock.peers.values()].some((peer: any) => peer.socket === this));
    return this.sock ? this.sock.recv_queue.reduce((sum: number, m: any) => sum + m.data.length, 0) : 0;
  }
}

// An outgoing connection of tor: to a bridge, to a relay or to our page. tor is built to open it as a WebSocket.
class TorSocket extends Pipe {
  constructor(url: string) {
    super();
    this.readyState = 0;
    const [, host, port] = /\/\/([^:/]+):(\d+)/.exec(url)!;
    setTimeout(() => this.run(host!, Number(port)).catch(() => this.close()));
  }
  async run(host: string, port: number) {
    const open = () => {
      this.readyState = 1;
      this.onopen?.({});
    };
    if (host === PAGE) {
      const service = port - FIRST_SERVICE;
      if (!services.has(service)) return this.close();
      open();
      return hand(this, { incoming: service });
    }
    const line = await dial(`${host}:${port}`);
    const out = line.writable.getWriter();
    const incoming = line.readable.getReader();
    open();
    void (async () => {
      for (let data; (data = await this.receive()); ) await out.write(data);
      line.close();
    })().catch(() => this.close());
    for (;;) {
      const { value, done } = await incoming.read();
      if (done) break;
      await this.give(value);
    }
    this.close();
  }
}

function hand(pipe: Pipe, about: any) {
  const id = nextStream++;
  streams.set(id, pipe);
  post({ ...about, stream: id });
  void (async () => {
    for (let data; (data = await pipe.receive()); ) post({ data, stream: id }, [data.buffer]);
    streams.delete(id);
    post({ end: true, stream: id });
  })();
}

const enter = (port: number) => {
  const pipe = new Pipe();
  tor.enter(port, pipe);
  return pipe;
};
const tell = (command: string) =>
  enter(CONTROL).give(encode(`AUTHENTICATE\r\n${command}\r\nQUIT\r\n`)).catch(() => undefined);

// The lane is passed as the SOCKS user name: tor never sends different names through one circuit.
async function connect(pipe: Pipe, host: string, port: number, lane: string) {
  const name = encode(lane);
  const target = encode(host);
  await pipe.give(new Uint8Array([5, 1, 2]));
  if ((await pipe.exactly(2))[1] !== 2) throw new Error("tor did not accept the connection");
  await pipe.give(new Uint8Array([1, name.length, ...name, 1, 120]));
  if ((await pipe.exactly(2))[1]) throw new Error("tor did not accept the lane");
  await pipe.give(new Uint8Array([5, 1, 0, 3, target.length, ...target, port >> 8, port & 255]));
  const code = (await pipe.exactly(10))[1];
  if (code) throw new Error(`tor could not connect, code ${code}`);
  return pipe;
}

// Sometimes the other side cannot build its circuit to the meeting point, or a relay does not give the descriptor of the address.
// tor itself waits a minute or two, so after HURRY we start one more attempt on a new circuit, ask another relay for the
// descriptor (HSFETCH, because tor has one request for all attempts) and take the attempt that opens first.
const HURRY = 10_000; // it usually takes 3 to 8 seconds
const TRIES = 4;
async function open(ask: number, host: string, port: number, lane: number) {
  const pipes: Pipe[] = [];
  const tries: Promise<Pipe>[] = [];
  let ready: Pipe | undefined;
  try {
    while (!ready) {
      const n = tries.length;
      const pipe = enter(SOCKS);
      pipes.push(pipe);
      tries.push(connect(pipe, host, port, n ? `lane${lane} ${n}` : `lane${lane}`));
      if (n && host.endsWith(".onion")) void tell("HSFETCH " + host.slice(0, -6));
      const first = Promise.any(tries); // when all started attempts fail, the error is seen at once
      const hurry = new Promise<undefined>((resolve) => setTimeout(resolve, HURRY));
      ready = tries.length < TRIES ? await Promise.race([first, hurry]) : await first;
    }
    if (ready !== pipes[0]) post({ log: `The connection opened on attempt ${pipes.indexOf(ready) + 1}` });
    hand(ready, { opened: ask });
  } catch (error: any) {
    post({ failed: ask, why: String(error.errors?.[0]?.message ?? error) });
  }
  for (const pipe of pipes) if (pipe !== ready) pipe.close();
}

async function host(service: number, key: string, port: number) {
  const control = enter(CONTROL);
  services.set(service, control);
  let rest = "";
  let uploads = 0;
  await control.give(
    encode(`AUTHENTICATE\r\nSETEVENTS HS_DESC\r\nADD_ONION ED25519-V3:${key} Port=${port},${PAGE}:${FIRST_SERVICE + service}\r\n`),
  );
  let mine = "";
  for (let data; (data = await control.receive()); ) {
    const lines = (rest + new TextDecoder().decode(data)).split("\r\n");
    rest = lines.pop()!;
    for (const line of lines) {
      const id = /^250-ServiceID=(\w+)/.exec(line)?.[1];
      if (id) post({ service, address: (mine = id) + ".onion" });
      // Events come for every address of the tab, only our own matter here.
      else if (mine && line.startsWith(`650 HS_DESC UPLOADED ${mine} `)) post({ service, uploads: ++uploads });
      else if (line.startsWith("5")) post({ service, refused: line });
    }
  }
}

async function start(bridge: Bridge, extra = "") {
  const log = (text: string) => post({ log: text });
  const snowflake = bridge.kind === "snowflake" ? await reachable(bridge.bridges, log) : undefined;
  const name = snowflake?.fingerprint ?? "relay";
  dial = bridge.kind === "relay" ? connectRelay(bridge.url) : connectSnowflake(snowflake!.url, log);
  let fresh = false;
  let ready = false;
  const line = (text: string) => {
    log(text);
    if (ready || !text.includes("Bootstrapped 100%")) return;
    ready = true;
    post({ ready });
    // tor writes its entry guards to the state file after 30 seconds or later. If the tab closes sooner, it would choose new ones
    // next time. DROPTIMEOUTS makes it write the file at once. It also forgets the measured circuit build times, but on the
    // first run there is nothing to forget.
    if (fresh) void tell("DROPTIMEOUTS");
    keepFiles(tor.FS, "/data", name, 5);
  };
  tor = await createTor({ TorSocket, print: line, printErr: line });
  tor.FS.mkdir("/data");
  tor.FS.chmod("/data", 0o700);
  const found = await loadFiles(tor.FS, "/data", name);
  fresh = !found.includes("state");
  if (found.length) log("From the last visit: " + found.join(", "));
  const viaBridge = snowflake ? `UseBridges 1\nBridge 192.0.2.3:443 ${snowflake.fingerprint}\n` : "";
  tor.FS.writeFile("/torrc", TORRC + viaBridge + extra);
  await tor.callMain(["-f", "/torrc"]); // returns at once, tor keeps running
}

onmessage = ({ data: m }) => {
  if (m.start) start(m.start, m.torrc).catch((error) => post({ dead: String(error) }));
  else if (m.open) void open(m.open, m.host, m.port, m.lane);
  else if (m.key) void host(m.service, m.key, m.port).catch((error) => post({ service: m.service, refused: String(error) }));
  else if (m.leave !== undefined) {
    services.get(m.leave)?.close();
    services.delete(m.leave);
  } else if (m.data) {
    const given = streams.get(m.stream)?.give(m.data) ?? Promise.reject(new Error("closed"));
    given.then(() => post({ taken: m.ask }), () => post({ failed: m.ask, why: "The connection is closed" }));
  } else if (m.close) void streams.get(m.close)?.finish();
};
