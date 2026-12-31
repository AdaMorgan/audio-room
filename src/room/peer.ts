// All of them are asked at once and one answer is enough. The last two are for networks that block the well-known ones. In Russia, by
// the measurements of OONI from October to December 2026, Google answered in 36 % of the tests, Nextcloud in 94 % (on its port 443 only
// in 4 %) and Telnyx in 98 %. OONI does not test Cloudflare.
const KNOWN = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"], SPARE = ["stun:stun.nextcloud.com:3478", "stun:stun.telnyx.com:3478"];
const STUN = [...KNOWN, ...SPARE];
export const STUN_NAMES = STUN.map(url => url.split(":")[1]!);

// Which kind of network this side has, asked for the debug panel and after a failure. Unlike nat() below it also asks each server
// alone: a port that looks stable proves nothing when only one of them answered. People let the well-known servers past their VPN, and
// then these see another address than the other side does and than the spare ones do. Two answers are enough.
const gather = (server: RTCIceServer, type: string, ms: number) => new Promise<string[]>(ok => {
  const pc = new RTCPeerConnection({ iceServers: [server] }), seen = new Set<string>();
  pc.onicecandidate = ({ candidate: c }) => { if (c?.type === type) seen.add(`${c.address} ${c.port}`); };
  pc.createDataChannel(""); void pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => {});
  setTimeout(() => { pc.close(); ok([...seen]); }, ms);
});
// Whether the member's own STUN or TURN server gives an address.
export const answers = async (server: RTCIceServer, ms = 4000) => (await gather(server, String(server.urls).startsWith("turn") ? "relay" : "srflx", ms)).length > 0;
export async function examine(ms = 4000): Promise<{ network: "fine" | "changes" | "split" | "unsure" | "none"; silent: string[] }> {
  const found = await Promise.all([STUN, ...STUN.map(url => [url])].map(urls => gather({ urls }, "srflx", ms))), alone = found.slice(1);
  const silent = STUN_NAMES.filter((_, i) => !alone[i]!.length);
  if (!found.flat().length) return { network: "none", silent };
  const hosts = (list: string[]) => new Set(list.filter(a => !a.includes(":")).map(a => a.split(" ")[0]));
  const usual = hosts(alone.slice(0, KNOWN.length).flat()); if (usual.size && [...hosts(alone.slice(KNOWN.length).flat())].some(h => !usual.has(h))) return { network: "split", silent };
  const usesIPv4 = found.flat().some(a => !a.includes(":")), [together, ...each] = found.map(l => l.filter(a => a.includes(":") !== usesIPv4));
  return { network: together!.length > 1 ? "changes" : each.filter(l => l.length).length > 1 ? "fine" : "unsure", silent };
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
  const pairs = new Map<string, { sent: number; answered: number; received?: number }>();
  async function checks() {
    for (const s of ((await pc.getStats()) as any).values()) if (s.type === "candidate-pair") pairs.set(s.id, { sent: s.requestsSent ?? 0, answered: s.responsesReceived ?? 0, received: s.requestsReceived });
    const all = [...pairs.values()], sum = (of: "sent" | "answered" | "received") => all.reduce((n, p) => n + (p[of] ?? 0), 0);
    const [sent, answered, received] = [sum("sent"), sum("answered"), sum("received")], counted = all.some(p => p.received !== undefined);
    return { sent, answered, received: counted ? received : "unknown", heard: answered + received > 0 ? true : sent && counted ? false : undefined };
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
