// The page's side of Tor: starts the Worker and gives .onion addresses and connections.
import { PUBLIC_BRIDGES, type PublicBridge } from "./public-bridges.ts";

export interface ByteStream {
  receive(): Promise<Uint8Array | null>; // null at the end
  sendBytes(data: Uint8Array): Promise<unknown>;
  close(): Promise<unknown>;
}
export type Bridge = { kind: "snowflake"; bridges: PublicBridge[] } | { kind: "relay"; url: string };
export type Tor = Awaited<ReturnType<typeof create>>;
export const defaultBridge: Bridge = { kind: "snowflake", bridges: PUBLIC_BRIDGES };

let bridge: Bridge = defaultBridge;
let tor: Promise<Tor> | undefined;

export function setBridge(value: Bridge) {
  if (tor) throw new Error("Tor is already connected: reload the page to change the bridge");
  if (value.kind === "relay" && !/^wss?:$/.test(new URL(value.url).protocol)) throw new Error("The bridge address must start with wss://");
  bridge = value;
}

export function connectTor(onLog: (text: string) => void): Promise<Tor> {
  tor ??= create(onLog).catch((error) => {
    tor = undefined;
    throw error;
  });
  return tor;
}

// Address of the Worker when it is not next to the page, and extra torrc lines for the tests.
const settings = globalThis as { __torWorker?: string; __torrc?: string };

async function workerUrl() {
  const inline = document.getElementById("tor")?.textContent;
  if (!inline) return settings.__torWorker ?? "tor-worker.js";
  const packed = await (await fetch(`data:application/octet-stream;base64,${inline.trim()}`)).blob();
  const code = await new Response(packed.stream().pipeThrough(new DecompressionStream("gzip"))).blob();
  return URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
}

function createQueue<T>() {
  const items: T[] = [];
  let wake = () => {};
  let over = false;
  return {
    put(item: T) {
      items.push(item);
      wake();
    },
    end() {
      over = true;
      wake();
    },
    async take(): Promise<T | null> {
      while (!items.length && !over) await new Promise<void>((resolve) => (wake = resolve));
      return items.shift() ?? null;
    },
  };
}

// tor keeps the key of an address expanded, the way Ed25519 describes it, so one seed always gives one address.
async function onionKey(seed: Uint8Array) {
  if (seed.length !== 32) throw new Error("The seed must be 32 bytes");
  const key = new Uint8Array(await crypto.subtle.digest("SHA-512", new Uint8Array(seed)));
  key[0]! &= 248;
  key[31] = (key[31]! & 63) | 64;
  return btoa(String.fromCharCode(...key));
}

type Status = (state: string, reachable: boolean) => void;
interface Service {
  guests: ReturnType<typeof createQueue<ByteStream>>;
  address: string;
  report: Status;
}

async function create(onLog: (text: string) => void) {
  const worker = new Worker(await workerUrl());
  const asked = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  const inbox = new Map<number, ReturnType<typeof createQueue<Uint8Array>>>();
  const services = new Map<number, Service>();
  let next = 1;

  const ask = (message: any, name: string, move: Transferable[] = []) =>
    new Promise<any>((resolve, reject) => {
      const id = next++;
      asked.set(id, { resolve, reject });
      worker.postMessage({ ...message, [name]: id }, move);
    });
  const answer = (id: number) => {
    const waiting = asked.get(id);
    asked.delete(id);
    return waiting;
  };
  const stream = (id: number): ByteStream => {
    const queue = createQueue<Uint8Array>();
    inbox.set(id, queue);
    return {
      receive: queue.take,
      async sendBytes(bytes) {
        const copy = bytes.slice();
        await ask({ data: copy, stream: id }, "ask", [copy.buffer]);
      },
      close: async () => worker.postMessage({ close: id }),
    };
  };

  await new Promise<void>((ready, fail) => {
    const die = (why: string) => {
      onLog(why);
      const error = new Error(why);
      fail(error);
      for (const waiting of asked.values()) waiting.reject(error);
      asked.clear();
      for (const queue of inbox.values()) queue.end();
      for (const service of services.values()) service.guests.end();
      worker.terminate();
    };
    worker.onerror = (event) => die(event.message || "The Worker with tor did not start");
    worker.onmessage = ({ data: m }) => {
      const service = services.get(m.service ?? m.incoming);
      if (m.log) onLog(m.log);
      else if (m.ready) ready();
      else if (m.dead) die("tor stopped: " + m.dead);
      else if (m.opened) answer(m.opened)?.resolve(stream(m.stream));
      else if (m.failed) answer(m.failed)?.reject(new Error(m.why));
      else if (m.taken) answer(m.taken)?.resolve(undefined);
      else if (m.incoming !== undefined) {
        const guest = stream(m.stream);
        if (service) service.guests.put(guest);
        else void guest.close();
      } else if (m.data) inbox.get(m.stream)?.put(m.data);
      else if (m.end) {
        inbox.get(m.stream)?.end();
        inbox.delete(m.stream);
      } else if (service && m.address) service.address = m.address;
      else if (service && m.uploads) service.report(`published on ${m.uploads} relays`, m.uploads >= 3);
      else if (service && m.refused) service.report(`tor refused: ${m.refused}`, false);
    };
    worker.postMessage({ start: bridge, torrc: settings.__torrc });
  });

  return {
    // Different lanes take different Tor circuits.
    open: (host: string, port: number, lane = 0): Promise<ByteStream> => ask({ host, port, lane }, "open"),
    // seed: 32 secret bytes, one seed = one address. The address is known after the first onStatus.
    host(seed: Uint8Array, port: number) {
      const id = next++;
      const service: Service = { guests: createQueue(), address: "", report: () => {} };
      services.set(id, service);
      void onionKey(seed).then(
        (key) => services.has(id) && worker.postMessage({ service: id, key, port }),
        (error) => service.report(String(error), false),
      );
      return {
        get address() {
          return service.address;
        },
        accept: service.guests.take, // null after close()
        onStatus(report: Status) {
          service.report = report;
        },
        close() {
          services.delete(id);
          service.guests.end();
          worker.postMessage({ leave: id });
        },
      };
    },
  };
}
