// A direct connection between two browsers, in a frame of its own (see direct-frame.ts). Gives two streams: voice and pictures.
import { PORT_KINDS, STUN_NAMES, type Nat, type Ports } from "./peer.ts";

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
  const unclear = sides.flatMap(([who, n]) => n === "unsure" ? `only one STUN server answered on ${who}` : n === "unknown" ? `${who} did not say, its page may be old` : []);
  return guilty(LIKELY) || `not clear: ${unclear.join(", ") || "both networks look fine, but a firewall on either side may still drop the traffic"}`;
}
// Which way the test packets were lost. A side has heard the other one when at least one packet came from it.
export function lostWay(iHeard: boolean | undefined, theyHeard: boolean | undefined, name: string): string {
  const here = iHeard === undefined ? "" : `packets from ${name} ${iHeard ? "reach you" : "do NOT reach you"}`;
  const there = theyHeard === undefined ? "" : `your packets ${theyHeard ? "reach" : "do NOT reach"} ${name}`;
  return [here, there].filter(Boolean).join(", ");
}
const tellPorts = ({ kind, steps }: Ports) => ({
  none: "none", one: "only one server answered, so it is not known whether the port changes", same: "one port for all servers",
  order: `a new port for every server, in order (steps ${steps.join(", ")})`, random: "a new port for every server, random", address: "a new public address for every server"
})[kind];
const tellNat = (nat?: Nat) => nat ? `IPv4: ${tellPorts(nat.IPv4)}; IPv6: ${tellPorts(nat.IPv6)}` : "not measured";
// The cause as exactly as the two measurements allow, then the measurements themselves.
export function explain(mine: Nat | undefined, theirs: Nat | undefined, iHeard: boolean | undefined, theyHeard: boolean | undefined, name: string): string[] {
  const facts = [`you: ${tellNat(mine)}`, `${name}: ${tellNat(theirs)}`]; if (!mine || !theirs) return facts;
  const kinds = ["IPv4", "IPv6"] as const, has = (nat: Nat) => kinds.filter(k => nat[k].kind !== "none"), common = has(mine).filter(k => has(theirs).includes(k));
  const moves = ({ kind }: Ports) => kind === "order" || kind === "random" || kind === "address";
  const cause = (a: Ports, b: Ports) => moves(a) && moves(b) ? "both networks use a new port for every connection, so neither side knows where to send"
    : moves(a) ? `your network uses a new port for every connection, and the network of ${name} lets in only the port it was told`
    : moves(b) ? `the network of ${name} uses a new port for every connection, and your network lets in only the port it was told`
    : a.kind === "one" || b.kind === "one" ? "too few servers answered to know whether the port changes"
    : iHeard && theyHeard ? "packets pass both ways, but the connection did not start in time"
    : iHeard || theyHeard ? "both sides keep their port, but packets pass only one way, so a firewall, VPN or provider drops the others"
    : "both sides keep their port, so a firewall, VPN or provider between them drops the packets";
  const why = common.length ? common.map(k => `WHY, ${k}: ${cause(mine[k], theirs[k])}`) : [`WHY: no common way, you have ${has(mine).join(" and ") || "no public address"} and ${name} has ${has(theirs).join(" and ") || "no public address"}`];
  return [...why, ...facts];
}
const checkedNat = (nat: any): Nat | undefined => {
  const checked = (p: any): Ports | undefined => PORT_KINDS.includes(p?.kind) ? { kind: p.kind, steps: (Array.isArray(p.steps) ? p.steps : []).slice(0, 3).map(Number) } : undefined, IPv4 = checked(nat?.IPv4), IPv6 = checked(nat?.IPv6);
  return IPv4 && IPv6 && { IPv4, IPv6 };
};
// Collects both reports; the one from the other side comes through Tor and is checked.
export function createBlame(name: () => string, show: (text: string, packets: string, details: string[]) => void) {
  let mine: Network | undefined, theirs: Network | undefined, iHeard: boolean | undefined, theyHeard: boolean | undefined, myNat: Nat | undefined, theirNat: Nat | undefined;
  const tell = () => { const text = blame(mine, theirs, name()); if (text) show(text, lostWay(iHeard, theyHeard, name()), theirs ? explain(myNat, theirNat, iHeard, theyHeard, name()) : []); };
  return {
    mine(found?: Check, heard?: boolean) { if (found) { mine = found.network; myNat = found.ports; iHeard = heard; tell(); } },
    theirs(network: unknown, heard?: unknown, ports?: unknown) {
      theirs = ["fine", "changes", "split", "unsure", "none", "guard", "no webrtc"].includes(network as string) ? network as Network : "unknown";
      theyHeard = typeof heard === "boolean" ? heard : undefined; theirNat = checkedNat(ports); tell();
    },
    reset() { mine = theirs = iHeard = theyHeard = myNat = theirNat = undefined; }
  };
}
type Streams = [any, any];
type Watcher = { log(text: string): void; stats(stats: LineStats): void };

