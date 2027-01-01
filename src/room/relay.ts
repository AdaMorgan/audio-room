// A WebRTC connection between two browsers through a TURN server, in a frame of its own (see relay-frame.ts). Gives two streams: voice
// and pictures. The two sides never learn each other's addresses, only the server sees them.
export type Signal = { kind: "offer" | "answer"; call: number; sdp: string };
export type LineStats = { path: string; rttMs: number; kbps: number; voiceQueue: number; pictureQueue: number; dropped: number };

// Why a side could not connect. The word goes to the other side through Tor, the text is made there.
const WHY: Record<string, string> = {
  refused: "the TURN server refuses it, so the login or the password is wrong, or the limit of the server is used up",
  silent: "the TURN server does not answer it, so the address is wrong, the server is off, or a network blocks it",
  guard: "its browser shows several networks at once and could bypass a VPN, so this page stopped it",
  "no webrtc": "WebRTC is turned off in its browser"
};
export const explain = (why: unknown, side: string) => why === "lost" ? "the TURN server lets both sides in, but nothing passes between them"
  : `${side}: ${Object.hasOwn(WHY, String(why)) ? WHY[String(why)] : "something went wrong"}`;

// The browser names nothing but the address at the TURN server already. This holds even for a browser that does not keep to it.
export const onlyRelay = (sdp: string) => sdp.replace(/^a=candidate:(?!.* typ relay\b).*(\r?\n|$)/gm, "")
  .replace(/ raddr \S+ rport \d+/g, " raddr 0.0.0.0 rport 0").replace(/^c=.*$/gm, "c=IN IP4 0.0.0.0");

type Streams = [any, any];
type Events = { open(streams: Streams): void; failed(why: string): void; closed(): void; log(text: string): void; stats(stats: LineStats): void };

function openFrame(server: RTCIceServer, on: Events) {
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
    else if (m.event === "failed") { close(); on.failed("lost"); }
    else if (m.event === "closed") { close(); on.closed(); }
    else { const waiting = asked.get(m.reply); asked.delete(m.reply); if (m.error) waiting?.fail(new Error(m.error)); else waiting?.ok(m.result); }
  };
  frame.setAttribute("sandbox", "allow-scripts"); frame.allow = "microphone 'none'; camera 'none'"; frame.hidden = true;
  frame.srcdoc = `<script>${document.getElementById("relay")!.textContent}</` + "script>";
  const ready = new Promise<void>(ok => { frame.onload = () => { frame.contentWindow?.postMessage(0, "*", [port2]); ok(); }; });
  document.body.append(frame);
  return {
    close,
    offer: async (): Promise<string> => { await ready; return ask({ ask: "offer", server }); },
    answer: async (sdp: string): Promise<string> => { await ready; return ask({ ask: "answer", sdp, server }); },
    accept: (sdp: string): Promise<void> => ask({ ask: "accept", sdp })
  };
}

// Whether the TURN server lets this side in, found out before a call. Gives the reason when it does not.
export async function checkServer(server: RTCIceServer, log: (text: string) => void): Promise<string | undefined> {
  const nothing = () => {}, frame = openFrame(server, { open: nothing, failed: nothing, closed: nothing, stats: nothing, log });
  try { await frame.offer(); } catch (e: any) { return e.message; } finally { frame.close(); }
}

export function createRelay(send: (signal: Signal) => void, on: Events, server: RTCIceServer) {
  let frame: ReturnType<typeof openFrame> | undefined, call = 0;
  const stop = () => { const old = frame; frame = undefined; old?.close(); };
  function begin() {
    stop();
    const mine = frame = openFrame(server, {
      log: on.log, stats: on.stats,
      open(streams) { if (frame === mine) on.open(streams); },
      failed(why) { if (frame === mine) on.failed(why); },
      closed() { if (frame === mine) on.closed(); }
    });
    return mine;
  }
  const step = async (mine: ReturnType<typeof openFrame>, work: () => Promise<unknown>) => {
    try { await work(); } catch (e: any) { if (frame === mine) { on.log(String(e?.message ?? e)); on.failed(String(e?.message ?? e)); } }
  };
  return {
    async call() {
      const number = ++call, mine = begin();
      await step(mine, async () => { const sdp = await mine.offer(); if (frame === mine) send({ kind: "offer", call: number, sdp: onlyRelay(sdp) }); });
    },
    async receive(signal: Signal) {
      if (typeof signal?.sdp !== "string") return;
      if (signal.kind === "offer") {
        const mine = begin();
        await step(mine, async () => { const sdp = await mine.answer(signal.sdp); if (frame === mine) send({ kind: "answer", call: signal.call, sdp: onlyRelay(sdp) }); });
      } else if (signal.kind === "answer" && signal.call === call && frame) { const mine = frame; await step(mine, () => mine.accept(signal.sdp)); }
    },
    stop
  };
}
