// node test/live.mjs [page url]: a call through the real Tor network, from site/ or from the given page. Also shows how far the picture is from the voice.
// HOST_RULES is passed to the browser as --host-resolver-rules. The direct mode gets no STUN here. BRIDGE is the address of an own bridge for both. With SCREEN=1 the guest shows a drawn screen instead of the camera, with SCREEN=1920,30 in this size and with so many pictures, with SCREEN=1920,30,move everything on it moves.
// Each member's drawn camera flashes white at the same moment as its made-up microphone beeps, every 3 seconds. The other side measures both.
import { existsSync, readFileSync } from "node:fs"; import { createServer } from "node:http"; import { chromium } from "playwright-core";
const site = import.meta.dirname + "/../site/", server = createServer((q, r) => { const f = site + (q.url.split("?")[0].slice(1) || "index.html"); if (q.url.includes("..") || !existsSync(f)) return r.writeHead(404).end(); r.setHeader("content-type", f.endsWith("html") ? "text/html" : "text/javascript"); r.end(readFileSync(f)); });
await new Promise(r => server.listen(0, "127.0.0.1", r));
const url = process.argv[2] ?? `http://127.0.0.1:${server.address().port}/`, rules = process.env.HOST_RULES;
const t0 = Date.now(), log = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(0)}s`, ...a);
const browser = await chromium.launch({ channel: "msedge", args: [...rules ? ["--host-resolver-rules=" + rules] : [], "--autoplay-policy=no-user-gesture-required"] });
const noStun = () => { const RTC = RTCPeerConnection; window.RTCPeerConnection = class extends RTC { constructor() { super({ iceServers: [] }); } }; };
const open = async (name, hash = "") => {
  const page = await (await browser.newContext({ viewport: { width: 960, height: 1000 } })).newPage();
  page.on("pageerror", e => log(name, "PAGE ERROR", e.message)); page.on("console", m => m.type() === "error" && log(name, "console:", m.text().slice(0, 200)));
  await page.addInitScript(() => {
    const EVERY = 3, LONG = 0.3; let ac, clap;
    const start = () => { if (ac) return; ac = new AudioContext(); void ac.resume(); clap = new GainNode(ac, { gain: 0 }); const o = new OscillatorNode(ac, { frequency: 700 }); o.connect(clap); o.start();
      for (let k = 1; k < 200; k++) { clap.gain.setValueAtTime(0.4, k * EVERY); clap.gain.setValueAtTime(0, k * EVERY + LONG); } };
    Object.defineProperty(navigator, "mediaDevices", { value: { addEventListener() {}, enumerateDevices: async () => [], getSupportedConstraints: () => ({}), getUserMedia: async c => { start();
      if (!c.video) { const d = new MediaStreamAudioDestinationNode(ac); clap.connect(d); return d.stream; }
      const k = Object.assign(document.createElement("canvas"), { width: 640, height: 360 }), g = k.getContext("2d"); let i = 0;
      setInterval(() => { const on = ac.currentTime > EVERY && ac.currentTime % EVERY < LONG; g.fillStyle = on ? "#fff" : "#123"; g.fillRect(0, 0, 640, 360); g.fillStyle = "#c33"; g.fillRect((i++ * 4) % 640, 20, 60, 40); }, 16);
      return k.captureStream(30); },
      async getDisplayMedia() { const k = Object.assign(document.createElement("canvas"), { width: 1920, height: 1080 }), g = k.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, 1920, 1080); g.fillStyle = "#111"; g.font = "18px sans-serif"; for (let y = 0; y < 40; y++) g.fillText(`${y} The quick brown fox jumps over the lazy dog. `.repeat(4), 30, 40 + y * 26);
        let moved = 0; setInterval(() => { if (window.screenMoves) { g.fillStyle = "#fff"; g.fillRect(0, 0, 1920, 1080); g.fillStyle = "#111"; moved += 2; for (let y = 0; y < 43; y++) g.fillText(`${y} The quick brown fox jumps over the lazy dog. `.repeat(4), 30, y * 26 - moved % 26); }
          g.fillStyle = ac.currentTime > EVERY && ac.currentTime % EVERY < LONG ? "#fff" : "#123"; g.fillRect(810, 656, 300, 200); }, 16);
        // Its sound is a quiet noise, which takes the full rate and is not taken for a beep.
        const noise = new AudioBuffer({ length: 96000, sampleRate: 48000 }), stream = k.captureStream(30), d = new MediaStreamAudioDestinationNode(ac); noise.copyToChannel(Float32Array.from({ length: 96000 }, () => Math.random() * 0.08 - 0.04), 0); const s = new AudioBufferSourceNode(ac, { buffer: noise, loop: true }); s.connect(d); s.start(); stream.addTrack(d.stream.getAudioTracks()[0]); return stream; } } });
    window.outs = []; const connect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (to, ...rest) { if (this instanceof AnalyserNode) outs.push(this); return connect.call(this, to, ...rest); };
  });
  await page.addInitScript(noStun); await page.goto(url + hash); await page.fill("#name", name); await page.selectOption("#camera", ""); return page;
};
const measure = (p, seconds) => p.evaluate(async seconds => {
  const flashes = [], beeps = [], buffer = new Float32Array(1024), out = outs.at(-1); let bright = true, loud = true;
  const canvas = document.querySelector("#members canvas"), probe = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  for (const end = performance.now() + seconds * 1000; performance.now() < end; await new Promise(r => setTimeout(r, 5))) {
    probe.drawImage(canvas, canvas.width / 2, canvas.height * 0.7, 1, 1, 0, 0, 1, 1); const now = performance.now(), on = probe.getImageData(0, 0, 1, 1).data[0] > 140;
    if (on && !bright) flashes.push(now); bright = on;
    out.getFloatTimeDomainData(buffer); let peak = 0; for (const x of buffer.subarray(-512)) peak = Math.max(peak, Math.abs(x));
    const sounds = peak > 0.1; if (sounds && !loud) beeps.push(now + (out.context.outputLatency || 0) * 1000); loud = sounds;
  }
  const off = beeps.map(b => flashes.map(f => f - b).sort((x, y) => Math.abs(x) - Math.abs(y))[0]).filter(x => Math.abs(x) < 1500).map(Math.round);
  const sorted = [...off].sort((x, y) => x - y);
  return `flash minus beep, ms: ${off.join(", ")} | median ${sorted[sorted.length >> 1]} | beeps ${beeps.length}, flashes ${flashes.length}, speaker latency ${Math.round((out.context.outputLatency || 0) * 1000)} ms`;
}, seconds);
let b0;
try {
  const bridge = async p => { if (!process.env.BRIDGE) return; await p.evaluate(() => document.querySelectorAll("details").forEach(d => { d.open = true; })); await p.fill("#bridge", process.env.BRIDGE); };
  const a = await open("Maxim"); await bridge(a); await a.click("#open"); await a.waitForFunction(() => !document.getElementById("room").hidden, null, { timeout: 180_000 }); log("room is open");
  const b = await open("Anna", "#" + (await a.inputValue("#invite")).split("#").pop()); b0 = b; await bridge(b); await b.click("#join"); void Promise.all([a, b].map(p => p.waitForFunction(() => /Direct connection/.test(document.getElementById("members").textContent), null, { timeout: 1000 }).then(() => log("direct connection"), () => log("NO DIRECT CONNECTION"))));
  await Promise.all([a, b].map(p => p.waitForFunction(() => document.querySelector("#members li:not(:first-child)[data-video] .state[data-tone=good]"), null, { timeout: 180_000 }))); log("both see and hear");
  if (process.env.SCREEN) { const [size, fps, moves] = process.env.SCREEN.split(","); await b.evaluate(yes => { window.screenMoves = yes; }, !!moves); if (fps) { await b.evaluate(() => { document.getElementById("quality").open = true; }); await b.selectOption("#screen-size", size); await b.selectOption("#screen-fps", fps); } await b.click("#share"); await a.waitForFunction(() => document.querySelector("#members li[data-screen][data-video] canvas")?.width >= 1280, null, { timeout: 60_000 }).then(() => log("the screen has 1280 points across"), () => log("THE SCREEN STAYS SMALL")); await a.setViewportSize({ width: 1400, height: 1000 }); }
  await a.waitForTimeout(8000);
  const [x, y] = await Promise.all([measure(a, 36), measure(b, 36)]); log("Maxim gets Anna:", x); log("Anna gets Maxim:", y);
  if (process.env.SCREEN) { log((await a.$$eval("#members li", l => l.map(x => x.innerText.replace(/\n+/g, " ")))).join(" | ")); await a.screenshot({ path: site + "../out/look-screen-tor.png" }); }
  log((await b.$$eval("#members li", l => l.map(x => x.innerText.replace(/\n+/g, " ")))).join(" | "));
} catch (e) { log("FAILED", e.message.split("\n")[0]); for (const x of browser.contexts()) for (const p of x.pages()) console.log("   ", await p.textContent("#status"), await p.textContent("#camera-error"), (await p.$$eval("#members li", l => l.map(x => x.innerText.replace(/\n+/g, " ")))).join(" | ")); process.exitCode = 1; }
for (const c of browser.contexts()) for (const p of c.pages()) { const text = await p.evaluate(() => document.getElementById("debug").innerText); console.log("addresses in the panel:", (text.replace(/\d\d:\d\d:\d\d/g, "").match(/\d+\.\d+\.\d+\.\d+|\.local|[a-z2-7]{56}|[0-9a-f]+:[0-9a-f]*:[0-9a-f]+:/gi) ?? []).length); if (p === b0 || process.exitCode) console.log(text); }
await browser.close(); server.close();
