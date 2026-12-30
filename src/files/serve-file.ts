// An HTTP server of one file inside the tab.
import type { ByteStream } from "../tor/client.ts";
import { Fatal, readHead } from "./http-head.ts";

export interface Observer {
  sent(bytes: number): void;
  end(complete: boolean): void;
}
export type OnDownload = (from: number, to: number, id?: string) => Observer;

const CHUNK = 64 * 1024;
const encoder = new TextEncoder();

export function filePath(token: string, file: File) {
  return `/${token}/${encodeURIComponent(file.name)}`;
}

export async function serveFile(
  stream: ByteStream,
  file: File,
  token: string,
  onDownload?: OnDownload,
): Promise<void> {
  try {
    const head = await readHead(() => stream.receive()).catch((error) => {
      if (error instanceof Fatal) return null;
      throw error;
    });
    if (!head) return;
    const [method = "", path = ""] = head.line.split(" ");
    const get = head.header;

    if (path.split("/")[1] !== token) return await reply(stream, "404 Not Found");
    if (method !== "GET" && method !== "HEAD") {
      return await reply(stream, "405 Method Not Allowed");
    }

    const etag = `"${file.size}-${file.lastModified}"`;
    const ifRange = get("if-range");
    const range = ifRange && ifRange !== etag ? null : parseRange(get("range"), file.size);
    if (range === "invalid") {
      return await reply(stream, "416 Range Not Satisfiable", [
        `Content-Range: bytes */${file.size}`,
      ]);
    }
    const [from, to] = range ?? [0, file.size]; // to is not included

    await sendHead(stream, range ? "206 Partial Content" : "200 OK", [
      "Content-Type: application/octet-stream",
      `Content-Disposition: attachment; filename*=UTF-8''${rfc5987(file.name)}`,
      `Content-Length: ${to - from}`,
      "Accept-Ranges: bytes",
      `ETag: ${etag}`,
      ...(range ? [`Content-Range: bytes ${from}-${to - 1}/${file.size}`] : []),
    ]);
    if (method === "HEAD") return;

    const observer = onDownload?.(from, to, get("x-download"));
    let complete = false;
    try {
      for (let at = from; at < to; at += CHUNK) {
        const chunk = new Uint8Array(await file.slice(at, Math.min(at + CHUNK, to)).arrayBuffer());
        await stream.sendBytes(chunk);
        observer?.sent(chunk.length);
      }
      complete = true;
    } finally {
      observer?.end(complete);
    }
  } finally {
    await stream.close().catch(() => undefined);
  }
}

function parseRange(value: string | undefined, size: number): [number, number] | null | "invalid" {
  const m = value?.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || (!m[1] && !m[2])) return null; // several ranges: give the whole file
  const from = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const to = m[1] && m[2] ? Math.min(Number(m[2]) + 1, size) : size;
  return from < to ? [from, to] : "invalid";
}

function rfc5987(name: string) {
  return encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function sendHead(stream: ByteStream, status: string, headers: string[]) {
  const lines = [
    `HTTP/1.1 ${status}`,
    "Connection: close",
    "Cache-Control: no-store",
    "X-Content-Type-Options: nosniff",
    ...headers,
  ];
  return stream.sendBytes(encoder.encode(lines.join("\r\n") + "\r\n\r\n"));
}

const reply = async (stream: ByteStream, status: string, headers: string[] = []) => {
  await sendHead(stream, status, ["Content-Length: 0", ...headers]);
};
