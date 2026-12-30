// Serves the file page and keeps a bridge to the Tor relays. Start: npm run files
import http from "node:http";
import { readFileSync } from "node:fs";
import { attachRelayBridge } from "./relay-bridge.mjs";
import { relayList } from "./relays.mjs";

export async function start({ port = 8080, host = "127.0.0.1", ...relayOptions } = {}) {
  const page = readFileSync(new URL("../out/files.html", import.meta.url));
  const isRelay = await relayList(relayOptions);
  const server = http.createServer((request, response) => {
    if (request.url.split("?")[0] !== "/") return response.writeHead(404).end();
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(page);
  });
  attachRelayBridge(server, { isRelay });
  server.on("upgrade", (request, socket) => {
    if (request.url.split("?")[0] !== "/tor") socket.destroy();
  });
  await new Promise((resolve) => server.listen(port, host, resolve));
  return server;
}

if (import.meta.main ?? process.argv[1]?.endsWith("server.mjs")) {
  const server = await start({ port: Number(process.env.PORT ?? 8080), host: process.env.HOST });
  console.log(`Open http://localhost:${server.address().port}`);
}
