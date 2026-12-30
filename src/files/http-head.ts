const MAX_HEAD = 16 * 1024;

// An error after which trying again makes no sense.
export class Fatal extends Error {}

// Reads the start of an HTTP message up to the empty line. null: the connection closed earlier.
export async function readHead(receive: () => Promise<Uint8Array | null>) {
  let buffer = new Uint8Array();
  for (;;) {
    const chunk = await receive();
    if (chunk === null) return null;
    const joined = new Uint8Array(buffer.length + chunk.length);
    joined.set(buffer);
    joined.set(chunk, buffer.length);
    buffer = joined;
    const text = new TextDecoder("latin1").decode(buffer);
    const end = text.indexOf("\r\n\r\n");
    if (end < 0) {
      if (buffer.length > MAX_HEAD) throw new Fatal("The header is too long");
      continue;
    }
    const [line = "", ...lines] = text.slice(0, end).split("\r\n");
    return {
      line,
      header: (name: string) =>
        lines
          .find((l) => l.toLowerCase().startsWith(name + ":"))
          ?.slice(name.length + 1)
          .trim(),
      rest: buffer.slice(end + 4) as Uint8Array,
    };
  }
}
