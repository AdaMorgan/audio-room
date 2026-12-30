import http from "node:http";
import net from "node:net";
import kcpjs from "kcpjs/dist/kcp.js";
import { WebSocketServer } from "ws";

const TOKEN = Buffer.from("1293605d278175f5", "hex");
const [SYN, FIN, PSH, NOP, UPD] = [0, 1, 2, 3, 4];
const WINDOW = 1 << 20;

export async function startSnowflake(torPort, delayMs = 0) {
  const sessions = new Map(); // clientId -> session: it outlives a replaced WebSocket
  const later = (action) => (delayMs ? setTimeout(action, delayMs) : action());

  function createSession() {
    const streams = new Map();
    const session = { ws: undefined, input };
    let kcp;
    let received = Buffer.alloc(0);
    let lastNop = 0;

    function input(packet) {
      if (!kcp) {
        kcp = new kcpjs.Kcp(packet.readUInt32LE(0), null);
        kcp.setOutput((buffer, length) => output(Buffer.from(buffer.subarray(0, length))));
        kcp.setMtu(1400);
        kcp.setWndSize(65535, 65535);
        kcp.setNoDelay(0, 10, 0, 1);
        setInterval(tick, 10).unref();
      }
      kcp.input(packet, true, false);
      for (let size; (size = kcp.peekSize()) > 0; ) {
        const part = Buffer.alloc(size);
        kcp.recv(part);
        received = Buffer.concat([received, part]);
      }
      while (received.length >= 8 && received.length >= 8 + received.readUInt16LE(2)) {
        const length = received.readUInt16LE(2);
        const [version, command] = received;
        if (version !== 2) throw new Error(`Unknown SMUX version: ${version}`);
        onFrame(command, received.readUInt32LE(4), Buffer.from(received.subarray(8, 8 + length)));
        received = received.subarray(8 + length);
      }
    }

    function output(packet) {
      const { ws } = session;
      if (ws?.readyState !== ws?.OPEN || ws.frozen) return; // KCP will repeat it
      const n = packet.length;
      const head = n < 64 ? [0x80 | n] : [0xc0 | (n >> 7), n & 127];
      later(() => ws.readyState === ws.OPEN && ws.send(Buffer.concat([Buffer.from(head), packet])));
    }

    function send(command, id, data = Buffer.alloc(0)) {
      const head = Buffer.alloc(8);
      head[0] = 2;
      head[1] = command;
      head.writeUInt16LE(data.length, 2);
      head.writeUInt32LE(id, 4);
      kcp.send(Buffer.concat([head, data]));
    }

    function onFrame(command, id, data) {
      if (command === SYN) {
        const tcp = net.connect(torPort, "127.0.0.1");
        const stream = { tcp, queue: [], sent: 0, consumed: 0, window: 262144, got: 0, reported: 0 };
        streams.set(id, stream);
        tcp.on("data", (chunk) => {
          stream.queue.push(chunk);
          if (stream.queue.length > 50) tcp.pause();
          pump(id, stream);
        });
        tcp.on("error", () => {});
        tcp.on("close", () => streams.delete(id) && send(FIN, id));
        return;
      }
      const stream = streams.get(id);
      if (!stream) return;
      if (command === PSH) {
        stream.tcp.write(data);
        stream.got += data.length;
        if (!stream.reported || stream.got - stream.reported >= WINDOW / 2) {
          stream.reported = stream.got;
          const update = Buffer.alloc(8);
          update.writeUInt32LE(stream.got >>> 0, 0);
          update.writeUInt32LE(WINDOW, 4);
          send(UPD, id, update);
        }
      } else if (command === UPD) {
        stream.consumed = data.readUInt32LE(0);
        stream.window = data.readUInt32LE(4);
        pump(id, stream);
      } else if (command === FIN) {
        streams.delete(id);
        stream.tcp.destroy();
      }
    }

    function pump(id, stream) {
      while (stream.queue.length > 0) {
        const room = stream.window - (stream.sent - stream.consumed);
        if (room <= 0) return;
        const chunk = stream.queue.shift();
        const length = Math.min(room, chunk.length, 32768);
        if (length < chunk.length) stream.queue.unshift(chunk.subarray(length));
        stream.sent += length;
        send(PSH, id, chunk.subarray(0, length));
      }
      stream.tcp.resume();
    }

    function tick() {
      if (Date.now() - lastNop > 10_000) {
        lastNop = Date.now();
        send(NOP, 0);
      }
      kcp.update();
    }
    return session;
  }

  const server = http.createServer();
  new WebSocketServer({ server }).on("connection", (ws) => {
    let buffer = Buffer.alloc(0);
    let session;
    ws.on("error", () => {});
    ws.on("message", (data) => {
      if (ws.frozen) return;
      buffer = Buffer.concat([buffer, data]);
      if (!session) {
        if (buffer.length < 16) return;
        if (!buffer.subarray(0, 8).equals(TOKEN)) return ws.close();
        const clientId = buffer.toString("hex", 8, 16);
        buffer = buffer.subarray(16);
        if (!sessions.has(clientId)) sessions.set(clientId, createSession());
        session = sessions.get(clientId);
        session.ws = ws;
      }
      for (let frame; (frame = readFrame(buffer)); ) {
        buffer = buffer.subarray(frame.end);
        const packet = Buffer.from(frame.data);
        if (!frame.padding) later(() => session.input(packet));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const each = (action) => sessions.forEach((session) => session.ws && action(session.ws));
  return {
    url: `ws://127.0.0.1:${server.address().port}/`,
    kill: () => each((ws) => ws.terminate()), // a break
    freeze: () => each((ws) => (ws.frozen = true)), // the connection is open but silent
  };
}

function readFrame(buffer) {
  if (buffer.length === 0) return null;
  let length = buffer[0] & 63;
  let more = buffer[0] & 64;
  let head = 1;
  while (more) {
    if (buffer.length <= head) return null;
    more = buffer[head] & 128;
    length = (length << 7) | (buffer[head] & 127);
    head++;
  }
  const end = head + length;
  if (buffer.length < end) return null;
  return { padding: !(buffer[0] & 128), data: buffer.subarray(head, end), end };
}
