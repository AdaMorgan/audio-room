const STUN = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"];

// Which kind of network this side has, asked after a failure. Unlike nat() below it also asks each server alone: a port that looks
// stable proves nothing when only one of them answered. People let the servers above past their VPN, and then these see another
// address than the other side does, so a server that no one has on such a list is asked too.
const OTHER_STUN = "stun:stun.nextcloud.com:443";
export async function examine(ms = 4000): Promise<"fine" | "changes" | "split" | "unsure" | "none"> {
  const gather = (urls: string[]) => new Promise<string[]>(ok => {
    const pc = new RTCPeerConnection({ iceServers: [{ urls }] }), seen = new Set<string>();
    pc.onicecandidate = ({ candidate: c }) => { if (c?.type === "srflx") seen.add(`${c.address} ${c.port}`); };
    pc.createDataChannel(""); void pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => {});
    setTimeout(() => { pc.close(); ok([...seen]); }, ms);
  });
  const [other, ...found] = await Promise.all([[OTHER_STUN], STUN, ...STUN.map(url => [url])].map(gather));
  if (!found.flat().length) return "none";
  const hosts = (list: string[]) => new Set(list.filter(a => !a.includes(":")).map(a => a.split(" ")[0]));
  const usual = hosts(found.flat()); if (usual.size && [...hosts(other!)].some(h => !usual.has(h))) return "split";
  const usesIPv4 = found.flat().some(a => !a.includes(":")), [both, ...each] = found.map(l => l.filter(a => a.includes(":") !== usesIPv4));
  return both!.length > 1 ? "changes" : each.every(l => l.length) ? "fine" : "unsure";
}

// A WebRTC connection between two browsers without a relay.
export function createPeer() {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: STUN }] });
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
      pc.addEventListener("icecandidate", e => { if (e.candidate?.type === "srflx") setTimeout(ok, 700); });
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

  return {
    pc, states,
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

// Two STUN servers see one port behind an endpoint-independent NAT and two ports behind an address-dependent one.
function nat(sdp?: string) {
  const seen: Record<string, Set<string>> = { IPv4: new Set(), IPv6: new Set() };
  for (const line of sdp?.match(/^a=candidate:.* typ srflx.*$/gm) ?? []) {
    const [, , , , ip, port] = line.split(" ");
    seen[ip!.includes(":") ? "IPv6" : "IPv4"]!.add(ip + " " + port);
  }
  return Object.entries(seen).filter(([, s]) => s.size).map(([f, s]) => `${f} ${s.size > 1 ? "port changes" : "port is stable"}`).join(", ") || "no public address";
}
