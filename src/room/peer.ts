// All of them are asked at once and one answer is enough. The last two are for networks that block the well-known ones. In Russia, by
// the measurements of OONI from October to December 2026, Google answered in 36 % of the tests, Nextcloud in 94 % (on its port 443 only
// in 4 %) and Telnyx in 98 %. OONI does not test Cloudflare.
const KNOWN = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"], SPARE = ["stun:stun.nextcloud.com:3478", "stun:stun.telnyx.com:3478"];
const STUN = [...KNOWN, ...SPARE];
export const STUN_NAMES = STUN.map(url => url.split(":")[1]!);

// Which kind of network this side has, asked for the debug panel and after a failure. Unlike nat() below it also asks each server
// alone: a port that looks stable proves nothing when only one of them answered. People let the well-known servers past their VPN, and
// then these see another address than the other side does and than the spare ones do. Two answers are enough.
const gather = (server: RTCIceServer, type: string, ms: number) => new Promise<{ seen: string[]; unfound: boolean }>(ok => {
  const pc = new RTCPeerConnection({ iceServers: [server] }), seen = new Set<string>(); let unfound = false;
  pc.onicecandidate = ({ candidate: c }) => { if (c?.type === type) seen.add(`${c.address} ${c.port}`); };
  pc.onicecandidateerror = e => { if (/lookup|resol/i.test(e.errorText)) unfound = true; };
  pc.createDataChannel(""); void pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => {});
  setTimeout(() => { pc.close(); ok({ seen: [...seen], unfound }); }, ms);
});
// Whether the member's own STUN or TURN server gives an address.
export const answers = async (server: RTCIceServer, ms = 4000) => (await gather(server, String(server.urls).startsWith("turn") ? "relay" : "srflx", ms)).seen.length > 0;

// How one network hands out public ports when the same connection asks several servers. The steps between the ports are safe to show,
// the ports are not. "one": a single server answered, which proves nothing.
export const PORT_KINDS = ["none", "one", "same", "order", "random", "address"] as const;
export type Ports = { kind: typeof PORT_KINDS[number]; steps: number[] };
export type Nat = { IPv4: Ports; IPv6: Ports };
// Other traffic takes ports in between, so steps in order are small but rarely exactly 1.
const LARGEST_STEP = 60;
function portsOf(together: string[], alone: string[][]): Ports {
  const own = together.map(a => a.split(" ")), sorted = own.map(([, port]) => Number(port)).sort((a, b) => a - b), steps = sorted.slice(1).map((port, i) => port - sorted[i]!);
  if (new Set(own.map(([ip]) => ip)).size > 1) return { kind: "address", steps: [] };
  if (own.length > 1) return steps.every(s => s <= LARGEST_STEP) ? { kind: "order", steps } : { kind: "random", steps: [] };
  const answered = alone.filter(l => l.length).length;
  return { kind: answered > 1 ? "same" : answered || own.length ? "one" : "none", steps: [] };
}
export async function examine(ms = 4000): Promise<{ network: "fine" | "changes" | "split" | "unsure" | "none"; silent: string[]; unfound: string[]; ports: Nat }> {
  const all = await Promise.all([STUN, ...STUN.map(url => [url])].map(urls => gather({ urls }, "srflx", ms))), found = all.map(g => g.seen), alone = found.slice(1);
  const of = (IPv6: boolean) => { const [together, ...each] = found.map(l => l.filter(a => a.includes(":") === IPv6)); return portsOf(together!, each); };
  const silent = STUN_NAMES.filter((_, i) => !alone[i]!.length), facts = { silent, unfound: silent.filter(name => all[1 + STUN_NAMES.indexOf(name)]!.unfound), ports: { IPv4: of(false), IPv6: of(true) } };
  if (!found.flat().length) return { network: "none", ...facts };
  const hosts = (list: string[]) => new Set(list.filter(a => !a.includes(":")).map(a => a.split(" ")[0]));
  const usual = hosts(alone.slice(0, KNOWN.length).flat()); if (usual.size && [...hosts(alone.slice(KNOWN.length).flat())].some(h => !usual.has(h))) return { network: "split", ...facts };
  const { kind } = facts.ports.IPv4.kind === "none" ? facts.ports.IPv6 : facts.ports.IPv4;
  return { network: kind === "same" ? "fine" : kind === "one" ? "unsure" : "changes", ...facts };
}