function openFrame(own: RTCIceServer | undefined, on: { open(streams: Streams): void; failed(found?: Check, heard?: boolean): void; closed(): void } & Watcher) {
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
    else if (m.event === "failed") { close(); on.failed(m.found, m.heard); }
    else if (m.event === "closed") { close(); on.closed(); }
    else { const waiting = asked.get(m.reply); asked.delete(m.reply); if (m.error) waiting?.fail(Object.assign(new Error(m.error), { network: m.network })); else waiting?.ok(m.result); }
  };
  frame.setAttribute("sandbox", "allow-scripts"); frame.allow = "microphone 'none'; camera 'none'"; frame.hidden = true;
  frame.srcdoc = `<script>${document.getElementById("direct")!.textContent}</` + "script>";
  const ready = new Promise<void>(ok => { frame.onload = () => { frame.contentWindow?.postMessage(0, "*", [port2]); ok(); }; });
  document.body.append(frame);
  return {
    close,
    check: async (): Promise<Check> => { await ready; return ask({ ask: "check", own }); },
    offer: async (): Promise<string> => { await ready; return ask({ ask: "offer", own }); },
    answer: async (sdp: string, first: boolean): Promise<string> => { await ready; return ask({ ask: "answer", sdp, first, own }); },
    accept: (sdp: string): Promise<void> => ask({ ask: "accept", sdp })
  };
}

// Whether this side can take part in a direct call, found out before one. Asks the STUN servers, so they see the IP address.
export type Check = { network: Network; silent?: string[]; unfound?: string[]; ports?: Nat; own?: boolean };
export async function checkDirect(own?: RTCIceServer): Promise<Check> {
  const nothing = () => {}, frame = openFrame(own, { open: nothing, failed: nothing, closed: nothing, log: nothing, stats: nothing });
  try { return await frame.check(); } catch (e: any) { return { network: e?.network ?? "unknown" }; } finally { frame.close(); }
}
export function tellCheck({ network, silent, unfound, ports, own }: Check, server?: RTCIceServer): string[] {
  const turn = String(server?.urls).startsWith("turn");
  const answer = turn && own ? "YES, at least through the TURN server"
    : network === "unknown" ? "the check did not work"
    : network === "none" && own ? "MAYBE, YOUR side: only your own STUN server answered"
    : network === "split" ? "MAYBE, YOUR side: it has two public addresses, as when a VPN has exceptions for some sites"
    : SURE[network] ? `NO, YOUR side: ${SURE[network]}`
    : LIKELY[network] ? `MAYBE, YOUR side: ${LIKELY[network]}`
    : network === "unsure" ? "MAYBE, YOUR side: only one STUN server answered"
    : "YES from your side, the other side must be able to do it too";
  return [`Direct connection possible: ${answer}`,
    ...ports ? [`  your IPv4: ${tellPorts(ports.IPv4)}`, `  your IPv6: ${tellPorts(ports.IPv6)}`] : [],
    ...silent ? STUN_NAMES.map(name => `  STUN ${name}: ${unfound?.includes(name) ? "NO ANSWER, its name was not found" : silent.includes(name) ? "NO ANSWER" : "answers"}`) : [],
    ...own === undefined ? [] : [`  your ${turn ? "TURN" : "STUN"} server: ${own ? "answers" : "NO ANSWER"}`]];
}

// Some NATs let a connection through only when their own side starts it, so the second attempt goes the other way.
export function createDirect(send: (signal: Signal) => void, on: { open(streams: Streams): void; failed(reason: string, found?: Check, heard?: boolean): void; closed(): void } & Watcher, own?: RTCIceServer) {
  let frame: ReturnType<typeof openFrame> | undefined, attempt = 0, stopped = false, offeredAt = 0;
  function begin(number: number, iCall: boolean) {
    frame?.close(); attempt = number;
    on.log(`attempt ${number}, ${iCall ? "calling" : "answering"}`);
    const mine = frame = openFrame(own, {
      log: text => on.log(`attempt ${number}: ${text}`), stats: on.stats,
      open(streams) { if (frame === mine) on.open(streams); },
      failed(found, heard) { if (frame !== mine || stopped) return; if (number === 1) { if (!iCall) void call(2); } else on.failed("no way through", found, heard); },
      closed() { if (frame === mine && !stopped) on.closed(); }
    });
    return mine;
  }
  const broken = (mine: unknown) => (e: any) => { if (frame === mine && !stopped) { frame!.close(); on.failed(String(e?.message ?? e), e?.network && { network: e.network }); } };
  async function call(number: number) {
    const mine = begin(number, true);
    await mine.offer().then(sdp => { if (frame === mine) { offeredAt = performance.now(); send({ kind: "offer", attempt: number, sdp }); } }).catch(broken(mine));
  }
  return {
    call: () => call(1),
    async receive(signal: Signal) {
      if (stopped || typeof signal?.sdp !== "string") return;
      if (signal.kind === "offer") {
        const mine = begin(signal.attempt === 2 ? 2 : 1, false);
        await mine.answer(signal.sdp, attempt === 1).then(sdp => { if (frame === mine) send({ kind: "answer", attempt, sdp }); }).catch(broken(mine));
      } else if (signal.kind === "answer" && signal.attempt === attempt && frame) { const mine = frame; on.log(`attempt ${attempt}: the other side answered after ${((performance.now() - offeredAt) / 1000).toFixed(1)} s`); await mine.accept(signal.sdp).catch(broken(mine)); }
    },
    stop() { stopped = true; frame?.close(); }
  };
}
