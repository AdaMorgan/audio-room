// npm test, or node test/direct.mjs [direct|break|mixed|tor|blocked|lost|relay|invite|settings|volume|granted] [android]: calls on the real page. Tor is replaced by a pipe and STUN is removed, so nothing leaves the machine.
import { readFileSync } from "node:fs"; import { createServer } from "node:http"; import { build } from "esbuild"; import { chromium } from "playwright-core"; import { startTurn } from "./turn-server.mjs";
const here = import.meta.dirname, root = here + "/..";
const js = async (entry, alias) => (await build({ entryPoints: [root + "/src/room/" + entry], bundle: true, write: false, format: "iife", alias, absWorkingDir: root })).outputFiles[0].text;
const html = readFileSync(root + "/src/room/index.html", "utf8").replace("/*DIRECT*/", await js("direct-frame.ts", {})).replace("/*SCRIPT*/", () => "");
const ui = await js("ui.ts", { "#tor": here + "/fake-tor.ts" }), full = html.replace("<script></script>", () => `<script>${ui.replaceAll("</script", "<\\/script")}</script>`);
const server = createServer((_, r) => { r.setHeader("content-type", "text/html; charset=utf-8"); r.end(full); }); await new Promise(r => server.listen(0, "127.0.0.1", r)); const url = `http://127.0.0.1:${server.address().port}/`;
let bad = 0; const check = (ok, what, more = "") => { if (!ok) bad++; console.log(ok ? "ok  " : "FAIL", what, more); };
const only = process.argv[2]; const scenario = async (name, mode, run) => { if (only && only !== name) return;
  const browser = await chromium.launch({ channel: "msedge", args: [...process.argv[3] === "android" ? ["--disable-features=WebRtcHideLocalIpsWithMdns"] : [], "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
  const context = await browser.newContext(); 
  await context.addInitScript(mode => {
    const RTC = window.RTCPeerConnection; window.pcs = 0;
    window.RTCPeerConnection = class extends RTC { constructor(c) { super({ iceServers: (c?.iceServers ?? []).filter(s => String(s.urls).startsWith("turn:127.0.0.1:")) }); top.postMessage("pc", "*"); }
      get localDescription() { const d = super.localDescription; return mode === "blocked" && d ? { type: d.type, sdp: d.sdp.replace(/^a=candidate.*\r\n/gm, "") } : d; }
      // "lost" and "relay": both sides send to a port where no one listens, and only a relay is reached
      setRemoteDescription(d) { return super.setRemoteDescription(cut ? { type: d.type, sdp: d.sdp.replace(/^a=candidate:.*$/gm, away) } : d); }
      addIceCandidate(c) { return super.addIceCandidate(cut && c?.candidate ? { ...c, candidate: away(c.candidate) } : c); } };
    const cut = ["lost", "relay"].includes(mode), away = line => / typ relay/.test(line) ? line : line.replace(/^((?:a=)?candidate:(?:\S+ ){5})\d+/, (_, start) => start + 59999);
    if (window !== top) return;
    window.made = 0; addEventListener("message", e => { if (e.data === "pc") window.made++; });
    const setUp = AudioEncoder.prototype.configure; AudioEncoder.prototype.configure = function (c) { window.voiceRate = c.bitrate; return setUp.call(this, c); };
    window.outs = []; const connect = AudioNode.prototype.connect; AudioNode.prototype.connect = function (to, ...rest) { if (to instanceof AudioDestinationNode) outs.push(this); return connect.call(this, to, ...rest); };
    // The loudest sample that goes to the speakers from each of the last players, over 4 seconds. The made-up microphone beeps every second.
    window.loud = async count => { const probes = outs.slice(-count).map(o => { const p = new AnalyserNode(o.context, { fftSize: 32768 }); connect.call(o, p); return p; }), part = new Float32Array(32768), peaks = probes.map(() => 0);
      for (let i = 0; i < 8; i++) { await new Promise(r => setTimeout(r, 500)); probes.forEach((p, k) => { p.getFloatTimeDomainData(part); if (i) peaks[k] = Math.max(peaks[k], ...part.subarray(-24000)); }); } return peaks; };
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async c => { if (c.audio) (window.asked ??= []).push(c.audio); if (!c.video?.width) return real(c); const k = Object.assign(document.createElement("canvas"), { width: c.video.width.ideal, height: c.video.height.ideal }), g = k.getContext("2d"); let i = 0;
      setInterval(() => { for (let n = 0; n < 40; n++) { g.fillStyle = `hsl(${(i * 3 + n * 9) % 360} 60% 50%)`; g.fillRect((n * 97 + i * 4) % k.width, (n * 61) % k.height, 90, 60); } i++; }, 33); return k.captureStream(30); };
  }, mode);
  const settings = p => p.evaluate(() => document.querySelectorAll("details").forEach(d => { d.open = true; }));
  const own = (server, login, password) => async p => { await settings(p); await p.fill("#server", server); await p.fill("#server-login", login); await p.fill("#server-password", password); };
  const enter = async (hash, button, member, before) => { const p = await context.newPage(); p.on("pageerror", e => check(false, name + " page error", e.message)); await p.goto(url + hash); await p.fill("#name", member); await p.selectOption("#camera", "");
    if (button === "#open" && mode !== "tor") await p.selectOption("#connection", "direct"); await before?.(p); await p.click(button); await p.waitForFunction(() => !document.getElementById("room").hidden, null, { timeout: 15000 }); return p; };
  const cards = p => p.$$eval("#members li:not(:first-child)", l => l.map(c => [c.querySelector("strong").textContent, c.querySelector(".state").textContent, c.querySelector(".way").textContent, c.querySelector(".quality").textContent].join(" | ")));
  const until = (p, text, what, ms) => p.waitForFunction(t => { const l = [...document.querySelectorAll("#members li:not(:first-child)")]; return l.length && l.every(c => new RegExp(t).test(c.textContent)); }, text, { timeout: ms }).then(() => check(true, name + ": " + what), async () => check(false, name + ": " + what, (await cards(p)).join(" || ")));
  try { await run({ context, settings, own, enter, cards, until, invite: async p => "#" + (await p.inputValue("#invite")).split("#")[1] }); } catch (e) { check(false, name, e.message.split("\n")[0]); }
  await browser.close();
};
await Promise.all([
  scenario("direct", "direct", async ({ enter, cards, until, invite }) => {
    const a = await enter("", "#open", "Anna"), link = await invite(a); check(link.endsWith(".direct"), "direct: link is marked");
    const b = await enter(link, "#join-direct", "Max"); await until(a, "Direct connection", "room sees it", 20000); await until(b, "Direct connection", "guest sees it", 20000);
    await a.waitForTimeout(12000); for (const p of [a, b]) { const [c] = await cards(p); check(/delay 0\.[0-3] s/.test(c) && /× ?\d+ · (2\d|3\d) pictures/.test(c.replace("×", "× ")), "direct: fast voice and smooth picture", c); }
    const text = await a.evaluate(() => document.getElementById("debug").innerText); check(/OPEN/.test(text) && /voice delay \d+ ms = line/.test(text) && /round trip \d+ ms/.test(text), "direct: debug panel has the numbers"); check(!/\d+\.\d+\.\d+\.\d+|\.local|[a-z2-7]{56}|[0-9a-f]+:[0-9a-f]*:[0-9a-f]+:/i.test(text.replace(/\d\d:\d\d:\d\d/g, "")), "direct: debug panel has no addresses"); await a.setViewportSize({ width: 1280, height: 760 }); await a.waitForTimeout(500); console.log(text);
    await b.evaluate(() => killTor()); await b.waitForTimeout(4000); await until(b, "Direct connection.*pictures", "goes on when Tor is gone", 3000);
    await a.evaluate(() => 0);
  }),
  scenario("break", "direct", async ({ enter, cards, until, invite }) => {
    const a = await enter("", "#open", "Anna"), b = await enter(await invite(a), "#join-direct", "Max"); await until(b, "Direct connection", "opened", 20000); await b.waitForTimeout(3000);
    await b.evaluate(() => document.querySelector("iframe").remove()); await until(a, "no sound until then", "does not go on through Tor by itself", 25000);
    await until(a, "Direct connection.*pictures", "direct again", 25000); await until(b, "Direct connection.*pictures", "guest too", 8000); console.log("     after the break:", await cards(a), await cards(b));
  }),
  scenario("mixed", "direct", async ({ enter, cards, until, invite }) => {
    const a = await enter("", "#open", "Anna"), link = await invite(a), b = await enter(link, "#join-tor", "Tora"), c = await enter(link, "#join-direct", "Max"); await until(c, ".", "in", 9000);
    await a.waitForTimeout(12000); const [ca, cb, cc] = await Promise.all([a, b, c].map(cards)); console.log("     mixed:", ca, cb, cc);
    check(ca.some(x => /Tora.*Through Tor/.test(x)) && ca.some(x => /Max.*Direct/.test(x)), "mixed: room"); check(cb.length === 2 && cb.every(x => /Through Tor.*pictures/.test(x)), "mixed: guest on Tor sees both"); check(cc.some(x => /Tora.*Through Tor.*pictures/.test(x)) && cc.some(x => /Anna.*Direct.*pictures/.test(x)), "mixed: direct guest sees both");
    check(await b.evaluate(() => made) === 0, "mixed: guest on Tor starts no WebRTC");
    const marked = (p, names) => p.waitForFunction(names => [...document.querySelectorAll("#members li")].filter(l => l.querySelector(".muted").checkVisibility()).map(l => l.querySelector("strong").textContent).sort().join() === names, names, { timeout: 5000 }).then(() => true, () => false);
    await b.click("#mute"); check((await Promise.all([marked(a, "Tora"), marked(b, "Tora (you)"), marked(c, "Tora")])).every(Boolean), "mixed: everyone sees who is muted"); await until(a, "Tora.*Muted · delay|Max", "card says it too", 4000);
    await a.click("#mute"); check((await Promise.all([marked(a, "Anna (you),Tora"), marked(b, "Anna,Tora (you)"), marked(c, "Anna,Tora")])).every(Boolean), "mixed: the room is muted too");
    const late = await enter(link, "#join-tor", "Late"); check(await marked(late, "Anna,Tora"), "mixed: who comes later sees it"); await late.screenshot({ path: root + "/out/look-muted.png", fullPage: true }); await late.close();
    await b.evaluate(() => killTor()); await b.waitForTimeout(5000); await until(b, ".", "guest is in again", 15000); check(await marked(a, "Anna (you),Tora"), "mixed: stays muted after entering again");
    await a.click("#mute"); await b.click("#mute"); check((await Promise.all([a, b, c].map(p => marked(p, "")))).every(Boolean), "mixed: the mark goes away"); await c.close(); for (let i = 0; i < 4; i++) { await a.waitForTimeout(6000); console.log("     mixed, s after leaving", i * 6 + 6, await cards(a), await cards(b)); } check((await cards(a)).length === 1, "mixed: member who left is gone");
  }),
  scenario("tor", "tor", async ({ context, settings, enter, until, invite, cards }) => {
    const a = await enter("", "#open", "Anna"), link = await invite(a); check(!link.includes("direct"), "tor: link is plain"); const b = await enter(link, "#join", "Max"); await until(b, "Through Tor.*pictures", "works", 15000);
    check(await a.evaluate(() => made) + await b.evaluate(() => made) === 0, "tor: no WebRTC at all"); console.log("     tor:", await cards(b)); check(await b.evaluate(() => givenBridge.kind) === "snowflake", "tor: Snowflake by default"); await b.close();
    const c = await context.newPage(), own = "wss://bridge.example.com/tor"; await c.goto(url + link); await settings(c);
    for (const wrong of ["bridge.example.com", "https://bridge.example.com/tor", "ws://bridge.example.com/tor"]) { await c.fill("#bridge", wrong); await c.click("#join"); check(await c.waitForFunction(() => document.getElementById("status").textContent.includes("must look like wss://"), null, { timeout: 5000 }).then(() => true, () => false) && await c.evaluate(() => !window.givenBridge && !localStorage.length), "tor: refuses the bridge " + wrong); await c.reload(); await settings(c); }
    await c.fill("#bridge", own); await c.click("#join"); await until(c, "Through Tor", "works with an own bridge", 15000); check(await c.evaluate(() => givenBridge.kind + givenBridge.url) === "relay" + own, "tor: own bridge is used"); check(!(await c.inputValue("#invite")).includes("bridge") && !(await c.evaluate(() => document.getElementById("debug").innerText)).includes("bridge.example"), "tor: own bridge is not in the link and the log"); await c.close();
    const d = await context.newPage(); await d.goto(url + link); check(await d.inputValue("#bridge") === own, "tor: own bridge is remembered"); await settings(d); await d.fill("#bridge", ""); await d.click("#join"); await until(d, "Through Tor", "back to Snowflake", 15000); check(await d.evaluate(() => givenBridge.kind + localStorage.length) === "snowflake0", "tor: an empty address removes it");
  }),
  scenario("blocked", "blocked", async ({ enter, until, invite, cards }) => {
    const a = await enter("", "#open", "Anna"), b = await enter(await invite(a), "#join-direct", "Max"); await until(b, "Waiting for sound.*Connecting directly", "guest waits", 15000);
    await until(a, "YOUR side: its public address.*and the side of Max", "room says it did not open", 70000); await until(b, "YOUR side: its public address.*and the side of Anna", "guest too", 15000); await b.waitForTimeout(3000);
    check([...await cards(a), ...await cards(b)].every(x => /Waiting for sound/.test(x) && !/pictures/.test(x)), "blocked: nothing goes through Tor before the choice"); await b.click(".go-on"); console.log("     blocked:", await cards(b));
    for (const p of [a, b]) { await until(p, "delay.*Through Tor.*pictures", "goes on through Tor after the choice", 15000); check(!await p.isVisible(".go-on"), "blocked: button is gone"); }
    await b.evaluate(() => killTor()); await b.waitForTimeout(6000); await until(b, "delay.*Through Tor", "stays on Tor after entering again", 25000); check(!/attempt 1[^]*Entering again[^]*attempt 1/.test(await b.evaluate(() => document.getElementById("debug-log").innerText)), "blocked: is not asked again");
  }),
  scenario("lost", "lost", async ({ enter, until, invite }) => {
    const a = await enter("", "#open", "Anna"), b = await enter(await invite(a), "#join-direct", "Max"); await until(a, "No direct connection: YOUR side", "room says why", 80000); await until(b, "No direct connection: YOUR side", "guest too", 15000); await b.waitForTimeout(2000);
    for (const [p, other] of [[a, "Max"], [b, "Anna"]]) { const text = await p.evaluate(() => document.getElementById("debug-log").innerText); check(text.includes(`packets from ${other} do NOT reach you, your packets do NOT reach ${other}`), "lost: log says which way", text.split("\n").slice(-4).join(" / ")); check(/attempt 2: test packets: sent [1-9]\d*, answered 0, came from the other side 0/.test(text), "lost: log counts the packets", text.match(/test packets.*/g)?.join(" / ")); }
  })
  , scenario("relay", "relay", async ({ context, settings, own, enter, until, invite, cards }) => {
    const turn = await startTurn("tester", "test-Password"), address = `127.0.0.1:${turn.port}`, a = await enter("", "#open", "Anna"), link = await invite(a), logOf = p => p.evaluate(() => document.getElementById("debug").innerText);
    const refused = async (what, text, ...fields) => { const p = await context.newPage(); await p.goto(url + link); await own(...fields)(p); await p.click("#join-direct"); await p.waitForFunction(t => document.getElementById("status").textContent.includes(t), text, { timeout: 5000 }).then(() => check(true, "relay: " + what), () => check(false, "relay: " + what)); check(await p.evaluate(() => localStorage.length) === 0, "relay: a wrong server is not saved"); await p.close(); };
    await refused("refuses a wrong address", "must look like", "http://127.0.0.1", "tester", "x"); await refused("refuses a wrong port", "must look like", "turn:127.0.0.1:99999", "tester", "x"); await refused("asks for a login", "needs a login", address, "", "");
    const b = await enter(link, "#join-direct", "Max", own(address, "tester", "test-Password")); for (const p of [a, b]) await until(p, "Through a relay server", "one server is enough for both", 40000);
    await b.waitForTimeout(8000); for (const p of [a, b]) await until(p, "delay 0\\.[0-4] s.*pictures", "voice and picture go through it", 5000); check(turn.relayed() > 500, "relay: packets go through the server", turn.relayed()); console.log("     relay:", await cards(a), await cards(b));
    check(/the relay server is ready/.test(await logOf(b)), "relay: log says that the server is ready"); check(![await logOf(a), await logOf(b), await b.inputValue("#invite")].some(t => t.includes(String(turn.port)) || /tester|test-Password/.test(t)), "relay: nothing about the server in the log and the link"); await b.close();
    const c = await enter(link, "#join-direct", "Eva", async p => { check(await p.inputValue("#server") === "turn:" + address && await p.inputValue("#server-login") === "tester" && await p.inputValue("#server-password") === "test-Password", "relay: server is remembered"); await settings(p); await p.fill("#server-password", "wrong"); });
    await c.waitForFunction(() => /THE RELAY SERVER GAVE NO ADDRESS \(error 401\)/.test(document.getElementById("debug-log").textContent), null, { timeout: 20000 }).then(() => check(true, "relay: log tells about a wrong password"), async () => check(false, "relay: log tells about a wrong password", (await logOf(c)).slice(-400)));
    await c.close(); const d = await context.newPage(); await d.goto(url + link); await settings(d); await d.fill("#server", ""); await d.click("#join-direct"); await d.waitForTimeout(1000); check(await d.evaluate(() => localStorage.length) === 0, "relay: an empty address removes it"); turn.close();
  })
  , scenario("invite", "relay", async ({ context, own, enter, until, invite, cards }) => {
    const turn = await startTurn("tester", "test-Password"), a = await enter("", "#open", "Anna", own(`127.0.0.1:${turn.port}`, "tester", "test-Password")), link = await invite(a), logOf = p => p.evaluate(() => document.getElementById("debug").innerText);
    check(/^#[a-z2-7]{56}\.direct$/.test(link), "invite: nothing about the server in the link"); await a.evaluate(() => localStorage.clear()); // the tabs share it, and the guest must not find the server there
    // Everything between the tabs is heard on a third page: a page does not hear its own messages.
    const spy = await context.newPage(); await spy.goto(url); await spy.evaluate(() => { window.sent = ""; new BroadcastChannel("tor").onmessage = ({ data: m }) => { if (m.b) sent += new TextDecoder().decode(m.b); }; });
    const t = await enter(link, "#join-tor", "Tora"); await until(t, "Through Tor", "guest through Tor is in", 15000); check(await spy.evaluate(() => sent.includes("welcome") && !sent.includes("test-Password")), "invite: guest through Tor does not get the server"); await t.close();
    const b = await enter(link, "#join-direct", "Max", async p => {
      await p.waitForFunction(() => document.querySelector("#source [data-device]"), null, { timeout: 5000 }).then(() => check(true, "invite: microphones are listed before joining"), () => check(false, "invite: microphones are listed before joining"));
      check(await p.$$eval("#enter input, #enter select, #enter button", l => l.filter(e => e.checkVisibility()).map(e => e.id).join()) === "name,source,camera,join-direct,join-tor", "invite: the page asks only for the name and the devices"); check(await p.$$eval("#camera [data-device]", l => l.length) > 0, "invite: cameras are listed after one is chosen"); check(await p.evaluate(() => made === 0 && !window.givenBridge), "invite: nothing connects before the click");
    });
    for (const p of [a, b]) await until(p, "Through a relay server.*pictures", "the call goes through the server of the room", 40000); check([await logOf(a), await logOf(b)].every(x => /the relay server is ready/.test(x)), "invite: both sides use it"); check(await spy.evaluate(() => sent.includes("test-Password")), "invite: the server came through Tor");
    check(await b.evaluate(() => localStorage.length) === 0 && !/tester|test-Password/.test(await logOf(b) + await logOf(a) + await b.inputValue("#invite")) && !(await logOf(b)).includes(String(turn.port)), "invite: guest does not save, log or pass on the server"); console.log("     invite:", await cards(b)); turn.close();
  })
  , scenario("settings", "direct", async ({ context, settings, enter, until, invite, cards }) => {
    const a = await enter("", "#open", "Anna"), link = await invite(a), b = await enter(link, "#join-direct", "Max"), last = () => b.evaluate(() => { const { noiseSuppression: n, echoCancellation: e, autoGainControl: g } = asked.at(-1); return [n, e, g].join(); });
    await until(a, "Direct connection.*(640|1280)×(360|720) · (2\\d|3\\d) pictures", "without limits the picture is large and smooth", 40000); check(await last() === "true,true,true" && await b.evaluate(() => voiceRate) === 24000, "settings: the usual ones");
    await settings(b); await b.uncheck("#noise"); await b.uncheck("#gain"); await b.waitForTimeout(1000); check(await last() === "false,true,false", "settings: the microphone is opened anew without what was turned off", await last());
    await b.selectOption("#sound-quality", "high"); check(await b.evaluate(() => voiceRate) === 64000, "settings: high sound while everyone is direct"); await b.selectOption("#picture-size", "320"); await b.selectOption("#picture-fps", "10");
    await until(a, "Microphone · delay 0.*320×180 · (9|10|11) pictures", "both limits work, and the voice goes on", 15000); console.log("     settings:", await cards(a), await cards(b));
    const c = await enter(link, "#join-tor", "Tora"); await c.waitForTimeout(1500); check(await b.evaluate(() => voiceRate) === 24000, "settings: usual sound as soon as someone is on Tor"); await until(c, "Microphone.*pictures", "guest on Tor hears both", 15000); await c.close();
    check(await b.waitForFunction(() => voiceRate === 64000, null, { timeout: 30000 }).then(() => true, () => false), "settings: high sound again when that guest has left"); // a closed tab is noticed after a while
    const d = await context.newPage(); await d.goto(url); check(await d.evaluate(() => ["noise", "echo", "gain"].map(id => document.getElementById(id).checked).join() + ["sound-quality", "picture-size", "picture-fps"].map(id => document.getElementById(id).value).join()) === "false,true,falsehigh,320,10", "settings: remembered");
    await d.setViewportSize({ width: 430, height: 1150 }); await settings(d); await d.screenshot({ path: root + "/out/look-settings.png" });
  })
  , scenario("volume", "tor", async ({ enter, until, invite }) => {
    const a = await enter("", "#open", "Anna"), link = await invite(a), b = await enter(link, "#join", "Tora"), c = await enter(link, "#join", "Max"); await until(b, "delay", "everyone is in", 20000);
    const slider = name => `[aria-label='Volume of ${name}']`, shown = () => b.$$eval(".volume", l => l.map(x => x.textContent).join()); check(await b.$$eval("#members li", l => l.filter(x => x.querySelector(".volume")).length) === 2, "volume: everyone but me has a slider");
    const before = await b.evaluate(() => loud(2)); check(before.every(x => x > 0.01), "volume: both are heard", before.map(x => x.toFixed(3)).join());
    await b.fill(slider("Anna"), "0"); await b.fill(slider("Max"), "200"); const after = await b.evaluate(() => loud(2)); check(after[0] < 0.0005 && after[1] > before[1] * 1.5, "volume: one is silent, the other is louder", after.map(x => x.toFixed(3)).join()); check(await shown() === "Volume 0%,Volume 200%", "volume: numbers are shown", await shown());
    check(await a.$$eval(".volume", l => l.map(x => x.textContent).join()) === "Volume 100%,Volume 100%", "volume: changes only here"); await b.screenshot({ path: root + "/out/look-volume.png", fullPage: true });
    await b.evaluate(() => killTor()); await b.waitForTimeout(5000); await until(b, "delay", "in again after a break", 20000); check(await shown() === "Volume 0%,Volume 200%", "volume: stays after a break", await shown()); const again = await b.evaluate(() => loud(2)); check(again[0] < 0.0005 && again[1] > 0.01, "volume: and works", again.map(x => x.toFixed(3)).join());
  })
  , scenario("granted", "granted", async ({ context, enter, until, invite, cards }) => {
    await context.grantPermissions(["microphone", "camera"], { origin: url.slice(0, -1) }); const a = await enter("", "#open", "Anna"), b = await enter(await invite(a), "#join-direct", "Max");
    await until(a, "could bypass a VPN", "refuses when addresses past the VPN are visible", 20000); await until(b, "the side of Anna: .*could bypass a VPN", "guest learns whose side it is", 5000); await a.click(".go-on"); for (const p of [a, b]) await until(p, "delay.*Through Tor.*pictures", "goes on through Tor when the room chooses it", 15000); console.log("     granted:", await cards(a), await cards(b));
  })
]);
console.log(bad ? `${bad} FAILED` : "ALL PASSED"); server.close(); process.exit(bad ? 1 : 0);
