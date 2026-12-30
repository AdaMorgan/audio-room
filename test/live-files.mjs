// node test/live-files.mjs [MB]: the file page in the real Tor network, one tab shares and another downloads, then again after a reload.
// HOST_RULES is passed to the browser as --host-resolver-rules.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { chromium } from "playwright-core";

const mb = Number(process.argv[2] ?? 5), data = randomBytes(mb * 1e6), sha = (b) => createHash("sha256").update(b).digest("hex");
const page = readFileSync(new URL("../out/files.html", import.meta.url));
const server = createServer((_, r) => { r.setHeader("content-type", "text/html"); r.end(page); });
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
const rules = process.env.HOST_RULES, browser = await chromium.launch({ channel: "msedge", args: rules ? [`--host-resolver-rules=${rules}`] : [] });
const t0 = Date.now(), say = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(0)} s`, ...a);
const open = async () => {
  const p = await (await browser.newContext()).newPage();
  p.on("pageerror", (e) => { process.exitCode = 1; say("PAGE ERROR", e.message); });
  await p.addInitScript(() => { delete window.showSaveFilePicker; });
  await p.goto(`http://127.0.0.1:${server.address().port}/`);
  return p;
};
const a = await open(), b = await open();
try {
  await a.setInputFiles("#file", { name: "test.bin", mimeType: "application/octet-stream", buffer: data });
  await a.click("#go");
  await a.waitForFunction(() => document.querySelector("#url").value, null, { timeout: 110_000 });
  say(await a.textContent("#status"));
  for (const when of ["first visit", "after a reload"]) {
    if (when !== "first visit") { await b.waitForTimeout(6000); await b.reload(); }
    const download = b.waitForEvent("download", { timeout: 110_000 });
    await b.fill("#link", await a.inputValue("#url")); await b.click("#getgo");
    const same = sha(readFileSync(await (await download).path())) === sha(data), kept = /From the last visit: .*state/.test(await b.textContent("#log"));
    if (!same || kept !== (when !== "first visit")) process.exitCode = 1;
    say(`${when}: ${mb} MB ${same ? "whole" : "DIFFERS"}, entry guards ${kept ? "kept" : "new"}`);
  }
} catch (e) { process.exitCode = 1; say("FAILED", e.message.split("\n")[0]); }
await browser.close(); server.close();