// A WebRTC connection between two browsers. The browser prefers a direct way and uses a relay (TURN) only when there is none.
export function createPeer(own?: RTCIceServer) {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: STUN }, ...own ? [own] : []] });
  const wantsRelay = String(own?.urls).startsWith("turn"); let relayReady = false, relayError = 0;
  pc.addEventListener("icecandidateerror", e => { if (e.url?.startsWith("turn")) relayError = e.errorCode; });
  const started = performance.now();
  const states: string[] = [];
  const note = () => states.push(`${((performance.now() - started) / 1000).toFixed(1)}s ${pc.connectionState}/${pc.iceConnectionState}`);
  pc.addEventListener("connectionstatechange", note);
  pc.addEventListener("iceconnectionstatechange", note);

  async function description() {
    await new Promise<void>(ok => {
      const check = () => { if (pc.iceGatheringState === "complete") ok(); };
      pc.addEventListener("icegatheringstatechange", check); check(); setTimeout(ok, 6000);
      // One public address is enough. A STUN server that does not answer, as over broken IPv6, would hold everything up for 10 seconds.
      // A relay answers later than STUN, and an address that comes after this moment is never sent to the other side.
      pc.addEventListener("icecandidate", e => {
        if (e.candidate?.type === "relay") relayReady = true;
        if (e.candidate?.type === (wantsRelay ? "relay" : "srflx")) setTimeout(ok, 700);
      });
    });
    return pc.localDescription!.sdp;
  }

  // Chrome gives up on a pair after about 15 seconds; adding the candidates again restarts the checks.
  function keepTrying(sdp: string, ms: number, fail: () => void) {
    const candidates = sdp.split(/\r?\n/).filter(l => l.startsWith("a=candidate:")).map(l => l.slice(2));
    const from = performance.now();
    const timer = setInterval(() => {
      if (pc.connectionState === "connected") return clearInterval(timer);
      for (const candidate of candidates) pc.addIceCandidate({ candidate, sdpMLineIndex: 0 }).catch(() => {});
      if (performance.now() - from > ms) { clearInterval(timer); fail(); }
    }, 3000);
  }

  // Every few seconds the browser sends a check to the other side and answers its checks. A pair that gave up disappears from the
  // statistics, so its last numbers are kept. Firefox does not count what it receives: then `heard` stays undefined.
  const pairs = new Map<string, { way: string; sent: number; answered: number; received?: number }>();
  // "prflx" is an address the other side did not know about itself: its network used another port for us than for the STUN servers.
  const wayOf = (mine: any, other: any) => {
    const address = String(other?.address ?? other?.ip ?? "");
    return mine?.candidateType === "relay" || other?.candidateType === "relay" ? "relay server" : other?.candidateType === "prflx" ? "a port the other side did not name"
      : other?.candidateType === "host" ? "local network" : address.includes(":") ? "IPv6" : address ? "IPv4" : "unknown way";
  };
  async function checks() {
    const stats = [...((await pc.getStats()) as any).values()] as any[], byId = new Map(stats.map(s => [s.id, s]));
    for (const s of stats) if (s.type === "candidate-pair") pairs.set(s.id, { way: pairs.get(s.id)?.way ?? wayOf(byId.get(s.localCandidateId), byId.get(s.remoteCandidateId)), sent: s.requestsSent ?? 0, answered: s.responsesReceived ?? 0, received: s.requestsReceived });
    const count = (list: { sent: number; answered: number; received?: number }[]) => {
      const sum = (of: "sent" | "answered" | "received") => list.reduce((n, p) => n + (p[of] ?? 0), 0);
      return { sent: sum("sent"), answered: sum("answered"), received: list.some(p => p.received !== undefined) ? sum("received") : undefined };
    };
    const all = [...pairs.values()], { sent, answered, received } = count(all);
    return {
      sent, answered, received: received ?? "unknown", heard: answered + (received ?? 0) > 0 ? true : sent && received !== undefined ? false : undefined,
      ways: [...new Set(all.map(p => p.way))].map(way => { const c = count(all.filter(p => p.way === way)); return `${way}: sent ${c.sent}, answered ${c.answered}, came ${c.received ?? "unknown"}`; })
    };
  }

  return {
    pc, states, checks,
    relay: () => !wantsRelay ? "" : relayReady ? ", the relay server is ready" : `, THE RELAY SERVER GAVE NO ADDRESS${relayError ? ` (error ${relayError})` : ""}: check its address, login and password`,
    sameAddress() { const [mine, other] = [pc.localDescription, pc.remoteDescription].map(d => publicAddresses(d?.sdp).map(([ip]) => ip)); return mine!.some(ip => other!.includes(ip)); },
    nats: () => ({ natLocal: nat(pc.localDescription?.sdp), natRemote: nat(pc.remoteDescription?.sdp) }),

    async offer() {
      await pc.setLocalDescription(await pc.createOffer());
      return description();
    },

    async answer(sdp: string, fail: () => void, ms = 90_000) {
      // The offering side starts DTLS, because only it knows when both descriptions are in place.
      await pc.setRemoteDescription({ type: "offer", sdp: sdp.replaceAll("a=setup:actpass", "a=setup:active") });
      await pc.setLocalDescription(await pc.createAnswer());
      const answer = await description();
      keepTrying(sdp, ms, fail);
      return answer;
    },

    async accept(sdp: string, fail: () => void, ms = 60_000) {
      await pc.setRemoteDescription({ type: "answer", sdp });
      keepTrying(sdp, ms, fail);
    },

    // Candidate types only, never addresses.
    async path() {
      const stats = [...((await pc.getStats()) as any).values()] as any[];
      const pair = stats.find(s => s.id === stats.find(t => t.type === "transport")?.selectedCandidatePairId);
      const kind = (id: string) => { const c = stats.find(s => s.id === id); return `${c?.candidateType} ${c?.protocol}`; };
      return { path: `${kind(pair?.localCandidateId)} - ${kind(pair?.remoteCandidateId)}`, rttMs: Math.round((pair?.currentRoundTripTime ?? NaN) * 1000) };
    }
  };
}

const publicAddresses = (sdp?: string) => (sdp?.match(/^a=candidate:.* typ srflx.*$/gm) ?? []).map(line => line.split(" ").slice(4, 6) as [string, string]);

// Two STUN servers see one port behind an endpoint-independent NAT and two ports behind an address-dependent one. One port may also
// mean that only one server answered.
function nat(sdp?: string) {
  const seen: Record<string, Set<string>> = { IPv4: new Set(), IPv6: new Set() };
  for (const [ip, port] of publicAddresses(sdp)) seen[ip.includes(":") ? "IPv6" : "IPv4"]!.add(ip + " " + port);
  return Object.entries(seen).filter(([, s]) => s.size).map(([f, s]) => `${f} ${s.size > 1 ? "port changes" : "one port seen"}`).join(", ") || "no public address";
}
