// npm run build: the room goes to site/ (published), the file page to out/files.html (one file, opens from the disk).
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";

process.chdir(import.meta.dirname);
const bundle = async (entry, banner = "") => {
  const { outputFiles } = await build({
    entryPoints: [entry], write: false, bundle: true, minify: true, format: "iife", charset: "utf8", banner: { js: banner },
    alias: { "node:events": "events", "node:crypto": "./src/tor/crypto-shim.ts" },
  });
  return outputFiles[0].text;
};
const inPage = (code) => code.replaceAll("</script", "<\\/script");
const save = (file, content) => {
  mkdirSync(file.split("/")[0], { recursive: true });
  writeFileSync(file, content);
  console.log(file, Buffer.byteLength(content), "bytes");
};

const worker = `${readFileSync("tor/tor.js", "utf8")}\n${await bundle("src/tor/worker.ts")}`;
// The version keeps a browser from using a new page with an old Worker from its cache.
const version = createHash("sha256").update(worker).digest("hex").slice(0, 12);

const direct = await bundle("src/room/direct-frame.ts");
const room = await bundle("src/room/ui.ts", `globalThis.__torWorker="tor-worker.js?${version}";`);
save("site/tor-worker.js", worker);
save("site/index.html", readFileSync("src/room/index.html", "utf8")
  .replace("/*DIRECT*/", () => direct)
  .replace("/*SCRIPT*/", () => inPage(room)));

const packed = gzipSync(worker, { level: 9 }).toString("base64");
const files = await bundle("src/files/page.ts");
save("out/files.html", readFileSync("src/files/index.html", "utf8")
  .replace("/*TOR*/", () => packed)
  .replace("/*SCRIPT*/", () => inPage(files)));
