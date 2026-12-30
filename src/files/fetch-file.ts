// Downloads a file in parts over four circuits and goes on after a break.
import type { ByteStream } from "../tor/client.ts";
import { Fatal, readHead } from "./http-head.ts";

export interface Sink {
  write(chunk: Uint8Array<ArrayBuffer>, at: number): Promise<void>; // parts come out of order
}
export interface Link {
  onion: string;
  path: string;
  name: string;
}

export function parseLink(text: string): Link {
  const url = new URL(text.trim());
  const [, token, name] = url.pathname.split("/");
  if (url.protocol !== "http:" || !/^[a-z2-7]{56}\.onion$/.test(url.hostname) || !token || !name) {
    throw new Error("This is not a link to a shared file");
  }
  return { onion: url.hostname, path: url.pathname, name: decodeURIComponent(name) };
}

export async function fetchFile(
  connect: (lane: number) => Promise<ByteStream>,
  link: Link,
  sink: Sink,
  onProgress: (done: number, size: number) => void = () => {},
  {
    pauseMs = 3000,
    stallMs = 90_000,
    signal,
  }: { pauseMs?: number; stallMs?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const id = crypto.randomUUID();
  let size = -1; // known from the first answer
  let etag = "";
  let next = 0; // everything before this place is already given to the lanes
  let done = 0;
  const failure = new AbortController(); // an error that cannot be fixed in one lane stops them all
  const stop = signal ? AbortSignal.any([signal, failure.signal]) : failure.signal;
  let lastError: unknown;
  const returned: Part[] = []; // what the lanes that gave up did not finish

  const takePart = (): Part | undefined => {
    if (returned.length > 0) return returned.pop();
    if (size < 0) return { at: 0, to: (next = MIN_PART) };
    if (next >= size) return undefined;
    // parts get smaller near the end, so the lanes finish almost together
    const length = Math.min(Math.max(Math.ceil((size - next) / (LANES * 2)), MIN_PART), MAX_PART);
    const part = { at: next, to: Math.min(next + length, size) };
    next = part.to;
    return part;
  };

  const fetchPart = async (lane: number, part: Part) => {
    stop.throwIfAborted();
    const opening = connect(lane);
    try {
      const stream = await wait(opening, stop);
      const receive = () => wait(stream.receive(), stop, stallMs);
      const request = [
        `GET ${link.path} HTTP/1.1`,
        `Host: ${link.onion}`,
        "Connection: close",
        `X-Download: ${id}`,
        `Range: bytes=${part.at}-${part.to - 1}`,
        ...(etag ? [`If-Range: ${etag}`] : []),
      ];
      await wait(stream.sendBytes(new TextEncoder().encode(request.join("\r\n") + "\r\n\r\n")), stop, stallMs);

      const head = await readHead(receive);
      if (!head) throw new Error("The connection closed before the answer");
      const { header } = head;
      const status = Number(head.line.split(" ")[1]);
      const total = Number(header("content-range")?.split("/")[1]);
      if (status === 416 && total === 0) {
        size = part.to = 0; // an empty file
        return;
      }
      if (status === 200 && etag) throw new Fatal("The sender replaced the file");
      if (status !== 206) {
        throw new Fatal(status === 404 ? "The sender no longer shares this file" : `Answer ${status}`);
      }
      if (size < 0) {
        if (!Number.isSafeInteger(total)) throw new Fatal("The size of the file is unknown");
        size = total;
        etag = header("etag") ?? "";
        part.to = Math.min(part.to, size);
      }
      for (let chunk: Uint8Array | null = head.rest; chunk;) {
        if (part.at + chunk.length > part.to) throw new Fatal("More data came than was promised");
        if (chunk.length > 0) {
          try {
            await sink.write(new Uint8Array(chunk), part.at);
          } catch (error) {
            throw new Fatal(`Could not write the file: ${error}`);
          }
          part.at += chunk.length;
          done += chunk.length;
          onProgress(done, size);
        }
        if (part.at === part.to) return;
        chunk = await receive();
      }
      throw new Error("The connection broke");
    } finally {
      // the stream may open after a cancel
      void opening.then((stream) => stream.close()).catch(() => undefined);
    }
  };

  const runLane = async (lane: number, only?: Part) => {
    let circuit = lane;
    for (let part = only ?? takePart(); part; part = only ? undefined : takePart()) {
      for (let failures = 0; part.at < part.to;) {
        if (stop.aborted) return;
        const before = part.at;
        try {
          await fetchPart(circuit, part);
        } catch (error) {
          lastError = error;
          if (error instanceof Fatal) failure.abort(error);
          if (error instanceof Stalled) circuit += LANES; // a silent circuit is replaced with a new one
          failures = part.at > before ? 1 : failures + 1;
          if (failures >= ATTEMPTS) return void returned.push(part);
          if (!stop.aborted) await wait(new Promise((resolve) => setTimeout(resolve, pauseMs)), stop).catch(() => undefined);
        }
      }
    }
  };

  // The first part finds out the size of the file, the other lanes join after it.
  await runLane(0, takePart());
  if (size >= 0) {
    await Promise.all(Array.from({ length: LANES }, (_, lane) => runLane(lane)));
    if (returned.length > 0) await runLane(0); // a lane gave up when the others had already finished
  }
  stop.throwIfAborted();
  if (done !== size) throw lastError ?? new Error("The connection broke");
}

interface Part {
  at: number;
  to: number; // not included
}
const LANES = 4; // Tor limits the data in flight on one circuit
const ATTEMPTS = 5;
const MIN_PART = 512 * 1024;
const MAX_PART = 8 * 1024 * 1024;

class Stalled extends Error {}

async function wait<T>(work: Promise<T>, stop: AbortSignal, ms = 0): Promise<T> {
  let abort = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    abort = () => reject(stop.reason);
    if (ms > 0) timer = setTimeout(() => reject(new Stalled("The sender does not answer")), ms);
    stop.addEventListener("abort", abort);
    if (stop.aborted) abort();
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", abort);
  }
}
