// npm test, or node test/direct.mjs [direct|break|mixed|tor|blocked|granted] [android]: calls on the real page. Tor is replaced by a pipe and STUN is removed, so nothing leaves the machine.
import { readFileSync } from "node:fs"; import { createServer } from "node:http"; import { build } from "esbuild"; import { chromium } from "playwright-core";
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
    window.RTCPeerConnection = class extends RTC { constructor() { super({ iceServers: [] }); top.postMessage("pc", "*"); }
      get localDescription() { const d = super.localDescription; return mode === "blocked" && d ? { type: d.type, sdp: d.sdp.replace(/^a=candidate.*\r\n/gm, "") } : d; } };
    if (window !== top) return;
    window.made = 0; addEventListener("message", e => { if (e.data === "pc") window.made++; });
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async c => { if (!c.video) return real(c); const k = Object.assign(document.createElement("canvas"), { width: c.video.width.ideal, height: c.video.height.ideal }), g = k.getContext("2d"); let i = 0;
      setInterval(() => { for (let n = 0; n < 40; n++) { g.fillStyle = `hsl(${(i * 3 + n * 9) % 360} 60% 50%)`; g.fillRect((n * 97 + i * 4) % k.width, (n * 61) % k.height, 90, 60); } i++; }, 33); return k.captureStream(30); };
  }, mode);
  const enter = async (hash, button, member) => { const p = await context.newPage(); p.on("pageerror", e => check(false, name + " page error", e.message)); await p.goto(url + hash); await p.fill("#name", member); await p.selectOption("#camera", "");
    if (button === "#open" && mode !== "tor") await p.selectOption("#connection", "direct"); await p.click(button); await p.waitForFunction(() => !document.getElementById("room").hidden, null, { timeout: 15000 }); return p; };
  const cards = p => p.$$eval("#members li:not(:first-child)", l => l.map(c => [c.querySelector("strong").textContent, c.querySelector(".state").textContent, c.querySelector(".way").textContent, c.querySelector(".quality").textContent].join(" | ")));
  const until = (p, text, what, ms) => p.waitForFunction(t => { const l = [...document.querySelectorAll("#members li:not(:first-child)")]; return l.length && l.every(c => new RegExp(t).test(c.textContent)); }, text, { timeout: ms }).then(() => check(true, name + ": " + what), async () => check(false, name + ": " + what, (await cards(p)).join(" || ")));
  try { await run({ context, enter, cards, until, invite: async p => "#" + (await p.inputValue("#invite")).split("#")[1] }); } catch (e) { check(false, name, e.message.split("\n")[0]); }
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
    await b.evaluate(() => document.querySelector("iframe").remove()); await until(a, "Through Tor", "falls back to Tor", 25000);
    await until(b, "delay.*pictures", "picture is back on the guest", 8000); await until(a, "Direct connection.*pictures", "direct again", 25000); console.log("     after the break:", await cards(a), await cards(b));
  }),
  scenario("mixed", "direct", async ({ enter, cards, until, invite }) => {
    const a = await enter("", "#open", "Anna"), link = await invite(a), b = await enter(link, "#join-tor", "Tora"), c = await enter(link, "#join-direct", "Max"); await until(c, ".", "in", 9000);
    await a.waitForTimeout(12000); const [ca, cb, cc] = await Promise.all([a, b, c].map(cards)); console.log("     mixed:", ca, cb, cc);
    check(ca.some(x => /Tora.*Through Tor/.test(x)) && ca.some(x => /Max.*Direct/.test(x)), "mixed: room"); check(cb.length === 2 && cb.every(x => /Through Tor.*pictures/.test(x)), "mixed: guest on Tor sees both"); check(cc.some(x => /Tora.*Through Tor.*pictures/.test(x)) && cc.some(x => /Anna.*Direct.*pictures/.test(x)), "mixed: direct guest sees both");
    check(await b.evaluate(() => made) === 0, "mixed: guest on Tor starts no WebRTC"); await c.close(); for (let i = 0; i < 4; i++) { await a.waitForTimeout(6000); console.log("     mixed, s after leaving", i * 6 + 6, await cards(a), await cards(b)); } check((await cards(a)).length === 1, "mixed: member who left is gone");
  }),
  scenario("tor", "tor", async ({ enter, until, invite, cards }) => {
    const a = await enter("", "#open", "Anna"), link = await invite(a); check(!link.includes("direct"), "tor: link is plain"); const b = await enter(link, "#join", "Max"); await until(b, "Through Tor.*pictures", "works", 15000);
    check(await a.evaluate(() => made) + await b.evaluate(() => made) === 0, "tor: no WebRTC at all"); console.log("     tor:", await cards(b));
  }),
  scenario("blocked", "blocked", async ({ enter, until, invite, cards }) => {
    const a = await enter("", "#open", "Anna"), b = await enter(await invite(a), "#join-direct", "Max"); await until(b, "Through Tor.*pictures", "call works meanwhile", 15000);
    await until(a, "YOUR side: its public address.*and the side of Max", "room says it did not open", 70000); await until(b, "YOUR side: its public address.*and the side of Anna.*pictures", "guest too", 15000); console.log("     blocked:", await cards(a), await cards(b));
  })
  , scenario("granted", "granted", async ({ context, enter, until, invite, cards }) => {
    await context.grantPermissions(["microphone", "camera"], { origin: url.slice(0, -1) }); const a = await enter("", "#open", "Anna"), b = await enter(await invite(a), "#join-direct", "Max");
    await until(a, "could bypass a VPN.*pictures", "refuses when addresses past the VPN are visible", 20000); await until(b, "the side of Anna: .*could bypass a VPN", "guest learns whose side it is", 5000); console.log("     granted:", await cards(a), await cards(b));
  })
]);
console.log(bad ? `${bad} FAILED` : "ALL PASSED"); server.close(); process.exit(bad ? 1 : 0);
