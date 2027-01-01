// Runs in a sandboxed frame without access to the microphone and the camera. A page that has them lets WebRTC use every network
// adapter, past the VPN too. Here the browser uses only the usual way out, so the TURN server sees the same address as any site does.

// Small parts, because a long one holds up the voice. The voice has a channel of its own that drops old sound instead of sending it late.
const LIMIT = 64 * 1024, PART = 16 * 1024;
const VOICE = 2, VOICE_LIMIT = 4 * 1024, VOICE_LIFE_MS = 300;
const SERVER_MS = 10_000, CONNECT_MS = 25_000;

// A browser that keeps to the usual way out hides its local addresses, or on Android, where it cannot hide them, shows one of each
// kind. Two of a kind mean that it uses several networks, the one past the VPN too. Asked before any server is contacted.
async function checkPrivacy() {
  if (typeof RTCPeerConnection === "undefined") throw new Error("no webrtc");
  const pc = new RTCPeerConnection(), seen = { IPv4: new Set<string>(), IPv6: new Set<string>() };
  pc.onicecandidate = e => { const address = e.candidate?.candidate.split(" ")[4]; if (address && !address.endsWith(".local")) seen[address.includes(":") ? "IPv6" : "IPv4"].add(address); };
  pc.createDataChannel("");
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise<void>(ok => { pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") ok(); }; setTimeout(ok, 3000); });
  pc.close();
  if (seen.IPv4.size > 1 || seen.IPv6.size > 1) throw new Error("guard");
}

addEventListener("message", ({ ports: [port] }) => {
  if (!port) return;
  let pc: RTCPeerConnection, channels: RTCDataChannel[] = [], ready: Promise<void>, refused = false, over = false, lostAt: ReturnType<typeof setTimeout> | undefined;
  const end = (event: "failed" | "closed") => { if (!over) { over = true; port.postMessage({ event }); } };
  const note = (text: string) => port.postMessage({ event: "log", text });
  const isOpen = () => channels.every(c => c.readyState === "open");

  // The browser sends test packets to the other side and answers its ones. Pairs that gave up disappear from the statistics, so the
  // largest numbers are kept.
  const tests = { requestsSent: 0, responsesReceived: 0, requestsReceived: 0 };
  // Numbers for the debug panel, never the addresses.
  let dropped = 0, sentBefore = 0, countedAt = 0;
  const counting = setInterval(async () => {
    if (over) return clearInterval(counting);
    if (!pc) return;
    const stats = [...((await pc.getStats()) as any).values()] as any[];
    if (pc.connectionState !== "connected") {
      for (const key of Object.keys(tests) as (keyof typeof tests)[]) tests[key] = Math.max(tests[key], stats.reduce((sum, s) => sum + (s.type === "candidate-pair" && s[key] || 0), 0));
      return;
    }
    const line = stats.find(s => s.type === "transport"), pair = stats.find(s => s.id === line?.selectedCandidatePairId), time = performance.now(), sent = line?.bytesSent ?? 0;
    port.postMessage({ event: "stats", stats: {
      path: `TURN over ${stats.find(s => s.id === pair?.localCandidateId)?.relayProtocol ?? "unknown"}`, rttMs: Math.round((pair?.currentRoundTripTime ?? NaN) * 1000),
      kbps: countedAt ? Math.round((sent - sentBefore) * 8 / (time - countedAt)) : 0, voiceQueue: channels[VOICE]!.bufferedAmount, pictureQueue: channels[1]!.bufferedAmount, dropped
    } });
    sentBefore = sent; countedAt = time;
  }, 1000);

  async function start(server: RTCIceServer) {
    await checkPrivacy();
    // "relay": the browser connects only to the TURN server and names no address but the one it gets there.
    pc = new RTCPeerConnection({ iceServers: [server], iceTransportPolicy: "relay" });
    pc.addEventListener("icecandidateerror", e => { note(`the TURN server: error ${e.errorCode}`); if (e.errorCode >= 300 && e.errorCode < 700) refused = true; });
    ready = new Promise<void>(ok => {
      pc.addEventListener("icecandidate", e => { if (e.candidate?.type === "relay") setTimeout(ok, 300); });
      pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") ok(); });
      setTimeout(ok, SERVER_MS);
    });
    channels = [0, 1, VOICE].map(id => {
      const channel = pc.createDataChannel("", { negotiated: true, id, ...id === VOICE && { maxPacketLifeTime: VOICE_LIFE_MS } });
      channel.binaryType = "arraybuffer"; channel.bufferedAmountLowThreshold = LIMIT / 2;
      channel.onopen = () => { if (isOpen()) port!.postMessage({ event: "open" }); };
      channel.onmessage = ({ data }) => port!.postMessage({ channel: id === VOICE ? 0 : id, bytes: data }, [data]);
      channel.onclose = () => end("closed");
      return channel;
    });
    pc.addEventListener("connectionstatechange", () => {
      clearTimeout(lostAt);
      const state = pc.connectionState;
      note(`WebRTC is ${state}`);
      if (state === "disconnected") lostAt = setTimeout(() => end("closed"), 4000);
      if (state === "failed" && channels.some(c => c.readyState === "open")) end("closed");
    });
  }

  async function description(mine: RTCSessionDescriptionInit) {
    const from = performance.now();
    await pc.setLocalDescription(mine); await ready;
    const { sdp } = pc.localDescription!;
    if (!/^a=candidate:.* typ relay/m.test(sdp)) throw new Error(refused ? "refused" : "silent");
    note(`the TURN server is ready after ${((performance.now() - from) / 1000).toFixed(1)} s`);
    return sdp;
  }

  // Chrome gives up on a pair after about 15 seconds; adding the candidates again restarts the checks.
  function keepTrying(sdp: string) {
    const candidates = sdp.split(/\r?\n/).filter(l => l.startsWith("a=candidate:")).map(l => l.slice(2)), from = performance.now();
    const timer = setInterval(() => {
      if (over || pc.connectionState === "connected") return clearInterval(timer);
      for (const candidate of candidates) pc.addIceCandidate({ candidate, sdpMLineIndex: 0 }).catch(() => {});
      if (performance.now() - from < CONNECT_MS) return;
      clearInterval(timer);
      note(`test packets through the TURN server: sent ${tests.requestsSent}, answered ${tests.responsesReceived}, came from the other side ${tests.requestsReceived}`);
      if (!isOpen()) end("failed");
    }, 3000);
  }

  port.onmessage = async ({ data: m }) => {
    if (m.bytes) {
      const channel = channels[m.channel];
      try {
        if (m.channel === VOICE && channel!.bufferedAmount > VOICE_LIMIT) { dropped++; return port.postMessage({ reply: m.id }); }
        for (let at = 0; at < m.bytes.byteLength; at += PART) {
          while (channel!.readyState === "open" && channel!.bufferedAmount > LIMIT) await new Promise<void>(ok => { channel!.addEventListener("bufferedamountlow", () => ok(), { once: true }); setTimeout(ok, 1000); });
          channel!.send(m.bytes.slice(at, at + PART));
        }
        port.postMessage({ reply: m.id });
      } catch (e: any) { port.postMessage({ reply: m.id, error: String(e?.message ?? e) }); }
      return;
    }
    try {
      let result: string | undefined;
      if (m.ask === "offer") { await start(m.server); result = await description(await pc.createOffer()); }
      if (m.ask === "answer") {
        await start(m.server);
        // The offering side starts DTLS, because only it knows when both descriptions are in place.
        await pc.setRemoteDescription({ type: "offer", sdp: m.sdp.replaceAll("a=setup:actpass", "a=setup:active") });
        result = await description(await pc.createAnswer()); keepTrying(m.sdp);
      }
      if (m.ask === "accept") { await pc.setRemoteDescription({ type: "answer", sdp: m.sdp }); keepTrying(m.sdp); }
      port.postMessage({ reply: m.id, result });
    } catch (e: any) { port.postMessage({ reply: m.id, error: String(e?.message ?? e) }); }
  };
}, { once: true });
