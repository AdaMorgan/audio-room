// node test/e2e.mjs [--bridge relay] [--mb 20] [--delay 150] [--fault kill|freeze]: the file page on the private network from network.py
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { chromium } from "playwright-core";
import { start as startRelay } from "../server/server.mjs";
import { startSnowflake } from "./snowflake-server.mjs";

const { values: args } = parseArgs({
  options: {
    bridge: { type: "string", default: "snowflake" },
    mb: { type: "string", default: "5" },
    delay: { type: "string", default: "0" },
    fault: { type: "string" },
  },
});
const viaSnowflake = args.bridge === "snowflake";
if (args.fault && (!viaSnowflake || !["kill", "freeze"].includes(args.fault))) throw new Error("Wrong --fault");

const read = (path) => readFileSync(new URL(path, new URL(".network/", import.meta.url)), "utf8");
// The same authorities that the ordinary client of this network has
const torrc = ["TestingTorNetwork 1", ...read("client/torrc").split("\n").filter((l) => l.startsWith("DirAuthority "))].join("\n");

const work = mkdtempSync(join(tmpdir(), "audio-room-"));
let html = readFileSync(new URL("../out/files.html", import.meta.url), "utf8");
const replace = (from, to) => {
  if (!html.includes(from)) throw new Error(`Not found in files.html: ${from}`);
  html = html.replaceAll(from, to);
};
let bridge;
if (viaSnowflake) {
  bridge = await startSnowflake(15020, Number(args.delay));
  replace("wss://snowflake.torproject.net/", bridge.url);
  replace("2B280B23E1107BB62ABFC40DDCC8824814F80A72", read("bridge0/fingerprint").trim().split(" ")[1]);
} else {
  const server = await startRelay({ port: 0, allowLocal: true, authorities: ["127.0.0.1:17000"] });
  bridge = { url: `ws://127.0.0.1:${server.address().port}/tor` };
}
const pageFile = join(work, "page.html");
writeFileSync(pageFile, html);

const file = join(work, "test.bin");
const data = randomBytes(Math.round(Number(args.mb) * 1e6));
writeFileSync(file, data);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
let failed = false;
const check = (name, path, started) => {
  const same = sha(readFileSync(path)) === sha(data);
  failed ||= !same;
  console.log(`${name}: ${same ? "the file is whole" : "FAILED, the file differs"}, ${((Date.now() - started) / 1000).toFixed(1)} s`);
};

const browser = await chromium.launch({
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" }),
  args: ["--no-sandbox", "--no-proxy-server"],
});
const open = async () => {
  const page = await (await browser.newContext()).newPage();
  page.on("pageerror", (error) => {
    failed = true;
    console.log("Page error:", error.message);
  });
  await page.addInitScript((extra) => {
    globalThis.__torrc = extra;
    delete window.showSaveFilePicker; // or a system dialog opens
  }, torrc);
  await page.goto(pathToFileURL(pageFile).href);
  if (!viaSnowflake) {
    await page.check("#own");
    await page.fill("#bridgeurl", bridge.url);
  }
  return page;
};
const sender = await open();
const receiver = await open();
try {
  await sender.setInputFiles("#file", file);
  await sender.click("#go");
  await sender.waitForFunction(() => document.querySelector("#url").value, null, { timeout: 120_000 });
  const link = await sender.inputValue("#url");
  console.log(await sender.textContent("#status"));

  let started = Date.now();
  const download = receiver.waitForEvent("download", { timeout: 300_000 });
  await receiver.fill("#link", link);
  await receiver.click("#getgo");
  if (args.fault) {
    await sender.waitForSelector("#downloads progress", { timeout: 60_000 });
    await sender.waitForTimeout(1500);
    bridge[args.fault]();
    console.log("The connection is broken:", args.fault);
  }
  check("tab -> tab", await (await download).path(), started);

  started = Date.now();
  const copy = join(work, "copy.bin");
  await promisify(execFile)("curl", ["-sSf", "--noproxy", "", "--socks5-hostname", "127.0.0.1:9250", "-o", copy, link]);
  check("tab -> ordinary tor", copy, started);
} catch (error) {
  failed = true;
  console.log("FAILED:", error.message.split("\n")[0]);
  for (const [name, page] of [["sender", sender], ["receiver", receiver]]) {
    console.log(`--- log: ${name}\n${(await page.textContent("#log")).slice(-2000)}`);
  }
}
await browser.close();
rmSync(work, { recursive: true });
process.exit(failed ? 1 : 0);
