// Messages, sound and pictures over one stream, through Tor or a TURN server. A frame is: length (4 bytes), type, content.
import { isKey, isOff } from "./video.ts";

const MAX_FRAME = 2 * 1024 * 1024; // a whole picture of a screen of 3840×2160 may take 1 MB
const SILENT_MS = 20_000;
const MESSAGE = 0, SOUND = 1, PICTURE = 2, PICTURE_ARRIVED = 3;

export type Message = { t: string; [key: string]: any };
export type Link = ReturnType<typeof createLink>;
type Handlers = { message(m: Message): void; sound?(from: number, packet: Uint8Array): void; picture?(from: number, packet: Uint8Array): void; end(): void };

export function createLink(stream: any, on: Handlers) {
  let queue: Promise<any> = Promise.resolve(), ended = false, waiting = 0, heardAt = Date.now(), wroteAt = 0;
  const underway: number[] = [], started = new Set<number>();
  let lastTrip = 0, bestTrip = Infinity;

  const end = () => { if (!ended) { ended = true; clearInterval(watch); void stream.close().catch(() => {}); on.end(); } };
  const pack = (type: number, ...parts: Uint8Array[]) => {
    const length = parts.reduce((sum, p) => sum + p.length, 0), frame = new Uint8Array(5 + length);
    new DataView(frame.buffer).setUint32(0, length); frame[4] = type;
    let at = 5; for (const part of parts) { frame.set(part, at); at += part.length; }
    return frame;
  };
  const write = (type: number, ...parts: Uint8Array[]) => {
    const frame = pack(type, ...parts);
    wroteAt = Date.now();
    return queue = queue.then(() => ended ? undefined : stream.sendBytes(frame)).catch(end);
  };
  const send = (m: Message) => { void write(MESSAGE, new TextEncoder().encode(JSON.stringify(m))); };

  function receive(type: number, content: Uint8Array) {
    if (type === MESSAGE) on.message(JSON.parse(new TextDecoder().decode(content)));
    else if (type === SOUND) { if (content.length > 1) on.sound?.(content[0]!, content.subarray(1)); }
    else if (type === PICTURE) { void write(PICTURE_ARRIVED); if (content.length > 1) on.picture?.(content[0]!, content.subarray(1)); }
    else if (type === PICTURE_ARRIVED && underway.length) { lastTrip = performance.now() - underway.shift()!; bestTrip = Math.min(bestTrip, lastTrip); }
  }
  // A silent link is a dead one, so a link with nothing to say still says something.
  const watch = setInterval(() => {
    if (Date.now() - heardAt > SILENT_MS) end();
    else if (Date.now() - wroteAt > 5000) send({ t: "beat" });
  }, 2000);

  void (async () => {
    let rest = new Uint8Array(0);
    try {
      for (let bytes; !ended && (bytes = await stream.receive()); ) {
        heardAt = Date.now();
        const all = new Uint8Array(rest.length + bytes.length); all.set(rest); all.set(bytes, rest.length);
        let at = 0;
        for (const view = new DataView(all.buffer); all.length - at >= 5; ) {
          const size = view.getUint32(at); if (size > MAX_FRAME) throw new Error("frame is too long");
          if (all.length - at < 5 + size) break;
          receive(all[at + 4]!, all.slice(at + 5, at + 5 + size));
          at += 5 + size;
        }
        rest = all.slice(at);
      }
    } catch { /* the stream is over or the other side sent garbage */ }
    end();
  })();

  return {
    send,
    // Old sound is useless: when Tor cannot keep up, new packets are dropped instead of making the delay grow.
    sound(from: number, packet: Uint8Array) {
      if (ended) return;
      if (stream.sendSoonOrNever) { void stream.sendSoonOrNever(pack(SOUND, new Uint8Array([from]), packet)).catch(end); return; }
      if (waiting > 15) return;
      waiting++; void write(SOUND, new Uint8Array([from]), packet).finally(() => { waiting--; });
    },
    // Pictures went another way for a while, so the next one must be whole.
    restart() { started.clear(); },
    // The same for pictures, but the first one and the one after a dropped one must be whole. Returns true when it is time to ask for a whole one.
    picture(from: number, packet: Uint8Array) {
      if (ended) return false;
      const stuck = underway.length > 0 && performance.now() - underway[0]! > Math.min(bestTrip, 1500) + 1200;
      if (!isOff(packet) && (stuck || !started.has(from) && !isKey(packet))) { started.delete(from); return !stuck; }
      started.add(from);
      underway.push(performance.now()); void write(PICTURE, new Uint8Array([from]), packet);
      return false;
    },
    // How much longer than the best trip the pictures are on their way.
    lag: () => Math.max(lastTrip, underway.length ? performance.now() - underway[0]! : 0) - (bestTrip === Infinity ? 1000 : bestTrip),
    alive: () => !ended,
    close: end
  };
}
