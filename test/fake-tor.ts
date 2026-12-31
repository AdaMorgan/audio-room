// Stands in for Tor between tabs of one browser: 600 ms late, in order.
const bus = new BroadcastChannel("tor"), streams = new Map<string, any>();
let service: any;
function stream(id: string, side: string) {
  const parts: any[] = []; let wake = () => {}, over = false;
  const s = { push(p: any) { parts.push(p); wake(); }, async receive() { while (!parts.length) await new Promise<void>(ok => { wake = ok; }); return parts.shift(); },
    async sendBytes(b: Uint8Array) { if (over) throw new Error("closed"); bus.postMessage({ id, to: side === "a" ? "b" : "a", b: b.slice() }); await new Promise(ok => setTimeout(ok, 1)); },
    async close() { if (over) return; over = true; s.push(null); bus.postMessage({ id, to: side === "a" ? "b" : "a", b: null }); } };
  streams.set(id + side, s); return s;
}
bus.onmessage = ({ data: m }) => setTimeout(() => {
  if (m.open) { if (service?.address === m.open) service.push(stream(m.id, "b")); return; }
  streams.get(m.id + m.to)?.push(m.b);
}, 600);
(globalThis as any).killTor = () => { for (const s of streams.values()) void s.close(); };
export const defaultBridge = { kind: "snowflake" };
export const setBridge = (bridge: any) => { (globalThis as any).givenBridge = bridge; };
export async function connectTor(_: unknown) {
  return {
    host() { const waiting: any[] = []; let wake = () => {};
      return service = { address: "a".repeat(56) + ".onion", push(s: any) { waiting.push(s); wake(); }, async accept() { while (!waiting.length) await new Promise<void>(ok => { wake = ok; }); return waiting.shift(); }, onStatus(f: any) { f("", true); } }; },
    async open(address: string) { const id = crypto.randomUUID(), s = stream(id, "a"); bus.postMessage({ open: address, id }); return s; }
  };
}
