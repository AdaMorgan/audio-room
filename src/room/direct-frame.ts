// Runs in a sandboxed frame without access to the microphone and the camera. A page that has them lets WebRTC use every network
// adapter, past the VPN too. Here the browser uses only the usual way out, so others see the same address as any site does.
import { answers, createPeer, examine } from "./peer.ts";

// Small parts, because a long one holds up the voice. The voice has a channel of its own that drops old sound instead of sending it late.
const LIMIT = 64 * 1024, PART = 16 * 1024;
const VOICE = 2, VOICE_LIMIT = 4 * 1024, VOICE_LIFE_MS = 300;
const FIRST_ATTEMPT_MS = 10_000, SECOND_ATTEMPT_MS = 25_000;

// A browser that keeps to the usual way out hides its local addresses, or on Android, where it cannot hide them, shows one of each
// kind. Two of a kind mean that it uses several networks, the one past the VPN too. Asked before any server or member is contacted.
async function checkPrivacy() {
  if (typeof RTCPeerConnection === "undefined") throw Object.assign(new Error("WebRTC is turned off in this browser"), { network: "no webrtc" });
  const pc = new RTCPeerConnection(), seen = { IPv4: new Set<string>(), IPv6: new Set<string>() };
  pc.onicecandidate = e => { const address = e.candidate?.candidate.split(" ")[4]; if (address && !address.endsWith(".local")) seen[address.includes(":") ? "IPv6" : "IPv4"].add(address); };
  pc.createDataChannel("");
  await pc.setLocalDescription(await pc.createOffer());
  await new Promise<void>(ok => { pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === "complete") ok(); }; setTimeout(ok, 3000); });
  pc.close();
  if (seen.IPv4.size > 1 || seen.IPv6.size > 1) throw Object.assign(new Error("this browser could bypass your VPN"), { network: "guard" });
}

addEventListener("message", ({ ports: [port] }) => {
  if (!port) return;
  let peer: ReturnType<typeof createPeer> | undefined, channels: RTCDataChannel[] = [], over = false, lostAt: ReturnType<typeof setTimeout> | undefined;
  const end = (event: "failed" | "closed", found?: object, heard?: boolean) => { if (!over) { over = true; port.postMessage({ event, found, heard }); } };
  // The first attempt is followed by another one, so only the last one takes the time to look for the cause.
  let last = false;
  const failed = async () => {
    const { natLocal, natRemote } = peer!.nats(); note(`no way through. Here: ${natLocal}. There: ${natRemote}`);
    const { sent, answered, received, heard, ways } = await peer!.checks();
    note(`test packets: sent ${sent}, answered ${answered}, came from the other side ${received}`);
    for (const way of ways) note(`  by ${way}`);
    if (!ways.length) note("  there was no pair of addresses to try");
    if (peer!.sameAddress()) note("both sides have the same public address: one router or one provider, which may not connect its own users to each other");
    if (peer!.states.some(s => /\/(connected|completed)$/.test(s))) note("a way was found, but the encrypted connection did not start on it");
    const result = last ? await examine() : undefined;
    if (result?.silent.length) note(`check servers without an answer: ${result.silent.map(name => result.unfound.includes(name) ? `${name} (name not found)` : name).join(", ")}`);
    if (!channels.every(c => c.readyState === "open")) end("failed", result, heard); // it may have opened meanwhile
  };
  const note = (text: string) => port.postMessage({ event: "log", text });
  // Numbers for the debug panel: kinds of addresses, never the addresses.
  let dropped = 0, sentBefore = 0, countedAt = 0;
  const counting = setInterval(async () => {
    if (over) return clearInterval(counting);
    if (peer?.pc.connectionState !== "connected") return void peer?.checks();
    const { path, rttMs } = await peer.path(), stats = [...((await peer.pc.getStats()) as any).values()].find((s: any) => s.type === "transport") as any, time = performance.now(), sent = stats?.bytesSent ?? 0;
    port.postMessage({ event: "stats", stats: { path, rttMs, kbps: countedAt ? Math.round((sent - sentBefore) * 8 / (time - countedAt)) : 0, voiceQueue: channels[VOICE]!.bufferedAmount, pictureQueue: channels[1]!.bufferedAmount, dropped } });
    sentBefore = sent; countedAt = time;
  }, 1000);

  function start(own?: RTCIceServer) {
    peer = createPeer(own);
    channels = [0, 1, VOICE].map(id => {
      const channel = peer!.pc.createDataChannel("", { negotiated: true, id, ...id === VOICE && { maxPacketLifeTime: VOICE_LIFE_MS } });
      channel.binaryType = "arraybuffer"; channel.bufferedAmountLowThreshold = LIMIT / 2;
      channel.onopen = () => { if (channels.every(c => c.readyState === "open")) port!.postMessage({ event: "open" }); };
      channel.onmessage = ({ data }) => port!.postMessage({ channel: id === VOICE ? 0 : id, bytes: data }, [data]);
      channel.onclose = () => end("closed");
      return channel;
    });
    peer.pc.addEventListener("connectionstatechange", () => {
      clearTimeout(lostAt);
      const state = peer!.pc.connectionState;
      note(`WebRTC is ${state}`);
      if (state === "disconnected") lostAt = setTimeout(() => end("closed"), 4000);
      if (state === "failed" && channels.some(c => c.readyState === "open")) end("closed");
    });
    return peer;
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
      if (m.ask === "check") {
        await checkPrivacy(); const [seen, own] = await Promise.all([examine(), m.own ? answers(m.own) : undefined]);
        return port.postMessage({ reply: m.id, result: { ...seen, own } });
      }
      let result: string | undefined; const from = performance.now(); if (m.ask !== "offer") last = !m.first;
      if (m.ask === "offer") { await checkPrivacy(); result = await start(m.own).offer(); }
      if (m.ask === "answer") { await checkPrivacy(); result = await start(m.own).answer(m.sdp, failed, m.first ? FIRST_ATTEMPT_MS : SECOND_ATTEMPT_MS); }
      if (m.ask === "accept") await peer!.accept(m.sdp, failed, SECOND_ATTEMPT_MS);
      if (result) note(`own addresses in ${((performance.now() - from) / 1000).toFixed(1)} s: ${peer!.nats().natLocal}${peer!.relay()}`);
      port.postMessage({ reply: m.id, result });
    } catch (e: any) { port.postMessage({ reply: m.id, error: String(e?.message ?? e), network: e?.network }); }
  };
}, { once: true });
