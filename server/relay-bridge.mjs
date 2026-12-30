// A WebSocket to TCP bridge for tor in a browser.
// It lets connections through only to Tor relays, so it is not an open proxy.
// Inside is TLS between the tab and the relay: the bridge does not see the content.
import net from "node:net";
import { WebSocketServer, createWebSocketStream } from "ws";
import { pipeline } from "node:stream";

export function attachRelayBridge(server, { path = "/tor", isRelay, maxConnections = 2000, maxPerAddress = 32 }) {
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1 << 20 });
  const open = new Map(); // address of the client -> number of connections
  let total = 0;
  server.on("upgrade", (request, socket, head) => {
    // Not new URL(): on a request like "GET //" it throws and brings the process down.
    const [pathname, query] = request.url.split("?");
    if (pathname !== path) return;
    // After an upgrade the socket has no error handler, and without one a break brings the process down.
    socket.on("error", () => socket.destroy());
    const target = new URLSearchParams(query).get("to") ?? "";
    if (!isRelay(target)) return void socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    // Behind a reverse proxy this is the address of the proxy: then set the limit per address in the proxy itself.
    const client = request.socket.remoteAddress;
    const count = open.get(client) ?? 0;
    if (total >= maxConnections || count >= maxPerAddress) {
      return void socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n");
    }
    total++;
    open.set(client, count + 1);
    socket.once("close", () => {
      total--;
      const left = open.get(client) - 1;
      if (left) open.set(client, left);
      else open.delete(client);
    });
    const colon = target.lastIndexOf(":");
    const host = target.slice(0, colon).replace(/^\[|\]$/g, "");
    // The browser gets its answer only when the relay has accepted the connection.
    const tcp = net.connect({ host, port: Number(target.slice(colon + 1)), noDelay: true });
    const refuse = () => socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    tcp.setTimeout(15000, () => tcp.destroy(new Error("timeout")));
    tcp.on("error", refuse);
    socket.once("close", () => tcp.destroy());
    tcp.once("connect", () => {
      tcp.setTimeout(0);
      sockets.handleUpgrade(request, socket, head, (ws) => {
        tcp.off("error", refuse);
        const stream = createWebSocketStream(ws);
        pipeline(stream, tcp, stream, () => {});
      });
    });
  });
}
