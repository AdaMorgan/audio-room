// A small TURN server for tests, on localhost only: UDP, IPv4, one user. It lets every address through, so never use it for real.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";

const COOKIE = 0x2112A442, REALM = "test";
const ALLOCATE = 3, REFRESH = 4, SEND = 6, DATA = 7, PERMISSION = 8, CHANNEL = 9, BINDING = 1;
const attribute = (type, value) => { const b = Buffer.alloc(4 + Math.ceil(value.length / 4) * 4); b.writeUInt16BE(type, 0); b.writeUInt16BE(value.length, 2); value.copy(b, 4); return b; };
const number = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const packAddress = ({ address, port }) => { const b = Buffer.alloc(8); b[1] = 1; b.writeUInt16BE(port ^ COOKIE >>> 16, 2); b.writeUInt32BE((address.split(".").reduce((n, x) => n * 256 + +x, 0) ^ COOKIE) >>> 0, 4); return b; };
const readAddress = b => ({ port: b.readUInt16BE(2) ^ COOKIE >>> 16, address: [...number((b.readUInt32BE(4) ^ COOKIE) >>> 0)].join(".") });
const message = (type, id, attributes, key) => {
  const body = Buffer.concat(attributes), head = Buffer.alloc(20); head.writeUInt16BE(type, 0); head.writeUInt16BE(body.length + (key ? 24 : 0), 2); head.writeUInt32BE(COOKIE, 4); id.copy(head, 8);
  const all = Buffer.concat([head, body]); return key ? Buffer.concat([all, attribute(8, createHmac("sha1", key).update(all).digest())]) : all;
};
const bind = socket => new Promise(ok => socket.bind(0, "127.0.0.1", ok));

export async function startTurn(user, password) {
  const server = createSocket("udp4"), clients = new Map(), nonce = Buffer.from(randomBytes(8).toString("hex")), key = createHash("md5").update(`${user}:${REALM}:${password}`).digest();
  let relayed = 0;
  server.on("message", async (m, from) => {
    const name = `${from.address}:${from.port}`, client = clients.get(name);
    if (m[0] >> 6 === 1) { const peer = client?.channels.get(m.readUInt16BE(0)); if (peer) { relayed++; client.socket.send(m.subarray(4, 4 + m.readUInt16BE(2)), peer.port, peer.address); } return; }
    if (m.length < 20 || m.readUInt32BE(4) !== COOKIE) return;
    const type = m.readUInt16BE(0), id = m.subarray(8, 20), got = new Map(); let signedAt = 0;
    for (let at = 20; at + 4 <= m.length; at += 4 + Math.ceil(m.readUInt16BE(at + 2) / 4) * 4) { if (m.readUInt16BE(at) === 8) signedAt = at; got.set(m.readUInt16BE(at), m.subarray(at + 4, at + 4 + m.readUInt16BE(at + 2))); }
    const answer = (...attributes) => server.send(message(type | 0x100, id, attributes, type === BINDING ? undefined : key), from.port, from.address);
    if (type === BINDING) return answer(attribute(0x20, packAddress(from)));
    if (type === (SEND | 0x10)) { const peer = readAddress(got.get(0x12)); relayed++; return client?.socket.send(got.get(0x13), peer.port, peer.address); }
    const signed = Buffer.from(m.subarray(0, signedAt)); if (signedAt) signed.writeUInt16BE(signedAt + 4, 2);
    if (!signedAt || !createHmac("sha1", key).update(signed).digest().equals(got.get(8))) return server.send(message(type | 0x110, id, [attribute(9, Buffer.from([0, 0, 4, 1])), attribute(0x14, Buffer.from(REALM)), attribute(0x15, nonce)]), from.port, from.address);
    if (type === ALLOCATE) {
      const socket = createSocket("udp4"), channels = new Map(); await bind(socket); clients.set(name, { socket, channels });
      socket.on("message", (data, peer) => {
        relayed++; const channel = [...channels].find(([, p]) => p.port === peer.port && p.address === peer.address)?.[0];
        if (!channel) return server.send(message(DATA | 0x10, randomBytes(12), [attribute(0x12, packAddress(peer)), attribute(0x13, data)]), from.port, from.address);
        const head = Buffer.alloc(4); head.writeUInt16BE(channel, 0); head.writeUInt16BE(data.length, 2); server.send(Buffer.concat([head, data]), from.port, from.address);
      });
      return answer(attribute(0x16, packAddress(socket.address())), attribute(0x20, packAddress(from)), attribute(0xD, number(600)));
    }
    if (type === CHANNEL) client?.channels.set(got.get(0xC).readUInt16BE(0), readAddress(got.get(0x12)));
    if (type === REFRESH) return answer(attribute(0xD, number(600)));
    if (type === CHANNEL || type === PERMISSION) answer();
  });
  await bind(server);
  return { port: server.address().port, relayed: () => relayed, close() { server.close(); for (const { socket } of clients.values()) socket.close(); } };
}
