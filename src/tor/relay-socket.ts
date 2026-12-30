// Client of our own bridge from server/: one WebSocket for every connection to a relay.
export function connectRelay(bridge: string) {
  return async (target: string) => {
    const url = new URL(bridge);
    url.searchParams.set("to", target);
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";

    const closed = new Promise<string>((resolve) => {
      ws.addEventListener("close", (e) => resolve(e.reason || `code ${e.code}`));
    });
    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        ws.addEventListener("message", (e) => controller.enqueue(new Uint8Array(e.data)));
        closed.then(() => { try { controller.close(); } catch { /* already cancelled */ } });
      },
      cancel: () => ws.close(),
    });
    const writable = new WritableStream<Uint8Array>({
      async write(chunk) {
        while (ws.readyState === ws.OPEN && ws.bufferedAmount > 1 << 20) {
          await new Promise((r) => setTimeout(r, 10));
        }
        if (ws.readyState !== ws.OPEN) throw new Error("The connection to the Tor relay is closed");
        ws.send(chunk as Uint8Array<ArrayBuffer>);
      },
    });

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      closed.then((reason) => reject(new Error(`The Tor relay is unavailable: ${reason}`)));
    });
    return { readable, writable, close: () => ws.close() };
  };
}
