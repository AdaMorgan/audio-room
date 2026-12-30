// A direct connection between two browsers, in a frame of its own (see direct-frame.ts). Gives two streams: voice and pictures.
export type Signal = { kind: "offer" | "answer"; attempt: number; sdp: string };
export type LineStats = { path: string; rttMs: number; kbps: number; voiceQueue: number; pictureQueue: number; dropped: number };
// What a side found out about itself after a failure. "unsure" and "unknown" blame no one.
export type Network = "fine" | "changes" | "split" |"unsure" | "none" | "guard" | "no webrtc" | "unknown";
const SURE: Partial<Record<Network, string>> = {
  none: "its public address cannot be found, so a firewall, VPN, extension or provider blocks direct traffic",
  split: "it has two public addresses, as when a VPN has exceptions for some sites, so the other side is given the wrong one",
  guard: "its browser shows several networks at once and could bypass a VPN, so this page stopped it",
  "no webrtc": "WebRTC is turned off in its browser"
};
const LIKELY: Partial<Record<Network, string>> = { changes: "its network changes the port for every connection, as a VPN or mobile internet does" };
export function blame(mine: Network | undefined, theirs: Network | undefined, name: string): string | undefined {
  const sides = [["YOUR side", mine], [`the side of ${name}`, theirs]] as const;
  const guilty = (why: typeof SURE) => sides.flatMap(([who, n]) => n && why[n] ? `${who}: ${why[n]}` : []).join("; and ");
  if (guilty(SURE)) return guilty(SURE);
  if (!mine || !theirs) return;
  const unclear = sides.flatMap(([who, n]) => n === "unsure" ? `only one of two check servers answered on ${who}` : n === "unknown" ? `${who} did not say, its page may be old` : []);
  return guilty(LIKELY) || `not clear: ${unclear.join(", ") || "both networks look fine, but a firewall on either side may still drop the traffic"}`;
}
// Collects both reports; the one from the other side comes through Tor and is checked.
export function createBlame(name: () => string, show: (text: string) => void) {
  let mine: Network | undefined, theirs: Network | undefined;
  const tell = () => { const text = blame(mine, theirs, name()); if (text) show(text); };
  return {
    mine(network?: Network) { if (network) { mine = network; tell(); } },
    theirs(network: unknown) { theirs = ["fine", "changes", "split", "unsure", "none", "guard", "no webrtc"].includes(network as string) ? network as Network : "unknown"; tell(); },
    reset() { mine = theirs = undefined; }
  };
}
type Streams = [any, any];
type Watcher = { log(text: string): void; stats(stats: LineStats): void };

function openFrame(on: { open(streams: Streams): void; failed(network: Network): void; closed(): void } & Watcher) {
  const frame = document.createElement("iframe"), { port1: port, port2 } = new MessageChannel();
  const asked = new Map<number, { ok(result: any): void; fail(e: Error): void }>();
  const inbox = [0, 1].map(() => ({ parts: [] as (Uint8Array | null)[], wake: undefined as (() => void) | undefined }));
  let next = 0, gone = false;

  const close = () => {
    if (gone) return; gone = true;
    port.close(); frame.remove();
    for (const { fail } of asked.values()) fail(new Error("closed"));
    for (const box of inbox) { box.parts.push(null); box.wake?.(); }
  };
  const ask = (m: object, transfer: Transferable[] = []) => new Promise<any>((ok, fail) => {
    if (gone) return fail(new Error("closed"));
    const id = next++; asked.set(id, { ok, fail }); port.postMessage({ ...m, id }, transfer);
  });
  const stream = (channel: number) => ({
    async sendBytes(bytes: Uint8Array) { const copy = bytes.slice().buffer; await ask({ channel, bytes: copy }, [copy]); },
    // For the voice: arrives soon or never, always as a whole.
    async sendSoonOrNever(bytes: Uint8Array) { const copy = bytes.slice().buffer; await ask({ channel: 2, bytes: copy }, [copy]); },
    async receive() { const box = inbox[channel]!; while (!box.parts.length) await new Promise<void>(ok => { box.wake = ok; }); return box.parts.shift()!; },
    async close() { close(); }
  });
  port.onmessage = ({ data: m }) => {
    if (m.bytes) { const box = inbox[m.channel]!; box.parts.push(new Uint8Array(m.bytes)); box.wake?.(); }
    else if (m.event === "log") on.log(m.text);
    else if (m.event === "stats") on.stats(m.stats);
    else if (m.event === "open") on.open([stream(0), stream(1)]);
    else if (m.event === "failed") { close(); on.failed(m.network); }
    else if (m.event === "closed") { close(); on.closed(); }
    else { const waiting = asked.get(m.reply); asked.delete(m.reply); if (m.error) waiting?.fail(Object.assign(new Error(m.error), { network: m.network })); else waiting?.ok(m.result); }
  };
  frame.setAttribute("sandbox", "allow-scripts"); frame.allow = "microphone 'none'; camera 'none'"; frame.hidden = true;
  frame.srcdoc = `<script>${document.getElementById("direct")!.textContent}</` + "script>";
  const ready = new Promise<void>(ok => { frame.onload = () => { frame.contentWindow?.postMessage(0, "*", [port2]); ok(); }; });
  document.body.append(frame);
  return {
    close,
    offer: async (): Promise<string> => { await ready; return ask({ ask: "offer" }); },
    answer: async (sdp: string, first: boolean): Promise<string> => { await ready; return ask({ ask: "answer", sdp, first }); },
    accept: (sdp: string): Promise<void> => ask({ ask: "accept", sdp })
  };
}

// Some NATs let a connection through only when their own side starts it, so the second attempt goes the other way.
export function createDirect(send: (signal: Signal) => void, on: { open(streams: Streams): void; failed(reason: string, network?: Network): void; closed(): void } & Watcher) {
  let frame: ReturnType<typeof openFrame> | undefined, attempt = 0, stopped = false;
  function begin(number: number, iCall: boolean) {
    frame?.close(); attempt = number;
    on.log(`attempt ${number}, ${iCall ? "calling" : "answering"}`);
    const mine = frame = openFrame({
      log: text => on.log(`attempt ${number}: ${text}`), stats: on.stats,
      open(streams) { if (frame === mine) on.open(streams); },
      failed(network) { if (frame !== mine || stopped) return; if (number === 1) { if (!iCall) void call(2); } else on.failed("no way through", network); },
      closed() { if (frame === mine && !stopped) on.closed(); }
    });
    return mine;
  }
  const broken = (mine: unknown) => (e: any) => { if (frame === mine && !stopped) { frame!.close(); on.failed(String(e?.message ?? e), e?.network); } };
  async function call(number: number) {
    const mine = begin(number, true);
    await mine.offer().then(sdp => { if (frame === mine) send({ kind: "offer", attempt: number, sdp }); }).catch(broken(mine));
  }
  return {
    call: () => call(1),
    async receive(signal: Signal) {
      if (stopped || typeof signal?.sdp !== "string") return;
      if (signal.kind === "offer") {
        const mine = begin(signal.attempt === 2 ? 2 : 1, false);
        await mine.answer(signal.sdp, attempt === 1).then(sdp => { if (frame === mine) send({ kind: "answer", attempt, sdp }); }).catch(broken(mine));
      } else if (signal.kind === "answer" && signal.attempt === attempt && frame) { const mine = frame; await mine.accept(signal.sdp).catch(broken(mine)); }
    },
    stop() { stopped = true; frame?.close(); }
  };
}
